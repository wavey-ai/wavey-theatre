// VEP1: Ultra-low-latency UDP Video Epoch Datagram framing for WebTransport (QUIC UDP)
// and Unreliable WebRTC DataChannel (UDP/DTLS/SCTP ordered=false, maxRetransmits=0).
//
// Wire layout (36-byte header, little-endian + payload):
//   0..4   "VEP1"
//   4      version = 1
//   5      codec: 1=H264(avc1), 2=HEVC(hvc1), 3=VP8, 4=VP9, 5=AV1
//   6      flags: bit0=keyframe, bit1=has_crc32, bit2=has_description_prefix
//   7      reserved = 0
//   8..12  frame_id u32
//   12..20 pts_us u64
//   20..28 dts_us u64
//   28..30 frag_index u16
//   30..32 frag_count u16
//   32..34 payload_len u16
//   34..36 width_div16 u8, height_div16 u8 (optional hint)
//   36..40 crc32 u32 (over bytes [0..36] + payload)
//   40..   payload bytes (when bit2 set on frag 0: u16 desc_len + desc_bytes + frame_bytes)

import { crc32 } from './aep1';

export const VEP1_MAGIC = 'VEP1';
export const VEP1_HEADER_LEN = 40;
export const VEP1_FLAG_KEYFRAME = 1;
export const VEP1_FLAG_CRC32 = 2;
export const VEP1_FLAG_HAS_DESCRIPTION = 4;

export enum VideoCodecId {
  H264 = 1,
  Hevc = 2,
  Vp8 = 3,
  Vp9 = 4,
  Av1 = 5,
}

export function videoCodecIdToWebCodecs(id: VideoCodecId): string {
  switch (id) {
    case VideoCodecId.H264:
      return 'avc1.42E01E';
    case VideoCodecId.Hevc:
      return 'hvc1.1.6.L93.B0';
    case VideoCodecId.Vp8:
      return 'vp8';
    case VideoCodecId.Vp9:
      return 'vp09.00.10.08';
    case VideoCodecId.Av1:
      return 'av01.0.04M.08';
  }
}

export interface Vep1Datagram {
  codecId: VideoCodecId;
  isKeyframe: boolean;
  hasDescription: boolean;
  frameId: number;
  ptsUs: number;
  dtsUs: number;
  fragIndex: number;
  fragCount: number;
  widthHint: number;
  heightHint: number;
  payload: Uint8Array;
}

export interface AssembledVideoFrame {
  codecId: VideoCodecId;
  codec: string;
  isKeyframe: boolean;
  frameId: number;
  ptsUs: number;
  dtsUs: number;
  widthHint: number;
  heightHint: number;
  description?: Uint8Array;
  data: Uint8Array;
}

export class Vep1Error extends Error {
  override readonly name = 'Vep1Error';
}

export function isVep1Datagram(bytes: Uint8Array): boolean {
  return bytes.byteLength >= VEP1_HEADER_LEN && bytes[0] === 0x56 && bytes[1] === 0x45 && bytes[2] === 0x50 && bytes[3] === 0x31;
}

/** Splits an encoded video frame into MTU-safe UDP datagrams (default 1150 B payload each). */
export function encodeVep1Datagrams(opts: {
  codecId: VideoCodecId;
  isKeyframe: boolean;
  frameId: number;
  ptsUs: number;
  dtsUs?: number;
  width?: number;
  height?: number;
  description?: Uint8Array;
  data: Uint8Array;
  maxPayloadBytes?: number;
}): Uint8Array[] {
  const maxPayload = Math.max(64, Math.min(60_000, opts.maxPayloadBytes ?? 1150));
  let fullPayload = opts.data;
  let hasDesc = false;

  if (opts.description && opts.description.byteLength > 0) {
    hasDesc = true;
    const combined = new Uint8Array(2 + opts.description.byteLength + opts.data.byteLength);
    new DataView(combined.buffer).setUint16(0, opts.description.byteLength, true);
    combined.set(opts.description, 2);
    combined.set(opts.data, 2 + opts.description.byteLength);
    fullPayload = combined;
  }

  const fragCount = Math.max(1, Math.ceil(fullPayload.byteLength / maxPayload));
  const out: Uint8Array[] = [];
  const dtsUs = opts.dtsUs ?? opts.ptsUs;
  const wHint = Math.min(255, Math.round((opts.width ?? 0) / 16));
  const hHint = Math.min(255, Math.round((opts.height ?? 0) / 16));

  for (let i = 0; i < fragCount; i++) {
    const start = i * maxPayload;
    const slice = fullPayload.subarray(start, Math.min(fullPayload.byteLength, start + maxPayload));
    const pkt = new Uint8Array(VEP1_HEADER_LEN + slice.byteLength);
    const dv = new DataView(pkt.buffer);
    pkt.set([0x56, 0x45, 0x50, 0x31], 0); // "VEP1"
    pkt[4] = 1;
    pkt[5] = opts.codecId;
    pkt[6] =
      (opts.isKeyframe ? VEP1_FLAG_KEYFRAME : 0) |
      VEP1_FLAG_CRC32 |
      (hasDesc ? VEP1_FLAG_HAS_DESCRIPTION : 0);
    pkt[7] = 0;
    dv.setUint32(8, opts.frameId >>> 0, true);
    dv.setBigUint64(12, BigInt(Math.max(0, Math.floor(opts.ptsUs))), true);
    dv.setBigUint64(20, BigInt(Math.max(0, Math.floor(dtsUs))), true);
    dv.setUint16(28, i, true);
    dv.setUint16(30, fragCount, true);
    dv.setUint16(32, slice.byteLength, true);
    pkt[34] = wHint;
    pkt[35] = hHint;
    pkt.set(slice, VEP1_HEADER_LEN);

    const crc = crc32(pkt.subarray(VEP1_HEADER_LEN), crc32(pkt.subarray(0, 36)));
    dv.setUint32(36, crc, true);
    out.push(pkt);
  }
  return out;
}

