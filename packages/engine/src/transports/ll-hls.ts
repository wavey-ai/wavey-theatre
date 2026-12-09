// Custom Ultra-Low-Latency Needletail LL-HLS Video + Audio Player (zero hls.js, zero MSE).
// Features:
//   - Multivariant Master Playlist (#EXT-X-STREAM-INF) parsing & variant selection
//   - #EXT-X-MAP init segment fetching & ISO-BMFF fMP4 multi-track demuxing (Video + Audio)
//   - RFC 8216bis blocking playlist reloads (?_HLS_msn=X&_HLS_part=Y) + #EXT-X-PRELOAD-HINT prefetching
//   - Needletail /tail?after=N&parts=K multi-part batching (x-sequence-start/x-sequence-end/x-sequence)
//   - Preserves NTL1 ?t= tickets across variant, MAP, part, and /tail URLs
//   - Instant live-edge resync() & HTTP 410/429 drain failover with X-Needletail-Alternate-Edges

import { AudioSampleFormat } from '../aep1';
import { AbrController, type AbrConfig } from '../abr';
import { demuxFmp4Fragments, parseInitSegment, ptsToSamples, ptsToUs, type ParsedInitSegment } from '../fmp4';
import { isFrameHeaderV2, isRawFlacFrame, parseFrameHeaderV2Stream, splitRawFlacFrames } from '../soundkit-v2';
import type { AbrTelemetry, AbrVariantInfo, CodecKind } from '../types';
import type { EncodedVideoUnit } from '../video/video-player';
import { parseAlternatesHeader, type EncodedAudioUnit, type MediaTransport, type TransportSink } from './transport';

export interface HlsVariant {
  bandwidth: number;
  width?: number;
  height?: number;
  frameRate?: number;
  codecs?: string;
  uri: string;
}

export interface HlsSegment {
  msn: number;
  durationS: number;
  uri: string;
  publishedMs?: number;
}

export interface HlsPart {
  msn: number;
  part: number;
  durationS: number;
  uri: string;
  independent: boolean;
  gap: boolean;
  publishedMs?: number;
}

export interface HlsPreloadHint {
  type: 'PART' | 'MAP';
  uri: string;
}

export interface ParsedMediaPlaylist {
  isMaster: boolean;
  variants: HlsVariant[];
  mediaSequence: number;
  partTargetS: number;
  canBlockReload: boolean;
  mapUri?: string;
  segments: HlsSegment[];
  parts: HlsPart[];
  preloadHint?: HlsPreloadHint;
}

export function formatVariantLabel(v: HlsVariant): string {
  if (v.height) {
    if (v.height >= 2160) return '4K';
    if (v.height >= 1440) return '1440p';
    return `${v.height}p`;
  }
  if (v.bandwidth >= 1_000_000) return `${(v.bandwidth / 1_000_000).toFixed(1)}M`;
  return `${Math.max(1, Math.round(v.bandwidth / 1000))}k`;
}

function parseAttrList(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    out[m[1] as string] = m[3] !== undefined ? m[3] : (m[2] as string);
  }
  return out;
}

export function parseMediaPlaylist(text: string): ParsedMediaPlaylist {
  let mediaSequence = 0;
  let partTargetS = 0.02;
  let canBlockReload = false;
  let currentMsn = 0;
  let currentPart = 0;
  let currentPdtMs: number | undefined;
  let nextGap = false;
  let mapUri: string | undefined;
  const segments: HlsSegment[] = [];
  const parts: HlsPart[] = [];
  const variants: HlsVariant[] = [];
  let pendingVariant: Omit<HlsVariant, 'uri'> | null = null;
  let pendingSegDur: number | null = null;
  let segPdtMs: number | undefined;
  let preloadHint: HlsPreloadHint | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttrList(line.slice(18));
      const res = attrs['RESOLUTION']?.split('x');
      pendingVariant = {
        bandwidth: Number.parseInt(attrs['BANDWIDTH'] ?? '0', 10) || 0,
        ...(res && res.length === 2 ? { width: Number(res[0]), height: Number(res[1]) } : {}),
        ...(attrs['FRAME-RATE'] ? { frameRate: Number.parseFloat(attrs['FRAME-RATE']) } : {}),
        ...(attrs['CODECS'] ? { codecs: attrs['CODECS'] } : {}),
      };
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const attrs = parseAttrList(line.slice(11));
      if (attrs['URI']) mapUri = attrs['URI'];
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = Number.parseInt(line.slice(22), 10) || 0;
      currentMsn = mediaSequence;
      currentPart = 0;
    } else if (line.startsWith('#EXT-X-PART-INF:')) {
      const attrs = parseAttrList(line.slice(16));
      if (attrs['PART-TARGET']) partTargetS = Number.parseFloat(attrs['PART-TARGET']) || partTargetS;
    } else if (line.startsWith('#EXT-X-SERVER-CONTROL:')) {
      const attrs = parseAttrList(line.slice(22));
      canBlockReload = attrs['CAN-BLOCK-RELOAD'] === 'YES';
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const parsed = Date.parse(line.slice(25));
      if (Number.isFinite(parsed)) {
        currentPdtMs = parsed;
        segPdtMs = parsed;
      }
    } else if (line.startsWith('#EXTINF:')) {
      const rawDur = line.slice(8).split(',')[0] ?? '0';
      const parsedDur = Number.parseFloat(rawDur);
      if (Number.isFinite(parsedDur) && parsedDur > 0) pendingSegDur = parsedDur;
    } else if (line === '#EXT-X-GAP') {
      nextGap = true;
    } else if (line.startsWith('#EXT-X-PART:')) {
      const attrs = parseAttrList(line.slice(12));
      const dur = Number.parseFloat(attrs['DURATION'] ?? '0') || partTargetS;
      const uri = attrs['URI'] ?? '';
      if (uri) {
        parts.push({
          msn: currentMsn,
          part: currentPart,
          durationS: dur,
          uri,
          independent: attrs['INDEPENDENT'] === 'YES',
          gap: attrs['GAP'] === 'YES' || nextGap,
          ...(currentPdtMs !== undefined ? { publishedMs: Math.round(currentPdtMs) } : {}),
        });
      }
      if (currentPdtMs !== undefined) currentPdtMs += dur * 1000;
      currentPart += 1;
      nextGap = false;
    } else if (line.startsWith('#EXT-X-PRELOAD-HINT:')) {
      const attrs = parseAttrList(line.slice(20));
      if ((attrs['TYPE'] === 'PART' || attrs['TYPE'] === 'MAP') && attrs['URI']) {
        preloadHint = { type: attrs['TYPE'], uri: attrs['URI'] };
      }
    } else if (!line.startsWith('#')) {
      if (pendingVariant) {
        variants.push({ ...pendingVariant, uri: line });
        pendingVariant = null;
      } else {
        if (pendingSegDur !== null) {
          segments.push({
            msn: currentMsn,
            durationS: pendingSegDur,
            uri: line,
            ...(segPdtMs !== undefined ? { publishedMs: Math.round(segPdtMs) } : {}),
          });
          if (segPdtMs !== undefined) segPdtMs += pendingSegDur * 1000;
          pendingSegDur = null;
        }
        currentMsn += 1;
        currentPart = 0;
        nextGap = false;
      }
    }
  }

  return {
    isMaster: variants.length > 0,
    variants,
    mediaSequence,
    partTargetS,
    canBlockReload,
    ...(mapUri ? { mapUri } : {}),
    segments,
    parts,
    ...(preloadHint ? { preloadHint } : {}),
  };
}

/** Builds an RFC 8216bis blocking reload URL while preserving any `?t=` NTL1 ticket. */
export function buildBlockingReloadUrl(baseUrl: string, msn: number, part: number): string {
  const u = new URL(baseUrl);
  u.searchParams.set('_HLS_msn', String(msn));
  u.searchParams.set('_HLS_part', String(part));
  return u.toString();
}

/** Builds a Needletail `/tail?after=N&parts=K` URL preserving any `?t=` NTL1 ticket. */
export function buildNeedletailTailUrl(playlistUrl: string, after: number | null, parts: number): string {
  const base = new URL(playlistUrl);
  const ticket = base.searchParams.get('t');
  const u = new URL('tail', base);
  u.search = '';
  if (after !== null) u.searchParams.set('after', String(after));
  u.searchParams.set('parts', String(Math.max(1, Math.min(200, Math.floor(parts)))));
  if (ticket) u.searchParams.set('t', ticket);
  return u.toString();
}

/** Builds a persistent HTTP/2 `/live/tail-bundle-stream` push URL for a numeric stream ID, preserving `?t=`. */
export function buildTailBundleStreamUrl(playlistUrl: string, fromSeq: number, parts = 1): string | null {
  const base = new URL(playlistUrl);
  const m = /^\/live\/(\d+)\/[^/]+$/.exec(base.pathname);
  if (!m) return null;
  const ticket = base.searchParams.get('t');
  const u = new URL('/live/tail-bundle-stream', base);
  u.search = '';
  u.searchParams.set('streams', m[1]!);
  u.searchParams.set('from', String(Math.max(1, Math.floor(fromSeq))));
  u.searchParams.set('parts', String(Math.max(1, Math.min(200, Math.floor(parts)))));
  if (ticket) u.searchParams.set('t', ticket);
  return u.toString();
}

/** Resolves a relative URI against the playlist URL, forwarding `?t=` if absent. */
export function resolvePartUrl(playlistUrl: string, partUri: string): string {
  const base = new URL(playlistUrl);
  const resolved = new URL(partUri, base);
  const ticket = base.searchParams.get('t');
  if (ticket && !resolved.searchParams.has('t')) {
    resolved.searchParams.set('t', ticket);
  }
  return resolved.toString();
}

