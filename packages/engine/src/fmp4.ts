// Real ISO-BMFF / fMP4 Demuxer & Muxer for Custom LL-HLS Video + Audio (zero hls.js, zero MSE).
// Supports:
//   Video: H.264 (avc1/avc3 + avcC), HEVC (hvc1/hev1 + hvcC), VP9 (vp09 + vpcC), AV1 (av01 + av1C)
//   Audio: Opus (Opus + dOps -> OpusHead), FLAC (fLaC + dfLa), Lossless PCM (ipcm/fpcm + pcmC), AAC (mp4a + esds)
//   Fragments: multi-track moof+mdat (including concatenated Needletail /tail batches), tfhd, tfdt v0/v1,
//              trun sample sizes/durations/flags (IDR keyframe detection) & composition time offsets (B-frames).

import { AudioSampleFormat } from './aep1';

export interface Box {
  type: string;
  start: number;
  body: number;
  end: number;
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'moof', 'traf', 'mvex', 'edts', 'dinf']);

function fourcc(b: Uint8Array, off: number): string {
  return String.fromCharCode(b[off] ?? 0, b[off + 1] ?? 0, b[off + 2] ?? 0, b[off + 3] ?? 0);
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export function readBoxes(bytes: Uint8Array, start = 0, end = bytes.length): Box[] {
  const dv = view(bytes);
  const boxes: Box[] = [];
  let at = start;
  while (at + 8 <= end) {
    let size = dv.getUint32(at, false);
    const type = fourcc(bytes, at + 4);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > end) break;
      const large = dv.getBigUint64(at + 8, false);
      if (large > BigInt(end - at)) break;
      size = Number(large);
      body = at + 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < body - at || at + size > end) break;
    boxes.push({ type, start: at, body, end: at + size });
    at += size;
  }
  return boxes;
}

export function findBox(bytes: Uint8Array, type: string, start = 0, end = bytes.length): Box | undefined {
  for (const box of readBoxes(bytes, start, end)) {
    if (box.type === type) return box;
    if (CONTAINERS.has(box.type)) {
      const inner = findBox(bytes, type, box.body, box.end);
      if (inner) return inner;
    }
  }
  return undefined;
}

export interface VideoTrackInit {
  kind: 'video';
  trackId: number;
  timescale: number;
  sampleEntry: string;
  /** WebCodecs codec string (e.g. "avc1.42E01E", "vp09.00.10.08", "av01.0.04M.08"). */
  codec: string;
  width: number;
  height: number;
  /** Raw codec configuration box bytes (avcC / hvcC / vpcC / av1C) for WebCodecs VideoDecoder.configure(). */
  description?: Uint8Array;
}

export interface AudioTrackInit {
  kind: 'audio';
  trackId: number;
  timescale: number;
  sampleEntry: string;
  codec: 'opus' | 'flac' | 'pcm' | 'aac';
  sampleRate: number;
  channels: 1 | 2;
  pcmFormat?: AudioSampleFormat;
  description?: Uint8Array;
  /** Raw AudioSpecificConfig extracted from `mp4a`/`esds` DecoderSpecificInfo (tag 0x05). */
  audioConfig?: Uint8Array;
  preSkip?: number;
}

export type ParsedAudioTrack = AudioTrackInit;

export type TrackInit = VideoTrackInit | AudioTrackInit;

export interface ParsedInitSegment {
  tracks: TrackInit[];
  video?: VideoTrackInit;
  audio?: AudioTrackInit;
  /** Default sample duration per track from mvex/trex, if present. */
  trexDefaults: Map<number, { duration: number; size: number; flags: number }>;
}

export class Fmp4Error extends Error {
  override readonly name = 'Fmp4Error';
}

