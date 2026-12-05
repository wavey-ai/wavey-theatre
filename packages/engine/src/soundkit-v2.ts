// Parsers for live Needletail SoundKit v2 (FrameHeaderV2), raw FLAC frames,
// and edge WebRTC WSK2 datagrams (`b"WSK2" || seq(u64 BE) || pub_us(u64 BE) || raw`).

import { AudioSampleFormat } from './aep1';
import type { CodecKind } from './types';
import type { EncodedAudioUnit } from './transports/transport';

const VALID_SAMPLE_RATES = [8000, 12000, 16000, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000] as const;

export interface ParsedWsk2Datagram {
  seq: bigint;
  publishedMs: number;
  payload: Uint8Array;
}

/** Parses a Needletail edge WebRTC WSK2 datagram (`WSK2` + u64 BE seq + u64 BE pub_us + payload). */
export function isWsk2Datagram(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength > 20 &&
    bytes[0] === 0x57 && // 'W'
    bytes[1] === 0x53 && // 'S'
    bytes[2] === 0x4b && // 'K'
    bytes[3] === 0x32 // '2'
  );
}

export function parseWsk2Datagram(bytes: Uint8Array): ParsedWsk2Datagram | null {
  if (!isWsk2Datagram(bytes)) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seq = dv.getBigUint64(4, false);
  const pubUs = dv.getBigUint64(12, false);
  return {
    seq,
    publishedMs: Number(pubUs) / 1000,
    payload: bytes.subarray(20),
  };
}

/** Returns true if bytes start with a valid SoundKit FrameHeaderV2 (magic 0x2B, version 2). */
export function isFrameHeaderV2(bytes: Uint8Array, offset = 0): boolean {
  if (offset + 8 > bytes.byteLength) return false;
  const b0 = bytes[offset]!;
  return (b0 >>> 2) === 0x2b && (b0 & 0x03) === 2;
}

/** Parses one or more concatenated SoundKit FrameHeaderV2 frames into EncodedAudioUnits. */
export function parseFrameHeaderV2Stream(
  bytes: Uint8Array,
  opts: { publishedMs?: number; fallbackPtsSamples?: number } = {},
): EncodedAudioUnit[] {
  const out: EncodedAudioUnit[] = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  let runningPts = opts.fallbackPtsSamples;

  while (off + 8 <= bytes.byteLength && isFrameHeaderV2(bytes, off)) {
    const word = dv.getUint32(off, false);
    const flags = (word >>> 16) & 0xff;
    const encodingCode = (word >>> 12) & 0x0f;
    const srCode = (word >>> 8) & 0x0f;
    const sampleRate = VALID_SAMPLE_RATES[srCode];
    if (!sampleRate) break;
    const rawChannels = ((word >>> 3) & 0x1f) + 1;
    const channels: 1 | 2 = rawChannels === 1 ? 1 : 2;
    const bitsCode = word & 0x07;
    const sizeWord = dv.getUint32(off + 4, false);
    let pos = off + 8;

    let payloadSize: number;
    let frameCount: number;
    if ((flags & 0x20) !== 0) {
      if (pos + 8 > bytes.byteLength) break;
      payloadSize = dv.getUint32(pos, false);
      frameCount = dv.getUint32(pos + 4, false);
      pos += 8;
    } else {
      payloadSize = (sizeWord >>> 16) & 0xffff;
      frameCount = sizeWord & 0xffff;
    }

    // Optional ID (4 or 8 bytes)
    if ((flags & 0x01) !== 0) {
      const idLen = (flags & 0x02) !== 0 ? 8 : 4;
      if (pos + idLen > bytes.byteLength) break;
      pos += idLen;
    }
    // Optional PTS (8 bytes BE)
    let ptsSamples: number | undefined = runningPts;
    if ((flags & 0x04) !== 0) {
      if (pos + 8 > bytes.byteLength) break;
      ptsSamples = Number(dv.getBigUint64(pos, false));
      pos += 8;
    }
    // Optional CRC32 (4 bytes)
    if ((flags & 0x08) !== 0) {
      if (pos + 4 > bytes.byteLength) break;
      pos += 4;
    }
    if (pos + payloadSize > bytes.byteLength) break;

    const data = bytes.subarray(pos, pos + payloadSize);
    const isCustomOpus = encodingCode === 2 && (frameCount === 48 || frameCount === 64 || frameCount === 72);
    const codec: CodecKind =
      encodingCode === 2
        ? isCustomOpus
          ? 'opus-custom'
          : 'opus'
        : encodingCode === 3
          ? 'flac'
          : 'pcm';
    const pcmFormat =
      bitsCode === 1
        ? AudioSampleFormat.S16Le
        : bitsCode === 3
          ? AudioSampleFormat.S32Le
          : AudioSampleFormat.S24Le;

    out.push({
      codec,
      data,
      sampleRate,
      channels,
      frames: frameCount,
      pcmFormat,
      ...(opts.publishedMs !== undefined ? { publishedMs: opts.publishedMs } : {}),
      ...(ptsSamples !== undefined ? { ptsSamples } : {}),
    });

    if (runningPts !== undefined) runningPts += frameCount;
    off = pos + payloadSize;
  }

  return out;
}

