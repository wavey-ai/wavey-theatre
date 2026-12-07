// WRQ1 (Wavey RaptorQ Object Datagram v1) out-of-order reassembler with 0-RTT RaptorQ
// fountain recovery and per-object deadline expiry for WebRTC Unreliable DataChannel.
//
// Wire header (32 bytes, big-endian):
//   0..4   ASCII "WRQ1"
//   4      u8    kind (1 = fMP4 init.mp4, 2 = fMP4 media part)
//   5      u8    flags (bit 0 = isKeyframe, bit 1 = isRepair)
//   6..8   u16   symbolSize (T, e.g. 1120)
//   8..16  u64   seq (media part sequence; 0 for init.mp4)
//   16..24 u64   pubUnixUs (edge publish timestamp in microseconds)
//   24..28 u32   transferLen (exact payload byte length)
//   28..32 u32   esi (0..K-1 = systematic source symbols, >= K = RaptorQ repair symbols)
//   32..   bytes symbol payload (<= T bytes)

export interface RaptorQWasmDecoderHandle {
  addSymbol(esi: number, symbol: Uint8Array): Uint8Array | undefined;
  free(): void;
}

export interface RaptorQWasmModule {
  WasmRaptorQObjectDecoder: new (transferLen: number, symbolSize: number) => RaptorQWasmDecoderHandle;
  /** Optional single-call batch decoder avoiding per-symbol JS<->WASM boundary crossings. */
  decodeObject?(transferLen: number, symbolSize: number, esis: Uint32Array, flatSymbols: Uint8Array): Uint8Array | undefined;
}

export interface Wrq1Packet {
  kind: 1 | 2;
  isKeyframe: boolean;
  isRepair: boolean;
  symbolSize: number;
  seq: bigint;
  pubMs: number;
  transferLen: number;
  esi: number;
  symbol: Uint8Array;
}

export interface Wrq1CompletedObject {
  kind: 1 | 2;
  seq: bigint;
  pubMs: number;
  isKeyframe: boolean;
  repaired: boolean;
  payload: Uint8Array;
  wireBytes: number;
}

export interface Wrq1Stats {
  datagramsIn: number;
  droppedSynthetic: number;
  completedObjects: number;
  repairedObjects: number;
  expiredObjects: number;
}

export function isWrq1Datagram(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 32 &&
    bytes[0] === 0x57 && // W
    bytes[1] === 0x52 && // R
    bytes[2] === 0x51 && // Q
    bytes[3] === 0x31 // 1
  );
}

export function parseWrq1Datagram(bytes: Uint8Array): Wrq1Packet | null {
  if (!isWrq1Datagram(bytes)) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rawKind = dv.getUint8(4);
  if (rawKind !== 1 && rawKind !== 2) return null;
  const flags = dv.getUint8(5);
  const symbolSize = dv.getUint16(6, false);
  const seq = dv.getBigUint64(8, false);
  const pubUs = Number(dv.getBigUint64(16, false));
  const transferLen = dv.getUint32(24, false);
  const esi = dv.getUint32(28, false);
  if (symbolSize === 0 || transferLen === 0) return null;
  const symbol = bytes.subarray(32);
  if (symbol.byteLength === 0) return null;
  return {
    kind: rawKind,
    isKeyframe: (flags & 1) !== 0,
    isRepair: (flags & 2) !== 0,
    symbolSize,
    seq,
    pubMs: pubUs > 0 ? pubUs / 1000 : Date.now(),
    transferLen,
    esi,
    symbol,
  };
}

interface PendingObject {
  kind: 1 | 2;
  seq: bigint;
  pubMs: number;
  isKeyframe: boolean;
  symbolSize: number;
  transferLen: number;
  k: number;
  firstSeenMs: number;
  wireBytes: number;
  sources: Map<number, Uint8Array>;
  repairs: Map<number, Uint8Array>;
  wasmDecoder?: RaptorQWasmDecoderHandle;
  fedEsis?: Set<number>;
  lastAttemptedTotal?: number;
}