export function parseInitSegment(bytes: Uint8Array): ParsedInitSegment {
  const dv = view(bytes);
  const moov = findBox(bytes, 'moov');
  if (!moov) throw new Fmp4Error('init segment has no moov box');

  const trexDefaults = new Map<number, { duration: number; size: number; flags: number }>();
  const mvex = findBox(bytes, 'mvex', moov.body, moov.end);
  if (mvex) {
    for (const trex of readBoxes(bytes, mvex.body, mvex.end).filter((b) => b.type === 'trex')) {
      if (trex.end - trex.body >= 24) {
        const trackId = dv.getUint32(trex.body + 4, false);
        const duration = dv.getUint32(trex.body + 12, false);
        const size = dv.getUint32(trex.body + 16, false);
        const flags = dv.getUint32(trex.body + 20, false);
        trexDefaults.set(trackId, { duration, size, flags });
      }
    }
  }

  const tracks: TrackInit[] = [];
  for (const trak of readBoxes(bytes, moov.body, moov.end).filter((b) => b.type === 'trak')) {
    const tkhd = findBox(bytes, 'tkhd', trak.body, trak.end);
    let trackId = tracks.length + 1;
    if (tkhd) {
      const v = bytes[tkhd.body] ?? 0;
      trackId = dv.getUint32(tkhd.body + (v === 1 ? 20 : 12), false);
    }
    const mdhd = findBox(bytes, 'mdhd', trak.body, trak.end);
    let timescale = 90_000;
    if (mdhd) {
      const v = bytes[mdhd.body] ?? 0;
      timescale = dv.getUint32(mdhd.body + (v === 1 ? 20 : 12), false) || timescale;
    }
    const hdlr = findBox(bytes, 'hdlr', trak.body, trak.end);
    const handler = hdlr && hdlr.end - hdlr.body >= 12 ? fourcc(bytes, hdlr.body + 8) : '';
    const stsd = findBox(bytes, 'stsd', trak.body, trak.end);
    if (!stsd) continue;
    const [entry] = readBoxes(bytes, stsd.body + 8, stsd.end);
    if (!entry) continue;

    if (handler === 'vide' || isVideoSampleEntry(entry.type)) {
      const vid = parseVideoSampleEntry(bytes, entry, trackId, timescale);
      if (vid) tracks.push(vid);
    } else if (handler === 'soun' || isAudioSampleEntry(entry.type)) {
      const aud = parseAudioSampleEntry(bytes, entry, trackId, timescale);
      if (aud) tracks.push(aud);
    }
  }

  const video = tracks.find((t): t is VideoTrackInit => t.kind === 'video');
  const audio = tracks.find((t): t is AudioTrackInit => t.kind === 'audio');
  return {
    tracks,
    ...(video ? { video } : {}),
    ...(audio ? { audio } : {}),
    trexDefaults,
  };
}

function isVideoSampleEntry(t: string): boolean {
  return t === 'avc1' || t === 'avc3' || t === 'hvc1' || t === 'hev1' || t === 'vp09' || t === 'vp08' || t === 'av01';
}

function isAudioSampleEntry(t: string): boolean {
  return t === 'Opus' || t === 'fLaC' || t === 'ipcm' || t === 'fpcm' || t === 'mp4a';
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0').toUpperCase();
}

function parseVideoSampleEntry(bytes: Uint8Array, entry: Box, trackId: number, timescale: number): VideoTrackInit | null {
  // VisualSampleEntry: 6 reserved, 2 data_ref_idx, 16 pre_defined/reserved, 2 width, 2 height,
  // 4 horizres, 4 vertres, 4 reserved, 2 frame_count, 32 compressorname, 2 depth, 2 pre_defined = 78 bytes
  if (entry.end - entry.body < 78) return null;
  const dv = view(bytes);
  const width = dv.getUint16(entry.body + 24, false);
  const height = dv.getUint16(entry.body + 26, false);
  const children = readBoxes(bytes, entry.body + 78, entry.end);
  const child = (t: string) => children.find((b) => b.type === t);

  if (entry.type === 'avc1' || entry.type === 'avc3') {
    const avcC = child('avcC');
    const description = avcC ? bytes.slice(avcC.body, avcC.end) : undefined;
    let codec = 'avc1.42E01E';
    if (description && description.length >= 4) {
      codec = `${entry.type}.${hex2(description[1]!)}${hex2(description[2]!)}${hex2(description[3]!)}`;
    }
    return { kind: 'video', trackId, timescale, sampleEntry: entry.type, codec, width, height, ...(description ? { description } : {}) };
  }
  if (entry.type === 'hvc1' || entry.type === 'hev1') {
    const hvcC = child('hvcC');
    const description = hvcC ? bytes.slice(hvcC.body, hvcC.end) : undefined;
    return { kind: 'video', trackId, timescale, sampleEntry: entry.type, codec: `${entry.type}.1.6.L93.B0`, width, height, ...(description ? { description } : {}) };
  }
  if (entry.type === 'vp09') {
    const vpcC = child('vpcC');
    const description = vpcC ? bytes.slice(vpcC.body + 4, vpcC.end) : undefined;
    let codec = 'vp09.00.10.08';
    if (description && description.length >= 3) {
      const profile = String(description[0]!).padStart(2, '0');
      const level = String(description[1]!).padStart(2, '0');
      const bitDepth = String((description[2]! >>> 4) & 0x0f).padStart(2, '0');
      codec = `vp09.${profile}.${level}.${bitDepth}`;
    }
    return { kind: 'video', trackId, timescale, sampleEntry: entry.type, codec, width, height, ...(description ? { description } : {}) };
  }
  if (entry.type === 'vp08') {
    return { kind: 'video', trackId, timescale, sampleEntry: entry.type, codec: 'vp8', width, height };
  }
  if (entry.type === 'av01') {
    const av1C = child('av1C');
    const description = av1C ? bytes.slice(av1C.body, av1C.end) : undefined;
    let codec = 'av01.0.04M.08';
    if (description && description.length >= 4) {
      const profile = (description[1]! >>> 5) & 0x07;
      const level = String(description[1]! & 0x1f).padStart(2, '0');
      const tier = (description[2]! & 0x80) ? 'H' : 'M';
      const highBit = (description[2]! & 0x40) ? 10 : 8;
      codec = `av01.${profile}.${level}${tier}.${String(highBit).padStart(2, '0')}`;
    }
    return { kind: 'video', trackId, timescale, sampleEntry: entry.type, codec, width, height, ...(description ? { description } : {}) };
  }
  return null;
}

