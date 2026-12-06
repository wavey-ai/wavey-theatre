import { describe, expect, it } from 'vitest';
import {
  AbrController,
  CustomLlHlsLane,
  formatVariantLabel,
  parseMediaPlaylist,
  WaveyPlayerEngine,
  type HlsVariant,
} from '../src/index';

describe('Twitch-style ABR Ladder & Manual Quality Pinning', () => {
  const twitchLadder: HlsVariant[] = [
    { bandwidth: 380_000, width: 284, height: 160, frameRate: 25, uri: '/live/3105/stream.m3u8' },
    { bandwidth: 950_000, width: 640, height: 360, frameRate: 25, uri: '/live/3104/stream.m3u8' },
    { bandwidth: 1_600_000, width: 854, height: 480, frameRate: 25, uri: '/live/3103/stream.m3u8' },
    { bandwidth: 3_200_000, width: 1280, height: 720, frameRate: 25, uri: '/live/3102/stream.m3u8' },
    { bandwidth: 4_500_000, width: 1600, height: 900, frameRate: 25, uri: '/live/3101/stream.m3u8' },
    { bandwidth: 6_500_000, width: 1920, height: 1080, frameRate: 25, uri: '/live/3002/stream.m3u8' },
  ];

  it('formats Twitch-style 16:9 labels cleanly', () => {
    expect(twitchLadder.map(formatVariantLabel)).toEqual(['160p', '360p', '480p', '720p', '900p', '1080p']);
  });

  it('parses multivariant master.m3u8 and #EXTINF DVR segments', () => {
    const master = parseMediaPlaylist(`#EXTM3U
#EXT-X-VERSION:10
#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,FRAME-RATE=25.000,CODECS="avc1.640028,mp4a.40.2"
/live/3002/stream.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1280x720,FRAME-RATE=25.000,CODECS="avc1.64001F,mp4a.40.2"
/live/3102/stream.m3u8
`);
    expect(master.isMaster).toBe(true);
    expect(master.variants).toHaveLength(2);
    expect(master.variants[0]?.height).toBe(1080);
    expect(master.variants[1]?.height).toBe(720);

    const media = parseMediaPlaylist(`#EXTM3U
#EXT-X-VERSION:10
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-MAP:URI="init.mp4"
#EXT-X-PART-INF:PART-TARGET=0.040
#EXTINF:1.000,
seg100.mp4
#EXTINF:1.000,
seg101.mp4
#EXT-X-PART:DURATION=0.040,URI="part1.mp4",INDEPENDENT=YES
`);
    expect(media.segments).toHaveLength(2);
    expect(media.segments[0]).toMatchObject({ msn: 100, durationS: 1, uri: 'seg100.mp4' });
    expect(media.segments[1]).toMatchObject({ msn: 101, durationS: 1, uri: 'seg101.mp4' });
    expect(media.parts).toHaveLength(1);
  });

  it('pins manual quality and holds even under bandwidth swings until restored to auto', () => {
    let clock = 0;
    const abr = new AbrController(twitchLadder, { initialBps: 10_000_000, now: () => clock });
    expect(abr.mode).toBe('auto');
    expect(abr.currentVariant?.height).toBe(1080);

    // Pin 720p (index 3)
    const pin = abr.setManualIndex(3);
    expect(pin?.switched).toBe(true);
    expect(abr.mode).toBe('manual');
    expect(abr.currentVariant?.height).toBe(720);

    // Severe congestion should NOT override manual pin
    clock += 5000;
    const obs1 = abr.observe(2_000, 1000);
    clock += 5000;
    const obs2 = abr.observe(2_000, 1000);
    expect(obs1?.switched).toBe(false);
    expect(obs2?.switched).toBe(false);
    expect(abr.currentVariant?.height).toBe(720);

    // Restoring Auto drops down to match low bandwidth estimate
    const auto = abr.setManualIndex(null);
    expect(abr.mode).toBe('auto');
    expect(auto?.switched).toBe(true);
    expect(abr.currentVariant?.height).toBe(160);
  });
});

describe('30-Second Back-Cache & Dynamic LL-HLS Timeshift', () => {
  it('records rolling back-cache in loopback, seeks backward, and returns to live', async () => {
    const engine = new WaveyPlayerEngine();
    await engine.startLoopback({ transportLabel: 'webrtc-udp', codec: 'pcm' });

    // Wait briefly so loopback populates rolling back-cache entries
    await new Promise((r) => setTimeout(r, 1200));
    const liveDvr = engine.getDvrTelemetry();
    expect(liveDvr.maxWindowSec).toBe(30);
    expect(liveDvr.availableSec).toBeGreaterThanOrEqual(0.8);
    expect(liveDvr.timeshifted).toBe(false);
    expect(liveDvr.behindLiveSec).toBe(0);

    // Seek backward 0.8s into rolling cache
    await engine.seekBehindLive(0.8);
    const shifted = engine.getDvrTelemetry();
    expect(shifted.timeshifted).toBe(true);
    expect(shifted.behindLiveSec).toBeGreaterThanOrEqual(0.5);

    // Return to live edge
    await engine.returnToLive();
    const backLive = engine.getDvrTelemetry();
    expect(backLive.timeshifted).toBe(false);
    expect(backLive.behindLiveSec).toBe(0);

    engine.stop();
  });
});

describe('Micro-Part Opus 1ms LL-HLS High-RTT /tail Scaling & Pipelining', () => {
  it('scales /tail batch up to 200 parts and pipelines concurrent fetches when RTT exceeds batch duration', async () => {
    const requestedUrls: string[] = [];
    let inflight = 0;
    let maxInflight = 0;
    let fakeNow = 0;
    let receivedUnits = 0;

    const playlistBody = `#EXTM3U
#EXT-X-VERSION:10
#EXT-X-TARGETDURATION:1
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-PART-INF:PART-TARGET=0.001
#EXT-X-PART:DURATION=0.001,URI="part1000.bin",INDEPENDENT=YES
`;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('stream.m3u8')) {
        return new Response(playlistBody, { status: 200 });
      }
      const parsed = new URL(url);
      const after = Number(parsed.searchParams.get('after') ?? '1000');
      const parts = Number(parsed.searchParams.get('parts') ?? '45');
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      // Simulate 280 ms cross-ocean RTT (UK -> Sydney) on the fake clock with tiny wall sleep
      await new Promise((r) => setTimeout(r, 15));
      fakeNow += 280;
      inflight -= 1;
      const seqStart = after + 1;
      const seqEnd = after + parts;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: {
          'x-sequence-start': String(seqStart),
          'x-sequence-end': String(seqEnd),
        },
      });
    };

    const lane = new CustomLlHlsLane({
      url: 'https://ap-southeast-1.edge.wavey.io:19444/live/3003/stream.m3u8?t=test',
      codec: 'opus-custom',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 1000,
      mode: 'auto',
      fetchImpl: mockFetch,
      now: () => fakeNow,
      sink: {
        onUnits: (units) => { receivedUnits += units.length; },
        onArrivalGap: () => {},
        onLoss: () => {},
        onFailure: (f) => { throw new Error(`unexpected failure: ${f.message}`); },
      },
    });

    await lane.start();
    await new Promise((r) => setTimeout(r, 140));
    lane.stop();

    const tailReqs = requestedUrls.filter((u) => u.includes('/tail'));
    const batchSizes = tailReqs.map((u) => Number(new URL(u).searchParams.get('parts')));
    expect(tailReqs.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...batchSizes)).toBe(200);
    expect(maxInflight).toBeGreaterThanOrEqual(2);
    expect(receivedUnits).toBeGreaterThanOrEqual(4);
  });
});
