// Needletail AEP1 / RQD2 / MAE1 audio-epoch datagram parser, encoder, CRC-32, and reassembler.
// Shared identically across WebTransport (QUIC UDP) and WebRTC Unreliable DataChannel (UDP).

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, seed = 0): number {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function fourcc(b: Uint8Array, off: number): string {
  return String.fromCharCode(b[off] ?? 0, b[off + 1] ?? 0, b[off + 2] ?? 0, b[off + 3] ?? 0);
}

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

export const AEP1_MAGIC = 'AEP1';
export const RQD2_MAGIC = 'RQD2';
export const RQD2_HEADER_LEN = 32;
export const MAE1_MAGIC = 'MAE1';
export const MAE1_HEADER_LEN = 72;
export const FLAG_PACKET_CRC32 = 1;
export const FLAG_AUDIO_SESSION_ID = 2;

export enum AudioPayloadKind {
  Pcm = 1,
  Opus = 2,
  Flac = 3,
  SoundKitV2 = 4,
}

export enum AudioSampleFormat {
  Unspecified = 0,
  S16Le = 1,
  S24Le = 2,
  S32Le = 3,
  F32Le = 4,
}

export interface Rqd2Header {
  flags: number;
  blockId: number;
  transferLength: number;
  packetSequence: number;
  sourceSymbols: number;
  symbolSize: number;
  payloadLen: number;
  crc32: number;
}

export interface Mae1Header {
  payloadKind: AudioPayloadKind;
  sampleFormat: AudioSampleFormat;
  flags: number;
  sessionId: string;
  configGeneration: number;
  sampleRate: number;
  frameCount: number;
  epochId: bigint;
  ptsSamples: bigint;
  groupId: number;
  groupIndex: number;
  groupCount: number;
  channelStart: number;
  channelCount: number;
  fragmentIndex: number;
  fragmentCount: number;
  sourceIndex: number;
  sourceCount: number;
  payloadLen: number;
  payloadOffset: number;
  groupPayloadLen: number;
}

export type Aep1Datagram =
  | {
      role: 'source';
      streamPrefix?: bigint;
      fec: Rqd2Header;
      esi: number;
      shard: Mae1Header;
      payload: Uint8Array;
    }
  | {
      role: 'repair';
      streamPrefix?: bigint;
      fec: Rqd2Header;
      esi: number;
      sessionId?: string;
      symbol: Uint8Array;
    };

export class Aep1Error extends Error {
  override readonly name = 'Aep1Error';
}

export function parseAep1(datagram: Uint8Array, verifyCrc = true): Aep1Datagram {
  let at = 0;
  let streamPrefix: bigint | undefined;
  if (fourcc(datagram, 0) !== AEP1_MAGIC) {
    if (datagram.length >= 12 && fourcc(datagram, 8) === AEP1_MAGIC) {
      streamPrefix = view(datagram).getBigUint64(0, false);
      at = 8;
    } else {
      throw new Aep1Error('not an AEP1 datagram');
    }
  }
  at += 4;
  if (datagram.length - at < RQD2_HEADER_LEN) throw new Aep1Error('RQD2 header is truncated');
  if (fourcc(datagram, at) !== RQD2_MAGIC) throw new Aep1Error('not an RQD2 datagram');
  if (datagram[at + 4] !== 2) throw new Aep1Error(`unsupported RQD2 version ${datagram[at + 4]}`);
  if (datagram[at + 5] !== RQD2_HEADER_LEN) throw new Aep1Error('unsupported RQD2 header length');
  if (datagram[at + 6] !== 1) throw new Aep1Error('RQD2 packet is not RaptorQ');

  const dv = view(datagram);
  const fec: Rqd2Header = {
    flags: datagram[at + 7] ?? 0,
    blockId: dv.getUint32(at + 8, true),
    transferLength: dv.getUint32(at + 12, true),
    packetSequence: dv.getUint32(at + 16, true),
    sourceSymbols: dv.getUint16(at + 20, true),
    symbolSize: dv.getUint16(at + 22, true),
    payloadLen: dv.getUint32(at + 24, true),
    crc32: dv.getUint32(at + 28, true),
  };

  const bodyStart = at + RQD2_HEADER_LEN;
  const trailer = fec.flags & FLAG_AUDIO_SESSION_ID ? 8 : 0;
  if (datagram.length - bodyStart !== fec.payloadLen + trailer) {
    throw new Aep1Error(`RQD2 payload size mismatch: got ${datagram.length - bodyStart}, expected ${fec.payloadLen + trailer}`);
  }
  if (verifyCrc && fec.flags & FLAG_PACKET_CRC32) {
    const actual = crc32(datagram.subarray(bodyStart), crc32(datagram.subarray(at, at + RQD2_HEADER_LEN - 4)));
    if (actual !== fec.crc32) throw new Aep1Error('RQD2 CRC-32 mismatch');
  }
  if (fec.payloadLen < 4) throw new Aep1Error('RaptorQ packet is truncated');
  if ((datagram[bodyStart] ?? 0) !== 0) throw new Aep1Error('only RaptorQ source block 0 is supported');

  const esi = ((datagram[bodyStart + 1] ?? 0) << 16) | ((datagram[bodyStart + 2] ?? 0) << 8) | (datagram[bodyStart + 3] ?? 0);
  const symbol = datagram.subarray(bodyStart + 4, bodyStart + fec.payloadLen);
  const prefix = streamPrefix !== undefined ? { streamPrefix } : {};

  if (esi < fec.sourceSymbols) {
    const shard = parseMae1Header(symbol);
    if (shard.sourceIndex !== esi || shard.sourceCount !== fec.sourceSymbols) {
      throw new Aep1Error('MAE1 source identity does not match RaptorQ header');
    }
    return {
      role: 'source',
      ...prefix,
      fec,
      esi,
      shard,
      payload: symbol.subarray(MAE1_HEADER_LEN, MAE1_HEADER_LEN + shard.payloadLen),
    };
  }
  const sessionId = trailer ? view(datagram).getBigUint64(bodyStart + fec.payloadLen, true).toString() : undefined;
  return { role: 'repair', ...prefix, fec, esi, ...(sessionId !== undefined ? { sessionId } : {}), symbol };
}

export function parseMae1Header(symbol: Uint8Array): Mae1Header {
  if (symbol.length < MAE1_HEADER_LEN) throw new Aep1Error('MAE1 shard is truncated');
  if (fourcc(symbol, 0) !== MAE1_MAGIC) throw new Aep1Error('not an MAE1 shard');
  if (symbol[4] !== 1) throw new Aep1Error(`unsupported MAE1 version ${symbol[4]}`);
  const dv = view(symbol);
  const payloadKind = (symbol[5] ?? 0) as AudioPayloadKind;
  const sampleFormat = (symbol[6] ?? 0) as AudioSampleFormat;
  if (payloadKind < 1 || payloadKind > 4) throw new Aep1Error(`unknown payload kind ${payloadKind}`);
  if (sampleFormat > 4) throw new Aep1Error(`unknown sample format ${sampleFormat}`);

  const h: Mae1Header = {
    payloadKind,
    sampleFormat,
    flags: symbol[7] ?? 0,
    sessionId: dv.getBigUint64(8, true).toString(),
    configGeneration: dv.getUint32(16, true),
    frameCount: dv.getUint32(20, true),
    epochId: dv.getBigUint64(24, true),
    ptsSamples: dv.getBigUint64(32, true),
    groupId: dv.getUint16(40, true),
    groupIndex: dv.getUint16(42, true),
    groupCount: dv.getUint16(44, true),
    channelStart: dv.getUint16(46, true),
    channelCount: dv.getUint16(48, true),
    fragmentIndex: dv.getUint16(50, true),
    fragmentCount: dv.getUint16(52, true),
    sourceIndex: dv.getUint16(54, true),
    sourceCount: dv.getUint16(56, true),
    payloadLen: dv.getUint16(58, true),
    payloadOffset: dv.getUint32(60, true),
    groupPayloadLen: dv.getUint32(64, true),
    sampleRate: dv.getUint32(68, true),
  };
  if (h.frameCount === 0 || h.sampleRate === 0) throw new Aep1Error('MAE1 missing frameCount or sampleRate');
  if (MAE1_HEADER_LEN + h.payloadLen > symbol.length) throw new Aep1Error('MAE1 payload exceeds symbol');
  return h;
}

export function encodeSourceDatagram(init: {
  shard: Omit<Mae1Header, 'payloadLen' | 'sourceIndex' | 'sourceCount'> & { sourceIndex?: number; sourceCount?: number };
  payload: Uint8Array;
  symbolSize: number;
  blockId: number;
  packetSequence?: number;
}): Uint8Array {
  const sourceIndex = init.shard.sourceIndex ?? 0;
  const sourceCount = init.shard.sourceCount ?? 1;
  const symbol = new Uint8Array(init.symbolSize);
  const sv = view(symbol);
  symbol.set([0x4d, 0x41, 0x45, 0x31], 0);
  symbol[4] = 1;
  symbol[5] = init.shard.payloadKind;
  symbol[6] = init.shard.sampleFormat;
  symbol[7] = init.shard.flags;
  sv.setBigUint64(8, BigInt(init.shard.sessionId), true);
  sv.setUint32(16, init.shard.configGeneration, true);
  sv.setUint32(20, init.shard.frameCount, true);
  sv.setBigUint64(24, init.shard.epochId, true);
  sv.setBigUint64(32, init.shard.ptsSamples, true);
  sv.setUint16(40, init.shard.groupId, true);
  sv.setUint16(42, init.shard.groupIndex, true);
  sv.setUint16(44, init.shard.groupCount, true);
  sv.setUint16(46, init.shard.channelStart, true);
  sv.setUint16(48, init.shard.channelCount, true);
  sv.setUint16(50, init.shard.fragmentIndex, true);
  sv.setUint16(52, init.shard.fragmentCount, true);
  sv.setUint16(54, sourceIndex, true);
  sv.setUint16(56, sourceCount, true);
  sv.setUint16(58, init.payload.length, true);
  sv.setUint32(60, init.shard.payloadOffset, true);
  sv.setUint32(64, init.shard.groupPayloadLen, true);
  sv.setUint32(68, init.shard.sampleRate, true);
  symbol.set(init.payload, MAE1_HEADER_LEN);

  const payloadLen = 4 + symbol.length;
  const out = new Uint8Array(4 + RQD2_HEADER_LEN + payloadLen);
  const dv = view(out);
  out.set([0x41, 0x45, 0x50, 0x31], 0);
  const h = 4;
  out.set([0x52, 0x51, 0x44, 0x32, 2, RQD2_HEADER_LEN, 1, FLAG_PACKET_CRC32], h);
  dv.setUint32(h + 8, init.blockId, true);
  dv.setUint32(h + 12, sourceCount * symbol.length, true);
  dv.setUint32(h + 16, init.packetSequence ?? sourceIndex, true);
  dv.setUint16(h + 20, sourceCount, true);
  dv.setUint16(h + 22, symbol.length, true);
  dv.setUint32(h + 24, payloadLen, true);

  const body = h + RQD2_HEADER_LEN;
  out[body] = 0;
  out[body + 1] = (sourceIndex >>> 16) & 0xff;
  out[body + 2] = (sourceIndex >>> 8) & 0xff;
  out[body + 3] = sourceIndex & 0xff;
  out.set(symbol, body + 4);
  dv.setUint32(h + 28, crc32(out.subarray(body), crc32(out.subarray(h, h + 28))), true);
  return out;
}

export function subscriptionMessage(sessionId?: string, ticket?: string): Uint8Array {
  const hasSession = sessionId !== undefined && /^\d+$/.test(sessionId);
  const hasTicket = typeof ticket === 'string' && ticket.length > 0;
  let text = 'WAVEY-AUDIO-EPOCH/1';
  if (hasSession && hasTicket) text = `WAVEY-AUDIO-EPOCH/2 ${sessionId} ${ticket}`;
  else if (hasSession) text = `WAVEY-AUDIO-EPOCH/2 ${sessionId}`;
  else if (hasTicket) text = `WAVEY-AUDIO-EPOCH/2 0 ${ticket}`;
  return new TextEncoder().encode(text);
}

export function epochPublishedUnixMs(sessionId: string, ptsSamples: bigint, sampleRate: number): number | undefined {
  let ns: bigint;
  try {
    ns = BigInt(sessionId);
  } catch {
    return undefined;
  }
  const lo = 1_577_836_800_000_000_000n;
  const hi = 4_102_444_800_000_000_000n;
  if (ns < lo || ns > hi || sampleRate <= 0) return undefined;
  return Number(ns / 1_000_000n + (ptsSamples * 1000n) / BigInt(sampleRate));
}

/** Optional RaptorQ FEC receiver interface (compatible with wavey-ai/raptor-fec WASM). */
export interface FecDecoder {
  pushDatagram(datagram: Uint8Array): Uint8Array[] | null;
}

export interface AssembledEpoch {
  sessionId: string;
  epochId: bigint;
  ptsSamples: bigint;
  sampleRate: number;
  frameCount: number;
  channels: number;
  payloadKind: AudioPayloadKind;
  sampleFormat: AudioSampleFormat;
  payload: Uint8Array;
  publishedMs?: number;
  repaired: boolean;
}

/** Reassembles multi-fragment AEP1 epochs and tracks RaptorQ repairs & drops. */
export class Aep1Reassembler {
  private readonly pending = new Map<string, { shard: Mae1Header; buf: Uint8Array; got: Set<number> }>();
  private readonly emitted = new Set<string>();
  private readonly fec: FecDecoder | undefined;
  private readonly sessionFilter: string | undefined;
  readonly stats = {
    sourcePackets: 0,
    repairPackets: 0,
    raptorqRepairs: 0,
    badPackets: 0,
    droppedFragments: 0,
  };

  constructor(opts: { sessionId?: string; fec?: FecDecoder } = {}) {
    this.sessionFilter = opts.sessionId;
    this.fec = opts.fec;
  }

  push(raw: Uint8Array): AssembledEpoch[] {
    let parsed: Aep1Datagram;
    try {
      parsed = parseAep1(raw, true);
    } catch {
      this.stats.badPackets += 1;
      return [];
    }

    if (parsed.role === 'source') {
      this.stats.sourcePackets += 1;
      if (this.sessionFilter && parsed.shard.sessionId !== this.sessionFilter) return [];
      const out = this.acceptShard(parsed.shard, parsed.payload, false);
      if (this.fec) this.fec.pushDatagram(raw);
      return out ? [out] : [];
    }

    this.stats.repairPackets += 1;
    if (!this.fec) return [];
    const recoveredSymbols = this.fec.pushDatagram(raw);
    if (!recoveredSymbols || recoveredSymbols.length === 0) return [];
    const results: AssembledEpoch[] = [];
    for (const sym of recoveredSymbols) {
      try {
        const shard = parseMae1Header(sym);
        if (this.sessionFilter && shard.sessionId !== this.sessionFilter) continue;
        const payload = sym.subarray(MAE1_HEADER_LEN, MAE1_HEADER_LEN + shard.payloadLen);
        const assembled = this.acceptShard(shard, payload, true);
        if (assembled) {
          this.stats.raptorqRepairs += 1;
          results.push(assembled);
        }
      } catch {
        // ignore unparseable symbol
      }
    }
    return results;
  }

  private acceptShard(shard: Mae1Header, payload: Uint8Array, repaired: boolean): AssembledEpoch | null {
    const key = `${shard.sessionId}:${shard.epochId}:${shard.groupId}`;
    if (this.emitted.has(key)) return null;

    if (shard.fragmentCount === 1) {
      this.markEmitted(key);
      return this.buildEpoch(shard, payload, repaired);
    }

    let entry = this.pending.get(key);
    if (!entry) {
      entry = { shard, buf: new Uint8Array(shard.groupPayloadLen), got: new Set() };
      this.pending.set(key, entry);
      if (this.pending.size > 64) {
        const oldest = this.pending.keys().next().value;
        if (oldest) {
          this.pending.delete(oldest);
          this.stats.droppedFragments += 1;
        }
      }
    }
    if (!entry.got.has(shard.fragmentIndex)) {
      entry.buf.set(payload, shard.payloadOffset);
      entry.got.add(shard.fragmentIndex);
    }
    if (entry.got.size >= shard.fragmentCount) {
      this.pending.delete(key);
      this.markEmitted(key);
      return this.buildEpoch(shard, entry.buf, repaired);
    }
    return null;
  }

  private buildEpoch(shard: Mae1Header, payload: Uint8Array, repaired: boolean): AssembledEpoch {
    const publishedMs = epochPublishedUnixMs(shard.sessionId, shard.ptsSamples, shard.sampleRate);
    return {
      sessionId: shard.sessionId,
      epochId: shard.epochId,
      ptsSamples: shard.ptsSamples,
      sampleRate: shard.sampleRate,
      frameCount: shard.frameCount,
      channels: shard.channelCount,
      payloadKind: shard.payloadKind,
      sampleFormat: shard.sampleFormat,
      payload,
      ...(publishedMs !== undefined ? { publishedMs } : {}),
      repaired,
    };
  }

  private markEmitted(key: string): void {
    this.emitted.add(key);
    if (this.emitted.size > 512) {
      const oldest = this.emitted.values().next().value;
      if (oldest) this.emitted.delete(oldest);
    }
  }
}