function parseAudioSampleEntry(bytes: Uint8Array, entry: Box, trackId: number, timescale: number): AudioTrackInit | null {
  if (entry.end - entry.body < 28) return null;
  const dv = view(bytes);
  const channels = dv.getUint16(entry.body + 16, false) === 1 ? 1 : 2;
  const sampleSize = dv.getUint16(entry.body + 18, false);
  const sampleRate = (dv.getUint32(entry.body + 24, false) >>> 16) || 48_000;
  const children = readBoxes(bytes, entry.body + 28, entry.end);
  const child = (t: string) => children.find((b) => b.type === t);

  if (entry.type === 'Opus') {
    const dOps = child('dOps');
    if (dOps && dOps.end - dOps.body >= 11) {
      const { description, preSkip } = opusHeadFromDops(bytes.subarray(dOps.body, dOps.end));
      return { kind: 'audio', trackId, timescale: timescale || 48_000, sampleEntry: entry.type, codec: 'opus', sampleRate: 48_000, channels, description, preSkip };
    }
    return { kind: 'audio', trackId, timescale: timescale || 48_000, sampleEntry: entry.type, codec: 'opus', sampleRate: 48_000, channels };
  }
  if (entry.type === 'fLaC') {
    const dfLa = child('dfLa');
    const description = dfLa ? concatBytes([new TextEncoder().encode('fLaC'), bytes.subarray(dfLa.body + 4, dfLa.end)]) : undefined;
    return { kind: 'audio', trackId, timescale: timescale || sampleRate, sampleEntry: entry.type, codec: 'flac', sampleRate, channels, ...(description ? { description } : {}) };
  }
  if (entry.type === 'ipcm' || entry.type === 'fpcm') {
    const pcmC = child('pcmC');
    const bits = pcmC ? (bytes[pcmC.body + 5] ?? sampleSize) : sampleSize;
    const pcmFormat =
      entry.type === 'fpcm'
        ? AudioSampleFormat.F32Le
        : bits === 16
          ? AudioSampleFormat.S16Le
          : bits === 32
            ? AudioSampleFormat.S32Le
            : AudioSampleFormat.S24Le;
    return { kind: 'audio', trackId, timescale: timescale || sampleRate, sampleEntry: entry.type, codec: 'pcm', sampleRate, channels, pcmFormat };
  }
  if (entry.type === 'mp4a') {
    const esds = child('esds');
    const audioConfig = esds ? parseEsdsAudioConfig(bytes.subarray(esds.body, esds.end)) : undefined;
    let resolvedRate = sampleRate;
    let resolvedChannels: 1 | 2 = channels;
    if (audioConfig && audioConfig.byteLength >= 2) {
      const freqIdx = ((audioConfig[0]! & 0x07) << 1) | ((audioConfig[1]! >>> 7) & 0x01);
      const ascRate = AAC_FREQ_TABLE[freqIdx];
      if (ascRate && ascRate > 0 && (audioConfig.byteLength === 2 || resolvedRate === 0)) {
        resolvedRate = ascRate;
      }
      const chCfg = (audioConfig[1]! >>> 3) & 0x0f;
      if (chCfg === 1) resolvedChannels = 1;
      else if (chCfg >= 2) resolvedChannels = 2;
    }
    return {
      kind: 'audio',
      trackId,
      timescale: timescale || resolvedRate,
      sampleEntry: entry.type,
      codec: 'aac',
      sampleRate: resolvedRate,
      channels: resolvedChannels,
      ...(audioConfig ? { audioConfig, description: audioConfig } : {}),
    };
  }
  return null;
}