export interface Wrq1ReceiverConfig {
  raptorqWasm?: RaptorQWasmModule;
  /** Per-object playout deadline in ms before skipping an unrecoverable part (default 80 ms). */
  deadlineMs?: number;
  /** Optional synthetic packet loss % (0..25) for live FEC qualification testing. */
  syntheticLossPct?: number;
  now?: () => number;
}

export class Wrq1Receiver {
  private readonly wasm: RaptorQWasmModule | undefined;
  private readonly deadlineMs: number;
  private readonly lossProb: number;
  private readonly now: () => number;
  private pendingInit: PendingObject | null = null;
  private initDelivered = false;
  private pendingMedia = new Map<bigint, PendingObject>();
  private completedMedia = new Map<bigint, Wrq1CompletedObject>();
  private nextEmitSeq: bigint | null = null;
  private highestSeenMediaSeq: bigint | null = null;
  private startedAtMs: number | null = null;

  get highestMediaSeq(): bigint | null {
    return this.highestSeenMediaSeq;
  }

  readonly stats: Wrq1Stats = {
    datagramsIn: 0,
    droppedSynthetic: 0,
    completedObjects: 0,
    repairedObjects: 0,
    expiredObjects: 0,
  };

  constructor(cfg: Wrq1ReceiverConfig = {}) {
    this.wasm = cfg.raptorqWasm;
    this.deadlineMs = Math.max(20, cfg.deadlineMs ?? 80);
    this.lossProb = Math.max(0, Math.min(0.25, (cfg.syntheticLossPct ?? 0) / 100));
    this.now = cfg.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  }

  /** Pushes one WRQ1 datagram (any order) and returns any ready objects (init first, then deadline-ordered parts). */
  push(bytes: Uint8Array): { objects: Wrq1CompletedObject[]; expired: number } {
    const pkt = parseWrq1Datagram(bytes);
    if (!pkt) return { objects: [], expired: 0 };
    this.stats.datagramsIn += 1;

    if (this.lossProb > 0 && Math.random() < this.lossProb) {
      this.stats.droppedSynthetic += 1;
      return this.drain();
    }

    const t = this.now();
    if (this.startedAtMs === null) this.startedAtMs = t;

    if (pkt.kind === 1) {
      if (this.initDelivered) return { objects: [], expired: 0 };
      const obj = this.getOrCreateInit(pkt, t);
      const solved = this.ingestSymbol(obj, pkt, bytes.byteLength, t);
      if (solved) {
        this.freePending(obj);
        this.pendingInit = null;
        this.initDelivered = true;
        this.stats.completedObjects += 1;
        if (solved.repaired) this.stats.repairedObjects += 1;
        const drained = this.drain();
        return { objects: [solved, ...drained.objects], expired: drained.expired };
      }
      return { objects: [], expired: 0 };
    }

    // Media part (kind === 2)
    if (this.highestSeenMediaSeq === null || pkt.seq > this.highestSeenMediaSeq) {
      this.highestSeenMediaSeq = pkt.seq;
    }
    if (this.nextEmitSeq !== null && pkt.seq < this.nextEmitSeq) {
      // Stale packet for an already emitted/expired sequence: discard immediately
      return { objects: [], expired: 0 };
    }
    if (this.nextEmitSeq !== null && pkt.seq > this.nextEmitSeq + 120n) {
      // Large sequence discontinuity (e.g. publisher restart): reset cursor cleanly
      this.clearMediaState();
      this.highestSeenMediaSeq = pkt.seq;
    }
    if (this.completedMedia.has(pkt.seq)) {
      // Already reconstructed this object (extra trailing repair symbol): ignore
      return { objects: [], expired: 0 };
    }

    let obj = this.pendingMedia.get(pkt.seq);
    if (!obj || obj.transferLen !== pkt.transferLen || obj.symbolSize !== pkt.symbolSize) {
      if (obj) this.freePending(obj);
      obj = {
        kind: 2,
        seq: pkt.seq,
        pubMs: pkt.pubMs,
        isKeyframe: pkt.isKeyframe,
        symbolSize: pkt.symbolSize,
        transferLen: pkt.transferLen,
        k: Math.ceil(pkt.transferLen / pkt.symbolSize),
        firstSeenMs: t,
        wireBytes: 0,
        sources: new Map(),
        repairs: new Map(),
      };
      this.pendingMedia.set(pkt.seq, obj);
    }

    const solved = this.ingestSymbol(obj, pkt, bytes.byteLength, t);
    if (solved) {
      this.freePending(obj);
      this.pendingMedia.delete(pkt.seq);
      this.completedMedia.set(pkt.seq, solved);
      this.stats.completedObjects += 1;
      if (solved.repaired) this.stats.repairedObjects += 1;
    }

    return this.drain();
  }

