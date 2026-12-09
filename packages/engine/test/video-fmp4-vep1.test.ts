import http from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  AbrController,
  CustomLlHlsLane,
  Vep1Reassembler,
  VideoCodecId,
  WaveyAudioDecoder,
  WaveyVideoPlayer,
  buildInitSegment,
  buildMediaFragment,
  concatBytes,
  demuxFmp4Fragments,
  encodeInterleavedS24Le,
  encodeVep1Datagrams,
  parseInitSegment,
  parseMediaPlaylist,
  parseVep1Datagram,
  type EncodedVideoUnit,
  type EncodedAudioUnit,
} from '../src/index';

describe('ISO-BMFF fMP4 real muxer & demuxer (video + audio)', () => {
  it('muxes and demuxes dual-track H.264 (avc1+avcC) + lossless 24-bit PCM init and fragments with keyframes & B-frame CTOs', () => {
    const fakeAvcC = new Uint8Array([0x01, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0x00, 0x02, 0x67, 0x64, 0x01, 0x00, 0x02, 0x68, 0xee]);
    const initBytes = buildInitSegment({
      video: {
        trackId: 1,
        timescale: 90_000,
        sampleEntry: 'avc1',
        width: 1280,
        height: 720,
        configBox: { type: 'avcC', data: fakeAvcC },
      },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });

    const parsed = parseInitSegment(initBytes);
    expect(parsed.video).toBeDefined();
    expect(parsed.video?.codec).toBe('avc1.64001F');
    expect(parsed.video?.width).toBe(1280);
    expect(parsed.video?.height).toBe(720);
    expect(Array.from(parsed.video?.description ?? [])).toEqual(Array.from(fakeAvcC));
    expect(parsed.audio?.codec).toBe('pcm');
    expect(parsed.audio?.sampleRate).toBe(48_000);

    // Build two concatenated fragments (simulating a Needletail /tail multi-part batch)
    const frag1 = buildMediaFragment({
      sequenceNumber: 1,
      trackId: 1,
      baseDecodeTime: 0,
      samples: [
        { duration: 3000, isKeyframe: true, cto: 0, data: new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x65, 0x88]) },
        { duration: 3000, isKeyframe: false, cto: 6000, data: new Uint8Array([0x00, 0x00, 0x00, 0x02, 0x41, 0x9a]) },
      ],
    });
    const pcm = encodeInterleavedS24Le([new Float32Array(480).fill(0.25), new Float32Array(480).fill(-0.25)]);
    const frag2 = buildMediaFragment({
      sequenceNumber: 2,
      trackId: 2,
      baseDecodeTime: 0,
      samples: [{ duration: 480, isKeyframe: true, data: pcm }],
    });

    const batch = concatBytes([frag1, frag2]);
    const samples = demuxFmp4Fragments(batch, parsed);
    expect(samples).toHaveLength(3);
    expect(samples[0]!.trackId).toBe(1);
    expect(samples[0]!.isKeyframe).toBe(true);
    expect(samples[0]!.pts).toBe(0);
    expect(samples[1]!.isKeyframe).toBe(false);
    expect(samples[1]!.dts).toBe(3000);
    expect(samples[1]!.pts).toBe(9000); // dts + cto
    expect(samples[2]!.trackId).toBe(2);
    expect(samples[2]!.data.byteLength).toBe(pcm.byteLength);
  });
});

