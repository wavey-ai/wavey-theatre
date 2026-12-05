import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import {
  Aep1Reassembler,
  AudioPayloadKind,
  AudioSampleFormat,
  CustomLlHlsLane,
  PlanarRing,
  PlayoutController,
  WaveyAudioDecoder,
  WebRtcUdpLane,
  WebTransportLane,
  buildBlockingReloadUrl,
  buildWorkletSource,
  decodeInterleavedPcm,
  encodeInterleavedS24Le,
  encodeSourceDatagram,
  extractAudioFrames,
  parseAep1,
  parseMediaPlaylist,
  resolvePartUrl,
  subscriptionMessage,
  transportOrder,
  type EncodedAudioUnit,
  type OpusWasmModule,
} from '../src/index';

function makeTestDatagram(payload: Uint8Array, kind = AudioPayloadKind.Opus, frames = 48): Uint8Array {
  return encodeSourceDatagram({
    shard: {
      payloadKind: kind,
      sampleFormat: kind === AudioPayloadKind.Pcm ? AudioSampleFormat.S24Le : AudioSampleFormat.Unspecified,
      flags: 0,
      sessionId: '1764900000000000000',
      configGeneration: 1,
      sampleRate: 48_000,
      frameCount: frames,
      epochId: 1n,
      ptsSamples: 48_000n,
      groupId: 1,
      groupIndex: 0,
      groupCount: 1,
      channelStart: 0,
      channelCount: 2,
      fragmentIndex: 0,
      fragmentCount: 1,
      payloadOffset: 0,
      groupPayloadLen: payload.byteLength,
    },
    payload,
    symbolSize: 72 + payload.byteLength,
    blockId: 10,
  });
}

describe('AEP1 binary protocol & reassembler', () => {
  it('encodes, parses, verifies CRC-32, and catches tampering', () => {
    const raw = makeTestDatagram(new Uint8Array([1, 2, 3, 4]));
    const parsed = parseAep1(raw, true);
    expect(parsed.role).toBe('source');
    if (parsed.role === 'source') {
      expect(parsed.shard.frameCount).toBe(48);
      expect(Array.from(parsed.payload)).toEqual([1, 2, 3, 4]);
    }
    const bad = new Uint8Array(raw);
    bad[bad.length - 1]! ^= 0xff;
    expect(() => parseAep1(bad, true)).toThrow(/CRC-32/);
  });

  it('builds WAVEY-AUDIO-EPOCH/2 subscription with session and NTL1 ticket', () => {
    const text = new TextDecoder().decode(subscriptionMessage('1764900000000000000', 'NTL1abc'));
    expect(text).toBe('WAVEY-AUDIO-EPOCH/2 1764900000000000000 NTL1abc');
  });

  it('reassembles multi-fragment AEP1 epochs', () => {
    const r = new Aep1Reassembler();
    const part0 = encodeSourceDatagram({
      shard: {
        payloadKind: AudioPayloadKind.Opus,
        sampleFormat: AudioSampleFormat.Unspecified,
        flags: 0,
        sessionId: '1764900000000000000',
        configGeneration: 1,
        sampleRate: 48_000,
        frameCount: 48,
        epochId: 5n,
        ptsSamples: 240n,
        groupId: 1,
        groupIndex: 0,
        groupCount: 1,
        channelStart: 0,
        channelCount: 2,
        fragmentIndex: 0,
        fragmentCount: 2,
        sourceIndex: 0,
        sourceCount: 2,
        payloadOffset: 0,
        groupPayloadLen: 6,
      },
      payload: new Uint8Array([10, 20, 30]),
      symbolSize: 80,
      blockId: 5,
    });
    const part1 = encodeSourceDatagram({
      shard: {
        payloadKind: AudioPayloadKind.Opus,
        sampleFormat: AudioSampleFormat.Unspecified,
        flags: 0,
        sessionId: '1764900000000000000',
        configGeneration: 1,
        sampleRate: 48_000,
        frameCount: 48,
        epochId: 5n,
        ptsSamples: 240n,
        groupId: 1,
        groupIndex: 0,
        groupCount: 1,
        channelStart: 0,
        channelCount: 2,
        fragmentIndex: 1,
        fragmentCount: 2,
        sourceIndex: 1,
        sourceCount: 2,
        payloadOffset: 3,
        groupPayloadLen: 6,
      },
      payload: new Uint8Array([40, 50, 60]),
      symbolSize: 80,
      blockId: 5,
    });
    expect(r.push(part0)).toHaveLength(0);
    const epochs = r.push(part1);
    expect(epochs).toHaveLength(1);
    expect(Array.from(epochs[0]!.payload)).toEqual([10, 20, 30, 40, 50, 60]);
  });
});

