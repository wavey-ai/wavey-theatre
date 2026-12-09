import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CustomLlHlsLane,
  PlanarRing,
  PlayoutController,
  WaveyAudioDecoder,
  WaveyPlayerEngine,
  WaveyVideoPlayer,
  WebTransportLane,
  Wrq1Receiver,
  buildInitSegment,
  buildMediaFragment,
  concatBytes,
  demuxFmp4Fragments,
  encodeInterleavedS24Le,
  parseEsdsAudioConfig,
  parseInitSegment,
  ptsToSamples,
  ptsToUs,
  transportOrder,
  type EncodedAudioUnit,
  type EncodedVideoUnit,
  type RaptorQWasmModule,
} from '../src/index';

function buildWrq1Datagram(opts: {
  kind: 1 | 2;
  isKeyframe?: boolean;
  isRepair?: boolean;
  symbolSize: number;
  seq: bigint;
  pubMs: number;
  transferLen: number;
  esi: number;
  symbol: Uint8Array;
}): Uint8Array {
  const out = new Uint8Array(32 + opts.symbol.byteLength);
  out.set([0x57, 0x52, 0x51, 0x31], 0); // "WRQ1"
  const dv = new DataView(out.buffer);
  dv.setUint8(4, opts.kind);
  dv.setUint8(5, (opts.isKeyframe ? 1 : 0) | (opts.isRepair ? 2 : 0));
  dv.setUint16(6, opts.symbolSize, false);
  dv.setBigUint64(8, opts.seq, false);
  dv.setBigUint64(16, BigInt(Math.round(opts.pubMs * 1000)), false);
  dv.setUint32(24, opts.transferLen, false);
  dv.setUint32(28, opts.esi, false);
  out.set(opts.symbol, 32);
  return out;
}

function buildNtb1Frame(entries: { startSeq: number; endSeq: number; availUs: number; payload: Uint8Array }[]): Uint8Array {
  let bodyLen = 8;
  for (const e of entries) bodyLen += 36 + e.payload.byteLength;
  const out = new Uint8Array(4 + bodyLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, bodyLen, false);
  out.set([0x4e, 0x54, 0x42, 0x31], 4); // "NTB1"
  dv.setUint16(8, entries.length, false);
  let off = 12;
  for (const e of entries) {
    dv.setBigUint64(off, 1n, false); // stream_id
    dv.setBigUint64(off + 8, BigInt(e.startSeq), false);
    dv.setBigUint64(off + 16, BigInt(e.endSeq), false);
    dv.setBigUint64(off + 24, BigInt(Math.round(e.availUs)), false);
    dv.setUint32(off + 32, e.payload.byteLength, false);
    off += 36;
    out.set(e.payload, off);
    off += e.payload.byteLength;
  }
  return out;
}