describe('VEP1 UDP Video fragmentation, out-of-order reassembly & packet-loss recovery', () => {
  it('fragments a 4KB keyframe across MTU datagrams, handles out-of-order arrival, CRC corruption, and delta drops without HoL blocking', () => {
    const bigFrame = new Uint8Array(4096);
    for (let i = 0; i < bigFrame.length; i++) bigFrame[i] = (i * 31) & 0xff;
    const desc = new Uint8Array([1, 2, 3, 4, 5]);

    const pkts = encodeVep1Datagrams({
      codecId: VideoCodecId.Vp9,
      isKeyframe: true,
      frameId: 10,
      ptsUs: 33_333,
      width: 640,
      height: 360,
      description: desc,
      data: bigFrame,
      maxPayloadBytes: 1100,
    });
    expect(pkts.length).toBe(4);

    // Verify CRC tamper rejection
    const tampered = new Uint8Array(pkts[0]!);
    tampered[tampered.length - 1]! ^= 0x55;
    expect(() => parseVep1Datagram(tampered, true)).toThrow(/CRC-32/);

    // Deliver out of order: 3, 1, 0, 2
    const r = new Vep1Reassembler();
    expect(r.push(pkts[3]!)).toBeNull();
    expect(r.push(pkts[1]!)).toBeNull();
    expect(r.push(pkts[0]!)).toBeNull();
    const assembled = r.push(pkts[2]!);
    expect(assembled).not.toBeNull();
    expect(assembled!.isKeyframe).toBe(true);
    expect(assembled!.codec).toBe('vp09.00.10.08');
    expect(Array.from(assembled!.description ?? [])).toEqual(Array.from(desc));
    expect(Array.from(assembled!.data)).toEqual(Array.from(bigFrame));

    // Drop a delta frame (frameId 11 never arrives); frameId 12 arrives -> flags needsKeyframe
    const delta12 = encodeVep1Datagrams({
      codecId: VideoCodecId.Vp9,
      isKeyframe: false,
      frameId: 12,
      ptsUs: 100_000,
      data: new Uint8Array([9, 8, 7]),
    });
    const out12 = r.push(delta12[0]!);
    expect(out12).not.toBeNull();
    expect(r.stats.needsKeyframe).toBe(true);
    expect(r.stats.droppedIncompleteFrames).toBe(1);

    // Next keyframe (frameId 13) clears needsKeyframe
    const key13 = encodeVep1Datagrams({
      codecId: VideoCodecId.Vp9,
      isKeyframe: true,
      frameId: 13,
      ptsUs: 133_333,
      data: new Uint8Array([1, 1, 1]),
    });
    expect(r.push(key13[0]!)).not.toBeNull();
    expect(r.stats.needsKeyframe).toBe(false);
  });
});