const AAC_FREQ_TABLE = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function readEsdsDescrLength(buf: Uint8Array, pos: number, limit: number): { len: number; next: number } {
  let len = 0;
  let read = 0;
  while (pos + read < limit && read < 4) {
    const b = buf[pos + read]!;
    len = (len << 7) | (b & 0x7f);
    read += 1;
    if ((b & 0x80) === 0) break;
  }
  return { len, next: pos + read };
}

/** Extracts ISO 14496-3 AudioSpecificConfig (DecoderSpecificInfo, tag 0x05) from an `esds` full-box body. */
export function parseEsdsAudioConfig(esdsBody: Uint8Array): Uint8Array | undefined {
  const limit = esdsBody.byteLength;
  if (limit < 6) return undefined;
  let p = 4; // skip FullBox version (1) + flags (3)

  const scan = (start: number, end: number): Uint8Array | undefined => {
    let at = start;
    while (at + 2 <= end) {
      const tag = esdsBody[at]!;
      const { len, next } = readEsdsDescrLength(esdsBody, at + 1, end);
      const bodyEnd = Math.min(end, next + len);
      if (tag === 0x05) {
        return bodyEnd > next ? esdsBody.slice(next, bodyEnd) : undefined;
      }
      if (tag === 0x03) {
        // ES_Descriptor: ES_ID (2) + flags (1) + optional fields
        let cur = next + 3;
        if (cur <= bodyEnd) {
          const flags = esdsBody[next + 2]!;
          if (flags & 0x80) cur += 2; // streamDependenceFlag
          if (flags & 0x40 && cur < bodyEnd) cur += 1 + esdsBody[cur]!; // URL_Flag
          if (flags & 0x20) cur += 2; // OCRstreamFlag
          const found = scan(cur, bodyEnd);
          if (found) return found;
        }
      } else if (tag === 0x04) {
        // DecoderConfigDescriptor: 13-byte fixed header before nested DecoderSpecificInfo
        const cur = next + 13;
        if (cur < bodyEnd) {
          const found = scan(cur, bodyEnd);
          if (found) return found;
        }
      }
      if (bodyEnd <= at) break;
      at = bodyEnd;
    }
    return undefined;
  };

  return scan(p, limit);
}

export function opusHeadFromDops(dops: Uint8Array): { description: Uint8Array; preSkip: number } {
  const dv = view(dops);
  const channels = dops[1] ?? 2;
  const preSkip = dv.getUint16(2, false);
  const inputRate = dv.getUint32(4, false);
  const gain = dv.getInt16(8, false);
  const family = dops[10] ?? 0;
  const mapping = family === 0 ? new Uint8Array(0) : dops.subarray(11);
  const head = new Uint8Array(19 + mapping.length);
  const hv = view(head);
  head.set(new TextEncoder().encode('OpusHead'), 0);
  head[8] = 1;
  head[9] = channels;
  hv.setUint16(10, preSkip, true);
  hv.setUint32(12, inputRate, true);
  hv.setInt16(16, gain, true);
  head[18] = family;
  head.set(mapping, 19);
  return { description: head, preSkip };
}

export interface DemuxedSample {
  trackId: number;
  /** Decode timestamp in track timescale. */
  dts: number;
  /** Presentation timestamp in track timescale (dts + compositionTimeOffset). */
  pts: number;
  /** Exact 64-bit decode timestamp in track timescale (avoids 53-bit overflow on Unix-epoch tfdt v1). */
  dtsBig: bigint;
  /** Exact 64-bit presentation timestamp in track timescale (dtsBig + BigInt(cto)). */
  ptsBig: bigint;
  duration: number;
  isKeyframe: boolean;
  data: Uint8Array;
}

/** Converts a 64-bit BigInt PTS in `timescale` units to integer microseconds without 53-bit float64 overflow. */
export function ptsToUs(ptsBig: bigint, timescale: number): number {
  const ts = BigInt(Math.max(1, timescale));
  if (ptsBig < 0n) return -Number(((-ptsBig) * 1_000_000n + ts / 2n) / ts);
  return Number((ptsBig * 1_000_000n + ts / 2n) / ts);
}

/** Converts a 64-bit BigInt PTS in `timescale` units to integer audio samples at `sampleRate` without overflow. */
export function ptsToSamples(ptsBig: bigint, sampleRate: number, timescale: number): number {
  const ts = BigInt(Math.max(1, timescale));
  const sr = BigInt(Math.max(1, sampleRate));
  if (ptsBig < 0n) return -Number(((-ptsBig) * sr + ts / 2n) / ts);
  return Number((ptsBig * sr + ts / 2n) / ts);
}