describe('Transport ladder & WebRTC Unreliable UDP / WebTransport / Custom LL-HLS', () => {
  it('orders auto transport from lowest latency to broadest fallback', () => {
    expect(transportOrder('auto')).toEqual(['webtransport', 'webrtc-udp', 'll-hls']);
    expect(transportOrder('webrtc-udp')).toEqual(['webrtc-udp']);
  });

  it('WebRTC Unreliable UDP lane negotiates WHEP SDP with ordered=false maxRetransmits=0 and receives AEP1 datagrams', async () => {
    let createdOpts: RTCDataChannelInit | undefined;
    let sentSub: Uint8Array | undefined;
    let authSeen: string | undefined;
    let dcRef: { onopen?: () => void; onmessage?: (e: { data: ArrayBuffer }) => void; readyState: string; send: (b: ArrayBuffer) => void; close: () => void } | undefined;

    class FakePC {
      iceGatheringState = 'complete';
      connectionState = 'connected';
      localDescription: { sdp: string } | null = null;
      onconnectionstatechange: (() => void) | null = null;
      createDataChannel(_label: string, opts?: RTCDataChannelInit) {
        createdOpts = opts;
        const dc = {
          binaryType: 'arraybuffer',
          readyState: 'open',
          onopen: undefined as (() => void) | undefined,
          onmessage: undefined as ((e: { data: ArrayBuffer }) => void) | undefined,
          onerror: undefined as (() => void) | undefined,
          onclose: undefined as (() => void) | undefined,
          send(b: ArrayBuffer) {
            sentSub = new Uint8Array(b);
          },
          close() {
            this.readyState = 'closed';
          },
        };
        dcRef = dc;
        return dc as unknown as RTCDataChannel;
      }
      async createOffer() {
        return { type: 'offer' as const, sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' };
      }
      async setLocalDescription(desc: RTCSessionDescriptionInit) {
        this.localDescription = { sdp: desc.sdp ?? '' };
      }
      async setRemoteDescription() {
        setTimeout(() => dcRef?.onopen?.(), 0);
      }
      addEventListener() {}
      removeEventListener() {}
      close() {}
    }

    const received: EncodedAudioUnit[] = [];
    const lane = new WebRtcUdpLane({
      url: 'https://lon-edge-1.wve7kk8xfx.ntc.wavey.io:19444/rtc/2001',
      aep1SessionId: '1764900000000000000',
      edgeTicket: 'NTL1testticket',
      RTCPeerConnectionCtor: FakePC as unknown as typeof RTCPeerConnection,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        authSeen = (init?.headers as Record<string, string>)['Authorization'];
        return new Response('v=0\r\ns=answer\r\n', { status: 201 });
      }) as typeof fetch,
      sink: {
        onUnits: (u) => received.push(...u),
        onLoss: () => {},
        onArrivalGap: () => {},
        onFailure: () => {},
      },
    });

    await lane.start();
    expect(createdOpts).toEqual({ ordered: false, maxRetransmits: 0 });
    expect(authSeen).toBe('Bearer NTL1testticket');
    expect(new TextDecoder().decode(sentSub)).toBe('WAVEY-AUDIO-EPOCH/2 1764900000000000000 NTL1testticket');

    const dgram = makeTestDatagram(new Uint8Array([0xaa, 0xbb, 0xcc]), AudioPayloadKind.Opus, 48);
    dcRef!.onmessage!({ data: dgram.buffer.slice(dgram.byteOffset, dgram.byteOffset + dgram.byteLength) as ArrayBuffer });

    expect(received).toHaveLength(1);
    expect(received[0]!.codec).toBe('opus-custom');
    expect(received[0]!.frames).toBe(48);
    lane.stop();
  });

  it('WebTransport lane sends WAVEY-AUDIO-EPOCH/2 and receives 1 ms Opus Custom AEP1 datagrams', async () => {
    const dgram = makeTestDatagram(new Uint8Array([9, 8, 7]), AudioPayloadKind.Opus, 48);
    let wroteSub: Uint8Array | undefined;
    let delivered = false;

    class FakeWT {
      ready = Promise.resolve();
      closed = new Promise<void>(() => {});
      datagrams = {
        writable: {
          getWriter: () => ({
            write: async (v: Uint8Array) => {
              wroteSub = v;
            },
            releaseLock: () => {},
          }),
        },
        readable: {
          getReader: () => ({
            read: async () => {
              if (!delivered) {
                delivered = true;
                return { value: dgram, done: false };
              }
              return new Promise<{ value: undefined; done: true }>(() => {});
            },
            releaseLock: () => {},
          }),
        },
      };
      close() {}
    }

    const received: EncodedAudioUnit[] = [];
    const lane = new WebTransportLane({
      url: 'https://lon-edge-1.wve7kk8xfx.ntc.wavey.io:19444/wt/2001',
      aep1SessionId: '1764900000000000000',
      edgeTicket: 'NTL1wt',
      WebTransportCtor: FakeWT as unknown as typeof WebTransport,
      sink: {
        onUnits: (u) => received.push(...u),
        onLoss: () => {},
        onArrivalGap: () => {},
        onFailure: () => {},
      },
    });
    await lane.start();
    await new Promise((r) => setTimeout(r, 15));
    expect(new TextDecoder().decode(wroteSub)).toBe('WAVEY-AUDIO-EPOCH/2 1764900000000000000 NTL1wt');
    expect(received).toHaveLength(1);
    expect(received[0]!.codec).toBe('opus-custom');
    lane.stop();
  });

  it('Custom LL-HLS parses partial segments, preserves NTL1 tickets, and handles HTTP 410 drain', async () => {
    const m3u8 = `#EXTM3U
#EXT-X-VERSION:9
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=0.06
#EXT-X-PART-INF:PART-TARGET=0.020
#EXT-X-MEDIA-SEQUENCE:42
#EXT-X-PROGRAM-DATE-TIME:2026-12-05T09:00:00.000Z
#EXT-X-PART:DURATION=0.020,URI="p42_0.pcm",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.020,URI="p42_1.pcm"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="p42_2.pcm"
`;
    const parsed = parseMediaPlaylist(m3u8);
    expect(parsed.canBlockReload).toBe(true);
    expect(parsed.parts).toHaveLength(2);
    expect(parsed.parts[0]!.msn).toBe(42);
    expect(parsed.parts[1]!.part).toBe(1);
    expect(parsed.preloadHint?.uri).toBe('p42_2.pcm');

    const playlistUrl = 'https://lon-edge-1.wve7kk8xfx.ntc.wavey.io:19444/live/2001/index.m3u8?t=NTL1secret';
    expect(buildBlockingReloadUrl(playlistUrl, 42, 2)).toContain('t=NTL1secret');
    expect(buildBlockingReloadUrl(playlistUrl, 42, 2)).toContain('_HLS_msn=42');
    expect(resolvePartUrl(playlistUrl, 'p42_0.pcm')).toBe('https://lon-edge-1.wve7kk8xfx.ntc.wavey.io:19444/live/2001/p42_0.pcm?t=NTL1secret');

    // SoundKit SKT2 extraction
    const skt = new Uint8Array(12 + 4);
    skt.set([0x53, 0x4b, 0x54, 0x32], 0);
    new DataView(skt.buffer).setUint32(8, 4, true);
    skt.set([1, 2, 3, 4], 12);
    const frames = extractAudioFrames(skt, 'opus', 48_000, 2, 10_000);
    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0]!.data)).toEqual([1, 2, 3, 4]);

    // Verify 410 drain notifies alternates
    let drainAlt: string[] | undefined;
    const lane = new CustomLlHlsLane({
      url: playlistUrl,
      codec: 'pcm',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 20_000,
      fetchImpl: (async () =>
        new Response('draining', {
          status: 410,
          headers: { 'x-needletail-alternate-edges': 'https://ams-edge-1.ntc.wavey.io:19444' },
        })) as typeof fetch,
      sink: {
        onUnits: () => {},
        onLoss: () => {},
        onArrivalGap: () => {},
        onFailure: (f) => {
          if (f.kind === 'drain') drainAlt = f.alternates;
        },
      },
    });
    await expect(lane.start()).rejects.toThrow(/draining/);
    expect(drainAlt).toEqual(['https://ams-edge-1.ntc.wavey.io:19444']);
  });
});