  /** Advances deadline-driven emission without blocking on lost packets. */
  drain(): { objects: Wrq1CompletedObject[]; expired: number } {
    const out: Wrq1CompletedObject[] = [];
    let expired = 0;
    const t = this.now();

    // Retry deferred K+0 batch WASM solves once min-age elapsed so no object waits unnecessarily for expiry.
    if (this.pendingInit && !this.initDelivered) {
      const solvedInit = this.trySolveWasm(this.pendingInit, t);
      if (solvedInit) {
        this.freePending(this.pendingInit);
        this.pendingInit = null;
        this.initDelivered = true;
        this.stats.completedObjects += 1;
        if (solvedInit.repaired) this.stats.repairedObjects += 1;
        out.push(solvedInit);
      }
    }
    if (this.wasm && this.pendingMedia.size > 0) {
      for (const [seq, p] of this.pendingMedia) {
        if (p.repairs.size === 0 || p.sources.size + p.repairs.size < p.k) continue;
        const solved = this.trySolveWasm(p, t);
        if (solved) {
          this.freePending(p);
          this.pendingMedia.delete(seq);
          this.completedMedia.set(seq, solved);
          this.stats.completedObjects += 1;
          if (solved.repaired) this.stats.repairedObjects += 1;
        }
      }
    }

    // Anchor initial sequence on the latest completed keyframe (or latest completed part after 400ms)
    if (this.nextEmitSeq === null) {
      let bestKey: bigint | null = null;
      let latestAny: bigint | null = null;
      for (const [seq, item] of this.completedMedia) {
        if (item.isKeyframe && (bestKey === null || seq > bestKey)) bestKey = seq;
        if (latestAny === null || seq > latestAny) latestAny = seq;
      }
      if (bestKey !== null) {
        this.nextEmitSeq = bestKey;
      } else if (latestAny !== null && this.startedAtMs !== null && t - this.startedAtMs >= 400) {
        this.nextEmitSeq = latestAny;
      } else {
        // Drop stale pending parts older than 1.5s while waiting for first keyframe
        for (const [seq, p] of this.pendingMedia) {
          if (t - p.firstSeenMs > 1500) {
            this.freePending(p);
            this.pendingMedia.delete(seq);
          }
        }
        return { objects: out, expired: 0 };
      }
      // Prune anything older than our chosen anchor
      for (const [seq, p] of this.pendingMedia) {
        if (seq < this.nextEmitSeq) {
          this.freePending(p);
          this.pendingMedia.delete(seq);
        }
      }
      for (const seq of this.completedMedia.keys()) {
        if (seq < this.nextEmitSeq) this.completedMedia.delete(seq);
      }
    }

    for (let guard = 0; guard < 64; guard++) {
      const ready = this.completedMedia.get(this.nextEmitSeq);
      if (ready) {
        this.completedMedia.delete(this.nextEmitSeq);
        out.push(ready);
        this.nextEmitSeq += 1n;
        continue;
      }

      // Check if we have any newer completed or pending object ahead of nextEmitSeq
      let oldestAheadSeen = Infinity;
      let minPresent: bigint | null = null;
      const curPending = this.pendingMedia.get(this.nextEmitSeq);
      if (curPending) oldestAheadSeen = curPending.firstSeenMs;
      for (const [seq, p] of this.pendingMedia) {
        if (seq > this.nextEmitSeq) {
          if (p.firstSeenMs < oldestAheadSeen) oldestAheadSeen = p.firstSeenMs;
          if (minPresent === null || seq < minPresent) minPresent = seq;
        }
      }
      for (const seq of this.completedMedia.keys()) {
        if (seq > this.nextEmitSeq) {
          if (minPresent === null || seq < minPresent) minPresent = seq;
        }
      }

      if (minPresent === null) break;

      const overdue = Number.isFinite(oldestAheadSeen) && t - oldestAheadSeen >= this.deadlineMs;
      const tooFarAhead = minPresent - this.nextEmitSeq >= 6n;
      if (!overdue && !tooFarAhead) break;

      // Deadline expired for nextEmitSeq: drop incomplete object cleanly — NEVER stall the stream!
      if (curPending) {
        this.freePending(curPending);
        this.pendingMedia.delete(this.nextEmitSeq);
      }
      expired += 1;
      this.stats.expiredObjects += 1;
      this.nextEmitSeq += 1n;
    }

    return { objects: out, expired };
  }