const FOURCC_MOOF = 0x6d6f6f66; // 'moof'
const FOURCC_TRAF = 0x74726166; // 'traf'
const FOURCC_TFHD = 0x74666864; // 'tfhd'
const FOURCC_TFDT = 0x74666474; // 'tfdt'
const FOURCC_TRUN = 0x7472756e; // 'trun'

/** Demuxes every track sample across one or more `moof`+`mdat` fragments (including Needletail `/tail` batches). */
export function demuxFmp4Fragments(bytes: Uint8Array, init?: ParsedInitSegment): DemuxedSample[] {
  const dv = view(bytes);
  const samples: DemuxedSample[] = [];
  const totalLen = bytes.byteLength;

  let topAt = 0;
  while (topAt + 8 <= totalLen) {
    let topSize = dv.getUint32(topAt, false);
    const topType = dv.getUint32(topAt + 4, false);
    let topBody = topAt + 8;
    if (topSize === 1) {
      if (topAt + 16 > totalLen) break;
      const large = dv.getBigUint64(topAt + 8, false);
      if (large > BigInt(totalLen - topAt)) break;
      topSize = Number(large);
      topBody = topAt + 16;
    } else if (topSize === 0) {
      topSize = totalLen - topAt;
    }
    if (topSize < topBody - topAt || topAt + topSize > totalLen) break;
    const moofEnd = topAt + topSize;

    if (topType === FOURCC_MOOF) {
      let trafAt = topBody;
      while (trafAt + 8 <= moofEnd) {
        let trafSize = dv.getUint32(trafAt, false);
        const trafType = dv.getUint32(trafAt + 4, false);
        let trafBody = trafAt + 8;
        if (trafSize === 1) {
          if (trafAt + 16 > moofEnd) break;
          const large = dv.getBigUint64(trafAt + 8, false);
          if (large > BigInt(moofEnd - trafAt)) break;
          trafSize = Number(large);
          trafBody = trafAt + 16;
        } else if (trafSize === 0) {
          trafSize = moofEnd - trafAt;
        }
        if (trafSize < trafBody - trafAt || trafAt + trafSize > moofEnd) break;
        const trafEnd = trafAt + trafSize;

        if (trafType === FOURCC_TRAF) {
          let tfhdBody = -1;
          let tfdtBody = -1;
          let childAt = trafBody;
          while (childAt + 8 <= trafEnd) {
            let childSize = dv.getUint32(childAt, false);
            const childType = dv.getUint32(childAt + 4, false);
            let childBody = childAt + 8;
            if (childSize === 1) {
              if (childAt + 16 > trafEnd) break;
              const large = dv.getBigUint64(childAt + 8, false);
              if (large > BigInt(trafEnd - childAt)) break;
              childSize = Number(large);
              childBody = childAt + 16;
            } else if (childSize === 0) {
              childSize = trafEnd - childAt;
            }
            if (childSize < childBody - childAt || childAt + childSize > trafEnd) break;
            if (childType === FOURCC_TFHD && tfhdBody < 0) tfhdBody = childBody;
            else if (childType === FOURCC_TFDT && tfdtBody < 0) tfdtBody = childBody;
            childAt += childSize;
          }
          if (tfhdBody < 0) throw new Fmp4Error('traf missing tfhd');

          const tfhdFlags = dv.getUint32(tfhdBody, false) & 0xffffff;
          const trackId = dv.getUint32(tfhdBody + 4, false);
          const trex = init?.trexDefaults.get(trackId);
          let at = tfhdBody + 8;
          let base = topAt;
          if (tfhdFlags & 0x000001) {
            base = Number(dv.getBigUint64(at, false));
            at += 8;
          }
          if (tfhdFlags & 0x000002) at += 4; // sample_description_index
          let defaultDuration = trex?.duration ?? 0;
          if (tfhdFlags & 0x000008) {
            defaultDuration = dv.getUint32(at, false);
            at += 4;
          }
          let defaultSize = trex?.size ?? 0;
          if (tfhdFlags & 0x000010) {
            defaultSize = dv.getUint32(at, false);
            at += 4;
          }
          let defaultFlags = trex?.flags ?? 0;
          if (tfhdFlags & 0x000020) {
            defaultFlags = dv.getUint32(at, false);
          }

          let dtsBig = 0n;
          if (tfdtBody >= 0) {
            const version = bytes[tfdtBody] ?? 0;
            dtsBig = version === 1 ? dv.getBigUint64(tfdtBody + 4, false) : BigInt(dv.getUint32(tfdtBody + 4, false));
          }

          let trunAt = trafBody;
          while (trunAt + 8 <= trafEnd) {
            let trunSize = dv.getUint32(trunAt, false);
            const trunType = dv.getUint32(trunAt + 4, false);
            let trunBody = trunAt + 8;
            if (trunSize === 1) {
              if (trunAt + 16 > trafEnd) break;
              const large = dv.getBigUint64(trunAt + 8, false);
              if (large > BigInt(trafEnd - trunAt)) break;
              trunSize = Number(large);
              trunBody = trunAt + 16;
            } else if (trunSize === 0) {
              trunSize = trafEnd - trunAt;
            }
            if (trunSize < trunBody - trunAt || trunAt + trunSize > trafEnd) break;

            if (trunType === FOURCC_TRUN) {
              const trunVersion = bytes[trunBody] ?? 0;
              const trunFlags = dv.getUint32(trunBody, false) & 0xffffff;
              const count = dv.getUint32(trunBody + 4, false);
              let p = trunBody + 8;
              let offset = base;
              if (trunFlags & 0x000001) {
                offset = base + dv.getInt32(p, false);
                p += 4;
              }
              let firstSampleFlags: number | undefined;
              if (trunFlags & 0x000004) {
                firstSampleFlags = dv.getUint32(p, false);
                p += 4;
              }

              for (let i = 0; i < count; i++) {
                let duration = defaultDuration;
                let size = defaultSize;
                let sampleFlags = i === 0 && firstSampleFlags !== undefined ? firstSampleFlags : defaultFlags;
                let cto = 0;

                if (trunFlags & 0x000100) {
                  duration = dv.getUint32(p, false);
                  p += 4;
                }
                if (trunFlags & 0x000200) {
                  size = dv.getUint32(p, false);
                  p += 4;
                }
                if (trunFlags & 0x000400) {
                  sampleFlags = dv.getUint32(p, false);
                  p += 4;
                }
                if (trunFlags & 0x000800) {
                  cto = trunVersion === 1 ? dv.getInt32(p, false) : dv.getUint32(p, false);
                  p += 4;
                }
                if (offset < 0 || offset + size > totalLen) {
                  throw new Fmp4Error(`sample ${i} range [${offset}, ${offset + size}) exceeds buffer (${totalLen})`);
                }
                // ISO 14496-12 §8.8.3.1: bit 16 (0x00010000) is sample_is_non_sync_sample.
                // Sync sample (keyframe) when sample_is_non_sync_sample === 0 (or sample_depends_on === 2).
                const isNonSync = (sampleFlags & 0x00010000) !== 0;
                const dependsOn = (sampleFlags >>> 24) & 0x03;
                const isKeyframe = dependsOn === 2 || !isNonSync;

                const ptsBig = dtsBig + BigInt(cto);
                samples.push({
                  trackId,
                  dts: Number(dtsBig),
                  pts: Number(ptsBig),
                  dtsBig,
                  ptsBig,
                  duration,
                  isKeyframe,
                  // Copy sample payload so back-cache entries never pin entire multi-part HTTP response ArrayBuffers.
                  data: bytes.slice(offset, offset + size),
                });
                offset += size;
                dtsBig += BigInt(duration);
              }
            }
            trunAt += trunSize;
          }
        }
        trafAt += trafSize;
      }
    }
    topAt += topSize;
  }
  return samples;
}