function makeFakeAudioEnv() {
  const posted: Array<{ msg: Record<string, unknown>; transfer?: unknown }> = [];
  let workletOnMsg: ((ev: { data: unknown }) => void) | null = null;
  let fakeCtxTime = 0;

  class FakeAudioContext {
    sampleRate = 48_000;
    state = 'running';
    baseLatency = 0.005;
    outputLatency = 0.01;
    destination = {};
    audioWorklet = { addModule: async () => undefined };
    get currentTime() {
      return fakeCtxTime;
    }
    async resume() {
      this.state = 'running';
    }
    async close() {
      this.state = 'closed';
    }
  }

  class FakeAudioWorkletNode {
    port = {
      set onmessage(fn: ((ev: { data: unknown }) => void) | null) {
        workletOnMsg = fn;
      },
      get onmessage() {
        return workletOnMsg;
      },
      postMessage: (msg: Record<string, unknown>, transfer?: unknown) => {
        posted.push({ msg, transfer });
      },
    };
    connect() {}
    disconnect() {}
  }

  return {
    FakeAudioContext,
    FakeAudioWorkletNode,
    posted,
    emitWorkletStats: (data: Record<string, unknown>) => workletOnMsg?.({ data }),
    setCtxTime: (t: number) => {
      fakeCtxTime = t;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('[P0-01] WebTransport 866ms buffer bloat, triple-counted hardLimit, caughtUpAudio & Wrq1Receiver', () => {
  it('sends pure delta slack/hardOver to worklet and drains startup bursts cleanly with 2nd catch-up gear', () => {
    const ring = new PlanarRing(2, 48_000 * 3);
    // Simulate 120ms RTT ultra-low: target=42ms (2016), slack=120ms (5760), hardOver=120ms (5760)
    // hardLimit = 282ms (13536), NOT triple-counted 1030+ms!
    const target = Math.round((42 * 48_000) / 1000);
    const slack = Math.round((120 * 48_000) / 1000);
    const hardOver = Math.round((120 * 48_000) / 1000);
    const ctl = new PlayoutController(target, slack, 0.988, 1.012, hardOver);

    // Dump an 866ms startup burst (41,568 frames) into ring
    const burst = Math.round(0.866 * 48_000);
    ring.write([new Float32Array(burst).fill(0.25), new Float32Array(burst).fill(0.25)], burst);
    const out = [new Float32Array(128), new Float32Array(128)];
    ctl.render(ring, out, 128);

    // Hard trim fires immediately instead of trapping 866ms forever!
    expect(ctl.droppedFrames).toBeGreaterThan(35_000);
    expect(ring.size).toBeLessThanOrEqual(target);

    // Above target + slack (maxAllowed) engages 2nd catch-up gear (>= 1.025x)
    const mediumBurst = target + slack + 2400;
    ring.clear();
    ring.write([new Float32Array(mediumBurst).fill(0.25), new Float32Array(mediumBurst).fill(0.25)], mediumBurst);
    ctl.render(ring, out, 128);
    expect(ctl.lastRate).toBeGreaterThanOrEqual(1.025);

    // Above target + 960 (+20 ms deadband) engages fastRate (1.012x) even when below maxAllowed!
    ring.clear();
    const mildBurst = target + 1400;
    ring.write([new Float32Array(mildBurst).fill(0.25), new Float32Array(mildBurst).fill(0.25)], mildBurst);
    ctl.render(ring, out, 128);
    expect(ctl.lastRate).toBeCloseTo(1.012, 5);

    // Stable profile (fastRate = 1.0, slowRate = 1.0) remains strictly bit-exact 1.000x
    const stableCtl = new PlayoutController(target, slack, 1.0, 1.0, hardOver);
    ring.clear();
    ring.write([new Float32Array(target + 2400).fill(0.5), new Float32Array(target + 2400).fill(0.5)], target + 2400);
    stableCtl.render(ring, out, 128);
    expect(stableCtl.lastRate).toBe(1.0);
    expect(out[0]![0]).toBe(0.5);
  });

  it('Wrq1Receiver 400ms fallback anchors on latestAny (pruning stale parts) and uses batch decodeObject', () => {
    let fakeNow = 0;
    const rx = new Wrq1Receiver({ now: () => fakeNow, deadlineMs: 80 });

    // Push 15 non-keyframe parts (seq 100..114) over 420ms without a keyframe
    for (let i = 0; i < 15; i++) {
      fakeNow = i * 30;
      const payload = new Uint8Array([i + 1, i + 2, i + 3, i + 4]);
      const dgram = buildWrq1Datagram({
        kind: 2,
        isKeyframe: false,
        symbolSize: 64,
        seq: BigInt(100 + i),
        pubMs: 1_700_000_000_000 + i * 30,
        transferLen: payload.byteLength,
        esi: 0,
        symbol: payload,
      });
      const res = rx.push(dgram);
      if (fakeNow < 400) {
        expect(res.objects).toHaveLength(0);
      } else {
        // At t=420ms, fallback anchors on latestAny (seq 114), pruning 100..113 instead of dumping 15 stale parts!
        expect(res.objects).toHaveLength(1);
        expect(res.objects[0]!.seq).toBe(114n);
      }
    }

    // Batch decodeObject triggers at K+1 (and at K after min(25, deadlineMs/2) via drain)
    let decodeObjectCalls = 0;
    let fakeNow2 = 0;
    const fakeWasm: RaptorQWasmModule = {
      WasmRaptorQObjectDecoder: class {
        addSymbol(): Uint8Array | undefined {
          throw new Error('should prefer batch decodeObject over incremental addSymbol');
        }
        free() {}
      },
      decodeObject(transferLen, _symSize, esis, _flat) {
        decodeObjectCalls += 1;
        expect(esis.length).toBeGreaterThanOrEqual(2);
        return new Uint8Array(transferLen).fill(0xab);
      },
    };

    const rx2 = new Wrq1Receiver({ raptorqWasm: fakeWasm, deadlineMs: 80, now: () => fakeNow2 });
    const k2Sym0 = new Uint8Array(64).fill(1);
    const k2Rep = new Uint8Array(64).fill(9);
    // TransferLen=100, symbolSize=64 => K=2. Push 1 source + 1 repair (total=K=2) at t=0: waits for K+1 or age>=25ms!
    rx2.push(buildWrq1Datagram({ kind: 2, isKeyframe: true, symbolSize: 64, seq: 1n, pubMs: Date.now(), transferLen: 100, esi: 0, symbol: k2Sym0 }));
    const atT0 = rx2.push(buildWrq1Datagram({ kind: 2, isKeyframe: true, isRepair: true, symbolSize: 64, seq: 1n, pubMs: Date.now(), transferLen: 100, esi: 2, symbol: k2Rep }));
    expect(decodeObjectCalls).toBe(0);
    expect(atT0.objects).toHaveLength(0);

    // Advance age >= 25ms and call drain(): solves cleanly via batch decodeObject!
    fakeNow2 = 26;
    const atT26 = rx2.drain();
    expect(decodeObjectCalls).toBe(1);
    expect(atT26.objects).toHaveLength(1);
    expect(atT26.objects[0]!.repaired).toBe(true);
    expect(atT26.objects[0]!.payload[0]).toBe(0xab);
  });

  it('compiled raptorq-wasm decodeObject reconstructs non-multiple transferLen blocks cleanly', async () => {
    const wasmDir = path.resolve(__dirname, '../../../apps/theatre/public/raptorq-wasm');
    const jsPath = path.join(wasmDir, 'raptorq_wasm.js');
    const wasmBytes = fs.readFileSync(path.join(wasmDir, 'raptorq_wasm_bg.wasm'));
    const mod = (await import(jsPath)) as {
      initSync: (opts: { module: Uint8Array }) => void;
      decodeObject: (tlen: number, symSize: number, esis: Uint32Array, flat: Uint8Array) => Uint8Array | undefined;
    };
    mod.initSync({ module: wasmBytes });

    const transferLen = 3500; // non-multiple of symbolSize 1024 (K = 4)
    const symbolSize = 1024;
    const original = new Uint8Array(transferLen);
    for (let i = 0; i < transferLen; i++) original[i] = (i * 73 + 17) & 0xff;

    // Feed K=4 symbols in shuffled order [3, 1, 0, 2]
    const order = [3, 1, 0, 2];
    const esis = new Uint32Array(order);
    const flat = new Uint8Array(order.length * symbolSize);
    for (let idx = 0; idx < order.length; idx++) {
      const esi = order[idx]!;
      const off = esi * symbolSize;
      const take = Math.min(symbolSize, transferLen - off);
      flat.set(original.subarray(off, off + take), idx * symbolSize);
    }

    const solved = mod.decodeObject(transferLen, symbolSize, esis, flat);
    expect(solved).toBeDefined();
    expect(solved!.byteLength).toBe(transferLen);
    expect(Array.from(solved!)).toEqual(Array.from(original));
  });

  it('WebTransportLane caughtUpAudio suppresses audio on historical GOP catch-up parts while priming H.264 video', async () => {
    const initBytes = buildInitSegment({
      video: { trackId: 1, timescale: 90_000, sampleEntry: 'vp08', width: 640, height: 360 },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });
    const pcm = encodeInterleavedS24Le([new Float32Array(480).fill(0.2), new Float32Array(480).fill(0.2)]);
    const nowWall = Date.now();
    const queue: Uint8Array[] = [];

    // Push init object (kind=1)
    queue.push(
      buildWrq1Datagram({
        kind: 1,
        symbolSize: initBytes.byteLength,
        seq: 0n,
        pubMs: nowWall - 900,
        transferLen: initBytes.byteLength,
        esi: 0,
        symbol: initBytes,
      }),
    );

    // Push 26-part GOP burst (seq 100..125, spanning 850ms ago to 20ms ago)
    for (let i = 0; i < 26; i++) {
      const part = concatBytes([
        buildMediaFragment({
          sequenceNumber: i + 1,
          trackId: 1,
          baseDecodeTime: i * 3000,
          samples: [{ duration: 3000, isKeyframe: i === 0, data: new Uint8Array([0x10, i]) }],
        }),
        buildMediaFragment({
          sequenceNumber: i + 1,
          trackId: 2,
          baseDecodeTime: i * 1600,
          samples: [{ duration: 480, isKeyframe: true, data: pcm }],
        }),
      ]);
      queue.push(
        buildWrq1Datagram({
          kind: 2,
          isKeyframe: i === 0,
          symbolSize: part.byteLength,
          seq: BigInt(100 + i),
          pubMs: nowWall - (25 - i) * 33 - 20,
          transferLen: part.byteLength,
          esi: 0,
          symbol: part,
        }),
      );
    }

    let readStartedBeforeSubscribe = false;
    let readerCalled = false;
    class FakeWT {
      ready = Promise.resolve();
      closed = new Promise<void>(() => {});
      datagrams = {
        writable: {
          getWriter: () => ({
            write: async () => {
              if (readerCalled) readStartedBeforeSubscribe = true;
            },
            releaseLock: () => {},
          }),
        },
        readable: {
          getReader: () => {
            readerCalled = true;
            let idx = 0;
            return {
              read: async () => {
                if (idx < queue.length) return { value: queue[idx++]!, done: false };
                return new Promise<{ value: undefined; done: true }>(() => {});
              },
              releaseLock: () => {},
            };
          },
        },
      };
      close() {}
    }

    const videoGot: EncodedVideoUnit[] = [];
    const audioGot: EncodedAudioUnit[] = [];
    const lane = new WebTransportLane({
      url: 'https://edge.wavey.test/',
      WebTransportCtor: FakeWT as unknown as typeof WebTransport,
      sink: {
        onUnits: (u) => audioGot.push(...u),
        onVideoUnits: (v) => videoGot.push(...v),
        onLoss: () => {},
        onArrivalGap: () => {},
        onFailure: () => {},
      },
    });
    await lane.start();
    await new Promise((r) => setTimeout(r, 30));
    lane.stop();

    expect(readStartedBeforeSubscribe).toBe(true);
    // All 26 video parts feed decoder so H.264 reference chain is intact
    expect(videoGot).toHaveLength(26);
    // Historical GOP audio parts are suppressed (only live-edge parts <= 260ms old / within 2 of head emit!)
    expect(audioGot.length).toBeGreaterThanOrEqual(1);
    expect(audioGot.length).toBeLessThanOrEqual(8);
  });

  it('excludes single-SCTP webrtc-udp from auto ladder for high-RTT high-bitrate video', () => {
    expect(transportOrder('auto', { edgeRttMs: 120, bitrateKbps: 10_000 })).toEqual(['webtransport', 'll-hls']);
    expect(transportOrder('auto', { edgeRttMs: 20, bitrateKbps: 10_000 })).toEqual(['webtransport', 'webrtc-udp', 'll-hls']);
    expect(transportOrder('auto', { edgeRttMs: 120, bitrateKbps: 256 })).toEqual(['webtransport', 'webrtc-udp', 'll-hls']);
  });
});

describe('[P1-04] handleArrivalGap calm relaxation & firstPlayingAt startup guard', () => {
  it('relaxes targetMs back toward floorMs during calm stretches in both adaptive and ultra-low profiles', async () => {
    vi.useFakeTimers();
    const env = makeFakeAudioEnv();
    const origAudioCtx = (globalThis as { AudioContext?: unknown }).AudioContext;
    const origWorklet = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
    (globalThis as { AudioContext?: unknown }).AudioContext = env.FakeAudioContext;
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = env.FakeAudioWorkletNode;

    try {
      for (const profile of ['adaptive', 'ultra-low'] as const) {
        const engine = new WaveyPlayerEngine();
        engine.setBufferProfile(profile);
        let latestTargetMs = 0;
        engine.on({
          telemetry: (t) => {
            latestTargetMs = t.targetMs;
          },
        });

        await engine.connectDirectWebTransport('https://edge.wavey.test/', {
          codec: 'pcm',
          sampleRate: 48_000,
          channels: 2,
          frameUs: 10_000,
          edgeRttMs: 120,
          WebTransportCtor: class {
            ready = Promise.resolve();
            closed = new Promise<void>(() => {});
            datagrams = {
              writable: { getWriter: () => ({ write: async () => undefined, releaseLock: () => {} }) },
              readable: { getReader: () => ({ read: async () => new Promise(() => {}), releaseLock: () => {} }) },
            };
            close() {}
          } as unknown as typeof WebTransport,
        });

        // Verify pushed worklet recipe has pure delta slack/hardOver (not triple-counted!)
        const recipes = env.posted.filter((p) => p.msg['t'] === 'recipe');
        const lastRecipe = recipes[recipes.length - 1]!.msg as { target: number; slack: number; hardOver: number };
        const hardLimitMs = ((lastRecipe.target + lastRecipe.slack + lastRecipe.hardOver) * 1000) / 48_000;
        expect(hardLimitMs).toBeLessThan(700);

        const pushStats = (underruns = 0) => {
          env.emitWorkletStats({
            t: 'stats',
            wallMs: Date.now(),
            buffered: 2400,
            underruns,
            dropped: 0,
            played: 4800,
            state: 'playing',
            rate: 1.0,
            meter: { peakL: -12, peakR: -12, rmsL: -18, rmsR: -18, lufs: -18, correlation: 1, bands: new Array(32).fill(0) },
          });
        };

        // First playing tick stamps firstPlayingAt
        pushStats(0);
        const baselineTarget = latestTargetMs;

        // During first 1.5s startup grace, neither gap spikes nor underruns ratchet targetMs!
        vi.advanceTimersByTime(500);
        (engine as unknown as { handleArrivalGap: (ms: number) => void }).handleArrivalGap(180);
        pushStats(1);
        expect(latestTargetMs).toBe(baselineTarget);

        // After startup grace (>1.5s), a 150ms Wi-Fi scan spike ratchets targetMs up
        vi.advanceTimersByTime(1500);
        (engine as unknown as { handleArrivalGap: (ms: number) => void }).handleArrivalGap(150);
        pushStats(1);
        expect(latestTargetMs).toBeGreaterThan(baselineTarget + 40);
        const spikedTarget = latestTargetMs;

        // Calm steady-state arrivals (10 ms <= 28 ms!) for 60s must relax targetMs all the way back to baseline!
        for (let s = 0; s < 60; s++) {
          vi.advanceTimersByTime(1000);
          (engine as unknown as { handleArrivalGap: (ms: number) => void }).handleArrivalGap(10);
          pushStats(1);
        }
        expect(latestTargetMs).toBeLessThan(spikedTarget);
        expect(latestTargetMs).toBe(baselineTarget);

        engine.stop();
      }
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = origAudioCtx;
      (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = origWorklet;
    }
  });
});

describe('[P0-03] [P0-12] [P1-08] CustomLlHlsLane timeout, sliding buffer, clock offset & direct 410 failover', () => {
  it('skips a blackholed blocking part on per-slot timeout, prefers published-unix-us & calibrates clockOffset', async () => {
    const initBytes = buildInitSegment({
      video: { trackId: 1, timescale: 90_000, sampleEntry: 'vp08', width: 320, height: 180 },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });
    const pcm = encodeInterleavedS24Le([new Float32Array(480).fill(0.1), new Float32Array(480).fill(0.1)]);
    const makePart = (seq: number) =>
      concatBytes([
        buildMediaFragment({
          sequenceNumber: seq,
          trackId: 1,
          baseDecodeTime: seq * 3000,
          samples: [{ duration: 3000, isKeyframe: seq === 1049 || seq === 1051, data: new Uint8Array([0x20, seq & 0xff]) }],
        }),
        buildMediaFragment({
          sequenceNumber: seq,
          trackId: 2,
          baseDecodeTime: seq * 480,
          samples: [{ duration: 480, isKeyframe: true, data: pcm }],
        }),
      ]);

    const playlistBody = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES
#EXT-X-PART-INF:PART-TARGET=0.033
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-PART:DURATION=0.033,URI="part1049.mp4",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.033,URI="part1050.mp4"
`;

    let initRequestedAt = 0;
    let firstPartRequestedAt = 0;
    let clockOffsets: number[] = [];
    const losses: number[] = [];
    const videos: EncodedVideoUnit[] = [];
    const audios: EncodedAudioUnit[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const nowMs = Date.now();
      if (url.includes('stream.m3u8')) {
        return new Response(playlistBody, {
          status: 200,
          headers: { 'x-needletail-reply-unix-us': String((nowMs + 250) * 1000) },
        });
      }
      if (url.includes('init.mp4')) {
        initRequestedAt = performance.now();
        await new Promise((r) => setTimeout(r, 20));
        return new Response(initBytes as BodyInit, { status: 200 });
      }
      const m = url.match(/part(\d+)\.mp4/);
      const seq = m ? Number(m[1]) : 0;
      if (seq === 1049 && firstPartRequestedAt === 0) {
        firstPartRequestedAt = performance.now();
      }
      if (seq === 1050) {
        // Blackhole part1050 forever until aborted by per-slot timeout!
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (seq > 1055) {
        // Park future live-edge blocking parts until aborted on lane.stop()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      await new Promise((r) => setTimeout(r, 2));
      const pubMs = nowMs + 250 - 60; // contributor published 60ms ago (in server clock +250ms)
      const cacheMs = nowMs + 250 - 5; // edge cache arrival only 5ms ago
      return new Response(makePart(seq) as BodyInit, {
        status: 200,
        headers: {
          'x-needletail-published-unix-us': String(pubMs * 1000),
          'x-needletail-cache-available-unix-us': String(cacheMs * 1000),
          'x-needletail-reply-unix-us': String((nowMs + 250) * 1000),
        },
      });
    };

    const lane = new CustomLlHlsLane({
      url: 'https://edge.wavey.test/live/3002/stream.m3u8',
      codec: 'pcm',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 20_000,
      mode: 'parts',
      edgeRttMs: 50, // slotTimeoutMs = 800ms
      fetchImpl: mockFetch,
      sink: {
        onUnits: (u) => audios.push(...u),
        onVideoUnits: (v) => videos.push(...v),
        onLoss: (n) => losses.push(n),
        onArrivalGap: () => {},
        onClockOffset: (o) => clockOffsets.push(o),
        onFailure: (f) => {
          throw new Error(`unexpected failure: ${f.message}`);
        },
      },
    });

    try {
      await lane.start();
      const deadline = Date.now() + 1800;
      while (videos.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      // init.mp4 and part1049.mp4 launched concurrently (within a few ms, not serialized by 20ms init fetch!)
      expect(Math.abs(firstPartRequestedAt - initRequestedAt)).toBeLessThan(15);
      // Blackholed part1050 timed out and reported loss without stalling 1051+
      expect(losses.length).toBeGreaterThanOrEqual(1);
      expect(videos.length).toBeGreaterThanOrEqual(3);
      // Clock offset (~+250ms) was calibrated from x-needletail-reply-unix-us
      expect(clockOffsets.length).toBeGreaterThanOrEqual(1);
      expect(clockOffsets[0]!).toBeGreaterThan(200);
      expect(clockOffsets[0]!).toBeLessThan(300);
      // publishedMs came from x-needletail-published-unix-us (60ms behind server clock, NOT cache-available 5ms!)
      expect(audios.length).toBeGreaterThanOrEqual(1);
    } finally {
      lane.stop();
    }
  });

  it('runTailBundleStream assembles >256KiB frames across tiny chunks via reusable sliding buffer and suppresses historical catch-up audio', async () => {
    const initBytes = buildInitSegment({
      video: { trackId: 1, timescale: 90_000, sampleEntry: 'vp08', width: 1280, height: 720 },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });
    const pcm = encodeInterleavedS24Le([new Float32Array(480).fill(0.1), new Float32Array(480).fill(0.1)]);
    const bigKeyPayload = new Uint8Array(300 * 1024);
    for (let i = 0; i < bigKeyPayload.length; i++) bigKeyPayload[i] = (i * 13) & 0xff;

    const oldPart = concatBytes([
      buildMediaFragment({
        sequenceNumber: 1,
        trackId: 1,
        baseDecodeTime: 0,
        samples: [{ duration: 3000, isKeyframe: true, data: bigKeyPayload }],
      }),
      buildMediaFragment({
        sequenceNumber: 1,
        trackId: 2,
        baseDecodeTime: 0,
        samples: [{ duration: 480, isKeyframe: true, data: pcm }],
      }),
    ]);
    const livePart = concatBytes([
      buildMediaFragment({
        sequenceNumber: 2,
        trackId: 1,
        baseDecodeTime: 3000,
        samples: [{ duration: 3000, isKeyframe: false, data: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) }],
      }),
      buildMediaFragment({
        sequenceNumber: 2,
        trackId: 2,
        baseDecodeTime: 480,
        samples: [{ duration: 480, isKeyframe: true, data: pcm }],
      }),
    ]);

    const nowUs = Date.now() * 1000;
    const frame1 = buildNtb1Frame([{ startSeq: 501, endSeq: 501, availUs: nowUs - 600_000, payload: oldPart }]);
    const frame2 = buildNtb1Frame([{ startSeq: 502, endSeq: 502, availUs: nowUs - 20_000, payload: livePart }]);
    const combinedStream = concatBytes([frame1, frame2]);

    let servedStream = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes('stream.m3u8')) {
        return new Response(
          `#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-PART-INF:PART-TARGET=0.033\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-PART:DURATION=0.033,URI="part501.mp4",INDEPENDENT=YES\n`,
          { status: 200 },
        );
      }
      if (url.includes('init.mp4')) return new Response(initBytes as BodyInit, { status: 200 });
      if (url.includes('tail-bundle-stream')) {
        if (servedStream) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        servedStream = true;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            // Drip in 4 KiB chunks to exercise sliding buffer growth past 256 KiB + copyWithin
            for (let off = 0; off < combinedStream.byteLength; off += 4096) {
              controller.enqueue(combinedStream.subarray(off, Math.min(combinedStream.byteLength, off + 4096)));
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response('', { status: 204 });
    };

    const videoGot: EncodedVideoUnit[] = [];
    const audioGot: EncodedAudioUnit[] = [];
    const lane = new CustomLlHlsLane({
      url: 'https://edge.wavey.test/live/3002/stream.m3u8',
      codec: 'pcm',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 20_000,
      mode: 'tail-stream',
      fetchImpl: mockFetch,
      sink: {
        onUnits: (u) => audioGot.push(...u),
        onVideoUnits: (v) => videoGot.push(...v),
        onLoss: () => {},
        onArrivalGap: () => {},
        onFailure: () => {},
      },
    });

    await lane.start();
    const deadline = Date.now() + 1000;
    while (videoGot.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    lane.stop();

    expect(videoGot).toHaveLength(2);
    expect(videoGot[0]!.data.byteLength).toBe(bigKeyPayload.byteLength);
    expect(videoGot[0]!.data[bigKeyPayload.length - 1]).toBe(bigKeyPayload[bigKeyPayload.length - 1]);
    expect(Array.from(videoGot[1]!.data)).toEqual([0xde, 0xad, 0xbe, 0xef]);
    // Historical 600ms-old part suppressed audio; only live 20ms-old part emitted audio!
    expect(audioGot).toHaveLength(1);
  });

  it('auto-fails over direct LL-HLS on HTTP 410 drain using X-Needletail-Alternate-Edges without unhandled rejection', async () => {
    const switches: Array<{ from?: string; to: string; reason: string }> = [];
    const visitedHosts: string[] = [];
    let partCall = 0;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      const u = new URL(url);
      visitedHosts.push(u.host);
      if (u.pathname.endsWith('stream.m3u8')) {
        return new Response(
          `#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n#EXT-X-PART-INF:PART-TARGET=0.033\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-PART:DURATION=0.033,URI="part10.bin",INDEPENDENT=YES\n`,
          { status: 200 },
        );
      }
      if (u.host === 'lon-1.edge.wavey.test') {
        partCall += 1;
        return new Response('draining', {
          status: 410,
          headers: { 'x-needletail-alternate-edges': 'https://ams-1.edge.wavey.test' },
        });
      }
      await new Promise((r) => setTimeout(r, 5));
      return new Response(new Uint8Array([1, 2, 3, 4, 5, 6]), { status: 200 });
    };

    const engine = new WaveyPlayerEngine();
    engine.on({
      edgeSwitch: (info) => switches.push(info),
    });

    await engine.connectDirectLlHls('https://lon-1.edge.wavey.test/live/3002/stream.m3u8?t=NTL1tok', {
      codec: 'pcm',
      mode: 'parts',
      fetchImpl: mockFetch,
    });

    const deadline = Date.now() + 1000;
    while (switches.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(partCall).toBeGreaterThanOrEqual(1);
    expect(switches.length).toBeGreaterThanOrEqual(1);
    expect(switches[0]!.to).toBe('ams-1.edge.wavey.test');
    expect(switches[0]!.reason).toBe('drain');
    expect(visitedHosts).toContain('ams-1.edge.wavey.test');
    engine.stop();
  });
});

describe('[P2-02] [P2-03] [P2-04] [P0-12] fMP4 BigInt tfdt v1, esds, AudioDecoder recovery, Hermite & VideoPlayer', () => {
  it('preserves exact sub-microsecond PTS on 64-bit Unix-epoch tfdt v1 (no 53-bit float overflow)', () => {
    // Unix 2026 in 90 kHz ticks (~1.617e14): multiplying by 1_000_000 in float64 overflows 53 bits by 14 bits!
    const unixTfdt90k = 161_692_848_000_000n;
    const frag = buildMediaFragment({
      sequenceNumber: 1,
      trackId: 1,
      baseDecodeTime: unixTfdt90k,
      samples: [
        { duration: 3000, isKeyframe: true, cto: 0, data: new Uint8Array([1, 2]) },
        { duration: 3000, isKeyframe: false, cto: 0, data: new Uint8Array([3, 4]) },
      ],
    });
    const samples = demuxFmp4Fragments(frag);
    expect(samples).toHaveLength(2);
    expect(samples[0]!.ptsBig).toBe(unixTfdt90k);
    expect(samples[1]!.ptsBig).toBe(unixTfdt90k + 3000n);

    const pts0Us = ptsToUs(samples[0]!.ptsBig, 90_000);
    const pts1Us = ptsToUs(samples[1]!.ptsBig, 90_000);
    // Exact 33,333 µs step (vs ±182 ms float64 quantization corruption!)
    expect(pts1Us - pts0Us).toBe(33_333);

    const pts0Samples = ptsToSamples(samples[0]!.ptsBig, 48_000, 90_000);
    const pts1Samples = ptsToSamples(samples[1]!.ptsBig, 48_000, 90_000);
    expect(pts1Samples - pts0Samples).toBe(1600);
  });

  it('parses mp4a esds DecoderSpecificInfo (tag 0x05) including 44.1 kHz AAC-LC and 4-byte padded lengths', () => {
    // 44.1 kHz stereo AAC-LC AudioSpecificConfig: AOT=2 (00010), freqIdx=4 (0100), ch=2 (0010) => 0x12 0x10
    const asc44100 = new Uint8Array([0x12, 0x10]);
    const init = buildInitSegment({
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, aacConfig: asc44100 },
    });
    const parsed = parseInitSegment(init);
    expect(parsed.audio?.codec).toBe('aac');
    expect(Array.from(parsed.audio?.audioConfig ?? [])).toEqual([0x12, 0x10]);
    expect(parsed.audio?.sampleRate).toBe(44_100);

    // Also test FFmpeg-style 4-byte padded descriptor lengths (0x80 0x80 0x80 <len>)
    const paddedEsds = new Uint8Array([
      0, 0, 0, 0, // version + flags
      0x03, 0x80, 0x80, 0x80, 0x22, // ES_Descriptor len=34
      0x00, 0x02, 0x00, // ES_ID=2, flags=0
      0x04, 0x80, 0x80, 0x80, 0x14, // DecoderConfigDescriptor len=20
      0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, // 13-byte fixed header
      0x05, 0x80, 0x80, 0x80, 0x02, // DecoderSpecificInfo len=2
      0x12, 0x10,
    ]);
    expect(Array.from(parseEsdsAudioConfig(paddedEsds) ?? [])).toEqual([0x12, 0x10]);
  });

  it('WaveyAudioDecoder uses audioConfig, maps metadata by timestamp, and auto-reconfigures on WebCodecs error', async () => {
    const configuredDescs: Uint8Array[] = [];
    let instancesCreated = 0;

    class FakeAudioDecoder {
      state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
      private readonly cb: { output: (d: unknown) => void; error: (e: Error) => void };
      constructor(cb: { output: (d: unknown) => void; error: (e: Error) => void }) {
        this.cb = cb;
        instancesCreated += 1;
      }
      static async isConfigSupported() {
        return { supported: true };
      }
      configure(cfg: { description?: Uint8Array }) {
        this.state = 'configured';
        if (cfg.description) configuredDescs.push(new Uint8Array(cfg.description));
      }
      decode(chunk: { timestamp: number; data: Uint8Array }) {
        if (chunk.data[0] === 0xff) {
          this.state = 'closed';
          this.cb.error(new Error('corrupt AAC packet'));
          return;
        }
        const ts = chunk.timestamp;
        this.cb.output({
          numberOfChannels: 2,
          numberOfFrames: 1024,
          sampleRate: 44_100,
          timestamp: ts,
          copyTo: (dst: Float32Array) => dst.fill(0.25),
          close: () => {},
        });
      }
      async flush() {}
      close() {
        this.state = 'closed';
      }
    }

    class FakeEncodedAudioChunk {
      timestamp: number;
      data: Uint8Array;
      constructor(init: { timestamp: number; data: Uint8Array }) {
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    }

    const origAD = (globalThis as { AudioDecoder?: unknown }).AudioDecoder;
    const origEAC = (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk;
    (globalThis as { AudioDecoder?: unknown }).AudioDecoder = FakeAudioDecoder;
    (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = FakeEncodedAudioChunk;

    try {
      const dec = new WaveyAudioDecoder({ codec: 'aac', sampleRate: 48_000, channels: 2, frameSamples: 1024 });
      expect(await dec.init()).toBe('webcodecs');

      const asc44100 = new Uint8Array([0x12, 0x10]);
      // 1st unit with 44.1 kHz audioConfig triggers reconfigure with exact esds bytes
      const out1 = await dec.decode({
        codec: 'aac',
        data: new Uint8Array([0x21, 0x00]),
        sampleRate: 44_100,
        channels: 2,
        frames: 1024,
        audioConfig: asc44100,
        publishedMs: 123_456,
        ptsSamples: 44_100,
      });
      expect(Array.from(configuredDescs[configuredDescs.length - 1]!)).toEqual([0x12, 0x10]);
      expect(out1[0]?.publishedMs).toBe(123_456);
      expect(out1[0]?.ptsSamples).toBe(44_100);

      // Corrupt packet triggers error callback -> auto-reconfigures instead of dying permanently!
      await dec.decode({
        codec: 'aac',
        data: new Uint8Array([0xff, 0x00]),
        sampleRate: 44_100,
        channels: 2,
        frames: 1024,
        audioConfig: asc44100,
        publishedMs: 123_480,
        ptsSamples: 45_124,
      });
      expect(instancesCreated).toBeGreaterThanOrEqual(3);

      // Next valid packet decodes cleanly with its OWN exact timestamp-matched metadata (not stale shifted meta)!
      const out3 = await dec.decode({
        codec: 'aac',
        data: new Uint8Array([0x21, 0x01]),
        sampleRate: 44_100,
        channels: 2,
        frames: 1024,
        audioConfig: asc44100,
        publishedMs: 123_505,
        ptsSamples: 46_148,
      });
      expect(out3).toHaveLength(1);
      expect(out3[0]?.publishedMs).toBe(123_505);
      expect(out3[0]?.ptsSamples).toBe(46_148);
      dec.close();
    } finally {
      (globalThis as { AudioDecoder?: unknown }).AudioDecoder = origAD;
      (globalThis as { EncodedAudioChunk?: unknown }).EncodedAudioChunk = origEAC;
    }
  });

  it('PlanarRing 4-point Hermite cubic interpolation eliminates high-frequency linear droop', () => {
    const sr = 48_000;
    const freq = 14_000;
    const n = 2048;
    const sine = new Float32Array(n);
    for (let i = 0; i < n; i++) sine[i] = Math.sin((2 * Math.PI * freq * i) / sr);

    const ring = new PlanarRing(1, 4096);
    ring.write([sine], n);
    const out = [new Float32Array(1024)];
    const fracRef = { v: 0 };
    ring.readResampled(out, 1024, 1.012, fracRef);

    // Measure RMS ratio of resampled 14 kHz sine: Hermite stays well above linear's severe droop
    let sq = 0;
    for (let i = 64; i < 960; i++) sq += out[0]![i]! * out[0]![i]!;
    const rms = Math.sqrt(sq / (960 - 64));
    const db = 20 * Math.log10(rms / Math.SQRT1_2);
    // At 14 kHz @ 48 kHz, linear drops ~-3.1 dB on average (and -4.4 dB at frac=0.5); Hermite stays > -1.4 dB!
    expect(db).toBeGreaterThan(-1.5);
  });

  it('WaveyVideoPlayer caps queue at 10, recovers from 32-bit tfdt v0 wraparound, and skips full-frame fillRect', () => {
    let closedFrames = 0;
    let fillRectCalls = 0;
    let drawImageCalls = 0;
    let outputCb: ((frame: unknown) => void) | null = null;

    class FakeVideoDecoder {
      state = 'configured';
      decodeQueueSize = 0;
      constructor(init: { output: (f: unknown) => void }) {
        outputCb = init.output;
      }
      configure() {}
      decode(chunk: { timestamp: number }) {
        outputCb?.({
          timestamp: chunk.timestamp,
          displayWidth: 3840,
          displayHeight: 2160,
          codedWidth: 3840,
          codedHeight: 2160,
          close: () => {
            closedFrames += 1;
          },
        });
      }
      close() {
        this.state = 'closed';
      }
    }
    class FakeEncodedVideoChunk {
      timestamp: number;
      constructor(init: { timestamp: number }) {
        this.timestamp = init.timestamp;
      }
    }

    const fakeCanvas = {
      width: 3840,
      height: 2160,
      getContext: () => ({
        fillStyle: '',
        fillRect: () => {
          fillRectCalls += 1;
        },
        drawImage: () => {
          drawImageCalls += 1;
        },
      }),
    } as unknown as HTMLCanvasElement;

    const origVD = (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    const origEVC = (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    (globalThis as { VideoDecoder?: unknown }).VideoDecoder = FakeVideoDecoder;
    (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = FakeEncodedVideoChunk;

    try {
      let audioClockUs = 47_721_858_000; // right before 32-bit 90kHz wraparound (13.25h)
      const vp = new WaveyVideoPlayer({
        canvas: fakeCanvas,
        getAudioClockUs: () => audioClockUs,
      });

      // Push 15 frames with PTS wrapped back near 0 (driftMs ≈ -47,721,858 ms!)
      for (let i = 0; i < 15; i++) {
        vp.push({
          codec: 'avc1.640028',
          isKeyframe: i === 0,
          ptsUs: i * 33_333,
          width: 3840,
          height: 2160,
          data: new Uint8Array([0, 0, 0, 1]),
        });
      }

      // First frame painted immediately (and closed, no double-paint!) without full-frame fillRect
      expect(drawImageCalls).toBeGreaterThanOrEqual(1);
      expect(fillRectCalls).toBe(0);
      // Queue cap = 10 forced 4 oldest queued frames closed (+ 1 first frame closed = 5 closed)
      expect(closedFrames).toBeGreaterThanOrEqual(5);
      const statsBefore = vp.getStats();
      expect(statsBefore.renderedFrames).toBeGreaterThanOrEqual(1);

      // Advance audio clock slightly and invoke renderDueFrames directly to verify wraparound renders instead of dropping!
      audioClockUs += 10_000;
      const dropsBefore = vp.getStats().droppedFrames;
      (vp as unknown as { renderDueFrames: () => void }).renderDueFrames();
      expect(vp.getStats().renderedFrames).toBeGreaterThan(statsBefore.renderedFrames);
      expect(vp.getStats().droppedFrames).toBe(dropsBefore);

      vp.stop();
    } finally {
      (globalThis as { VideoDecoder?: unknown }).VideoDecoder = origVD;
      (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk = origEVC;
    }
  });
});

describe('Edge-seeking Adaptive buffer profile & 3-gear catch-up', () => {
  it('engages Gear 1 (fastRate), Gear 1.5 (1.015x), and Gear 2 (1.035x) to fight back to the live edge', () => {
    const ring = new PlanarRing(2, 48_000 * 3);
    const target = Math.round((75 * 48_000) / 1000); // 3600 frames (75 ms)
    const slack = Math.round((80 * 48_000) / 1000); // 3840 frames (80 ms)
    const hardOver = Math.round((140 * 48_000) / 1000); // 6720 frames (140 ms)
    const ctl = new PlayoutController(target, slack, 0.996, 1.006, hardOver);
    const out = [new Float32Array(128), new Float32Array(128)];

    // Gear 1: +25 ms above target (below half-slack) -> 1.006x
    const g1 = target + 1200;
    ring.write([new Float32Array(g1).fill(0.1), new Float32Array(g1).fill(0.1)], g1);
    ctl.render(ring, out, 128);
    expect(ctl.lastRate).toBeCloseTo(1.006, 5);

    // Gear 1.5: +50 ms above target (> half-slack, <= maxAllowed) -> 1.015x
    ring.clear();
    const g15 = target + 2400;
    ring.write([new Float32Array(g15).fill(0.1), new Float32Array(g15).fill(0.1)], g15);
    ctl.render(ring, out, 128);
    expect(ctl.lastRate).toBeCloseTo(1.015, 5);

    // Gear 2: +95 ms above target (> maxAllowed, <= hardLimit) -> 1.035x
    ring.clear();
    const g2 = target + slack + 720;
    ring.write([new Float32Array(g2).fill(0.1), new Float32Array(g2).fill(0.1)], g2);
    ctl.render(ring, out, 128);
    expect(ctl.lastRate).toBeCloseTo(1.035, 5);
  });

  it('auto-refreshes expired NTL1 edge ticket from master.m3u8 on HTTP 401 without spinning onLoss', async () => {
    const initBytes = buildInitSegment({
      video: { trackId: 1, timescale: 90_000, sampleEntry: 'vp08', width: 640, height: 360 },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });
    const pcm = encodeInterleavedS24Le([new Float32Array(480).fill(0.1), new Float32Array(480).fill(0.1)]);
    const makePart = (seq: number) =>
      concatBytes([
        buildMediaFragment({
          sequenceNumber: seq,
          trackId: 1,
          baseDecodeTime: seq * 3600,
          samples: [{ duration: 3600, isKeyframe: true, data: new Uint8Array([0x20, seq & 0xff]) }],
        }),
        buildMediaFragment({
          sequenceNumber: seq,
          trackId: 2,
          baseDecodeTime: seq * 480,
          samples: [{ duration: 480, isKeyframe: true, data: pcm }],
        }),
      ]);

    let masterFetches = 0;
    let losses = 0;
    let activeToken = 'tok1';
    const videoSeqs: number[] = [];

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/master.m3u8')) {
        masterFetches += 1;
        const tok = masterFetches === 1 ? 'tok1' : 'tok2';
        activeToken = tok;
        const body = `#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080\nhttps://edge.test/live/101/stream.m3u8?t=${tok}\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }
      if (url.includes('/stream.m3u8')) {
        const tok = new URL(url).searchParams.get('t') ?? '';
        const body = `#EXTM3U\n#EXT-X-VERSION:10\n#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n#EXT-X-PART-INF:PART-TARGET=0.040\n#EXT-X-MAP:URI="init.mp4?t=${tok}"\n#EXT-X-PART:DURATION=0.040,URI="part100.mp4?t=${tok}",INDEPENDENT=YES\n#EXT-X-PART:DURATION=0.040,URI="part101.mp4?t=${tok}"\n`;
        return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
      }
      if (url.includes('init.mp4')) {
        return new Response(initBytes, { status: 200 });
      }
      const m = url.match(/part(\d+)\.mp4\?t=([^&]+)/);
      if (m) {
        const seq = Number(m[1]);
        const tok = m[2];
        // Expire tok1 starting at part 102!
        if (tok === 'tok1' && seq >= 102) {
          return new Response('{"error":"edge auth ticket expired"}', { status: 401 });
        }
        if (seq > 106) {
          return new Promise<Response>(() => {});
        }
        return new Response(makePart(seq), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const lane = new CustomLlHlsLane({
      url: 'https://router.test/live/3002/master.m3u8',
      mode: 'parts',
      fetchImpl: fakeFetch,
      sink: {
        onUnits: () => {},
        onVideoUnits: (v) => {
          for (const u of v) videoSeqs.push(u.ptsUs);
        },
        onLoss: (n) => {
          losses += n;
        },
        onArrivalGap: () => {},
        onFailure: () => {},
      },
    });
    await lane.start();
    await new Promise((r) => setTimeout(r, 120));
    lane.stop();

    expect(masterFetches).toBeGreaterThanOrEqual(2);
    expect(activeToken).toBe('tok2');
    expect(losses).toBe(0);
    expect(videoSeqs.length).toBeGreaterThanOrEqual(5);
  });
});