export function parseVep1Datagram(bytes: Uint8Array, verifyCrc = true): Vep1Datagram {
  if (!isVep1Datagram(bytes)) throw new Vep1Error('not a VEP1 datagram');
  if (bytes[4] !== 1) throw new Vep1Error(`unsupported VEP1 version ${bytes[4]}`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const codecId = (bytes[5] ?? 0) as VideoCodecId;
  if (codecId < 1 || codecId > 5) throw new Vep1Error(`unknown video codec ${codecId}`);
  const flags = bytes[6] ?? 0;
  const payloadLen = dv.getUint16(32, true);
  if (bytes.byteLength !== VEP1_HEADER_LEN + payloadLen) {
    throw new Vep1Error(`VEP1 length mismatch: got ${bytes.byteLength}, expected ${VEP1_HEADER_LEN + payloadLen}`);
  }
  if (verifyCrc && (flags & VEP1_FLAG_CRC32) !== 0) {
    const expected = dv.getUint32(36, true);
    const actual = crc32(bytes.subarray(VEP1_HEADER_LEN), crc32(bytes.subarray(0, 36)));
    if (actual !== expected) throw new Vep1Error('VEP1 CRC-32 mismatch');
  }
  const fragIndex = dv.getUint16(28, true);
  const fragCount = dv.getUint16(30, true);
  if (fragCount === 0 || fragIndex >= fragCount) throw new Vep1Error('invalid VEP1 fragment indices');

  return {
    codecId,
    isKeyframe: (flags & VEP1_FLAG_KEYFRAME) !== 0,
    hasDescription: (flags & VEP1_FLAG_HAS_DESCRIPTION) !== 0,
    frameId: dv.getUint32(8, true),
    ptsUs: Number(dv.getBigUint64(12, true)),
    dtsUs: Number(dv.getBigUint64(20, true)),
    fragIndex,
    fragCount,
    widthHint: (bytes[34] ?? 0) * 16,
    heightHint: (bytes[35] ?? 0) * 16,
    payload: bytes.subarray(VEP1_HEADER_LEN),
  };
}

/**
 * Zero-HoL-blocking UDP video frame reassembler.
 * Evicts incomplete older frames immediately when newer frames advance, so a lost UDP packet
 * never stalls the live playhead, and flags `needsKeyframe` whenever a frame drops.
 */
export class Vep1Reassembler {
  private readonly pending = new Map<number, { meta: Vep1Datagram; frags: Map<number, Uint8Array>; totalBytes: number }>();
  private highestEmittedFrame = -1;
  readonly stats = {
    datagramsIn: 0,
    framesAssembled: 0,
    droppedIncompleteFrames: 0,
    crcErrors: 0,
    needsKeyframe: false,
  };

  push(raw: Uint8Array): AssembledVideoFrame | null {
    let d: Vep1Datagram;
    try {
      d = parseVep1Datagram(raw, true);
    } catch {
      this.stats.crcErrors += 1;
      return null;
    }
    this.stats.datagramsIn += 1;
    if (d.frameId <= this.highestEmittedFrame) return null;

    let entry = this.pending.get(d.frameId);
    if (!entry) {
      entry = { meta: d, frags: new Map(), totalBytes: 0 };
      this.pending.set(d.frameId, entry);
      // Evict frames more than 4 frames behind the newest arriving frame
      for (const oldId of Array.from(this.pending.keys())) {
        if (d.frameId - oldId > 4) {
          this.pending.delete(oldId);
          this.stats.droppedIncompleteFrames += 1;
          this.stats.needsKeyframe = true;
        }
      }
    }
    if (!entry.frags.has(d.fragIndex)) {
      entry.frags.set(d.fragIndex, d.payload.slice());
      entry.totalBytes += d.payload.byteLength;
    }
    if (entry.frags.size < d.fragCount) return null;

    this.pending.delete(d.frameId);
    if (this.highestEmittedFrame >= 0 && d.frameId > this.highestEmittedFrame + 1) {
      this.stats.droppedIncompleteFrames += d.frameId - this.highestEmittedFrame - 1;
      if (!d.isKeyframe) this.stats.needsKeyframe = true;
    }
    if (d.isKeyframe) this.stats.needsKeyframe = false;
    this.highestEmittedFrame = d.frameId;
    this.stats.framesAssembled += 1;

    const full = new Uint8Array(entry.totalBytes);
    let off = 0;
    for (let i = 0; i < d.fragCount; i++) {
      const part = entry.frags.get(i)!;
      full.set(part, off);
      off += part.byteLength;
    }

    let description: Uint8Array | undefined;
    let data = full;
    if (d.hasDescription && full.byteLength >= 2) {
      const descLen = new DataView(full.buffer, full.byteOffset, full.byteLength).getUint16(0, true);
      if (2 + descLen <= full.byteLength) {
        description = full.subarray(2, 2 + descLen);
        data = full.subarray(2 + descLen);
      }
    }

    return {
      codecId: d.codecId,
      codec: videoCodecIdToWebCodecs(d.codecId),
      isKeyframe: d.isKeyframe,
      frameId: d.frameId,
      ptsUs: d.ptsUs,
      dtsUs: d.dtsUs,
      widthHint: d.widthHint,
      heightHint: d.heightHint,
      ...(description ? { description } : {}),
      data,
    };
  }

  reset(): void {
    this.pending.clear();
    this.highestEmittedFrame = -1;
    this.stats.needsKeyframe = false;
  }
}