// ---- Spec-compliant ISO-BMFF fMP4 Muxer (for real LL-HLS serving, tests & live packagers) ----

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let len = 8;
  for (const p of payloads) len += p.byteLength;
  const out = new Uint8Array(len);
  const dv = view(out);
  dv.setUint32(0, len, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let off = 8;
  for (const p of payloads) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...payloads: Uint8Array[]): Uint8Array {
  const hdr = new Uint8Array(4);
  view(hdr).setUint32(0, ((version & 0xff) << 24) | (flags & 0xffffff), false);
  return box(type, hdr, ...payloads);
}

function u32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  view(b).setUint32(0, v >>> 0, false);
  return b;
}

function u64(v: number | bigint): Uint8Array {
  const b = new Uint8Array(8);
  const big = typeof v === 'bigint' ? (v < 0n ? 0n : v) : BigInt(Math.max(0, Math.floor(v)));
  view(b).setBigUint64(0, big, false);
  return b;
}

export interface VideoInitMuxSpec {
  trackId?: number;
  timescale?: number;
  sampleEntry: 'avc1' | 'vp09' | 'vp08' | 'av01';
  width: number;
  height: number;
  configBox?: { type: 'avcC' | 'vpcC' | 'av1C'; data: Uint8Array };
}

export interface AudioInitMuxSpec {
  trackId?: number;
  timescale?: number;
  sampleRate?: number;
  channels?: 1 | 2;
  bits?: 16 | 24;
  /** Optional AAC `mp4a` + `esds` AudioSpecificConfig bytes (if provided, writes `mp4a` instead of `ipcm`). */
  aacConfig?: Uint8Array;
}