describe('Opus 1 ms Custom Player, Lossless 24-bit PCM, and AudioWorklet metering', () => {
  it('round-trips lossless 24-bit S24LE PCM and decodes 1 ms Opus Custom via WASM hook + PLC', async () => {
    const chL = new Float32Array([0.5, -0.25, 0.75, 0]);
    const chR = new Float32Array([-0.5, 0.25, -0.75, 0.125]);
    const s24 = encodeInterleavedS24Le([chL, chR]);
    const [outL, outR] = decodeInterleavedPcm(s24, 2, AudioSampleFormat.S24Le);
    expect(outL![0]).toBeCloseTo(0.5, 4);
    expect(outR![2]).toBeCloseTo(-0.75, 4);

    // Mock SoundKit Opus WASM 1 ms custom decoder (48 samples @ 48 kHz)
    let usedCustom = false;
    const fakeWasm: OpusWasmModule = {
      Decoder: Object.assign(
        class {
          dec_frame() {
            return { output: new Int16Array(96), decodedSize: 48 };
          }
        },
        {
          newCustom: (_ch: number, frameSize: number) => {
            usedCustom = true;
            return {
              dec_frame: () => ({ output: new Int16Array(frameSize * 2).fill(16384), decodedSize: frameSize }),
            };
          },
        },
      ),
    };

    const dec = new WaveyAudioDecoder({ codec: 'opus-custom', sampleRate: 48_000, channels: 2, frameSamples: 48, opusWasm: fakeWasm });
    expect(await dec.init()).toBe('opus-wasm-custom');
    expect(usedCustom).toBe(true);
    const decoded = await dec.decode({ codec: 'opus-custom', data: new Uint8Array([1, 2, 3]), sampleRate: 48_000, channels: 2, frames: 48 });
    expect(decoded[0]!.frames).toBe(48);
    expect(decoded[0]!.channels[0]![0]).toBeCloseTo(0.5, 2);

    // PLC decays smoothly from last tail
    const plc = dec.conceal(48);
    expect(Math.abs(plc.channels[0]![0]!)).toBeGreaterThan(0.1);
    expect(Math.abs(plc.channels[0]![47]!)).toBeLessThan(0.05);
    dec.close();
  });

  it('evaluates inline AudioWorkletProcessor and emits stereo True-Peak, LUFS, and 32-band spectrum', () => {
    const ring = new PlanarRing(2, 1024);
    const ctl = new PlayoutController(64, 256);
    ring.write([new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.5)], 128);
    const out = [new Float32Array(128), new Float32Array(128)];
    ctl.render(ring, out, 128);
    expect(out[0]![0]).toBe(0.5);

    const posted: unknown[] = [];
    let ProcessorCtor: (new (opts: unknown) => { port: { onmessage: (e: { data: unknown }) => void }; process: (i: unknown[], o: Float32Array[][]) => boolean }) | undefined;
    class AudioWorkletProcessor {
      port = { onmessage: null as unknown, postMessage: (m: unknown) => posted.push(m) };
    }
    vm.runInNewContext(buildWorkletSource(), {
      AudioWorkletProcessor,
      sampleRate: 48_000,
      currentTime: 0.1,
      Date,
      registerProcessor: (_name: string, cls: typeof ProcessorCtor) => {
        ProcessorCtor = cls;
      },
    });
    expect(ProcessorCtor).toBeDefined();
    const p = new ProcessorCtor!({ processorOptions: { channels: 2, capacityFrames: 4800, targetFrames: 64, slackFrames: 256, volume: 1 } });
    p.port.onmessage({ data: { t: 'push', ch: [new Float32Array(128).fill(0.5), new Float32Array(128).fill(0.5)], pts: 1024 } });
    const renderOut = [[new Float32Array(128), new Float32Array(128)]];
    p.process([], renderOut);
    expect(renderOut[0]![0]![0]).toBe(0.5);
    const stat = posted[0] as { t: string; playingPts: number; meter: { peakL: number; bands: number[]; lufs: number } };
    expect(stat.t).toBe('stats');
    expect(stat.playingPts).toBe(1152);
    expect(stat.meter.peakL).toBeGreaterThan(-7);
    expect(stat.meter.bands).toHaveLength(32);
  });
});
