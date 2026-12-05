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
import { demuxFmp4Fragments, parseInitSegment, type ParsedInitSegment } from '../fmp4';
import { isFrameHeaderV2, isRawFlacFrame, parseFrameHeaderV2Stream, splitRawFlacFrames } from '../soundkit-v2';
import type { CodecKind } from '../types';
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
  parts: HlsPart[];
  preloadHint?: HlsPreloadHint;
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
  const parts: HlsPart[] = [];
  const variants: HlsVariant[] = [];
  let pendingVariant: Omit<HlsVariant, 'uri'> | null = null;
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
      if (Number.isFinite(parsed)) currentPdtMs = parsed;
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
  /** 'parts' = RFC 8216bis LL-HLS blocking reload; 'tail' = Needletail /tail batching; 'auto' = try parts (or /tail if enabled). */
  mode?: 'auto' | 'parts' | 'tail';
  /** Number of parts per Needletail /tail batch (default 1 for minimum latency). */
  tailParts?: number;
  /** Optional ABR controller tuning for multivariant master playlists. */
  abr?: AbrConfig;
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
  private readonly masterUrl: string;
  private mediaPlaylistUrl: string;
  private abr: AbrController | undefined;
  private abort = new AbortController();
  private stopped = false;
  private cursor: { msn: number; part: number } | null = null;
  private tailSeq: number | null = null;
  private initSegment: ParsedInitSegment | undefined;
  private loadedMapUrl = '';
  private resyncPending = false;
  private lastArrival: number | undefined;
  private ptsCounter = 0;

  constructor(cfg: CustomLlHlsConfig) {
    this.cfg = cfg;
    this.masterUrl = cfg.url;
    this.mediaPlaylistUrl = cfg.url;
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = cfg.now ?? (() => performance.now());
  }

  async start(): Promise<void> {
    let playlist = await this.fetchPlaylist(this.mediaPlaylistUrl);
    if (this.stopped) return;

    // Resolve Multivariant / Master Playlist automatically using AbrController
    if (playlist.isMaster && playlist.variants.length > 0) {
      this.abr = new AbrController(playlist.variants, { now: this.now, ...this.cfg.abr });
      const chosen = this.abr.currentVariant ?? playlist.variants[0]!;
      this.mediaPlaylistUrl = resolvePartUrl(this.masterUrl, chosen.uri);
      playlist = await this.fetchPlaylist(this.mediaPlaylistUrl);
      if (this.stopped) return;
    }

    if (playlist.mapUri) {
      await this.ensureInitSegment(playlist.mapUri);
    }

    const parts = playlist.parts;
    const useTail =
      this.cfg.mode === 'tail' ||
      (this.cfg.mode !== 'parts' && playlist.partTargetS <= 0.005 && !playlist.mapUri);

    if (useTail) {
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
      void this.tailLoop(playlist.partTargetS);
    } else {
      // Start at the latest independent (keyframe) part near the live edge for instant join!
      let startIdx = Math.max(0, parts.length - 2);
      for (let i = parts.length - 1; i >= Math.max(0, parts.length - 8); i--) {
        if (parts[i]!.independent) {
          startIdx = i;
          break;
        }
      }
      const initialBatch = parts.slice(startIdx);
      if (initialBatch.length > 0) {
        this.cursor = { msn: initialBatch[0]!.msn, part: initialBatch[0]!.part };
        await this.fetchAndEmitParts(initialBatch, playlist.partTargetS);
      }
      void this.partsLoop();
    }
  }

  resync(): void {
    this.resyncPending = true;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
  }

  private async ensureInitSegment(mapUri: string): Promise<void> {
    const resolved = resolvePartUrl(this.mediaPlaylistUrl, mapUri);
    if (resolved === this.loadedMapUrl && this.initSegment) return;
    const res = await this.fetchFn(resolved, { signal: this.abort.signal });
    if (!res.ok) throw new Error(`Init MAP segment HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    this.initSegment = parseInitSegment(bytes);
    this.loadedMapUrl = resolved;
  }

  private async partsLoop(): Promise<void> {
    let retries = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;

    while (!this.stopped) {
      try {
        const nextUrl =
          this.cursor && !this.resyncPending
            ? buildBlockingReloadUrl(this.mediaPlaylistUrl, this.cursor.msn, this.cursor.part)
            : this.mediaPlaylistUrl;
        const playlist = await this.fetchPlaylist(nextUrl);
        retries = 0;
        if (this.stopped) return;

        if (playlist.mapUri) {
          await this.ensureInitSegment(playlist.mapUri);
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
            const res = await this.fetchFn(hintUrl, { signal: this.abort.signal });
            if (res.ok) {
              const bytes = new Uint8Array(await res.arrayBuffer());
              this.emitMediaBytes(bytes, 0, undefined);
              if (this.cursor) this.cursor = { msn: this.cursor.msn, part: this.cursor.part + 1 };
              continue;
            }
          }
          await sleepMs(Math.max(8, Math.round(playlist.partTargetS * 350)), this.abort.signal);
          continue;
        }
        await this.fetchAndEmitParts(fresh, playlist.partTargetS);
      } catch (err) {
        if (this.stopped || this.abort.signal.aborted) return;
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
        await sleepMs(Math.min(400, 50 * retries), this.abort.signal).catch(() => undefined);
      }
    }
  }

  private async tailLoop(partTargetS = 0.001): Promise<void> {
    let after: number | null = this.tailSeq;
    const isMicroPart = partTargetS <= 0.005;
    let partsPerBatch = this.cfg.tailParts ?? (isMicroPart ? 45 : 1);
    let retries = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;

    while (!this.stopped) {
      try {
        if (this.resyncPending) {
          this.resyncPending = false;
          after = null;
        }
        const tReq = Date.now();
        const tPerf = this.now();
        const url = buildNeedletailTailUrl(this.mediaPlaylistUrl, after, partsPerBatch);
        const res = await this.fetchFn(url, { signal: this.abort.signal });
        if (res.status === 410 || res.status === 429) {
          this.handleEdgeControlStatus(res);
          return;
        }
        if (!res.ok) throw new Error(`/tail HTTP ${res.status}`);
        retries = 0;

        const seqEndHeader = res.headers.get('x-sequence-end') ?? res.headers.get('x-sequence');
        const seqEnd = seqEndHeader !== null ? Number(seqEndHeader) : after !== null ? after + partsPerBatch : null;
        const seqStartHeader = res.headers.get('x-sequence-start');
        if (after !== null && seqStartHeader !== null) {
          const seqStart = Number(seqStartHeader);
          if (seqStart > after + 1) {
            this.cfg.sink.onLoss(seqStart - after - 1);
          }
        }
        const availUs = res.headers.get('x-needletail-cache-available-unix-us');
        const batchMs = Math.round(partsPerBatch * partTargetS * 1000);
        const publishedMs =
          availUs !== null && Number.isFinite(Number(availUs))
            ? Number(availUs) / 1000
            : tReq - batchMs;

        const bytes = new Uint8Array(await res.arrayBuffer());
        const elapsedMs = this.now() - tPerf;
        // Dynamically grow /tail micro-part batch modestly (capped at 65 ms) so serial HTTP/2
        // fetches outpace RTT without inflating server-side hold gaps into huge burst stalls.
        if (isMicroPart && this.cfg.tailParts === undefined && elapsedMs > batchMs * 1.25 && partsPerBatch < 65) {
          partsPerBatch = Math.min(65, partsPerBatch + 10);
        }
        this.emitMediaBytes(bytes, 0, publishedMs);
        if (seqEnd !== null && Number.isFinite(seqEnd)) {
          after = seqEnd;
        }
      } catch (err) {
        if (this.stopped || this.abort.signal.aborted) return;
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
        await sleepMs(Math.min(400, 50 * retries), this.abort.signal).catch(() => undefined);
      }
    }
  }

  private handleEdgeControlStatus(res: Response): void {
    const alternates = parseAlternatesHeader(res.headers);
    if (res.status === 410) {
      this.cfg.sink.onFailure({ kind: 'drain', message: 'Edge draining (HTTP 410)', status: 410, alternates, recoverable: false });
      throw new Error('Edge draining');
    }
    if (res.status === 429) {
      this.cfg.sink.onFailure({ kind: 'overload', message: 'Edge overloaded (HTTP 429)', status: 429, alternates, recoverable: false });
      throw new Error('Edge overloaded');
    }
  }

  private async fetchPlaylist(url: string): Promise<ParsedMediaPlaylist> {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await this.fetchFn(url, { signal: this.abort.signal });
      if (res.status === 410 || res.status === 429) this.handleEdgeControlStatus(res);
      if (res.ok) return parseMediaPlaylist(await res.text());
      lastStatus = res.status;
      // Cold edge demand subscription takes ~20-120 ms on first request
      if ((res.status === 404 || res.status === 503) && attempt < 4) {
        await sleepMs(150, this.abort.signal);
        continue;
      }
      throw new Error(`Playlist HTTP ${res.status}`);
    }
    throw new Error(`Playlist HTTP ${lastStatus}`);
  }

  private async fetchAndEmitParts(parts: HlsPart[], partTargetS: number): Promise<void> {
    // Pipeline up to 6 part fetches concurrently over HTTP/2 so RTT never starves high-FPS parts,
    // while emitting decoded bytes strictly in sequence order.
    const WINDOW = 6;
    const inflight = new Map<number, Promise<{ res: Response; tStart: number } | null>>();
    const launch = (idx: number) => {
      const p = parts[idx]!;
      if (p.gap) {
        inflight.set(idx, Promise.resolve(null));
        return;
      }
      const partUrl = resolvePartUrl(this.mediaPlaylistUrl, p.uri);
      const tStart = this.now();
      inflight.set(
        idx,
        this.fetchFn(partUrl, { signal: this.abort.signal }).then((res) => ({ res, tStart })),
      );
    };

    for (let k = 0; k < Math.min(WINDOW, parts.length); k++) launch(k);

    for (let i = 0; i < parts.length; i++) {
      if (this.stopped) return;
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
      const { res, tStart } = settled;
      if (res.status === 410 || res.status === 429) this.handleEdgeControlStatus(res);
      if (!res.ok) {
        this.cfg.sink.onLoss(1);
        continue;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      const dlMs = Math.max(1, this.now() - tStart);
      const behindMs = Math.round(Math.max(0, parts.length - 1 - i) * (p.durationS || partTargetS) * 1000);
      this.emitMediaBytes(buf, behindMs, p.publishedMs);

      if (this.abr) {
        const prevBw = this.abr.currentVariant?.bandwidth ?? 0;
        const decision = this.abr.observe(buf.byteLength, dlMs);
        if (decision?.switched) {
          this.mediaPlaylistUrl = resolvePartUrl(this.masterUrl, decision.variant.uri);
          this.resyncPending = true;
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

  private emitMediaBytes(bytes: Uint8Array, behindMs: number, publishedMs: number | undefined): void {
    const t = this.now();
    if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
    this.lastArrival = t;

    // If we have an fMP4 init segment (or moof magic), demux multi-track Video + Audio cleanly!
    const looksLikeFmp4 =
      bytes.byteLength >= 8 &&
      ((bytes[4] === 0x6d && bytes[5] === 0x6f && bytes[6] === 0x6f && bytes[7] === 0x66) ||
        (bytes[4] === 0x73 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70));

    if (looksLikeFmp4 && this.initSegment) {
      const samples = demuxFmp4Fragments(bytes, this.initSegment);
      const videoUnits: EncodedVideoUnit[] = [];
      const audioUnits: EncodedAudioUnit[] = [];

      const vTrack = this.initSegment.video;
      const aTrack = this.initSegment.audio;

      for (const s of samples) {
        if (vTrack && s.trackId === vTrack.trackId) {
          const ptsUs = Math.round((s.pts * 1_000_000) / vTrack.timescale);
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
          const ptsSamples = Math.round((s.pts * aTrack.sampleRate) / aTrack.timescale);
          audioUnits.push({
            codec: aTrack.codec,
            data: s.data,
            sampleRate: aTrack.sampleRate,
            channels: aTrack.channels,
            frames,
            ...(aTrack.pcmFormat !== undefined ? { pcmFormat: aTrack.pcmFormat } : {}),
            ptsSamples,
            ...(publishedMs !== undefined ? { publishedMs } : {}),
          });
        }
      }

      if (videoUnits.length > 0) {
        this.cfg.sink.onVideoUnits?.(videoUnits, { bytes: bytes.byteLength });
      }
      if (audioUnits.length > 0) {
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