/** Builds a valid ISO-BMFF fMP4 init segment (`ftyp` + `moov`) with video and/or lossless PCM audio tracks. */
export function buildInitSegment(spec: { video?: VideoInitMuxSpec; audio?: AudioInitMuxSpec }): Uint8Array {
  const ftyp = box('ftyp', new TextEncoder().encode('isom'), u32(512), new TextEncoder().encode('isomiso6mp41'));
  const mvhdBody = new Uint8Array(96);
  const mvhdDv = view(mvhdBody);
  mvhdDv.setUint32(8, 1000, false); // timescale
  mvhdDv.setUint32(16, 0x00010000, false); // rate 1.0
  mvhdDv.setUint16(20, 0x0100, false); // volume 1.0
  mvhdDv.setUint32(32, 0x00010000, false); // identity matrix
  mvhdDv.setUint32(48, 0x00010000, false);
  mvhdDv.setUint32(64, 0x40000000, false);
  mvhdDv.setUint32(92, 3, false); // next_track_id
  const mvhd = fullBox('mvhd', 0, 0, mvhdBody);

  const traks: Uint8Array[] = [];
  const trexs: Uint8Array[] = [];

  if (spec.video) {
    const tid = spec.video.trackId ?? 1;
    const ts = spec.video.timescale ?? 90_000;
    const tkhdBody = new Uint8Array(80);
    const tkDv = view(tkhdBody);
    tkDv.setUint32(8, tid, false);
    tkDv.setUint32(36, 0x00010000, false);
    tkDv.setUint32(52, 0x00010000, false);
    tkDv.setUint32(68, 0x40000000, false);
    tkDv.setUint32(72, (spec.video.width << 16) >>> 0, false);
    tkDv.setUint32(76, (spec.video.height << 16) >>> 0, false);
    const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

    const mdhdBody = new Uint8Array(20);
    view(mdhdBody).setUint32(8, ts, false);
    const mdhd = fullBox('mdhd', 0, 0, mdhdBody);

    const hdlr = fullBox('hdlr', 0, 0, new Uint8Array(4), new TextEncoder().encode('vide'), new Uint8Array(12), new TextEncoder().encode('WaveyVideo\0'));
    const entryBody = new Uint8Array(78);
    const eDv = view(entryBody);
    eDv.setUint16(6, 1, false); // data_ref_idx
    eDv.setUint16(24, spec.video.width, false);
    eDv.setUint16(26, spec.video.height, false);
    eDv.setUint32(28, 0x00480000, false);
    eDv.setUint32(32, 0x00480000, false);
    eDv.setUint16(40, 1, false);
    eDv.setUint16(74, 24, false);
    eDv.setInt16(76, -1, false);
    const cfg = spec.video.configBox ? [box(spec.video.configBox.type, spec.video.configBox.data)] : [];
    const sampleEntry = box(spec.video.sampleEntry, entryBody, ...cfg);
    const stsd = fullBox('stsd', 0, 0, u32(1), sampleEntry);
    const stbl = box('stbl', stsd, fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0)));
    const minf = box('minf', fullBox('vmhd', 0, 1, new Uint8Array(8)), box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))), stbl);
    traks.push(box('trak', tkhd, box('mdia', mdhd, hdlr, minf)));
    trexs.push(fullBox('trex', 0, 0, u32(tid), u32(1), u32(0), u32(0), u32(0)));
  }

  if (spec.audio) {
    const tid = spec.audio.trackId ?? 2;
    const rate = spec.audio.sampleRate ?? 48_000;
    const ts = spec.audio.timescale ?? rate;
    const ch = spec.audio.channels ?? 2;
    const bits = spec.audio.bits ?? 24;
    const tkhdBody = new Uint8Array(80);
    view(tkhdBody).setUint32(8, tid, false);
    const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

    const mdhdBody = new Uint8Array(20);
    view(mdhdBody).setUint32(8, ts, false);
    const mdhd = fullBox('mdhd', 0, 0, mdhdBody);
    const hdlr = fullBox('hdlr', 0, 0, new Uint8Array(4), new TextEncoder().encode('soun'), new Uint8Array(12), new TextEncoder().encode('WaveyAudio\0'));

    const entryBody = new Uint8Array(28);
    const eDv = view(entryBody);
    eDv.setUint16(6, 1, false);
    eDv.setUint16(16, ch, false);
    eDv.setUint16(18, bits, false);
    eDv.setUint32(24, (rate << 16) >>> 0, false);
    let sampleEntry: Uint8Array;
    if (spec.audio.aacConfig) {
      const asc = spec.audio.aacConfig;
      const dsi = new Uint8Array(2 + asc.byteLength);
      dsi[0] = 0x05;
      dsi[1] = asc.byteLength;
      dsi.set(asc, 2);
      const dcd = new Uint8Array(2 + 13 + dsi.byteLength);
      dcd[0] = 0x04;
      dcd[1] = 13 + dsi.byteLength;
      dcd[2] = 0x40; // MPEG-4 Audio
      dcd[3] = 0x15; // Audio stream
      dcd.set(dsi, 15);
      const esd = new Uint8Array(2 + 3 + dcd.byteLength);
      esd[0] = 0x03;
      esd[1] = 3 + dcd.byteLength;
      esd[3] = 1; // ES_ID = 1
      esd.set(dcd, 5);
      const esds = fullBox('esds', 0, 0, esd);
      sampleEntry = box('mp4a', entryBody, esds);
    } else {
      const pcmC = fullBox('pcmC', 0, 0, new Uint8Array([1, bits])); // little-endian + bit depth
      sampleEntry = box('ipcm', entryBody, pcmC);
    }
    const stsd = fullBox('stsd', 0, 0, u32(1), sampleEntry);
    const stbl = box('stbl', stsd, fullBox('stts', 0, 0, u32(0)), fullBox('stsc', 0, 0, u32(0)), fullBox('stsz', 0, 0, u32(0), u32(0)), fullBox('stco', 0, 0, u32(0)));
    const minf = box('minf', fullBox('smhd', 0, 0, new Uint8Array(4)), box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))), stbl);
    traks.push(box('trak', tkhd, box('mdia', mdhd, hdlr, minf)));
    trexs.push(fullBox('trex', 0, 0, u32(tid), u32(1), u32(0), u32(0), u32(0)));
  }

  const mvex = box('mvex', ...trexs);
  const moov = box('moov', mvhd, ...traks, mvex);
  return concatBytes([ftyp, moov]);
}