/** Extracts audio & video units from FrameHeaderV2 (Opus 1ms/FLAC), raw FLAC, SoundKit SKT2, or raw audio bytes. */
export function extractAudioFrames(bytes: Uint8Array, codec: CodecKind, sampleRate: number, channels: 1 | 2, frameUs: number): EncodedAudioUnit[] {
  if (bytes.byteLength === 0) return [];

  if (isFrameHeaderV2(bytes, 0)) {
    const parsed = parseFrameHeaderV2Stream(bytes);
    if (parsed.length > 0) return parsed;
  }

  if (codec === 'flac' && isRawFlacFrame(bytes, 0)) {
    const frameSamples = Math.max(32, Math.round((frameUs * sampleRate) / 1_000_000));
    const split = splitRawFlacFrames(bytes, { sampleRate, channels, frameSamples });
    if (split.length > 0) return split;
  }

  if (bytes.byteLength >= 16 && bytes[0] === 0x53 && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x32) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out: EncodedAudioUnit[] = [];
    let off = 0;
    while (off + 12 <= bytes.byteLength && bytes[off] === 0x53 && bytes[off + 1] === 0x4b && bytes[off + 2] === 0x54 && bytes[off + 3] === 0x32) {
      const payloadLen = dv.getUint32(off + 8, true);
      if (off + 12 + payloadLen > bytes.byteLength) break;
      out.push({
        codec,
        data: bytes.subarray(off + 12, off + 12 + payloadLen),
        sampleRate,
        channels,
        frames: Math.max(1, Math.round((frameUs * sampleRate) / 1_000_000)),
        pcmFormat: AudioSampleFormat.S24Le,
      });
      off += 12 + payloadLen;
    }
    if (out.length > 0) return out;
  }

  const frames = Math.max(1, Math.round((frameUs * sampleRate) / 1_000_000));
  return [{ codec, data: bytes, sampleRate, channels, frames, pcmFormat: AudioSampleFormat.S24Le }];
}

export interface CustomLlHlsConfig {
  url: string;
  codec: CodecKind;
  sampleRate: number;
  channels: 1 | 2;
  frameUs: number;
  /**
   * 'tail-stream' = persistent HTTP/2+3 /live/tail-bundle-stream?parts=1 push (auto fallback to /tail);
   * 'parts' = pure stateless RFC 8216bis LL-HLS blocking reload + pipelined part fetches;
   * 'tail' = stateless Needletail /tail?after=N&parts=K batching;
   * 'auto' = prefer tail-stream for video, /tail for micro-parts.
   */
  mode?: 'auto' | 'parts' | 'tail' | 'tail-stream';
  /** Number of parts per Needletail /tail batch (default 1 for minimum latency). */
  tailParts?: number;
  /** Optional ABR controller tuning for multivariant master playlists. */
  abr?: AbrConfig;
  /** Optional measured edge RTT in ms (used to size stateless blocking-part window and per-slot timeout). */
  edgeRttMs?: number;
  sink: TransportSink;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  now?: () => number;
}

export class CustomLlHlsLane implements MediaTransport {
  readonly kind = 'll-hls' as const;
  readonly isUnreliableUdp = false;
  private readonly cfg: CustomLlHlsConfig;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private masterUrl: string;
  private mediaPlaylistUrl: string;
  private clockOffsetMs = 0;
  private abr: AbrController | undefined;
  private abort = new AbortController();
  private loopAbort = new AbortController();
  private loopGen = 0;
  private stopped = false;
  private cursor: { msn: number; part: number } | null = null;
  private tailSeq: number | null = null;
  private initSegment: ParsedInitSegment | undefined;
  private loadedMapUrl = '';
  private resyncPending = false;
  private directResyncWake: (() => void) | null = null;
  private lastArrival: number | undefined;
  private ptsCounter = 0;
  private lastPartTargetS = 0.04;
  private lastUseTail = false;
  private dvrBehindSec = 0;

  constructor(cfg: CustomLlHlsConfig) {
    this.cfg = cfg;
    this.masterUrl = cfg.url;
    this.mediaPlaylistUrl = cfg.url;
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = cfg.now ?? (() => performance.now());
  }

  private emitAbrState(): void {
    if (!this.abr) return;
    const all = this.abr.allVariants;
    const variants: AbrVariantInfo[] = all.map((v, index) => ({
      index,
      label: formatVariantLabel(v),
      ...(v.width !== undefined ? { width: v.width } : {}),
      ...(v.height !== undefined ? { height: v.height } : {}),
      bandwidth: v.bandwidth,
      ...(v.frameRate !== undefined ? { frameRate: v.frameRate } : {}),
      uri: v.uri,
    }));
    const payload: AbrTelemetry = {
      mode: this.abr.mode,
      selectedIndex: this.abr.manualIndex,
      activeIndex: this.abr.currentIndex,
      estimatedBps: this.abr.estimatedBps,
      variants,
    };
    this.cfg.sink.onAbrState?.(payload);
  }

  private reportServerDvrWindow(playlist: ParsedMediaPlaylist): void {
    if (playlist.segments.length === 0) return;
    let total = 0;
    for (const s of playlist.segments) total += s.durationS;
    if (total > 0) {
      this.cfg.sink.onServerDvrWindow?.(total);
    }
  }

  private resetLoopAbort(): { gen: number; signal: AbortSignal } {
    this.loopGen += 1;
    this.loopAbort.abort();
    this.loopAbort = new AbortController();
    const signal = this.loopAbort.signal;
    if (this.abort.signal.aborted) {
      this.loopAbort.abort();
    } else {
      this.abort.signal.addEventListener('abort', () => this.loopAbort.abort(), { once: true });
    }
    return { gen: this.loopGen, signal };
  }

  async start(): Promise<void> {
    let playlist = await this.fetchPlaylist(this.mediaPlaylistUrl, this.abort.signal);
    if (this.stopped) return;

    // Resolve Multivariant / Master Playlist automatically using AbrController
    if (playlist.isMaster && playlist.variants.length > 0) {
      this.abr = new AbrController(playlist.variants, { now: this.now, ...this.cfg.abr });
      const chosen = this.abr.currentVariant ?? playlist.variants[0]!;
      this.mediaPlaylistUrl = resolvePartUrl(this.masterUrl, chosen.uri);
      this.emitAbrState();
      playlist = await this.fetchPlaylist(this.mediaPlaylistUrl, this.abort.signal);
      if (this.stopped) return;
    }

    await this.startLiveFromPlaylist(playlist);
  }

  private async startLiveFromPlaylist(
    playlist: ParsedMediaPlaylist,
    existing?: { gen: number; signal: AbortSignal },
  ): Promise<void> {
    const { gen, signal } = existing ?? this.resetLoopAbort();
    this.dvrBehindSec = 0;
    this.reportServerDvrWindow(playlist);
    const playlistUrl = this.mediaPlaylistUrl;

    const parts = playlist.parts;
    this.lastPartTargetS = playlist.partTargetS;
    const useTail =
      this.cfg.mode === 'tail' ||
      this.cfg.mode === 'tail-stream' ||
      (this.cfg.mode !== 'parts' && playlist.partTargetS <= 0.005 && !playlist.mapUri);
    this.lastUseTail = useTail;

    if (!useTail) {
      let startIdx = Math.max(0, parts.length - 2);
      const lookback = playlist.mapUri ? 30 : 8;
      for (let i = parts.length - 1; i >= Math.max(0, parts.length - lookback); i--) {
        if (parts[i]!.independent) {
          startIdx = i;
          break;
        }
      }
      const anchor = parts[startIdx];
      const latestPart = parts[parts.length - 1];
      const seqMatch = anchor?.uri.match(/^(.*part)(\d+)(\.[a-z0-9]+.*)$/i);
      if (seqMatch && (playlist.canBlockReload || playlist.preloadHint)) {
        // Launch init.mp4 in parallel with the initial blocking-parts window to cut 1 full RTT off TTFF!
        const initPromise = playlist.mapUri ? this.ensureInitSegment(playlist.mapUri, signal) : undefined;
        const startSeq = Number(seqMatch[2]);
        const latestMatch = latestPart?.uri.match(/part(\d+)\./i);
        const liveHeadSeq = latestMatch ? Number(latestMatch[1]) : startSeq;
        const prefix = seqMatch[1]!;
        const suffix = seqMatch[3]!;
        void this.directBlockingPartsLoop(
          prefix,
          suffix,
          startSeq,
          liveHeadSeq,
          playlist.partTargetS,
          gen,
          signal,
          playlistUrl,
          this.initSegment,
          initPromise,
        );
        return;
      }

      if (playlist.mapUri) {
        await this.ensureInitSegment(playlist.mapUri, signal);
        if (this.stopped || gen !== this.loopGen) return;
      }

      const initialBatch = parts.slice(startIdx);
      if (initialBatch.length > 0) {
        this.cursor = { msn: initialBatch[0]!.msn, part: initialBatch[0]!.part };
        await this.fetchAndEmitParts(initialBatch, playlist.partTargetS, signal);
      }
      if (!this.stopped && gen === this.loopGen) {
        void this.partsLoop(gen, signal);
      }
      return;
    }

    if (playlist.mapUri) {
      await this.ensureInitSegment(playlist.mapUri, signal);
      if (this.stopped || gen !== this.loopGen) return;
    }

    // Extract real part sequence number from the latest part URI (e.g. part97240.bin -> 97240).
    // For fMP4 video streams, snap to one part before the newest keyframe (INDEPENDENT=YES) so video decodes immediately!
    let anchorPart = parts[parts.length - 1];
    if (playlist.mapUri) {
      for (let i = parts.length - 1; i >= Math.max(0, parts.length - 30); i--) {
        if (parts[i]!.independent) {
          anchorPart = parts[i];
          break;
        }
      }
    }
    const seqMatch = anchorPart?.uri.match(/part(\d+)\./);
    const seqNum = seqMatch ? Number(seqMatch[1]) : null;
    this.tailSeq = seqNum !== null ? (playlist.mapUri && seqNum > 0 ? seqNum - 1 : seqNum) : null;
    void this.tailLoop(playlist.partTargetS, gen, signal, playlistUrl, this.initSegment);
  }