  /** Flushes queued/pending media parts and snaps cleanly to the next incoming live keyframe. */
  resync(): void {
    this.clearMediaState();
    this.startedAtMs = this.now();
  }

  dispose(): void {
    if (this.pendingInit) {
      this.freePending(this.pendingInit);
      this.pendingInit = null;
    }
    this.clearMediaState();
  }

  private clearMediaState(): void {
    for (const p of this.pendingMedia.values()) this.freePending(p);
    this.pendingMedia.clear();
    this.completedMedia.clear();
    this.nextEmitSeq = null;
    this.highestSeenMediaSeq = null;
  }

  private getOrCreateInit(pkt: Wrq1Packet, t: number): PendingObject {
    if (
      this.pendingInit &&
      this.pendingInit.transferLen === pkt.transferLen &&
      this.pendingInit.symbolSize === pkt.symbolSize
    ) {
      return this.pendingInit;
    }
    if (this.pendingInit) this.freePending(this.pendingInit);
    this.pendingInit = {
      kind: 1,
      seq: 0n,
      pubMs: pkt.pubMs,
      isKeyframe: false,
      symbolSize: pkt.symbolSize,
      transferLen: pkt.transferLen,
      k: Math.ceil(pkt.transferLen / pkt.symbolSize),
      firstSeenMs: t,
      wireBytes: 0,
      sources: new Map(),
      repairs: new Map(),
    };
    return this.pendingInit;
  }

  private ingestSymbol(obj: PendingObject, pkt: Wrq1Packet, wireBytes: number, nowMs: number): Wrq1CompletedObject | null {
    obj.wireBytes += wireBytes;

    // Zero-copy storage when the datagram owns its backing ArrayBuffer; copy only if sliced from a larger shared pool.
    // Check deduplication BEFORE allocating any copy.
    const materialize = (): Uint8Array =>
      pkt.symbol.buffer.byteLength <= wireBytes + 64 ? pkt.symbol : new Uint8Array(pkt.symbol);

    let inserted = false;
    if (pkt.esi < obj.k) {
      if (!obj.sources.has(pkt.esi)) {
        obj.sources.set(pkt.esi, materialize());
        inserted = true;
      }
      // Systematic zero-WASM fast path: all K source symbols received in any order!
      if (obj.sources.size === obj.k) {
        const out = new Uint8Array(obj.transferLen);
        for (let i = 0; i < obj.k; i++) {
          const sym = obj.sources.get(i)!;
          const off = i * obj.symbolSize;
          const take = Math.min(sym.byteLength, obj.transferLen - off);
          if (take > 0) out.set(sym.subarray(0, take), off);
        }
        return {
          kind: obj.kind,
          seq: obj.seq,
          pubMs: obj.pubMs,
          isKeyframe: obj.isKeyframe,
          repaired: false,
          payload: out,
          wireBytes: obj.wireBytes,
        };
      }
    } else if (!obj.repairs.has(pkt.esi)) {
      obj.repairs.set(pkt.esi, materialize());
      inserted = true;
    }

    if (!inserted) return null;
    return this.trySolveWasm(obj, nowMs);
  }