export interface FragmentSampleSpec {
  duration: number;
  isKeyframe: boolean;
  cto?: number;
  data: Uint8Array;
}

/** Builds a valid ISO-BMFF fMP4 media fragment (`moof` + `mdat`) for one track. */
export function buildMediaFragment(opts: {
  sequenceNumber: number;
  trackId: number;
  baseDecodeTime: number | bigint;
  samples: readonly FragmentSampleSpec[];
}): Uint8Array {
  const mfhd = fullBox('mfhd', 0, 0, u32(opts.sequenceNumber));
  // tfhd: default-base-is-moof (0x020000)
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(opts.trackId));
  const tfdt = fullBox('tfdt', 1, 0, u64(opts.baseDecodeTime));

  // trun flags: data-offset(0x1) | duration(0x100) | size(0x200) | flags(0x400) | cto(0x800)
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | 0x000400 | 0x000800;
  const entryCount = opts.samples.length;
  const trunPayload = new Uint8Array(8 + entryCount * 16);
  const tDv = view(trunPayload);
  tDv.setUint32(0, entryCount, false);
  // data_offset at byte 4 filled once moof size is known
  let p = 8;
  for (const s of opts.samples) {
    tDv.setUint32(p, s.duration >>> 0, false);
    tDv.setUint32(p + 4, s.data.byteLength >>> 0, false);
    // sample_flags: keyframe -> depends_on=2 (0x02000000), delta -> non_sync=1 (0x01010000)
    tDv.setUint32(p + 8, s.isKeyframe ? 0x02000000 : 0x01010000, false);
    tDv.setInt32(p + 12, s.cto ?? 0, false);
    p += 16;
  }

  // Compute exact moof size so data_offset points to mdat payload (moof.size + 8)
  const trunDummy = fullBox('trun', 1, trunFlags, trunPayload);
  const trafDummy = box('traf', tfhd, tfdt, trunDummy);
  const moofDummy = box('moof', mfhd, trafDummy);
  tDv.setInt32(4, moofDummy.byteLength + 8, false);

  const trun = fullBox('trun', 1, trunFlags, trunPayload);
  const traf = box('traf', tfhd, tfdt, trun);
  const moof = box('moof', mfhd, traf);
  const mdat = box('mdat', ...opts.samples.map((s) => s.data));
  return concatBytes([moof, mdat]);
}