describe('Real local HTTP Custom LL-HLS Server (Master ABR + MAP + Blocking Reload + /tail)', () => {
  it('streams real dual-track fMP4 video+audio over real HTTP blocking reload and Needletail /tail', async () => {
    const initBytes = buildInitSegment({
      video: { trackId: 1, timescale: 90_000, sampleEntry: 'vp08', width: 320, height: 180 },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });
    const pcm = encodeInterleavedS24Le([new Float32Array(480).fill(0.1), new Float32Array(480).fill(0.1)]);
    const part0 = concatBytes([
      buildMediaFragment({ sequenceNumber: 1, trackId: 1, baseDecodeTime: 0, samples: [{ duration: 3000, isKeyframe: true, data: new Uint8Array([0x10, 0x20, 0x30]) }] }),
      buildMediaFragment({ sequenceNumber: 1, trackId: 2, baseDecodeTime: 0, samples: [{ duration: 480, isKeyframe: true, data: pcm }] }),
    ]);
    const part1 = concatBytes([
      buildMediaFragment({ sequenceNumber: 2, trackId: 1, baseDecodeTime: 3000, samples: [{ duration: 3000, isKeyframe: false, data: new Uint8Array([0x40, 0x50, 0x60]) }] }),
      buildMediaFragment({ sequenceNumber: 2, trackId: 2, baseDecodeTime: 480, samples: [{ duration: 480, isKeyframe: true, data: pcm }] }),
    ]);

    const seenTickets: string[] = [];
    let part1Ready = false;
    setTimeout(() => {
      part1Ready = true;
    }, 30);

    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ticket = u.searchParams.get('t') ?? '';
      seenTickets.push(`${u.pathname}:${ticket}`);

      if (u.pathname === '/master.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=320x180,CODECS="vp8"\nmedia.m3u8\n`);
        return;
      }
      if (u.pathname === '/media.m3u8') {
        const respond = () => {
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
          let body = `#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n#EXT-X-PART-INF:PART-TARGET=0.033\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-PART:DURATION=0.033,URI="p0.m4s",INDEPENDENT=YES\n`;
          if (part1Ready) body += `#EXT-X-PART:DURATION=0.033,URI="p1.m4s"\n`;
          res.end(body);
        };
        if (u.searchParams.get('_HLS_part') === '1' && !part1Ready) {
          setTimeout(respond, 40);
        } else {
          respond();
        }
        return;
      }
      if (u.pathname === '/init.mp4') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(initBytes);
        return;
      }
      if (u.pathname === '/p0.m4s') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(part0);
        return;
      }
      if (u.pathname === '/p1.m4s') {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(part1);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    const videoGot: EncodedVideoUnit[] = [];
    const audioGot: EncodedAudioUnit[] = [];
    const lane = new CustomLlHlsLane({
      url: `http://127.0.0.1:${port}/master.m3u8?t=NTL1livecheck`,
      codec: 'pcm',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 10_000,
      sink: {
        onUnits: (u) => audioGot.push(...u),
        onVideoUnits: (v) => videoGot.push(...v),
        onLoss: () => {},
        onArrivalGap: () => {},
        onFailure: () => {},
      },
    });

    try {
      await lane.start();
      // Wait for blocking reload to deliver p1.m4s
      const deadline = Date.now() + 1500;
      while (videoGot.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(videoGot.length).toBeGreaterThanOrEqual(2);
      expect(audioGot.length).toBeGreaterThanOrEqual(2);
      expect(videoGot[0]!.isKeyframe).toBe(true);
      expect(videoGot[1]!.isKeyframe).toBe(false);
      // Every single HTTP request (master, variant, MAP init, parts) preserved ?t=NTL1livecheck
      expect(seenTickets.every((s) => s.endsWith(':NTL1livecheck'))).toBe(true);
    } finally {
      lane.stop();
      server.close();
    }

    // Master playlist parser smoke check
    const master = parseMediaPlaylist(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\nhigh.m3u8\n`);
    expect(master.isMaster).toBe(true);
    expect(master.variants).toHaveLength(2);
  });

  it('AbrController reacts quickly to congestion drops and steps up smoothly after cooldown', () => {
    let clock = 1000;
    const variants = [
      { bandwidth: 400_000, width: 640, height: 360, uri: 'low.m3u8' },
      { bandwidth: 1_500_000, width: 1280, height: 720, uri: 'mid.m3u8' },
      { bandwidth: 4_500_000, width: 1920, height: 1080, uri: 'high.m3u8' },
    ];
    const abr = new AbrController(variants, { initialBps: 7_000_000, now: () => clock });
    expect(abr.currentVariant?.uri).toBe('high.m3u8');

    // Simulate sudden bandwidth drop to ~600 kbps (75 KB downloaded over 1000 ms)
    clock += 200;
    abr.observe(75_000, 1000);
    clock += 700;
    const down = abr.observe(75_000, 1000);
    expect(down?.switched).toBe(true);
    expect(down?.reason).toBe('downgrade');
    expect(down?.variant.uri).toBe('low.m3u8');

    // Recover bandwidth to ~8 Mbps: should NOT immediately jump back during 3s cooldown
    clock += 500;
    const hold = abr.observe(100_000, 100);
    expect(hold?.switched).toBe(false);

    // After 3s cooldown + sustained high throughput -> steps up by ONE rung (low -> mid)
    for (let i = 0; i < 12; i++) {
      clock += 300;
      const d = abr.observe(100_000, 100);
      if (d?.switched) {
        expect(d.reason).toBe('upgrade');
        expect(d.variant.uri).toBe('mid.m3u8');
        break;
      }
    }
    expect(abr.currentVariant?.uri).toBe('mid.m3u8');
  });

  it('CustomLlHlsLane dynamically switches renditions live when part download throughput changes', async () => {
    let clock = 1000;
    let simulatedDelayMs = 220; // Slow first (~180 kbps on 5KB part -> forces downgrade to 300k)
    const requestedPlaylists: string[] = [];
    const switches: Array<{ fromBandwidth: number; toBandwidth: number; reason: string }> = [];

    const payload5kb = new Uint8Array(5000).fill(0x42);
    let seq = 0;

    const fakeFetch: typeof fetch = (async (input) => {
      await new Promise((r) => setTimeout(r, 2));
      const url = String(input);
      if (url.includes('master.m3u8')) {
        return new Response(
          '#EXTM3U\n' +
            '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=480x270\nlow.m3u8\n' +
            '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\nmid.m3u8\n' +
            '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080\nhigh.m3u8\n',
          { status: 200 },
        );
      }
      if (url.includes('.m3u8')) {
        const name = url.includes('low.m3u8') ? 'low' : url.includes('mid.m3u8') ? 'mid' : 'high';
        requestedPlaylists.push(name);
        seq += 1;
        return new Response(
          `#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-MEDIA-SEQUENCE:${seq}\n#EXT-X-PART-INF:PART-TARGET=0.05\n` +
            `#EXT-X-PART:DURATION=0.05,URI="${name}-${seq}-0.m4s",INDEPENDENT=YES\n` +
            `#EXT-X-PART:DURATION=0.05,URI="${name}-${seq}-1.m4s"\n`,
          { status: 200 },
        );
      }
      // Part fetch: advance virtual clock by simulatedDelayMs to model real bandwidth
      clock += simulatedDelayMs;
      return new Response(payload5kb, { status: 200 });
    }) as typeof fetch;

    const lane = new CustomLlHlsLane({
      url: 'https://edge.wavey.test/live/2001/master.m3u8',
      codec: 'pcm',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 20_000,
      abr: { initialBps: 6_000_000, stepDownCooldownMs: 100, stepUpCooldownMs: 400 },
      fetchImpl: fakeFetch,
      now: () => clock,
      sink: {
        onUnits: () => {},
        onLoss: () => {},
        onArrivalGap: () => {},
        onAbrSwitch: (info) => {
          switches.push({ fromBandwidth: info.fromBandwidth, toBandwidth: info.toBandwidth, reason: info.reason });
          if (info.reason === 'downgrade') {
            // Now network recovers to fast 20 Mbps (5KB in 2ms)
            simulatedDelayMs = 2;
          }
        },
        onFailure: (f) => {
          throw new Error(`Unexpected failure: ${f.message}`);
        },
      },
    });

    try {
      await lane.start();
      const deadline = Date.now() + 1500;
      while (switches.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(requestedPlaylists[0]).toBe('high');
      expect(switches[0]?.reason).toBe('downgrade');
      expect(switches[0]?.toBandwidth).toBe(300_000);
      expect(requestedPlaylists).toContain('low');
      expect(switches.some((s) => s.reason === 'upgrade' && s.toBandwidth === 1_200_000)).toBe(true);
    } finally {
      lane.stop();
    }
  });

  it('WaveyAudioDecoder uses SoundKit dec_frame_f32 and native dec_lost PLC for 1 ms opus-custom', async () => {
    let lostCalls = 0;
    const fakeWasm = {
      Decoder: Object.assign(
        class {
          dec_frame() {
            return { output: new Int16Array(96), decodedSize: 48 };
          }
        },
        {
          newCustom: (ch: number, frameSize: number) => {
            expect(ch).toBe(2);
            expect(frameSize).toBe(48);
            return {
              dec_frame: () => ({ output: new Int16Array(96), decodedSize: 48 }),
              dec_frame_f32: (_pkt: Uint8Array) => {
                const out = new Float32Array(96);
                for (let i = 0; i < 48; i++) {
                  out[i * 2] = 0.25;
                  out[i * 2 + 1] = -0.25;
                }
                return out;
              },
              dec_lost: () => {
                lostCalls += 1;
                return { output: new Int16Array(96).fill(4096), decodedSize: 48 };
              },
            };
          },
        },
      ),
    };

    const dec = new WaveyAudioDecoder({
      codec: 'opus-custom',
      sampleRate: 48_000,
      channels: 2,
      frameSamples: 48,
      opusWasm: fakeWasm,
    });
    expect(await dec.init()).toBe('opus-wasm-custom');

    const [frame] = await dec.decode({
      codec: 'opus-custom',
      data: new Uint8Array([0x01, 0x02, 0x03]),
      sampleRate: 48_000,
      channels: 2,
      frames: 48,
    });
    expect(frame?.frames).toBe(48);
    expect(frame?.channels[0]?.[0]).toBeCloseTo(0.25, 5);
    expect(frame?.channels[1]?.[0]).toBeCloseTo(-0.25, 5);

    const concealed = dec.conceal(48);
    expect(lostCalls).toBe(1);
    expect(concealed.frames).toBe(48);
    expect(concealed.channels[0]?.[0]).toBeCloseTo(4096 / 32768, 4);
    dec.close();
  });

  it('WaveyVideoPlayer never livelocks when audio lags +800ms behind video and closes 100% of VideoFrames', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevVD = g['VideoDecoder'];
    const prevEVC = g['EncodedVideoChunk'];

    let createdFrames = 0;
    let closedFrames = 0;
    let activeFrames = 0;
    let maxActiveFrames = 0;

    class FakeEncodedVideoChunk {
      type: string;
      timestamp: number;
      data: Uint8Array;
      constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    }

    class FakeVideoDecoder {
      state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured';
      decodeQueueSize = 0;
      private out: (f: unknown) => void;
      constructor(init: { output: (f: unknown) => void }) {
        this.out = init.output;
      }
      configure() {
        this.state = 'configured';
      }
      decode(chunk: FakeEncodedVideoChunk) {
        createdFrames += 1;
        activeFrames += 1;
        if (activeFrames > maxActiveFrames) maxActiveFrames = activeFrames;
        let closed = false;
        this.out({
          timestamp: chunk.timestamp,
          displayWidth: 3840,
          displayHeight: 2160,
          codedWidth: 3840,
          codedHeight: 2160,
          close() {
            if (!closed) {
              closed = true;
              closedFrames += 1;
              activeFrames -= 1;
            }
          },
        });
      }
      close() {
        this.state = 'closed';
      }
    }

    g['VideoDecoder'] = FakeVideoDecoder;
    g['EncodedVideoChunk'] = FakeEncodedVideoChunk;

    let drawn = 0;
    const fakeCanvas = {
      width: 1280,
      height: 720,
      getContext: () => ({
        fillStyle: '',
        fillRect: () => {},
        drawImage: () => {
          drawn += 1;
        },
      }),
    } as unknown as HTMLCanvasElement;

    // Simulate audio clock running continuously 800ms behind video PTS (the exact A/V livelock trap!)
    let currentVideoPtsUs = 10_000_000;
    const player = new WaveyVideoPlayer({
      canvas: fakeCanvas,
      getAudioClockUs: () => currentVideoPtsUs - 800_000,
    });

    try {
      for (let i = 0; i < 30; i++) {
        currentVideoPtsUs = 10_000_000 + i * 40_000;
        player.push({
          codec: 'avc1.640033',
          isKeyframe: i === 0 || i % 25 === 0,
          ptsUs: currentVideoPtsUs,
          width: 3840,
          height: 2160,
          data: new Uint8Array([0, 0, 0, 1, 0x65]),
        });
        await new Promise((r) => setTimeout(r, 12));
      }
      await new Promise((r) => setTimeout(r, 60));
      const stats = player.getStats();
      expect(stats.renderedFrames).toBeGreaterThanOrEqual(10);
      expect(drawn).toBeGreaterThanOrEqual(10);
      // 4K queue cap must keep live unclosed GPU surfaces strictly <= 4 (never starving VideoToolbox!)
      expect(maxActiveFrames).toBeLessThanOrEqual(4);
    } finally {
      player.stop();
      g['VideoDecoder'] = prevVD;
      g['EncodedVideoChunk'] = prevEVC;
    }
    // 100% of VideoFrames must be closed — zero GPU surface leaks!
    expect(closedFrames).toBe(createdFrames);
    expect(activeFrames).toBe(0);
  });
});