  private trySolveWasm(obj: PendingObject, nowMs: number): Wrq1CompletedObject | null {
    // 0-RTT RaptorQ Fountain Recovery path via WASM.
    // Prefer waiting for K+1 symbols (or K once age >= min(25, deadlineMs/2)) to avoid ~1% RFC 6330 rank retries.
    const total = obj.sources.size + obj.repairs.size;
    if (!this.wasm || obj.repairs.size === 0 || total < obj.k) return null;
    const minAge = Math.min(25, this.deadlineMs / 2);
    if (total < obj.k + 1 && nowMs - obj.firstSeenMs < minAge) {
      return null;
    }

    // Fast single-call batch WASM entry point (1 JS<->WASM crossing instead of K crossings)
    if (typeof this.wasm.decodeObject === 'function') {
      if (obj.lastAttemptedTotal === total) return null;
      obj.lastAttemptedTotal = total;
      const esis = new Uint32Array(total);
      const flat = new Uint8Array(total * obj.symbolSize);
      let idx = 0;
      for (const [esi, sym] of obj.sources) {
        esis[idx] = esi;
        const take = Math.min(sym.byteLength, obj.symbolSize);
        if (take > 0) flat.set(sym.subarray(0, take), idx * obj.symbolSize);
        idx += 1;
      }
      for (const [esi, sym] of obj.repairs) {
        esis[idx] = esi;
        const take = Math.min(sym.byteLength, obj.symbolSize);
        if (take > 0) flat.set(sym.subarray(0, take), idx * obj.symbolSize);
        idx += 1;
      }
      const solved = this.wasm.decodeObject(obj.transferLen, obj.symbolSize, esis, flat);
      if (solved) {
        return {
          kind: obj.kind,
          seq: obj.seq,
          pubMs: obj.pubMs,
          isKeyframe: obj.isKeyframe,
          repaired: true,
          payload: solved,
          wireBytes: obj.wireBytes,
        };
      }
      return null;
    }

    // Fallback: incremental WasmRaptorQObjectDecoder
    if (!obj.wasmDecoder) {
      obj.wasmDecoder = new this.wasm.WasmRaptorQObjectDecoder(obj.transferLen, obj.symbolSize);
      obj.fedEsis = new Set();
    }
    const fed = obj.fedEsis!;
    for (const [esi, sym] of obj.sources) {
      if (fed.has(esi)) continue;
      fed.add(esi);
      const solved = obj.wasmDecoder.addSymbol(esi, sym);
      if (solved) {
        return {
          kind: obj.kind,
          seq: obj.seq,
          pubMs: obj.pubMs,
          isKeyframe: obj.isKeyframe,
          repaired: true,
          payload: solved,
          wireBytes: obj.wireBytes,
        };
      }
    }
    for (const [esi, sym] of obj.repairs) {
      if (fed.has(esi)) continue;
      fed.add(esi);
      const solved = obj.wasmDecoder.addSymbol(esi, sym);
      if (solved) {
        return {
          kind: obj.kind,
          seq: obj.seq,
          pubMs: obj.pubMs,
          isKeyframe: obj.isKeyframe,
          repaired: true,
          payload: solved,
          wireBytes: obj.wireBytes,
        };
      }
    }

    return null;
  }

  private freePending(obj: PendingObject): void {
    if (obj.wasmDecoder) {
      try {
        obj.wasmDecoder.free();
      } catch {
        // ignore
      }
      obj.wasmDecoder = undefined;
    }
  }
}
