// Custom Ultra-Low-Latency Needletail LL-HLS Player (zero hls.js, zero MSE buffer floor).
// Speaks RFC 8216bis blocking playlist reloads (_HLS_msn / _HLS_part), Needletail /tail batches,
// preserves NTL1 ?t= tickets across relative part URLs, and demuxes Opus / FLAC / PCM directly into AudioWorklet.

import { AudioSampleFormat } from '../aep1';
import type { CodecKind } from '../types';
import { parseAlternatesHeader, type EncodedAudioUnit, type MediaTransport, type TransportSink } from './transport';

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
  mediaSequence: number;
  partTargetS: number;
  canBlockReload: boolean;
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
  const parts: HlsPart[] = [];
  let preloadHint: HlsPreloadHint | undefined;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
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
      // Full segment URI closes the current MSN and advances to the next MSN.
      currentMsn += 1;
      currentPart = 0;
      nextGap = false;
    }
  }

  return {
    mediaSequence,
    partTargetS,
    canBlockReload,
    parts,
    ...(preloadHint ? { preloadHint } : {}),
  };
}

/** Builds an RFC 8216bis blocking reload URL while preserving any `?t=` NTL1 ticket query parameter. */
export function buildBlockingReloadUrl(baseUrl: string, msn: number, part: number): string {
  const u = new URL(baseUrl);
  u.searchParams.set('_HLS_msn', String(msn));
  u.searchParams.set('_HLS_part', String(part));
  return u.toString();
}

/** Resolves a part URI relative to the playlist URL, forwarding the playlist's `?t=` ticket if absent. */
export function resolvePartUrl(playlistUrl: string, partUri: string): string {
  const base = new URL(playlistUrl);
  const resolved = new URL(partUri, base);
  const ticket = base.searchParams.get('t');
  if (ticket && !resolved.searchParams.has('t')) {
    resolved.searchParams.set('t', ticket);
  }
  return resolved.toString();
}

/** Extracts raw audio frames from fMP4 mdat, SoundKit SKT2 framing, or raw payload bytes. */
export function extractAudioFrames(bytes: Uint8Array, codec: CodecKind, sampleRate: number, channels: 1 | 2, frameUs: number): EncodedAudioUnit[] {
  if (bytes.byteLength === 0) return [];

  // Check for SoundKit v2 framing ("SKT2" magic)
  if (bytes.byteLength >= 16 && bytes[0] === 0x53 && bytes[1] === 0x4b && bytes[2] === 0x54 && bytes[3] === 0x32) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out: EncodedAudioUnit[] = [];
    let off = 0;
    while (off + 12 <= bytes.byteLength && bytes[off] === 0x53 && bytes[off + 1] === 0x4b && bytes[off + 2] === 0x54 && bytes[off + 3] === 0x32) {
      const payloadLen = dv.getUint32(off + 8, true);
      if (off + 12 + payloadLen > bytes.byteLength) break;
      const frame = bytes.subarray(off + 12, off + 12 + payloadLen);
      out.push({
        codec,
        data: frame,
        sampleRate,
        channels,
        frames: Math.max(1, Math.round((frameUs * sampleRate) / 1_000_000)),
        pcmFormat: AudioSampleFormat.S24Le,
      });
      off += 12 + payloadLen;
    }
    if (out.length > 0) return out;
  }

  // Check for fMP4 moof/mdat pair
  const mdatPayload = findBoxPayload(bytes, 'mdat');
  const payload = mdatPayload ?? bytes;
  const frames = Math.max(1, Math.round((frameUs * sampleRate) / 1_000_000));
  return [
    {
      codec,
      data: payload,
      sampleRate,
      channels,
      frames,
      pcmFormat: AudioSampleFormat.S24Le,
    },
  ];
}

function findBoxPayload(bytes: Uint8Array, fourcc: string): Uint8Array | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  while (off + 8 <= bytes.byteLength) {
    const size = dv.getUint32(off, false);
    if (size < 8 || off + size > bytes.byteLength) return null;
    const type = String.fromCharCode(bytes[off + 4]!, bytes[off + 5]!, bytes[off + 6]!, bytes[off + 7]!);
    if (type === fourcc) return bytes.subarray(off + 8, off + size);
    off += size;
  }
  return null;
}

export interface CustomLlHlsConfig {
  url: string;
  codec: CodecKind;
  sampleRate: number;
  channels: 1 | 2;
  frameUs: number;
  sink: TransportSink;
  fetchImpl?: typeof fetch;
  /** Maximum consecutive errors before failing the lane (default 4). */
  maxRetries?: number;
  now?: () => number;
}