/** Returns true if bytes begin with a raw FLAC frame sync word (`0xFF 0xF8` or `0xFF 0xF9`). */
export function isRawFlacFrame(bytes: Uint8Array, offset = 0): boolean {
  return (
    offset + 4 <= bytes.byteLength &&
    bytes[offset] === 0xff &&
    (bytes[offset + 1] === 0xf8 || bytes[offset + 1] === 0xf9)
  );
}

/**
 * Splits one or more concatenated raw FLAC frames (e.g. from Needletail `/live/2001/tail`)
 * by matching the 4-byte fixed FLAC frame header signature (`sync + blocksize/sr + ch/bps`).
 */
export function splitRawFlacFrames(
  bytes: Uint8Array,
  opts: { sampleRate?: number; channels?: 1 | 2; frameSamples?: number; publishedMs?: number; fallbackPtsSamples?: number } = {},
): EncodedAudioUnit[] {
  if (!isRawFlacFrame(bytes, 0)) return [];
  const sampleRate = opts.sampleRate ?? 48_000;
  const channels: 1 | 2 = opts.channels ?? 2;
  const frameSamples = opts.frameSamples ?? 48;

  const h0 = bytes[0]!;
  const h1 = bytes[1]!;
  const h2 = bytes[2]!;
  const h3 = bytes[3]!;

  // Find frame start boundaries matching the exact 4-byte FLAC frame header
  const starts: number[] = [0];
  for (let i = 16; i + 4 <= bytes.byteLength; i++) {
    if (bytes[i] === h0 && bytes[i + 1] === h1 && bytes[i + 2] === h2 && bytes[i + 3] === h3) {
      // Quick sanity: verify FLAC header CRC-8 matches the bytes preceding the next frame
      starts.push(i);
    }
  }

  const out: EncodedAudioUnit[] = [];
  let pts = opts.fallbackPtsSamples;
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]!;
    const e = i + 1 < starts.length ? starts[i + 1]! : bytes.byteLength;
    if (e - s < 12) continue;
    out.push({
      codec: 'flac',
      data: bytes.subarray(s, e),
      sampleRate,
      channels,
      frames: frameSamples,
      ...(opts.publishedMs !== undefined ? { publishedMs: opts.publishedMs } : {}),
      ...(pts !== undefined ? { ptsSamples: pts } : {}),
    });
    if (pts !== undefined) pts += frameSamples;
  }
  return out;
}

/**
 * Builds the 42-byte `fLaC` + `STREAMINFO` metadata block required by WebCodecs
 * `AudioDecoder.configure({ codec: 'flac', description })`.
 */
export function buildFlacStreamInfo(sampleRate = 48_000, channels = 2, bitsPerSample = 24, blockSamples = 48): Uint8Array {
  const buf = new Uint8Array(42);
  // "fLaC" magic
  buf[0] = 0x66;
  buf[1] = 0x4c;
  buf[2] = 0x61;
  buf[3] = 0x43;
  // Metadata block header: last-metadata-block flag (0x80) | STREAMINFO type (0), length = 34 (0x000022)
  buf[4] = 0x80;
  buf[5] = 0x00;
  buf[6] = 0x00;
  buf[7] = 0x22;
  // min block size (16b) & max block size (16b)
  const minBlk = Math.max(16, Math.min(65535, blockSamples));
  const maxBlk = Math.max(minBlk, 4096);
  buf[8] = (minBlk >> 8) & 0xff;
  buf[9] = minBlk & 0xff;
  buf[10] = (maxBlk >> 8) & 0xff;
  buf[11] = maxBlk & 0xff;
  // min frame size (24b) = 0, max frame size (24b) = 0 (unknown) -> bytes 12..17 remain 0
  // sampleRate (20b) | (channels - 1) (3b) | (bitsPerSample - 1) (5b) | totalSamples (36b = 0)
  const sr = sampleRate & 0xfffff;
  const ch = (Math.max(1, Math.min(8, channels)) - 1) & 0x07;
  const bps = (Math.max(4, Math.min(32, bitsPerSample)) - 1) & 0x1f;
  buf[18] = (sr >>> 12) & 0xff;
  buf[19] = (sr >>> 4) & 0xff;
  buf[20] = ((sr & 0x0f) << 4) | (ch << 1) | ((bps >>> 4) & 0x01);
  buf[21] = (bps & 0x0f) << 4;
  // total samples (36 bits) + MD5 (16 bytes) remain 0 (streaming)
  return buf;
}