  /** Switches manual ABR variant (index in AbrController's ascending list) or restores Auto (null). */
  async setManualVariant(index: number | null): Promise<void> {
    if (!this.abr || this.stopped) return;
    const prevBw = this.abr.currentVariant?.bandwidth ?? 0;
    const decision = this.abr.setManualIndex(index);
    if (!decision) return;
    this.emitAbrState();
    const nextUrl = resolvePartUrl(this.masterUrl, decision.variant.uri);
    if (nextUrl === this.mediaPlaylistUrl && !decision.switched) return;

    // Abort the active rendition loop FIRST so no in-flight response from the old rendition
    // can ever be demuxed against the new rendition's init.mp4 (avcC SPS/PPS)!
    const { gen, signal } = this.resetLoopAbort();
    this.mediaPlaylistUrl = nextUrl;
    this.initSegment = undefined;
    this.loadedMapUrl = '';
    this.cfg.sink.onAbrSwitch?.({
      fromBandwidth: prevBw,
      toBandwidth: decision.variant.bandwidth,
      estimatedBps: decision.estimatedBps,
      reason: index === null ? 'auto' : 'manual',
    });

    try {
      const playlist = await this.fetchPlaylist(nextUrl, signal);
      if (this.stopped || gen !== this.loopGen) return;
      if (this.dvrBehindSec >= 0.5) {
        await this.seekBehindLive(this.dvrBehindSec);
      } else {
        await this.startLiveFromPlaylist(playlist, { gen, signal });
      }
    } catch {
      if (this.stopped || signal.aborted || gen !== this.loopGen) return;
    }
  }

  /**
   * Seeks backward into server-side #EXTINF segment history when available.
   * Returns true if server segments covered the seek (and segment DVR loop started);
   * returns false if the playlist does not retain enough history (caller should use client 30s back-cache).
   */
  async seekBehindLive(secondsBehind: number): Promise<boolean> {
    if (this.stopped) return false;
    if (secondsBehind < 0.5) {
      this.returnToLive();
      return true;
    }
    const playlist = await this.fetchPlaylist(this.mediaPlaylistUrl, this.abort.signal);
    if (this.stopped) return false;
    this.reportServerDvrWindow(playlist);
    const segs = playlist.segments;
    if (segs.length < 2) return false;

    let totalSegDur = 0;
    for (const s of segs) totalSegDur += s.durationS;
    if (totalSegDur < 2) return false;

    if (playlist.mapUri) {
      await this.ensureInitSegment(playlist.mapUri, this.abort.signal);
    }

    // Walk backward from the newest segment to find the segment matching secondsBehind
    let acc = 0;
    let targetIdx = segs.length - 1;
    for (let i = segs.length - 1; i >= 0; i--) {
      acc += segs[i]!.durationS;
      targetIdx = i;
      if (acc >= secondsBehind) break;
    }
    const startMsn = segs[targetIdx]!.msn;
    this.dvrBehindSec = Math.min(secondsBehind, totalSegDur);
    const { gen, signal } = this.resetLoopAbort();
    void this.dvrSegmentLoop(startMsn, gen, signal);
    return true;
  }

  /** Cancels any server DVR loop and snaps cleanly back to the live edge. */
  returnToLive(): void {
    if (this.stopped) return;
    this.dvrBehindSec = 0;
    void this.fetchPlaylist(this.mediaPlaylistUrl, this.abort.signal)
      .then((pl) => {
        if (!this.stopped) return this.startLiveFromPlaylist(pl);
      })
      .catch(() => {
        this.resyncPending = true;
      });
  }

  resync(): void {
    if (this.dvrBehindSec >= 0.5) {
      this.returnToLive();
      return;
    }
    this.resyncPending = true;
    this.directResyncWake?.();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.loopGen += 1;
    this.loopAbort.abort();
    this.abort.abort();
  }