export class CustomLlHlsLane implements MediaTransport {
  readonly kind = 'll-hls' as const;
  readonly isUnreliableUdp = false;
  private readonly cfg: CustomLlHlsConfig;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private abort = new AbortController();
  private stopped = false;
  private cursor: { msn: number; part: number } | null = null;
  private resyncPending = false;
  private lastArrival: number | undefined;
  private ptsCounter = 0;

  constructor(cfg: CustomLlHlsConfig) {
    this.cfg = cfg;
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.now = cfg.now ?? (() => performance.now());
  }

  async start(): Promise<void> {
    const initial = await this.fetchPlaylist(this.cfg.url);
    if (this.stopped) return;
    const tail = initial.parts.slice(-2);
    if (tail.length > 0) {
      const first = tail[0]!;
      this.cursor = { msn: first.msn, part: first.part };
      await this.fetchAndEmitParts(tail, initial.parts.length);
    }
    void this.loop();
  }

  resync(): void {
    this.resyncPending = true;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.abort.abort();
  }

  private async loop(): Promise<void> {
    let retries = 0;
    const maxRetries = this.cfg.maxRetries ?? 4;

    while (!this.stopped) {
      try {
        const nextUrl =
          this.cursor && !this.resyncPending
            ? buildBlockingReloadUrl(this.cfg.url, this.cursor.msn, this.cursor.part)
            : this.cfg.url;
        const playlist = await this.fetchPlaylist(nextUrl);
        retries = 0;
        if (this.stopped) return;

        if (this.resyncPending && playlist.parts.length > 0) {
          const latest = playlist.parts[playlist.parts.length - 1]!;
          const skippedParts = this.cursor
            ? playlist.parts.filter((p) => p.msn > this.cursor!.msn || (p.msn === this.cursor!.msn && p.part >= this.cursor!.part)).length - 1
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
          await sleepMs(Math.max(10, Math.round(playlist.partTargetS * 500)), this.abort.signal);
          continue;
        }
        await this.fetchAndEmitParts(fresh, playlist.parts.length);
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
        await sleepMs(Math.min(500, 60 * retries), this.abort.signal).catch(() => undefined);
      }
    }
  }

  private async fetchPlaylist(url: string): Promise<ParsedMediaPlaylist> {
    const res = await this.fetchFn(url, { signal: this.abort.signal });
    if (res.status === 410) {
      const alternates = parseAlternatesHeader(res.headers);
      this.cfg.sink.onFailure({ kind: 'drain', message: 'Edge draining (HTTP 410)', status: 410, alternates, recoverable: false });
      throw new Error('Edge draining');
    }
    if (res.status === 429) {
      const alternates = parseAlternatesHeader(res.headers);
      this.cfg.sink.onFailure({ kind: 'overload', message: 'Edge overloaded (HTTP 429)', status: 429, alternates, recoverable: false });
      throw new Error('Edge overloaded');
    }
    if (!res.ok) throw new Error(`Playlist HTTP ${res.status}`);
    return parseMediaPlaylist(await res.text());
  }

  private async fetchAndEmitParts(parts: HlsPart[], totalPlaylistParts: number): Promise<void> {
    for (let i = 0; i < parts.length; i++) {
      if (this.stopped) return;
      const p = parts[i]!;
      this.cursor = { msn: p.msn, part: p.part + 1 };
      if (p.gap) {
        this.cfg.sink.onLoss(1);
        continue;
      }
      const partUrl = resolvePartUrl(this.cfg.url, p.uri);
      const res = await this.fetchFn(partUrl, { signal: this.abort.signal });
      if (!res.ok) {
        this.cfg.sink.onLoss(1);
        continue;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      const units = extractAudioFrames(buf, this.cfg.codec, this.cfg.sampleRate, this.cfg.channels, this.cfg.frameUs).map((u) => {
        const pts = this.ptsCounter;
        this.ptsCounter += u.frames;
        return {
          ...u,
          ptsSamples: pts,
          ...(p.publishedMs !== undefined ? { publishedMs: p.publishedMs } : {}),
        };
      });
      const t = this.now();
      if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
      this.lastArrival = t;
      const behindParts = Math.max(0, parts.length - 1 - i);
      const behindMs = Math.round(behindParts * p.durationS * 1000);
      void totalPlaylistParts;
      this.cfg.sink.onUnits(units, { bytes: buf.byteLength, behindMs });
    }
  }
}

function sleepMs(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const id = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(id);
      reject(signal.reason);
    }, { once: true });
  });
}