  private async ensureInitSegment(mapUri: string, signal: AbortSignal = this.abort.signal): Promise<void> {
    const resolved = resolvePartUrl(this.mediaPlaylistUrl, mapUri);
    if (resolved === this.loadedMapUrl && this.initSegment) return;
    const res = await this.fetchFn(resolved, { signal });
    if (!res.ok) throw new Error(`Init MAP segment HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    this.initSegment = parseInitSegment(bytes);
    this.loadedMapUrl = resolved;
  }

  /** Paced real-time playback of historical #EXTINF segments for 30s DVR scrubbing. */
  private async dvrSegmentLoop(startMsn: number, gen: number, signal: AbortSignal): Promise<void> {
    let nextMsn = startMsn;
    let retries = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;
    let paceAnchorWall = 0;
    let emittedDurMs = 0;

    while (!this.stopped && gen === this.loopGen) {
      try {
        const playlist = await this.fetchPlaylist(this.mediaPlaylistUrl, signal);
        if (this.stopped || gen !== this.loopGen) return;
        this.reportServerDvrWindow(playlist);
        if (playlist.mapUri) {
          await this.ensureInitSegment(playlist.mapUri, signal);
        }

        const segs = playlist.segments;
        if (segs.length === 0) {
          await sleepMs(250, signal);
          continue;
        }

        // Clamp if playlist slid past nextMsn
        if (nextMsn < segs[0]!.msn) {
          nextMsn = segs[0]!.msn;
        }

        const ready = segs.filter((s) => s.msn >= nextMsn);
        if (ready.length === 0) {
          await sleepMs(250, signal);
          continue;
        }

        // Fetch and smoothly pace segments in real time (emitSegmentPaced already paces each segment over ~920ms)
        for (const seg of ready.slice(0, 2)) {
          if (this.stopped || gen !== this.loopGen) return;
          const segUrl = resolvePartUrl(this.mediaPlaylistUrl, seg.uri);
          const res = await this.fetchFn(segUrl, { signal });
          if (res.status === 410 || res.status === 429) {
            this.handleEdgeControlStatus(res, false);
            return;
          }
          if (!res.ok) {
            nextMsn = seg.msn + 1;
            continue;
          }
          const bytes = new Uint8Array(await res.arrayBuffer());
          retries = 0;
          if (paceAnchorWall === 0) paceAnchorWall = this.now();
          emittedDurMs += seg.durationS * 1000;
          await this.emitSegmentPaced(bytes, Math.round(this.dvrBehindSec * 1000), seg.publishedMs, signal);
          nextMsn = seg.msn + 1;
        }
      } catch (err) {
        if (this.stopped || signal.aborted || gen !== this.loopGen) return;
        retries += 1;
        if (retries > maxRetries) {
          this.stop();
          this.cfg.sink.onFailure({
            kind: 'network',
            message: `LL-HLS DVR failed: ${err instanceof Error ? err.message : String(err)}`,
            recoverable: false,
          });
          return;
        }
        await sleepMs(Math.min(400, 50 * retries), signal).catch(() => undefined);
      }
    }
  }

  /**
   * True stateless zero-playlist-reload blocking LL-HLS:
   * Pipelines WINDOW concurrent blocking `GET part<seq>.mp4` requests directly ahead of the live edge.
   * Each request parks in the edge's exact-part waiter and starts streaming bytes the instant the
   * part commits (0.5 RTT one-way, zero playlist RTT, independent HTTP/3 streams per part).
   */
  private async directBlockingPartsLoop(
    uriPrefix: string,
    uriSuffix: string,
    startSeq: number,
    liveHeadSeq: number,
    partTargetS: number,
    gen: number,
    signal: AbortSignal,
    playlistUrl: string,
    pinnedInit: ParsedInitSegment | undefined,
    pendingInitPromise?: Promise<void>,
  ): Promise<void> {
    const rttMs = this.cfg.edgeRttMs && this.cfg.edgeRttMs > 0 ? this.cfg.edgeRttMs : 50;
    const partMs = Math.max(10, partTargetS * 1000);
    const WINDOW = Math.max(8, Math.min(20, Math.ceil((rttMs * 1.6 + 120) / partMs)));
    const slotTimeoutMs = Math.max(800, rttMs * 4);
    let prefix = uriPrefix;
    let suffix = uriSuffix;
    let initSeg = pinnedInit;
    let initPromise = pendingInitPromise;
    let initReady = !initPromise;
    let nextEmitSeq = startSeq;
    let nextLaunchSeq = startSeq;
    // Decode video from the preceding keyframe so H.264 reference frames stay intact,
    // and only begin enqueueing audio once parts are within live-edge age (<= 260 ms behind
    // server publish time, or >= liveHeadSeq - 2) so startup/resync NEVER traps stale audio!
    let caughtUpAudio = !initSeg?.video;
    let audioStartSeq = initSeg?.video ? Math.max(startSeq, liveHeadSeq - 2) : startSeq;
    let retries = 0;
    let consecutiveTimeouts = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;

    // Prevent unhandled rejection if loop aborts before initPromise is awaited
    initPromise?.catch(() => undefined);

    type SlotResult =
      | {
          res: Response;
          bytes: Uint8Array | null;
          tReqWall: number;
          tHeadersWall: number;
          tHeadersPerf: number;
          bodyMs: number;
        }
      | { timedOut: true }
      | { err: unknown };
    type Slot = {
      ctrl: AbortController;
      promise: Promise<SlotResult>;
    };
    const inflight = new Map<number, Slot>();

    const cancelAll = () => {
      for (const slot of inflight.values()) {
        slot.ctrl.abort();
      }
      inflight.clear();
    };

    const launch = (seq: number) => {
      if (inflight.has(seq) || this.stopped || signal.aborted || gen !== this.loopGen) return;
      const ctrl = new AbortController();
      let timedOut = false;
      const onAbort = () => ctrl.abort();
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
      const aheadParts = Math.max(0, seq - nextEmitSeq);
      const deadlineMs = Math.round(aheadParts * partMs) + slotTimeoutMs;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, deadlineMs);
      const partUrl = resolvePartUrl(playlistUrl, `${prefix}${seq}${suffix}`);
      const tReqWall = Date.now();
      const promise: Promise<SlotResult> = this.fetchFn(partUrl, { signal: ctrl.signal })
        .then(async (res): Promise<SlotResult> => {
          const tHeadersWall = Date.now();
          const tHeadersPerf = this.now();
          if (!res.ok) {
            return { res, bytes: null, tReqWall, tHeadersWall, tHeadersPerf, bodyMs: 1 };
          }
          // Stream response body concurrently inside launch() instead of serializing at nextEmitSeq!
          const bytes = new Uint8Array(await res.arrayBuffer());
          const bodyMs = Math.max(1, this.now() - tHeadersPerf);
          return { res, bytes, tReqWall, tHeadersWall, tHeadersPerf, bodyMs };
        })
        .catch((err: unknown): SlotResult => (timedOut ? { timedOut: true } : { err }))
        .finally(() => {
          clearTimeout(timeoutId);
          signal.removeEventListener('abort', onAbort);
        });
      inflight.set(seq, { ctrl, promise });
    };

    const fillWindow = () => {
      while (nextLaunchSeq < nextEmitSeq + WINDOW) {
        launch(nextLaunchSeq);
        nextLaunchSeq += 1;
      }
    };

    const refreshAuthFromMaster = async (): Promise<boolean> => {
      if (!this.masterUrl || this.masterUrl === playlistUrl) return false;
      cancelAll();
      const masterPl = await this.fetchPlaylist(this.masterUrl, signal);
      if (this.stopped || signal.aborted || gen !== this.loopGen) return false;
      if (!masterPl.isMaster || masterPl.variants.length === 0) return false;
      let nextVariantUri: string | undefined;
      if (this.abr) {
        this.abr.updateVariantUris(masterPl.variants);
        nextVariantUri = this.abr.currentVariant?.uri;
        this.emitAbrState();
      } else {
        nextVariantUri = masterPl.variants[0]?.uri;
      }
      if (!nextVariantUri) return false;
      const refreshedUrl = resolvePartUrl(this.masterUrl, nextVariantUri);
      this.mediaPlaylistUrl = refreshedUrl;
      playlistUrl = refreshedUrl;
      this.loadedMapUrl = '';
      const pl = await this.fetchPlaylist(refreshedUrl, signal);
      if (this.stopped || signal.aborted || gen !== this.loopGen) return false;
      this.reportServerDvrWindow(pl);
      if (pl.parts.length === 0) return false;
      const latestPart = pl.parts[pl.parts.length - 1]!;
      const latestMatch = latestPart.uri.match(/^(.*part)(\d+)(\.[a-z0-9]+.*)$/i);
      if (!latestMatch) return false;
      prefix = latestMatch[1]!;
      suffix = latestMatch[3]!;
      const headSeq = Number(latestMatch[2]);
      // If we fell behind the live ring while refreshing auth, snap to newest keyframe; otherwise continue seamlessly!
      if (headSeq - nextEmitSeq > Math.max(20, WINDOW * 2) || nextEmitSeq > headSeq + WINDOW) {
        let idx = pl.parts.length - 1;
        for (let i = pl.parts.length - 1; i >= Math.max(0, pl.parts.length - 20); i--) {
          if (pl.parts[i]!.independent) {
            idx = i;
            break;
          }
        }
        const m = pl.parts[idx]!.uri.match(/^(.*part)(\d+)(\.[a-z0-9]+.*)$/i);
        const targetSeq = m ? Number(m[2]) : headSeq;
        nextEmitSeq = targetSeq;
        nextLaunchSeq = targetSeq;
        caughtUpAudio = !initSeg?.video;
        audioStartSeq = initSeg?.video ? Math.max(targetSeq, headSeq - 2) : targetSeq;
      } else {
        nextLaunchSeq = nextEmitSeq;
      }
      return true;
    };

    const reanchorFromPlaylist = async (): Promise<boolean> => {
      cancelAll();
      const pl = await this.fetchPlaylist(playlistUrl, signal);
      if (this.stopped || signal.aborted || gen !== this.loopGen) return false;
      this.reportServerDvrWindow(pl);
      if (pl.mapUri) {
        await this.ensureInitSegment(pl.mapUri, signal);
        initSeg = this.initSegment;
        initPromise = undefined;
        initReady = true;
      }
      if (pl.parts.length === 0) return false;
      let idx = pl.parts.length - 1;
      for (let i = pl.parts.length - 1; i >= Math.max(0, pl.parts.length - 20); i--) {
        if (pl.parts[i]!.independent) {
          idx = i;
          break;
        }
      }
      const m = pl.parts[idx]!.uri.match(/^(.*part)(\d+)(\.[a-z0-9]+.*)$/i);
      if (!m) return false;
      prefix = m[1]!;
      suffix = m[3]!;
      const targetSeq = Number(m[2]);
      const headMatch = pl.parts[pl.parts.length - 1]!.uri.match(/part(\d+)\./i);
      const headSeq = headMatch ? Number(headMatch[1]) : targetSeq;
      if (targetSeq > nextEmitSeq) {
        this.cfg.sink.onResync?.({
          parts: targetSeq - nextEmitSeq,
          ms: Math.round((targetSeq - nextEmitSeq) * (pl.partTargetS || partTargetS) * 1000),
        });
      }
      nextEmitSeq = targetSeq;
      nextLaunchSeq = targetSeq;
      caughtUpAudio = !initSeg?.video;
      audioStartSeq = initSeg?.video ? Math.max(targetSeq, headSeq - 2) : targetSeq;
      return true;
    };

    this.directResyncWake = cancelAll;
    try {
      fillWindow();
      while (!this.stopped && !signal.aborted && gen === this.loopGen) {
        if (this.resyncPending) {
          this.resyncPending = false;
          await reanchorFromPlaylist().catch(() => undefined);
          fillWindow();
          continue;
        }
        fillWindow();
        const seq = nextEmitSeq;
        const slot = inflight.get(seq);
        if (!slot) {
          launch(seq);
          continue;
        }
        // Enforce strict per-slot head-of-line timeout so 1 stalled request never freezes playback forever!
        let headTimeoutId: ReturnType<typeof setTimeout> | undefined;
        const settled = await Promise.race<SlotResult>([
          slot.promise,
          new Promise<SlotResult>((resolve) => {
            headTimeoutId = setTimeout(() => {
              slot.ctrl.abort();
              resolve({ timedOut: true });
            }, slotTimeoutMs);
          }),
        ]);
        if (headTimeoutId !== undefined) clearTimeout(headTimeoutId);
        inflight.delete(seq);
        if (this.stopped || signal.aborted || gen !== this.loopGen) return;
        if (this.resyncPending) {
          this.resyncPending = false;
          await reanchorFromPlaylist().catch(() => undefined);
          fillWindow();
          continue;
        }

        if ('timedOut' in settled) {
          consecutiveTimeouts += 1;
          this.cfg.sink.onLoss(1);
          if (consecutiveTimeouts > maxRetries) {
            consecutiveTimeouts = 0;
            await reanchorFromPlaylist().catch(() => undefined);
          } else {
            nextEmitSeq += 1;
          }
          fillWindow();
          continue;
        }

        if ('err' in settled) {
          retries += 1;
          if (retries > maxRetries) {
            this.stop();
            this.cfg.sink.onFailure({
              kind: 'network',
              message: `Blocking LL-HLS part ${seq} failed: ${settled.err instanceof Error ? settled.err.message : String(settled.err)}`,
              recoverable: false,
            });
            return;
          }
          await sleepMs(Math.min(300, 40 * retries), signal).catch(() => undefined);
          await reanchorFromPlaylist().catch(() => undefined);
          fillWindow();
          continue;
        }

        const { res, bytes, tReqWall, tHeadersWall, bodyMs } = settled;
        this.observeClockOffset(res, tReqWall, tHeadersWall);
        if (res.status === 410 || res.status === 429) {
          this.handleEdgeControlStatus(res, false);
          return;
        }
        if (res.status === 401 || res.status === 403) {
          // Signed NTL1 ticket expired (e.g. after 30-120 min continuous playback): transparently re-fetch
          // master.m3u8 to mint fresh tickets and keep streaming with zero freeze and zero spin-loop!
          retries += 1;
          if (retries > maxRetries) {
            this.stop();
            this.cfg.sink.onFailure({
              kind: 'network',
              message: `Edge auth expired (HTTP ${res.status}) and could not refresh`,
              status: res.status,
              recoverable: false,
            });
            return;
          }
          const refreshed = await refreshAuthFromMaster().catch(() => false);
          if (refreshed) {
            retries = 0;
            consecutiveTimeouts = 0;
            fillWindow();
            continue;
          }
          await sleepMs(Math.min(500, 120 * retries), signal).catch(() => undefined);
          fillWindow();
          continue;
        }
        if (res.status === 404 || res.status === 503) {
          // Sequence fell behind ring or session restarted: re-anchor cleanly from playlist once.
          retries += 1;
          if (retries > maxRetries) {
            this.stop();
            this.cfg.sink.onFailure({
              kind: 'network',
              message: `Blocking LL-HLS part ${seq} HTTP ${res.status}`,
              recoverable: false,
            });
            return;
          }
          await sleepMs(Math.min(200, 30 * retries), signal).catch(() => undefined);
          await reanchorFromPlaylist().catch(() => undefined);
          fillWindow();
          continue;
        }
        if (!res.ok || !bytes) {
          retries += 1;
          if (retries > maxRetries) {
            await sleepMs(Math.min(500, 80 * retries), signal).catch(() => undefined);
            retries = 0;
          } else {
            await sleepMs(40 * retries, signal).catch(() => undefined);
          }
          nextEmitSeq += 1;
          this.cfg.sink.onLoss(1);
          fillWindow();
          continue;
        }

        retries = 0;
        consecutiveTimeouts = 0;

        // Await parallel init.mp4 right before first emitMediaBytes so init + part0 overlap in 1 RTT!
        if (!initReady && initPromise) {
          try {
            await initPromise;
          } catch (initErr) {
            if (this.stopped || signal.aborted || gen !== this.loopGen) return;
            this.stop();
            this.cfg.sink.onFailure({
              kind: 'media',
              message: `Init MAP fetch failed: ${initErr instanceof Error ? initErr.message : String(initErr)}`,
              recoverable: false,
            });
            return;
          }
          if (this.stopped || signal.aborted || gen !== this.loopGen) return;
          initSeg = this.initSegment;
          initPromise = undefined;
          initReady = true;
          caughtUpAudio = !initSeg?.video;
          audioStartSeq = initSeg?.video ? Math.max(startSeq, liveHeadSeq - 2) : startSeq;
        }

        const serverPubMs = this.extractServerPubMs(res);
        const wallCorr = tHeadersWall + this.clockOffsetMs;
        const pubMs =
          serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000
            ? serverPubMs
            : tHeadersWall;
        if (!caughtUpAudio) {
          const partAgeMs = serverPubMs !== null ? wallCorr - serverPubMs : 0;
          if (seq >= audioStartSeq && partAgeMs <= 260) {
            caughtUpAudio = true;
          }
        }
        this.emitMediaBytes(bytes, 0, pubMs, initSeg, !caughtUpAudio);
        nextEmitSeq += 1;
        fillWindow();

        if (this.abr && bytes.byteLength > 0 && bodyMs >= 4) {
          const prevBw = this.abr.currentVariant?.bandwidth ?? 0;
          const decision = this.abr.observe(bytes.byteLength, bodyMs);
          if (decision?.switched) {
            const nextUrl = resolvePartUrl(this.masterUrl, decision.variant.uri);
            // Pre-fetch the target rendition's playlist BEFORE aborting the current rendition so
            // audio never starves during the playlist RTT!
            let nextPl: ParsedMediaPlaylist | null = null;
            try {
              nextPl = await this.fetchPlaylist(nextUrl, signal);
            } catch {
              // Ignore failed prefetch; stay smoothly on current rendition
            }
            if (!nextPl || this.stopped || signal.aborted || gen !== this.loopGen) {
              continue;
            }
            cancelAll();
            const nextLoop = this.resetLoopAbort();
            this.mediaPlaylistUrl = nextUrl;
            this.initSegment = undefined;
            this.loadedMapUrl = '';
            this.emitAbrState();
            this.cfg.sink.onAbrSwitch?.({
              fromBandwidth: prevBw,
              toBandwidth: decision.variant.bandwidth,
              estimatedBps: decision.estimatedBps,
              reason: decision.reason,
            });
            try {
              if (!this.stopped && nextLoop.gen === this.loopGen) {
                await this.startLiveFromPlaylist(nextPl, nextLoop);
              }
            } catch {
              // Handled cleanly if aborted or draining
            }
            return;
          }
        }
      }
    } finally {
      if (this.directResyncWake === cancelAll) this.directResyncWake = null;
      cancelAll();
    }
  }

  private async partsLoop(gen: number, signal: AbortSignal): Promise<void> {
    let retries = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;

    while (!this.stopped && gen === this.loopGen) {
      try {
        const nextUrl =
          this.cursor && !this.resyncPending
            ? buildBlockingReloadUrl(this.mediaPlaylistUrl, this.cursor.msn, this.cursor.part)
            : this.mediaPlaylistUrl;
        const playlist = await this.fetchPlaylist(nextUrl, signal);
        retries = 0;
        if (this.stopped || gen !== this.loopGen) return;
        this.reportServerDvrWindow(playlist);

        if (playlist.mapUri) {
          await this.ensureInitSegment(playlist.mapUri, signal);
        }

        if (this.resyncPending && playlist.parts.length > 0) {
          // Jump to the newest independent part (or newest part) at the live edge
          let targetIdx = playlist.parts.length - 1;
          for (let i = playlist.parts.length - 1; i >= Math.max(0, playlist.parts.length - 6); i--) {
            if (playlist.parts[i]!.independent) {
              targetIdx = i;
              break;
            }
          }
          const latest = playlist.parts[targetIdx]!;
          const skippedParts = this.cursor
            ? Math.max(0, playlist.parts.filter((p) => p.msn > this.cursor!.msn || (p.msn === this.cursor!.msn && p.part >= this.cursor!.part)).length - (playlist.parts.length - targetIdx))
            : 0;
          this.resyncPending = false;
          this.cursor = { msn: latest.msn, part: latest.part };
          if (skippedParts > 0) {
            this.cfg.sink.onResync?.({ parts: skippedParts, ms: Math.round(skippedParts * playlist.partTargetS * 1000) });
          }
        }

        const fresh = this.cursor
          ? playlist.parts.filter((p) => p.msn > this.cursor!.msn || (p.msn === this.cursor!.msn && p.part >= this.cursor!.part))
          : playlist.parts.slice(-2);

        if (fresh.length === 0) {
          // If server advertised a PRELOAD-HINT PART, fetch it immediately (true LL-HLS zero-wait!)
          if (playlist.preloadHint?.type === 'PART') {
            const hintUrl = resolvePartUrl(this.mediaPlaylistUrl, playlist.preloadHint.uri);
            const tReqWall = Date.now();
            const res = await this.fetchFn(hintUrl, { signal });
            const tResWall = Date.now();
            this.observeClockOffset(res, tReqWall, tResWall);
            if (res.status === 410 || res.status === 429) {
              this.handleEdgeControlStatus(res, false);
              return;
            }
            if (res.ok) {
              const serverPubMs = this.extractServerPubMs(res);
              const bytes = new Uint8Array(await res.arrayBuffer());
              const wallCorr = tResWall + this.clockOffsetMs;
              const pubMs =
                serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000
                  ? serverPubMs
                  : tResWall;
              this.emitMediaBytes(bytes, 0, pubMs);
              if (this.cursor) {
                const rolled = playlist.segments.some((s) => s.msn === this.cursor!.msn);
                this.cursor = rolled
                  ? { msn: this.cursor.msn + 1, part: 1 }
                  : { msn: this.cursor.msn, part: this.cursor.part + 1 };
              }
              continue;
            }
          }
          await sleepMs(Math.max(8, Math.round(playlist.partTargetS * 350)), signal);
          continue;
        }
        await this.fetchAndEmitParts(fresh, playlist.partTargetS, signal);
      } catch (err) {
        if (this.stopped || signal.aborted || gen !== this.loopGen) return;
        retries += 1;
        if (retries > maxRetries) {
          this.stop();
          this.cfg.sink.onFailure({
            kind: 'network',
            message: `LL-HLS failed after ${maxRetries} retries: ${err instanceof Error ? err.message : String(err)}`,
            recoverable: false,
          });
          return;
        }
        await sleepMs(Math.min(400, 50 * retries), signal).catch(() => undefined);
      }
    }
  }

  private async tailLoop(
    partTargetS = 0.001,
    gen: number = this.loopGen,
    signal: AbortSignal = this.loopAbort.signal,
    playlistUrl: string = this.mediaPlaylistUrl,
    pinnedInit: ParsedInitSegment | undefined = this.initSegment,
  ): Promise<void> {
    let after: number | null = this.tailSeq;
    const isMicroPart = partTargetS <= 0.005;
    const partMs = Math.max(0.5, partTargetS * 1000);
    const wantStream = this.cfg.mode === 'tail-stream' || (this.cfg.mode === 'auto' && !isMicroPart);
    // For video / standard frame parts (partMs > 5ms), prefer persistent HTTP/2+3 push over
    // `/live/tail-bundle-stream?streams=<id>&from=<seq>&parts=1` when mode is 'tail-stream' or 'auto'
    // (leaving explicit 'tail' strictly on stateless /tail polling for live A/B comparison).
    if (wantStream && !isMicroPart) {
      const streamOutcome = await this.runTailBundleStream(partMs, gen, signal, playlistUrl, pinnedInit, after);
      if (streamOutcome === 'stopped' || this.stopped || signal.aborted || gen !== this.loopGen) {
        return;
      }
      if (typeof streamOutcome === 'number') {
        after = streamOutcome;
      }
    }
    // Keep video /tail batches <= 240 ms (max 8 parts @ 30fps) so av-mesh's ~500 ms long-poll
    // never times out with HTTP 204 No Content.
    const maxBatch = isMicroPart ? 200 : Math.min(8, Math.max(4, Math.ceil(240 / partMs)));
    let partsPerBatch = Math.min(maxBatch, this.cfg.tailParts ?? (isMicroPart ? 45 : 6));
    let retries = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;

    // Optional 1-deep speculative HTTP/2 pipeline for micro-part streams (e.g. 1 ms Opus) when
    // RTT exceeds maxMicroBatch*partMs (such as cross-ocean LL-HLS fallback at 250-350 ms RTT).
    type PrefetchEntry = {
      expectedAfter: number;
      batch: number;
      tReq: number;
      tPerf: number;
      ctrl: AbortController;
      promise: Promise<Response>;
    };
    let prefetch: PrefetchEntry | null = null;
    let highRttStreak = 0;
    let caughtUpAudio = !pinnedInit?.video;

    const cancelPrefetch = () => {
      if (prefetch) {
        prefetch.ctrl.abort();
        prefetch.promise.catch(() => undefined);
        prefetch = null;
      }
    };
    const launchFetch = (reqAfter: number | null, reqBatch: number): PrefetchEntry => {
      const ctrl = new AbortController();
      const onParentAbort = () => ctrl.abort();
      if (signal.aborted) ctrl.abort();
      else signal.addEventListener('abort', onParentAbort, { once: true });
      const url = buildNeedletailTailUrl(playlistUrl, reqAfter, reqBatch);
      const tReq = Date.now();
      const tPerf = this.now();
      const promise = this.fetchFn(url, { signal: ctrl.signal }).finally(() => {
        signal.removeEventListener('abort', onParentAbort);
      });
      return { expectedAfter: reqAfter ?? -1, batch: reqBatch, tReq, tPerf, ctrl, promise };
    };

    try {
      while (!this.stopped && gen === this.loopGen) {
        try {
          if (this.resyncPending) {
            this.resyncPending = false;
            after = null;
            caughtUpAudio = !pinnedInit?.video;
            cancelPrefetch();
          }

          let active: PrefetchEntry;
          if (prefetch && after !== null && prefetch.expectedAfter === after) {
            active = prefetch;
            prefetch = null;
          } else {
            cancelPrefetch();
            active = launchFetch(after, partsPerBatch);
          }

          // When observed RTT + transfer approaches or exceeds one batch duration, overlap the next
          // sequential `/tail?after=N+batch` over HTTP/2 so two windows stay pipelined in flight
          // without cross-ocean RTT starvation (works for both 1 ms audio and 25-60 fps video parts).
          if (
            after !== null &&
            highRttStreak >= 1 &&
            (isMicroPart ? partsPerBatch >= 120 : partsPerBatch >= 6) &&
            !prefetch
          ) {
            prefetch = launchFetch(after + active.batch, partsPerBatch);
          }

          const res = await active.promise;
          const tResWall = Date.now();
          this.observeClockOffset(res, active.tReq, tResWall);
          if (this.stopped || signal.aborted || gen !== this.loopGen) return;
          if (res.status === 410 || res.status === 429) {
            cancelPrefetch();
            this.handleEdgeControlStatus(res, false);
            return;
          }
          if (!res.ok) throw new Error(`/tail HTTP ${res.status}`);
          retries = 0;

          // 204 No Content means /tail long-poll timed out waiting for partsPerBatch parts:
          // shrink the batch immediately and retry cleanly instead of spinning on 204s.
          if (res.status === 204) {
            cancelPrefetch();
            partsPerBatch = Math.max(isMicroPart ? 10 : 2, Math.floor(partsPerBatch / 2));
            highRttStreak = 0;
            continue;
          }

          const seqEndHeader = res.headers.get('x-sequence-end') ?? res.headers.get('x-sequence');
          const seqEnd = seqEndHeader !== null ? Number(seqEndHeader) : after !== null ? after + active.batch : null;
          const seqStartHeader = res.headers.get('x-sequence-start');
          if (after !== null && seqStartHeader !== null) {
            const seqStart = Number(seqStartHeader);
            if (seqStart > after + 1) {
              this.cfg.sink.onLoss(seqStart - after - 1);
            }
          }
          const serverPubMs = this.extractServerPubMs(res);
          const batchMs = Math.round(active.batch * partMs);
          const wallCorr = tResWall + this.clockOffsetMs;
          const publishedMs =
            serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000
              ? serverPubMs
              : active.tReq - batchMs;

          const tBody = this.now();
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (this.stopped || signal.aborted || gen !== this.loopGen) return;
          const bodyMs = Math.max(1, this.now() - tBody);
          const elapsedMs = Math.max(1, this.now() - active.tPerf);
          // Dynamically grow /tail batch proportional to observed RTT so cross-continent LL-HLS
          // never starves (up to 200 parts for 1 ms audio, up to ~600 ms / 18-24 parts for video).
          if (elapsedMs > batchMs * 1.12) {
            const targetParts = Math.ceil((elapsedMs * 1.35) / partMs);
            const step = isMicroPart ? 25 : 3;
            partsPerBatch = Math.min(maxBatch, Math.max(partsPerBatch + step, targetParts));
            if (isMicroPart ? active.batch >= 120 : active.batch >= 4) {
              highRttStreak = Math.min(4, highRttStreak + 1);
            }
          } else if (highRttStreak > 0 && elapsedMs < batchMs * 0.85) {
            highRttStreak -= 1;
          }
          if (!caughtUpAudio) {
            const partAgeMs = serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000 ? wallCorr - serverPubMs : 0;
            if (partAgeMs <= 260) caughtUpAudio = true;
          }
          this.emitMediaBytes(bytes, 0, publishedMs, pinnedInit, !caughtUpAudio);
          if (seqEnd !== null && Number.isFinite(seqEnd)) {
            if (prefetch && prefetch.expectedAfter !== seqEnd) {
              cancelPrefetch();
            }
            after = seqEnd;
          } else {
            cancelPrefetch();
          }

          // Auto-ABR observation in /tail mode: exclude live server long-poll production wait,
          // and ignore sub-4ms cached kernel-buffer reads that would wildly over-estimate bandwidth.
          if (this.abr && bytes.byteLength > 0) {
            const prevBw = this.abr.currentVariant?.bandwidth ?? 0;
            const excessMs = Math.max(0, elapsedMs - batchMs);
            const wireMs = Math.max(bodyMs, excessMs > 12 ? excessMs : bodyMs);
            const decision = wireMs >= 4 ? this.abr.observe(bytes.byteLength, wireMs) : null;
            if (decision?.switched) {
              cancelPrefetch();
              const nextLoop = this.resetLoopAbort();
              const nextUrl = resolvePartUrl(this.masterUrl, decision.variant.uri);
              this.mediaPlaylistUrl = nextUrl;
              this.initSegment = undefined;
              this.loadedMapUrl = '';
              this.emitAbrState();
              this.cfg.sink.onAbrSwitch?.({
                fromBandwidth: prevBw,
                toBandwidth: decision.variant.bandwidth,
                estimatedBps: decision.estimatedBps,
                reason: decision.reason,
              });
              const nextPl = await this.fetchPlaylist(nextUrl, nextLoop.signal);
              if (!this.stopped && nextLoop.gen === this.loopGen) {
                await this.startLiveFromPlaylist(nextPl, nextLoop);
              }
              return;
            }
          }
        } catch (err) {
          cancelPrefetch();
          if (this.stopped || signal.aborted || gen !== this.loopGen) return;
          retries += 1;
          if (retries > maxRetries) {
            this.stop();
            this.cfg.sink.onFailure({
              kind: 'network',
              message: `Needletail /tail failed: ${err instanceof Error ? err.message : String(err)}`,
              recoverable: false,
            });
            return;
          }
          await sleepMs(Math.min(400, 50 * retries), signal).catch(() => undefined);
        }
      }
    } finally {
      cancelPrefetch();
    }
  }

  /**
   * Persistent HTTP/2 push stream via Needletail `/live/tail-bundle-stream?streams=<id>&from=<seq>&parts=1`.
   * Delivers every fMP4 frame-part immediately over one open response body without per-part RTT stalls
   * or multi-part server batching delay. Falls back cleanly to polling `/tail` if unsupported.
   */
  private async runTailBundleStream(
    partMs: number,
    gen: number,
    signal: AbortSignal,
    playlistUrl: string,
    pinnedInit: ParsedInitSegment | undefined,
    initialAfter: number | null,
  ): Promise<'stopped' | 'unsupported' | number> {
    let after = initialAfter;
    let consecutiveErrors = 0;
    let caughtUpAudio = !pinnedInit?.video;

    while (!this.stopped && !signal.aborted && gen === this.loopGen) {
      if (this.resyncPending) {
        this.resyncPending = false;
        after = null;
        caughtUpAudio = !pinnedInit?.video;
      }
      // Anchor live head sequence with one fast single-part `/tail?parts=1` fetch when needed.
      if (after === null) {
        try {
          const headUrl = buildNeedletailTailUrl(playlistUrl, null, 1);
          const tReqHead = Date.now();
          const headRes = await this.fetchFn(headUrl, { signal });
          const tResHead = Date.now();
          this.observeClockOffset(headRes, tReqHead, tResHead);
          if (this.stopped || signal.aborted || gen !== this.loopGen) return 'stopped';
          if (headRes.status === 410 || headRes.status === 429) {
            this.handleEdgeControlStatus(headRes, false);
            return 'stopped';
          }
          if (!headRes.ok || headRes.status === 204) return 'unsupported';
          const seqEndH = headRes.headers.get('x-sequence-end') ?? headRes.headers.get('x-sequence');
          const serverPubMs = this.extractServerPubMs(headRes);
          const headBytes = new Uint8Array(await headRes.arrayBuffer());
          if (this.stopped || signal.aborted || gen !== this.loopGen) return 'stopped';
          const wallCorr = tResHead + this.clockOffsetMs;
          const pubMs =
            serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000
              ? serverPubMs
              : Date.now() - partMs;
          if (!caughtUpAudio) {
            const ageMs = serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000 ? wallCorr - serverPubMs : 0;
            if (ageMs <= 260) caughtUpAudio = true;
          }
          if (headBytes.byteLength > 0) this.emitMediaBytes(headBytes, 0, pubMs, pinnedInit, !caughtUpAudio);
          if (seqEndH !== null && Number.isFinite(Number(seqEndH))) {
            after = Number(seqEndH);
          } else {
            return 'unsupported';
          }
        } catch {
          return 'unsupported';
        }
      }

      const streamUrl = buildTailBundleStreamUrl(playlistUrl, after + 1, 1);
      if (!streamUrl) return 'unsupported';

      const reqCtrl = new AbortController();
      const onParentAbort = () => reqCtrl.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });

      try {
        const tReqStream = Date.now();
        const res = await this.fetchFn(streamUrl, { signal: reqCtrl.signal });
        this.observeClockOffset(res, tReqStream, Date.now());
        if (this.stopped || signal.aborted || gen !== this.loopGen) return 'stopped';
        if (res.status === 410 || res.status === 429) {
          this.handleEdgeControlStatus(res, false);
          return 'stopped';
        }
        if (res.status === 404 || res.status === 405 || res.status === 400 || !res.body) {
          return after;
        }
        if (!res.ok) throw new Error(`tail-bundle-stream HTTP ${res.status}`);

        consecutiveErrors = 0;
        const reader = res.body.getReader();
        // O(N) reusable growable sliding buffer (eliminates O(N^2) per-chunk allocations on 4K keyframes).
        let ringBuf = new Uint8Array(256 * 1024);
        let readOff = 0;
        let writeOff = 0;
        let abrWindowBytes = 0;
        let abrWindowStart = this.now();
        let abrWindowFrames = 0;
        let framesInStream = 0;

        try {
          while (!this.stopped && !signal.aborted && gen === this.loopGen) {
            if (this.resyncPending) {
              reqCtrl.abort();
              break;
            }
            const { value, done } = await reader.read();
            if (done || !value) break;
            if (this.stopped || signal.aborted || gen !== this.loopGen) return 'stopped';

            const unread = writeOff - readOff;
            const needed = unread + value.byteLength;
            if (needed > ringBuf.byteLength) {
              let nextCap = ringBuf.byteLength * 2;
              while (nextCap < needed) nextCap *= 2;
              const grown = new Uint8Array(nextCap);
              if (unread > 0) grown.set(ringBuf.subarray(readOff, writeOff), 0);
              ringBuf = grown;
              readOff = 0;
              writeOff = unread;
            } else if (writeOff + value.byteLength > ringBuf.byteLength) {
              if (unread > 0) ringBuf.copyWithin(0, readOff, writeOff);
              readOff = 0;
              writeOff = unread;
            }
            ringBuf.set(value, writeOff);
            writeOff += value.byteLength;

            while (writeOff - readOff >= 4) {
              const dv = new DataView(ringBuf.buffer, ringBuf.byteOffset + readOff, writeOff - readOff);
              const frameLen = dv.getUint32(0, false);
              if (frameLen < 8 || frameLen > 32 * 1024 * 1024) {
                throw new Error(`Invalid tail-bundle-stream frame length ${frameLen}`);
              }
              if (writeOff - readOff < 4 + frameLen) break;
              const bundle = ringBuf.subarray(readOff + 4, readOff + 4 + frameLen);
              readOff += 4 + frameLen;

              // Validate NTB1 magic (0x4E 0x54 0x42 0x31)
              if (bundle[0] !== 0x4e || bundle[1] !== 0x54 || bundle[2] !== 0x42 || bundle[3] !== 0x31) {
                throw new Error('Invalid NTB1 tail-bundle magic');
              }
              const bdv = new DataView(bundle.buffer, bundle.byteOffset, bundle.byteLength);
              const entryCount = bdv.getUint16(4, false);
              let off = 8;
              for (let e = 0; e < entryCount; e++) {
                if (off + 36 > bundle.byteLength) break;
                const startSeq = Number(bdv.getBigUint64(off + 8, false));
                const endSeq = Number(bdv.getBigUint64(off + 16, false));
                const availUs = Number(bdv.getBigUint64(off + 24, false));
                const payloadLen = bdv.getUint32(off + 32, false);
                off += 36;
                if (off + payloadLen > bundle.byteLength) break;
                // Single O(payloadLen) slice so reused ringBuf never overwrites emitted backCache/WebCodecs data.
                const payload = bundle.slice(off, off + payloadLen);
                off += payloadLen;

                if (after !== null && startSeq > after + 1) {
                  this.cfg.sink.onLoss(startSeq - after - 1);
                }
                const availMs = availUs > 0 ? availUs / 1000 : null;
                const wallCorr = Date.now() + this.clockOffsetMs;
                const publishedMs = availMs !== null ? availMs : Date.now() - partMs;
                if (!caughtUpAudio) {
                  const partAgeMs = availMs !== null && Math.abs(wallCorr - availMs) < 60_000 ? wallCorr - availMs : 0;
                  if (partAgeMs <= 260) caughtUpAudio = true;
                }
                this.emitMediaBytes(payload, 0, publishedMs, pinnedInit, !caughtUpAudio);
                after = endSeq;
                abrWindowBytes += payload.byteLength;
                abrWindowFrames += 1;
                framesInStream += 1;
              }
            }
            if (readOff === writeOff) {
              readOff = 0;
              writeOff = 0;
            }

            // Smooth 1.2s ABR window observation on persistent push streams:
            // Compare actual received frame rate vs live real-time cadence so we upgrade when
            // keeping up smoothly and only step down if delivery genuinely falls behind real-time.
            if (this.abr && abrWindowFrames > 0) {
              const elapsedMs = this.now() - abrWindowStart;
              if (elapsedMs >= 1200) {
                const expectedMs = abrWindowFrames * partMs;
                const currentBw = this.abr.currentVariant?.bandwidth ?? 4_000_000;
                // When keeping up with real-time (>=90% of expected frames), report generous headroom
                // so ABR can step up smoothly; if falling behind, report true wire throughput.
                const wireBps = (abrWindowBytes * 8 * 1000) / Math.max(1, elapsedMs);
                const effectiveMs =
                  expectedMs >= elapsedMs * 0.9
                    ? Math.max(10, (abrWindowBytes * 8 * 1000) / Math.max(wireBps, currentBw * 1.85))
                    : elapsedMs;
                const prevBw = currentBw;
                const decision = this.abr.observe(abrWindowBytes, effectiveMs);
                abrWindowBytes = 0;
                abrWindowFrames = 0;
                abrWindowStart = this.now();
                if (decision?.switched) {
                  reqCtrl.abort();
                  const nextLoop = this.resetLoopAbort();
                  const nextUrl = resolvePartUrl(this.masterUrl, decision.variant.uri);
                  this.mediaPlaylistUrl = nextUrl;
                  this.initSegment = undefined;
                  this.loadedMapUrl = '';
                  this.emitAbrState();
                  this.cfg.sink.onAbrSwitch?.({
                    fromBandwidth: prevBw,
                    toBandwidth: decision.variant.bandwidth,
                    estimatedBps: decision.estimatedBps,
                    reason: decision.reason,
                  });
                  const nextPl = await this.fetchPlaylist(nextUrl, nextLoop.signal);
                  if (!this.stopped && nextLoop.gen === this.loopGen) {
                    await this.startLiveFromPlaylist(nextPl, nextLoop);
                  }
                  return 'stopped';
                }
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
        // Prevent hot microtask reconnect loops if the upstream closes a push stream cleanly.
        if (!this.stopped && !signal.aborted && gen === this.loopGen && !this.resyncPending) {
          await sleepMs(framesInStream > 0 ? 25 : 150, signal).catch(() => undefined);
        }
      } catch {
        if (this.stopped || signal.aborted || gen !== this.loopGen) return 'stopped';
        consecutiveErrors += 1;
        if (consecutiveErrors >= 2) {
          return after ?? 'unsupported';
        }
        await sleepMs(150, signal).catch(() => undefined);
      } finally {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
    return 'stopped';
  }

  private extractServerPubMs(res: Response): number | null {
    const pubUsRaw = res.headers.get('x-needletail-published-unix-us');
    if (pubUsRaw !== null) {
      const v = Number(pubUsRaw);
      if (Number.isFinite(v) && v > 0) return v / 1000;
    }
    const availUsRaw = res.headers.get('x-needletail-cache-available-unix-us');
    if (availUsRaw !== null) {
      const v = Number(availUsRaw);
      if (Number.isFinite(v) && v > 0) return v / 1000;
    }
    return null;
  }

  private observeClockOffset(res: Response, tReqWall: number, tResWall: number): void {
    const replyUsRaw = res.headers.get('x-needletail-reply-unix-us');
    if (replyUsRaw === null) return;
    const replyUs = Number(replyUsRaw);
    if (!Number.isFinite(replyUs) || replyUs <= 0) return;
    const replyMs = replyUs / 1000;
    const offsetMs = replyMs - (tReqWall + tResWall) / 2;
    if (Math.abs(offsetMs) < 3_600_000) {
      this.clockOffsetMs = this.clockOffsetMs === 0 ? offsetMs : this.clockOffsetMs * 0.7 + offsetMs * 0.3;
      this.cfg.sink.onClockOffset?.(offsetMs);
    }
  }

  private handleEdgeControlStatus(res: Response, shouldThrow = false): void {
    const alternates = parseAlternatesHeader(res.headers);
    if (res.status === 410) {
      this.stop();
      this.cfg.sink.onFailure({ kind: 'drain', message: 'Edge draining (HTTP 410)', status: 410, alternates, recoverable: false });
      if (shouldThrow) throw new Error('Edge draining');
      return;
    }
    if (res.status === 429) {
      this.stop();
      this.cfg.sink.onFailure({ kind: 'overload', message: 'Edge overloaded (HTTP 429)', status: 429, alternates, recoverable: false });
      if (shouldThrow) throw new Error('Edge overloaded');
    }
  }

  private async fetchPlaylist(url: string, signal: AbortSignal = this.abort.signal): Promise<ParsedMediaPlaylist> {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const tReqWall = Date.now();
      const res = await this.fetchFn(url, { signal });
      this.observeClockOffset(res, tReqWall, Date.now());
      if (res.status === 410 || res.status === 429) this.handleEdgeControlStatus(res, true);
      if (res.ok) {
        if (res.redirected && res.url) {
          try {
            const cleanRedirect = new URL(res.url);
            cleanRedirect.searchParams.delete('_HLS_msn');
            cleanRedirect.searchParams.delete('_HLS_part');
            const cleanStr = cleanRedirect.toString();
            if (url === this.masterUrl) this.masterUrl = cleanStr;
            this.mediaPlaylistUrl = cleanStr;
          } catch {
            this.mediaPlaylistUrl = res.url;
          }
        }
        return parseMediaPlaylist(await res.text());
      }
      lastStatus = res.status;
      // Cold edge demand subscription takes ~20-120 ms on first request
      if ((res.status === 404 || res.status === 503) && attempt < 4) {
        await sleepMs(150, signal);
        continue;
      }
      throw new Error(`Playlist HTTP ${res.status}`);
    }
    throw new Error(`Playlist HTTP ${lastStatus}`);
  }

  private async fetchAndEmitParts(parts: HlsPart[], partTargetS: number, signal: AbortSignal = this.abort.signal): Promise<void> {
    // Pipeline up to 6 part fetches concurrently over HTTP/2 so RTT never starves high-FPS parts,
    // while emitting decoded bytes strictly in sequence order.
    const WINDOW = 6;
    const inflight = new Map<number, Promise<{ res: Response; tStart: number; tReqWall: number } | null>>();
    const launch = (idx: number) => {
      const p = parts[idx]!;
      if (p.gap) {
        inflight.set(idx, Promise.resolve(null));
        return;
      }
      const partUrl = resolvePartUrl(this.mediaPlaylistUrl, p.uri);
      const tStart = this.now();
      const tReqWall = Date.now();
      inflight.set(
        idx,
        this.fetchFn(partUrl, { signal }).then((res) => ({ res, tStart, tReqWall })),
      );
    };

    for (let k = 0; k < Math.min(WINDOW, parts.length); k++) launch(k);

    for (let i = 0; i < parts.length; i++) {
      if (this.stopped || signal.aborted) return;
      if (i + WINDOW < parts.length) launch(i + WINDOW);
      const p = parts[i]!;
      this.cursor = { msn: p.msn, part: p.part + 1 };
      if (p.gap) {
        this.cfg.sink.onLoss(1);
        continue;
      }
      const settled = await inflight.get(i);
      inflight.delete(i);
      if (!settled) continue;
      const { res, tStart, tReqWall } = settled;
      const tResWall = Date.now();
      this.observeClockOffset(res, tReqWall, tResWall);
      if (res.status === 410 || res.status === 429) {
        this.handleEdgeControlStatus(res, false);
        return;
      }
      if (!res.ok) {
        this.cfg.sink.onLoss(1);
        continue;
      }
      const serverPubMs = this.extractServerPubMs(res);
      const buf = new Uint8Array(await res.arrayBuffer());
      const dlMs = Math.max(1, this.now() - tStart);
      const behindMs = Math.round(Math.max(0, parts.length - 1 - i) * (p.durationS || partTargetS) * 1000);
      const wallCorr = tResWall + this.clockOffsetMs;
      const playlistPubMs =
        p.publishedMs !== undefined && Math.abs(wallCorr - p.publishedMs) < 60_000 ? p.publishedMs : null;
      const pubMs =
        serverPubMs !== null && Math.abs(wallCorr - serverPubMs) < 60_000
          ? serverPubMs
          : (playlistPubMs ?? tReqWall - behindMs);
      this.emitMediaBytes(buf, behindMs, pubMs);

      if (this.abr) {
        const prevBw = this.abr.currentVariant?.bandwidth ?? 0;
        const decision = this.abr.observe(buf.byteLength, dlMs);
        if (decision?.switched) {
          this.mediaPlaylistUrl = resolvePartUrl(this.masterUrl, decision.variant.uri);
          this.resyncPending = true;
          this.emitAbrState();
          this.cfg.sink.onAbrSwitch?.({
            fromBandwidth: prevBw,
            toBandwidth: decision.variant.bandwidth,
            estimatedBps: decision.estimatedBps,
            reason: decision.reason,
          });
          return;
        }
      }
    }
  }

  /** Emits a full 1s #EXTINF fMP4 segment in smooth ~120ms chunks so VideoDecoder never backs up. */
  private async emitSegmentPaced(
    bytes: Uint8Array,
    behindMs: number,
    publishedMs: number | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const looksLikeFmp4 =
      bytes.byteLength >= 8 &&
      ((bytes[4] === 0x6d && bytes[5] === 0x6f && bytes[6] === 0x6f && bytes[7] === 0x66) ||
        (bytes[4] === 0x73 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70));
    if (!looksLikeFmp4 || !this.initSegment) {
      this.emitMediaBytes(bytes, behindMs, publishedMs);
      return;
    }

    const samples = demuxFmp4Fragments(bytes, this.initSegment);
    const vTrack = this.initSegment.video;
    const aTrack = this.initSegment.audio;
    const allVideo: EncodedVideoUnit[] = [];
    const allAudio: EncodedAudioUnit[] = [];

    for (const s of samples) {
      if (vTrack && s.trackId === vTrack.trackId) {
        allVideo.push({
          codec: vTrack.codec,
          isKeyframe: s.isKeyframe,
          ptsUs: ptsToUs(s.ptsBig, vTrack.timescale),
          durationUs: Math.round((s.duration * 1_000_000) / vTrack.timescale),
          width: vTrack.width,
          height: vTrack.height,
          ...(vTrack.description ? { description: vTrack.description } : {}),
          data: s.data,
        });
      } else if (aTrack && s.trackId === aTrack.trackId) {
        const frames =
          aTrack.codec === 'pcm'
            ? Math.floor(s.data.byteLength / (aTrack.channels * (aTrack.pcmFormat === AudioSampleFormat.S16Le ? 2 : aTrack.pcmFormat === AudioSampleFormat.S32Le ? 4 : 3)))
            : Math.max(1, Math.round((s.duration * aTrack.sampleRate) / aTrack.timescale));
        allAudio.push({
          codec: aTrack.codec,
          data: s.data,
          sampleRate: aTrack.sampleRate,
          channels: aTrack.channels,
          frames,
          ...(aTrack.pcmFormat !== undefined ? { pcmFormat: aTrack.pcmFormat } : {}),
          ...(aTrack.audioConfig ? { audioConfig: aTrack.audioConfig } : {}),
          ptsSamples: ptsToSamples(s.ptsBig, aTrack.sampleRate, aTrack.timescale),
          ...(publishedMs !== undefined ? { publishedMs } : {}),
        });
      }
    }

    // Slice into ~8 chunks (~120ms each for a 1s segment) so VideoDecoder queue stays <= 3 frames!
    const chunks = Math.max(1, Math.min(8, Math.ceil(allVideo.length / 3)));
    const vPerChunk = Math.ceil(allVideo.length / chunks);
    const aPerChunk = Math.ceil(allAudio.length / chunks);
    const bytesPerChunk = Math.max(1, Math.round(bytes.byteLength / chunks));
    const sliceMs = Math.round(920 / chunks);

    for (let c = 0; c < chunks; c++) {
      if (this.stopped || signal.aborted) return;
      const vSlice = allVideo.slice(c * vPerChunk, (c + 1) * vPerChunk);
      const aSlice = allAudio.slice(c * aPerChunk, (c + 1) * aPerChunk);
      if (vSlice.length > 0) this.cfg.sink.onVideoUnits?.(vSlice, { bytes: bytesPerChunk });
      if (aSlice.length > 0) this.cfg.sink.onUnits(aSlice, { bytes: bytesPerChunk, behindMs });
      if (c + 1 < chunks) {
        await sleepMs(sliceMs, signal);
      }
    }
  }

  private emitMediaBytes(
    bytes: Uint8Array,
    behindMs: number,
    publishedMs: number | undefined,
    initSeg: ParsedInitSegment | undefined = this.initSegment,
    suppressAudio = false,
  ): void {
    const t = this.now();
    if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
    this.lastArrival = t;

    // If we have an fMP4 init segment (or moof magic), demux multi-track Video + Audio cleanly!
    const looksLikeFmp4 =
      bytes.byteLength >= 8 &&
      ((bytes[4] === 0x6d && bytes[5] === 0x6f && bytes[6] === 0x6f && bytes[7] === 0x66) ||
        (bytes[4] === 0x73 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70));

    if (looksLikeFmp4 && initSeg) {
      const samples = demuxFmp4Fragments(bytes, initSeg);
      const videoUnits: EncodedVideoUnit[] = [];
      const audioUnits: EncodedAudioUnit[] = [];

      const vTrack = initSeg.video;
      const aTrack = initSeg.audio;

      for (const s of samples) {
        if (vTrack && s.trackId === vTrack.trackId) {
          const ptsUs = ptsToUs(s.ptsBig, vTrack.timescale);
          const durationUs = Math.round((s.duration * 1_000_000) / vTrack.timescale);
          videoUnits.push({
            codec: vTrack.codec,
            isKeyframe: s.isKeyframe,
            ptsUs,
            durationUs,
            width: vTrack.width,
            height: vTrack.height,
            ...(vTrack.description ? { description: vTrack.description } : {}),
            data: s.data,
          });
        } else if (aTrack && s.trackId === aTrack.trackId) {
          const frames =
            aTrack.codec === 'pcm'
              ? Math.floor(s.data.byteLength / (aTrack.channels * (aTrack.pcmFormat === AudioSampleFormat.S16Le ? 2 : aTrack.pcmFormat === AudioSampleFormat.S32Le ? 4 : 3)))
              : Math.max(1, Math.round((s.duration * aTrack.sampleRate) / aTrack.timescale));
          const ptsSamples = ptsToSamples(s.ptsBig, aTrack.sampleRate, aTrack.timescale);
          audioUnits.push({
            codec: aTrack.codec,
            data: s.data,
            sampleRate: aTrack.sampleRate,
            channels: aTrack.channels,
            frames,
            ...(aTrack.pcmFormat !== undefined ? { pcmFormat: aTrack.pcmFormat } : {}),
            ...(aTrack.audioConfig ? { audioConfig: aTrack.audioConfig } : {}),
            ptsSamples,
            ...(publishedMs !== undefined ? { publishedMs } : {}),
          });
        }
      }

      if (videoUnits.length > 0) {
        this.cfg.sink.onVideoUnits?.(videoUnits, { bytes: bytes.byteLength });
      }
      if (audioUnits.length > 0 && !suppressAudio) {
        this.cfg.sink.onUnits(audioUnits, { bytes: bytes.byteLength, behindMs });
      }
      return;
    }

    // Fallback: SoundKit SKT2 or opaque audio part
    const units = extractAudioFrames(bytes, this.cfg.codec, this.cfg.sampleRate, this.cfg.channels, this.cfg.frameUs).map((u) => {
      const pts = this.ptsCounter;
      this.ptsCounter += u.frames;
      return {
        ...u,
        ptsSamples: pts,
        ...(publishedMs !== undefined ? { publishedMs } : {}),
      };
    });
    if (units.length > 0) {
      this.cfg.sink.onUnits(units, { bytes: bytes.byteLength, behindMs });
    }
  }
}

function sleepMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const id = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(id);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}
