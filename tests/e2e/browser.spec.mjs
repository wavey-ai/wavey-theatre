#!/usr/bin/env node
// REAL Headless Chromium End-to-End Verification Suite (Playwright):
//   Test 1: Custom LL-HLS Video + Audio Player (NO hls.js, NO MSE <video>)
//           Real WebCodecs VideoEncoder -> real ISO-BMFF fMP4 -> real Node HTTP LL-HLS blocking reload server
//           -> CustomLlHlsLane -> real WebCodecs VideoDecoder -> <canvas> pixel verification!
//   Test 2: Real Two-Peer WebRTC Unreliable UDP DataChannel (ordered: false, maxRetransmits: 0)
//           Real RTCPeerConnection <-> RTCPeerConnection over local ICE/DTLS/SCTP UDP carrying real VEP1 video
//           + AEP1 audio datagrams WITH simulated UDP packet loss -> verifies zero-HoL recovery & painted pixels!
//   Test 3: Wavey Theatre Production App smoke test (Studio AEP1 Loopback, AudioWorklet, LUFS/VU, 48 kHz PTS)!

import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const require = createRequire(import.meta.url);
// Use locally installed Playwright (from repo or sibling needletail-cloud)
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/Users/jamieb/wavey.ai/needletail-cloud/node_modules/playwright');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mp4': 'video/mp4',
  '.m4s': 'video/mp4',
};

const SOUNDKIT_OPUS_PKG =
  process.env.SOUNDKIT_OPUS_PKG ?? path.resolve(ROOT, '../soundkit/soundkit-opus/pkg');

// State for dynamic ABR live bandwidth throttle server (/abr/*)
let abrDelayMs = 240;
let abrSeq = 0;

// In-memory live LL-HLS ingest buffer (populated by Chromium's real VideoEncoder via HTTP POST!)
let liveInitMp4 = null;
const liveParts = []; // { msn, part, keyframe, bytes }
const blockingWaiters = [];

function notifyWaiters() {
  while (blockingWaiters.length > 0) {
    const w = blockingWaiters[0];
    const hasRequested = liveParts.some((p) => p.msn > w.msn || (p.msn === w.msn && p.part >= w.part));
    if (hasRequested) {
      blockingWaiters.shift();
      w.resolve();
    } else {
      break;
    }
  }
}

function buildMediaPlaylistText() {
  let out = '#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=0.066\n#EXT-X-PART-INF:PART-TARGET=0.033\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI="init.mp4"\n';
  for (const p of liveParts) {
    out += `#EXT-X-PART:DURATION=0.033,URI="part/${p.part}.m4s"${p.keyframe ? ',INDEPENDENT=YES' : ''}\n`;
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');

  // Ingest endpoints for real browser-encoded fMP4 init + parts
  if (req.method === 'POST' && u.pathname === '/llhls/init.mp4') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    liveInitMp4 = Buffer.concat(chunks);
    liveParts.length = 0;
    res.writeHead(200);
    res.end('ok');
    return;
  }
  if (req.method === 'POST' && u.pathname === '/llhls/part') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const keyframe = u.searchParams.get('key') === '1';
    const partIdx = liveParts.length;
    liveParts.push({ msn: 1, part: partIdx, keyframe, bytes: Buffer.concat(chunks) });
    notifyWaiters();
    res.writeHead(200);
    res.end(String(partIdx));
    return;
  }

  // Serve LL-HLS master, blocking-reload media playlist, init, and parts
  if (u.pathname === '/llhls/master.m3u8') {
    res.writeHead(200, { 'Content-Type': MIME['.m3u8'] });
    res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=320x180,CODECS="vp8"\nmedia.m3u8\n');
    return;
  }
  if (u.pathname === '/llhls/media.m3u8') {
    const reqMsn = Number(u.searchParams.get('_HLS_msn') ?? '0');
    const reqPart = Number(u.searchParams.get('_HLS_part') ?? '-1');
    if (reqMsn > 0 && reqPart >= 0) {
      const exists = liveParts.some((p) => p.msn > reqMsn || (p.msn === reqMsn && p.part >= reqPart));
      if (!exists) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 600);
          blockingWaiters.push({
            msn: reqMsn,
            part: reqPart,
            resolve: () => {
              clearTimeout(t);
              resolve();
            },
          });
        });
      }
    }
    res.writeHead(200, { 'Content-Type': MIME['.m3u8'] });
    res.end(buildMediaPlaylistText());
    return;
  }
  if (u.pathname === '/llhls/init.mp4') {
    res.writeHead(liveInitMp4 ? 200 : 404, { 'Content-Type': 'video/mp4' });
    res.end(liveInitMp4 ?? 'missing');
    return;
  }
  if (u.pathname === '/llhls/tail') {
    const after = Number(u.searchParams.get('after') ?? '-1');
    const wantParts = Math.max(1, Number(u.searchParams.get('parts') ?? '1'));
    const matching = liveParts.filter((p) => p.part > after).slice(0, wantParts);
    if (matching.length === 0) {
      await new Promise((r) => setTimeout(r, 80));
    }
    const batch = liveParts.filter((p) => p.part > after).slice(0, wantParts);
    if (batch.length === 0) {
      res.writeHead(404);
      res.end('no tail');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'x-sequence-start': String(batch[0].part),
      'x-sequence-end': String(batch[batch.length - 1].part),
      'x-sequence': String(batch[batch.length - 1].part),
    });
    res.end(Buffer.concat(batch.map((p) => p.bytes)));
    return;
  }
  if (u.pathname.startsWith('/llhls/part/')) {
    const idx = Number(u.pathname.slice('/llhls/part/'.length).replace('.m4s', ''));
    const found = liveParts[idx];
    if (!found) {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4' });
    res.end(found.bytes);
    return;
  }

  // Serve SoundKit Opus 1 ms Custom WASM module + binary
  if (u.pathname === '/soundkit-opus/soundkit_opus.js' || u.pathname === '/soundkit-opus/soundkit_opus_bg.wasm') {
    const file = path.basename(u.pathname);
    try {
      const body = await readFile(path.join(SOUNDKIT_OPUS_PKG, file));
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('missing soundkit_opus');
    }
    return;
  }

  // Dynamic ABR live multivariant server with controllable server-side throttle delay
  if (req.method === 'POST' && u.pathname === '/abr/throttle') {
    abrDelayMs = Number(u.searchParams.get('ms') ?? '0');
    res.writeHead(200);
    res.end(String(abrDelayMs));
    return;
  }
  if (u.pathname === '/abr/master.m3u8') {
    abrSeq = 0;
    res.writeHead(200, { 'Content-Type': MIME['.m3u8'] });
    res.end(
      '#EXTM3U\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=480x270\nlow.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\nmid.m3u8\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080\nhigh.m3u8\n',
    );
    return;
  }
  if (u.pathname === '/abr/low.m3u8' || u.pathname === '/abr/mid.m3u8' || u.pathname === '/abr/high.m3u8') {
    const tier = u.pathname.slice(5, -5);
    abrSeq += 1;
    res.writeHead(200, { 'Content-Type': MIME['.m3u8'] });
    res.end(
      `#EXTM3U\n#EXT-X-VERSION:9\n#EXT-X-MEDIA-SEQUENCE:${abrSeq}\n#EXT-X-PART-INF:PART-TARGET=0.05\n` +
        `#EXT-X-PART:DURATION=0.05,URI="part/${tier}-${abrSeq}-0.pcm",INDEPENDENT=YES\n` +
        `#EXT-X-PART:DURATION=0.05,URI="part/${tier}-${abrSeq}-1.pcm"\n`,
    );
    return;
  }
  if (u.pathname.startsWith('/abr/part/')) {
    if (abrDelayMs > 0) await new Promise((r) => setTimeout(r, abrDelayMs));
    // 6 KB stereo 24-bit PCM payload (1024 samples)
    const buf = Buffer.alloc(6144, 0x10);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(buf);
    return;
  }

  // Serve built @wavey/player ESM bundle for the E2E harness
  if (u.pathname === '/wavey-player.mjs') {
    const body = await readFile(path.join(ROOT, 'packages/web-component/dist/wavey-player.mjs'));
    res.writeHead(200, { 'Content-Type': MIME['.mjs'] });
    res.end(body);
    return;
  }

  // Serve E2E test page
  if (u.pathname === '/e2e.html') {
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    res.end(`<!doctype html><html><body style="background:#000;margin:0"><canvas id="c" width="320" height="180"></canvas></body></html>`);
    return;
  }

  // Serve built Wavey Theatre Vite app
  if (u.pathname === '/theatre' || u.pathname.startsWith('/theatre/') || u.pathname.startsWith('/assets/') || u.pathname.startsWith('/fonts/')) {
    const rel = u.pathname.startsWith('/assets/') || u.pathname.startsWith('/fonts/')
      ? u.pathname.slice(1)
      : u.pathname === '/theatre' || u.pathname === '/theatre/'
        ? 'index.html'
        : u.pathname.slice('/theatre/'.length);
    try {
      const full = path.join(ROOT, 'apps/theatre/dist', rel);
      const body = await readFile(full);
      const ext = path.extname(full);
      res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
      res.end(body);
      return;
    } catch {
      res.writeHead(404);
      res.end('not found');
      return;
    }
  }

  res.writeHead(404);
  res.end('not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const browser = await playwright.chromium.launch({
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'],
});

try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(`${baseUrl}/e2e.html`);

  // =========================================================================
  // TEST 1: REAL Custom LL-HLS Video + Audio in Chromium (NO hls.js, NO MSE!)
  // =========================================================================
  console.log('1. Running REAL Custom LL-HLS Video + Audio E2E in Chromium...');
  const llhlsResult = await page.evaluate(async (origin) => {
    const mod = await import(`${origin}/wavey-player.mjs`);
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    // Encode 6 real VP8 frames (cyan RGB 0, 229, 255) using Chromium's real WebCodecs VideoEncoder!
    const encodedChunks = [];
    const encoder = new VideoEncoder({
      output: (chunk) => {
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        encodedChunks.push({ isKeyframe: chunk.type === 'key', timestamp: chunk.timestamp, data: buf });
      },
      error: (e) => {
        throw e;
      },
    });
    encoder.configure({ codec: 'vp8', width: 320, height: 180, bitrate: 400_000, framerate: 30 });

    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = 320;
    srcCanvas.height = 180;
    const sctx = srcCanvas.getContext('2d');
    for (let i = 0; i < 6; i++) {
      sctx.fillStyle = 'rgb(0, 229, 255)';
      sctx.fillRect(0, 0, 320, 180);
      sctx.fillStyle = '#ffffff';
      sctx.fillRect(10 + i * 20, 10, 20, 20);
      const vf = new VideoFrame(srcCanvas, { timestamp: i * 33_333 });
      encoder.encode(vf, { keyFrame: i === 0 || i === 3 });
      vf.close();
    }
    await encoder.flush();
    encoder.close();

    // Mux real fMP4 init segment (VP8 video + 24-bit 48 kHz stereo PCM audio) and publish to Node LL-HLS server
    const initMp4 = mod.buildInitSegment({
      video: { trackId: 1, timescale: 90_000, sampleEntry: 'vp08', width: 320, height: 180 },
      audio: { trackId: 2, sampleRate: 48_000, channels: 2, bits: 24 },
    });
    await fetch(`${origin}/llhls/init.mp4`, { method: 'POST', body: initMp4 });

    const pcmBlock = mod.encodeInterleavedS24Le([new Float32Array(1600).fill(0.15), new Float32Array(1600).fill(0.15)]);
    const publishPart = async (i) => {
      const ch = encodedChunks[i];
      const vFrag = mod.buildMediaFragment({
        sequenceNumber: i + 1,
        trackId: 1,
        baseDecodeTime: i * 3000,
        samples: [{ duration: 3000, isKeyframe: ch.isKeyframe, data: ch.data }],
      });
      const aFrag = mod.buildMediaFragment({
        sequenceNumber: i + 1,
        trackId: 2,
        baseDecodeTime: i * 1600,
        samples: [{ duration: 1600, isKeyframe: true, data: pcmBlock }],
      });
      const combined = mod.concatBytes([vFrag, aFrag]);
      await fetch(`${origin}/llhls/part?key=${ch.isKeyframe ? '1' : '0'}`, { method: 'POST', body: combined });
    };

    // Publish first 2 parts, start CustomLlHlsLane, then drip-feed remaining 4 live parts!
    await publishPart(0);
    await publishPart(1);

    const engine = new mod.WaveyPlayerEngine();
    let lastTelemetry = null;
    const errs = [];
    engine.on({ telemetry: (t) => (lastTelemetry = t), error: (e) => errs.push(e.message) });

    const t0 = performance.now();
    await engine.connectDirectLlHls(`${origin}/llhls/master.m3u8?t=NTL1e2e`, { canvas });

    for (let i = 2; i < encodedChunks.length; i++) {
      await new Promise((r) => setTimeout(r, 35));
      await publishPart(i);
    }

    // Wait for frames to render to <canvas>
    let pixel = [0, 0, 0, 0];
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      pixel = Array.from(ctx.getImageData(160, 90, 1, 1).data);
      if (pixel[1] > 170 && pixel[2] > 200 && lastTelemetry?.video?.renderedFrames >= 3) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const elapsedMs = Math.round(performance.now() - t0);
    engine.stop();
    return { pixel, video: lastTelemetry?.video ?? null, playedFrames: lastTelemetry?.playedFrames ?? 0, elapsedMs, errs, encodedCount: encodedChunks.length };
  }, baseUrl);

  console.log('   LL-HLS Result:', JSON.stringify(llhlsResult));
  assert.ok(llhlsResult.pixel[1] > 170 && llhlsResult.pixel[2] > 200, `Expected cyan video pixel on canvas, got ${llhlsResult.pixel}`);
  assert.ok((llhlsResult.video?.renderedFrames ?? 0) >= 3, 'Expected >= 3 real WebCodecs decoded & rendered video frames');
  assert.equal(llhlsResult.video?.width, 320);
  assert.equal(llhlsResult.video?.height, 180);
  assert.ok(llhlsResult.playedFrames > 0, 'Expected real AudioWorklet PCM frames played alongside LL-HLS video');
  console.log('   PASS: Custom LL-HLS Video + Audio decoded via WebCodecs & painted real pixels on <canvas>!');

  // =========================================================================
  // TEST 2: REAL Two-Peer WebRTC Unreliable UDP DataChannel (ordered: false, maxRetransmits: 0)
  //         carrying VEP1 Video + AEP1 Audio WITH real simulated UDP packet loss!
  // =========================================================================
  console.log('2. Running REAL WebRTC Unreliable UDP DataChannel (VEP1 Video + AEP1 Audio + Packet Loss) in Chromium...');
  const rtcResult = await page.evaluate(async (origin) => {
    const mod = await import(`${origin}/wavey-player.mjs`);
    const canvas = document.getElementById('c');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.clearRect(0, 0, 320, 180);

    // Encode 6 real emerald (RGB 16, 185, 129) VP8 frames via Chromium WebCodecs VideoEncoder
    const frames = [];
    const encoder = new VideoEncoder({
      output: (chunk) => {
        const buf = new Uint8Array(chunk.byteLength);
        chunk.copyTo(buf);
        frames.push({ isKeyframe: chunk.type === 'key', ptsUs: chunk.timestamp, data: buf });
      },
      error: (e) => {
        throw e;
      },
    });
    encoder.configure({ codec: 'vp8', width: 320, height: 180, bitrate: 400_000, framerate: 30 });
    const src = document.createElement('canvas');
    src.width = 320;
    src.height = 180;
    const sctx = src.getContext('2d');
    for (let i = 0; i < 6; i++) {
      sctx.fillStyle = 'rgb(16, 185, 129)';
      sctx.fillRect(0, 0, 320, 180);
      const vf = new VideoFrame(src, { timestamp: i * 33_333 });
      encoder.encode(vf, { keyFrame: i === 0 || i === 3 });
      vf.close();
    }
    await encoder.flush();
    encoder.close();

    // Real two-peer RTCPeerConnection over local ICE/DTLS/SCTP UDP!
    const edgePC = new RTCPeerConnection();
    let edgeDc = null;
    let receivedSubText = '';
    const edgeDcReady = new Promise((resolve) => {
      edgePC.ondatachannel = (ev) => {
        edgeDc = ev.channel;
        edgeDc.binaryType = 'arraybuffer';
        edgeDc.onmessage = (m) => {
          if (m.data instanceof ArrayBuffer) {
            receivedSubText = new TextDecoder().decode(new Uint8Array(m.data));
          }
        };
        edgeDc.onopen = () => resolve();
      };
    });

    // Wire real WHEP fetch bridge between WebRtcUdpLane's RTCPeerConnection and edgePC
    const fakeWhepFetch = async (_url, init) => {
      await edgePC.setRemoteDescription({ type: 'offer', sdp: init.body });
      const answer = await edgePC.createAnswer();
      await edgePC.setLocalDescription(answer);
      await new Promise((r) => {
        if (edgePC.iceGatheringState === 'complete') return r();
        const t = setTimeout(r, 400);
        edgePC.addEventListener('icegatheringstatechange', () => {
          if (edgePC.iceGatheringState === 'complete') {
            clearTimeout(t);
            r();
          }
        });
      });
      return new Response(edgePC.localDescription.sdp, { status: 201, headers: { 'Content-Type': 'application/sdp' } });
    };

    const engine = new mod.WaveyPlayerEngine();
    let lastTelemetry = null;
    engine.on({ telemetry: (t) => (lastTelemetry = t) });

    await engine.connectDirectWebRtcUdp('https://local.wavey.test/rtc/2001', {
      edgeTicket: 'NTL1rtce2e',
      aep1SessionId: '1764900000000000000',
      fetchImpl: fakeWhepFetch,
      canvas,
    });
    await edgeDcReady;

    // Wait briefly for subscription datagram to arrive on edgeDc
    for (let i = 0; i < 20 && !receivedSubText; i++) await new Promise((r) => setTimeout(r, 15));

    const channelProps = { ordered: edgeDc.ordered, maxRetransmits: edgeDc.maxRetransmits };

    // Send real VEP1 fragmented video datagrams + AEP1 audio datagrams (1600 samples = 33.3ms @ 48 kHz matching 30fps)
    // Intentionally DROP frame 2 (delta) to verify zero-HoL-blocking recovery on keyframe 3!
    const pcm = mod.encodeInterleavedS24Le([new Float32Array(1600).fill(0.2), new Float32Array(1600).fill(0.2)]);
    for (let i = 0; i < frames.length; i++) {
      if (i !== 2) {
        const vPkts = mod.encodeVep1Datagrams({
          codecId: mod.VideoCodecId.Vp8,
          isKeyframe: frames[i].isKeyframe,
          frameId: i,
          ptsUs: frames[i].ptsUs,
          width: 320,
          height: 180,
          data: frames[i].data,
          maxPayloadBytes: 900,
        });
        for (const p of vPkts) edgeDc.send(p);
      }
      const aPkt = mod.encodeSourceDatagram({
        shard: {
          payloadKind: mod.AudioPayloadKind.Pcm,
          sampleFormat: mod.AudioSampleFormat.S24Le,
          flags: 0,
          sessionId: '1764900000000000000',
          configGeneration: 1,
          sampleRate: 48_000,
          frameCount: 1600,
          epochId: BigInt(i),
          ptsSamples: BigInt(i * 1600),
          groupId: 1,
          groupIndex: 0,
          groupCount: 1,
          channelStart: 0,
          channelCount: 2,
          fragmentIndex: 0,
          fragmentCount: 1,
          payloadOffset: 0,
          groupPayloadLen: pcm.byteLength,
        },
        payload: pcm,
        symbolSize: 72 + pcm.byteLength,
        blockId: i + 1,
      });
      edgeDc.send(aPkt);
      await new Promise((r) => setTimeout(r, 30));
    }

    let pixel = [0, 0, 0, 0];
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      pixel = Array.from(ctx.getImageData(160, 90, 1, 1).data);
      if (pixel[1] > 140 && lastTelemetry?.video?.renderedFrames >= 3) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    engine.stop();
    edgePC.close();
    return {
      channelProps,
      receivedSubText,
      pixel,
      video: lastTelemetry?.video ?? null,
      playedFrames: lastTelemetry?.playedFrames ?? 0,
      isUnreliableUdp: lastTelemetry?.isUnreliableUdp ?? false,
    };
  }, baseUrl);

  console.log('   WebRTC UDP Result:', JSON.stringify(rtcResult));
  assert.equal(rtcResult.channelProps.ordered, false, 'DataChannel MUST be unordered');
  assert.equal(rtcResult.channelProps.maxRetransmits, 0, 'DataChannel MUST have maxRetransmits=0 (true UDP)');
  assert.equal(rtcResult.receivedSubText, 'WAVEY-AUDIO-EPOCH/2 1764900000000000000 NTL1rtce2e');
  assert.equal(rtcResult.isUnreliableUdp, true);
  assert.ok(rtcResult.pixel[1] > 140 && rtcResult.pixel[2] > 90, `Expected emerald video pixel on canvas, got ${rtcResult.pixel}`);
  assert.ok((rtcResult.video?.renderedFrames ?? 0) >= 3, 'Expected >= 3 real WebCodecs frames rendered over WebRTC UDP despite injected packet loss');
  assert.ok(rtcResult.playedFrames > 0, 'Expected real AEP1 audio frames played over WebRTC UDP');
  console.log('   PASS: Real WebRTC Unreliable UDP DataChannel delivered muxed VEP1 Video + AEP1 Audio and recovered from UDP packet loss!');

  // =========================================================================
  // TEST 3: Wavey Theatre Production App Smoke Test in Chromium
  // =========================================================================
  console.log('3. Running Wavey Theatre production app E2E in Chromium...');
  await page.goto(`${baseUrl}/theatre/`);
  // Click the centered Play button on the minimal widescreen stage (starts 48 kHz reference audio when no stream ID)
  await page.locator('.play-veil').click();
  await page.waitForTimeout(500);
  // Open the secondary Signal / Ops view to verify live AudioWorklet LUFS & 48 kHz PTS telemetry
  await page.getByRole('button', { name: /^Signal$/ }).click();
  await page.waitForTimeout(300);

  const theatreCheck = await page.evaluate(() => {
    const text = document.body.innerText;
    const ptsMatch = /PTS\s+(\d+)/.exec(text);
    const lufsMatch = /-?\d+\.\d+\s+LUFS/.exec(text);
    return {
      hasStopBtn: text.includes('Stop'),
      hasLufs: Boolean(lufsMatch),
      lufsText: lufsMatch?.[0] ?? null,
      ptsVal: ptsMatch ? Number(ptsMatch[1]) : 0,
    };
  });

  console.log('   Theatre App Result:', JSON.stringify(theatreCheck));
  assert.equal(theatreCheck.hasStopBtn, true);
  assert.equal(theatreCheck.hasLufs, true, 'Expected live AudioWorklet LUFS readout');
  assert.ok(theatreCheck.ptsVal > 0, 'Expected live 48 kHz PTS timestamp on Same-Beat reaction');
  assert.equal(pageErrors.length, 0, `Unexpected browser page errors: ${pageErrors.join('; ')}`);
  console.log('   PASS: Wavey Theatre production app running cleanly with live AudioWorklet LUFS & 48 kHz PTS!');

  // =========================================================================
  // TEST 4: Real <wavey-player> Web Component playing Custom LL-HLS Video + Audio
  // =========================================================================
  console.log('4. Running <wavey-player> drop-in Web Component Custom LL-HLS Video + Audio E2E in Chromium...');
  await page.goto(`${baseUrl}/e2e.html`);
  const wcResult = await page.evaluate(async (origin) => {
    await import(`${origin}/wavey-player.mjs`);
    const el = document.createElement('wavey-player');
    el.setAttribute('title', 'Wavey Live Video Test');
    el.setAttribute('hls-url', `${origin}/llhls/master.m3u8?t=NTL1wc`);
    document.body.appendChild(el);
    await el.play();

    const videoCanvas = el.shadowRoot.getElementById('video-stage');
    const vctx = videoCanvas.getContext('2d', { willReadFrequently: true });
    let pixel = [0, 0, 0, 0];
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      pixel = Array.from(vctx.getImageData(320, 180, 1, 1).data);
      if (pixel[1] > 170 && pixel[2] > 200) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const hudCodec = el.shadowRoot.getElementById('m-codec')?.textContent ?? '';
    const stateText = el.shadowRoot.getElementById('badge-state')?.textContent ?? '';
    el.stop();
    return { pixel, hudCodec, stateText, visible: videoCanvas.style.display };
  }, baseUrl);

  console.log('   <wavey-player> Result:', JSON.stringify(wcResult));
  assert.ok(wcResult.pixel[1] > 170 && wcResult.pixel[2] > 200, `Expected cyan video pixel inside <wavey-player>, got ${wcResult.pixel}`);
  assert.equal(wcResult.visible, 'block');
  assert.equal(wcResult.stateText, 'PLAYING');
  console.log('   PASS: <wavey-player> Shadow DOM Web Component played real Custom LL-HLS Video + Audio!');

  // =========================================================================
  // TEST 5: REAL 1 ms Opus Custom WASM (SoundKit Rust->WASM) over Real WebRTC Unreliable UDP!
  // =========================================================================
  console.log('5. Running REAL 1 ms Opus Custom WASM (soundkit_opus_bg.wasm) over WebRTC UDP in Chromium...');
  await page.goto(`${baseUrl}/e2e.html`);
  const opusResult = await page.evaluate(async (origin) => {
    const mod = await import(`${origin}/wavey-player.mjs`);
    const opusMod = await import(`${origin}/soundkit-opus/soundkit_opus.js`);
    await opusMod.default(`${origin}/soundkit-opus/soundkit_opus_bg.wasm`);

    // Encode 120 real 1 ms (48-sample @ 48 kHz stereo) Opus Custom frames of a 440 Hz tone!
    const enc = opusMod.Encoder.newCustom(2, 48);
    enc.set_bitrate(192_000);
    const packets = [];
    const sr = 48_000;
    for (let f = 0; f < 120; f++) {
      const pcm = new Float32Array(48 * 2);
      for (let i = 0; i < 48; i++) {
        const t = (f * 48 + i) / sr;
        const s = Math.sin(2 * Math.PI * 440 * t) * 0.25;
        pcm[i * 2] = s;
        pcm[i * 2 + 1] = s;
      }
      const res = enc.enc_frame_f32(pcm);
      const copy = new Uint8Array(res.encodedData);
      res.free();
      packets.push(copy);
    }
    enc.free();

    // Real Two-Peer WebRTC Unreliable UDP DataChannel (ordered: false, maxRetransmits: 0)
    const edgePC = new RTCPeerConnection();
    let edgeDc = null;
    const edgeDcReady = new Promise((resolve) => {
      edgePC.ondatachannel = (ev) => {
        edgeDc = ev.channel;
        edgeDc.binaryType = 'arraybuffer';
        edgeDc.onopen = () => resolve();
      };
    });
    const fakeWhepFetch = async (_url, init) => {
      await edgePC.setRemoteDescription({ type: 'offer', sdp: init.body });
      const answer = await edgePC.createAnswer();
      await edgePC.setLocalDescription(answer);
      await new Promise((r) => {
        if (edgePC.iceGatheringState === 'complete') return r();
        const t = setTimeout(r, 400);
        edgePC.addEventListener('icegatheringstatechange', () => {
          if (edgePC.iceGatheringState === 'complete') {
            clearTimeout(t);
            r();
          }
        });
      });
      return new Response(edgePC.localDescription.sdp, { status: 201, headers: { 'Content-Type': 'application/sdp' } });
    };

    const engine = new mod.WaveyPlayerEngine();
    let lastMeter = null;
    let lastTelemetry = null;
    engine.on({
      meter: (m) => (lastMeter = m),
      telemetry: (t) => (lastTelemetry = t),
    });

    await engine.connectDirectWebRtcUdp('https://local.wavey.test/rtc/opus1ms', {
      codec: 'opus-custom',
      sampleRate: 48_000,
      channels: 2,
      frameUs: 1_000,
      opusWasm: opusMod,
      edgeTicket: 'NTL1opus1ms',
      aep1SessionId: '1764900000000000111',
      fetchImpl: fakeWhepFetch,
    });
    await edgeDcReady;

    // Stream 120 real 1 ms Opus Custom AEP1 datagrams, intentionally dropping 3 packets (40, 41, 80) to exercise native CELT PLC!
    for (let i = 0; i < packets.length; i++) {
      if (i === 40 || i === 41 || i === 80) continue;
      const pkt = packets[i];
      const dgram = mod.encodeSourceDatagram({
        shard: {
          payloadKind: mod.AudioPayloadKind.Opus,
          sampleFormat: mod.AudioSampleFormat.S16Le,
          flags: 0,
          sessionId: '1764900000000000111',
          configGeneration: 1,
          sampleRate: 48_000,
          frameCount: 48,
          epochId: BigInt(i),
          ptsSamples: BigInt(i * 48),
          groupId: 1,
          groupIndex: 0,
          groupCount: 1,
          channelStart: 0,
          channelCount: 2,
          fragmentIndex: 0,
          fragmentCount: 1,
          payloadOffset: 0,
          groupPayloadLen: pkt.byteLength,
        },
        payload: pkt,
        symbolSize: 72 + pkt.byteLength,
        blockId: i + 1,
      });
      edgeDc.send(dgram);
      if (i % 8 === 0) await new Promise((r) => setTimeout(r, 8));
    }

    const deadline = performance.now() + 1200;
    while (performance.now() < deadline) {
      if ((lastTelemetry?.playedFrames ?? 0) >= 2000 && (lastMeter?.lufs ?? -100) > -35) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    engine.stop();
    edgePC.close();
    return {
      packetBytes: packets[0].byteLength,
      playedFrames: lastTelemetry?.playedFrames ?? 0,
      lostUnits: lastTelemetry?.lostUnits ?? 0,
      codec: lastTelemetry?.codec ?? '',
      lufs: lastMeter ? Math.round(lastMeter.lufs * 10) / 10 : null,
      rmsL: lastMeter ? Math.round(lastMeter.rmsL * 1000) / 1000 : 0,
    };
  }, baseUrl);

  console.log('   1 ms Opus Custom WASM Result:', JSON.stringify(opusResult));
  assert.equal(opusResult.codec, 'opus-custom');
  assert.ok(opusResult.packetBytes >= 16 && opusResult.packetBytes <= 64, `Expected compact 1 ms Opus Custom packet, got ${opusResult.packetBytes} B`);
  assert.ok(opusResult.playedFrames >= 2000, `Expected >= 2000 decoded 48 kHz frames played, got ${opusResult.playedFrames}`);
  assert.ok(opusResult.lufs !== null && opusResult.lufs > -35 && opusResult.lufs < -6, `Expected live 440 Hz decoded LUFS, got ${opusResult.lufs}`);
  assert.ok(opusResult.lostUnits >= 1, 'Expected injected UDP packet loss to trigger native SoundKit CELT PLC');
  console.log('   PASS: Real 1 ms Opus Custom WASM decoded via SoundKit Rust->WASM over WebRTC UDP + native CELT PLC!');

  // =========================================================================
  // TEST 6: REAL Dynamic ABR Live Bandwidth Throttle Test in Chromium!
  // =========================================================================
  console.log('6. Running REAL Dynamic ABR Live Bandwidth Throttle E2E in Chromium...');
  await page.goto(`${baseUrl}/e2e.html`);
  const abrResult = await page.evaluate(async (origin) => {
    const mod = await import(`${origin}/wavey-player.mjs`);
    // Start server throttled (240ms per 6KB part ≈ 200 kbps) -> forces downgrade from 4.5M -> 300k!
    await fetch(`${origin}/abr/throttle?ms=240`, { method: 'POST' });

    const switches = [];
    const engine = new mod.WaveyPlayerEngine();
    engine.on({
      abrSwitch: (info) => {
        switches.push(info);
        if (info.reason === 'downgrade') {
          // Lift throttle immediately -> bandwidth surges -> ABR climbs smoothly back up!
          void fetch(`${origin}/abr/throttle?ms=2`, { method: 'POST' });
        }
      },
    });

    await engine.connectDirectLlHls(`${origin}/abr/master.m3u8`, {
      abr: { initialBps: 7_000_000, stepDownCooldownMs: 120, stepUpCooldownMs: 450 },
    });

    const deadline = performance.now() + 3500;
    while (performance.now() < deadline && switches.length < 2) {
      await new Promise((r) => setTimeout(r, 30));
    }
    engine.stop();
    return { switches };
  }, baseUrl);

  console.log('   Dynamic ABR Result:', JSON.stringify(abrResult));
  assert.ok(abrResult.switches.length >= 2, `Expected >= 2 live ABR switches (down + up), got ${JSON.stringify(abrResult.switches)}`);
  assert.equal(abrResult.switches[0].reason, 'downgrade');
  assert.equal(abrResult.switches[0].toBandwidth, 300_000);
  assert.ok(abrResult.switches.some((s) => s.reason === 'upgrade' && s.toBandwidth === 1_200_000), 'Expected smooth 1-rung upgrade to 1.2M');
  console.log('   PASS: Dynamic ABR downgraded under real HTTP congestion and smoothly stepped back up!');

  // =========================================================================
  // TEST 7: REAL Safari / WebKit E2E (Custom LL-HLS + Dynamic ABR + 1 ms Opus WASM + AudioWorklet + WebRTC SDP)!
  // =========================================================================
  console.log('7. Running REAL Safari / WebKit E2E (Custom LL-HLS + 1 ms Opus Custom WASM + AudioWorklet + WebRTC UDP API)...');
  const webkitBrowser = await playwright.webkit.launch({ headless: true });
  try {
    const wkPage = await webkitBrowser.newPage();
    const wkErrors = [];
    wkPage.on('pageerror', (e) => wkErrors.push(e.message));
    await wkPage.goto(`${baseUrl}/e2e.html`);

    const wkResult = await wkPage.evaluate(async (origin) => {
      const mod = await import(`${origin}/wavey-player.mjs`);
      const opusMod = await import(`${origin}/soundkit-opus/soundkit_opus.js`);
      await opusMod.default(`${origin}/soundkit-opus/soundkit_opus_bg.wasm`);

      // 7a. Real 1 ms Opus Custom WASM (SoundKit Rust->WASM) encode -> AEP1 -> WaveyAudioDecoder (dec_frame_f32 + dec_lost PLC) in Safari/WebKit!
      const enc = opusMod.Encoder.newCustom(2, 48);
      enc.set_bitrate(192_000);
      const dec = new mod.WaveyAudioDecoder({
        codec: 'opus-custom',
        sampleRate: 48_000,
        channels: 2,
        frameSamples: 48,
        opusWasm: opusMod,
      });
      const opusBackend = await dec.init();
      const reassembler = new mod.Aep1Reassembler({ sessionId: '1764900000000000222' });
      let opusSamples = 0;
      let opusPeak = 0;
      for (let f = 0; f < 40; f++) {
        const pcm = new Float32Array(96);
        for (let i = 0; i < 48; i++) {
          const s = Math.sin(2 * Math.PI * 440 * ((f * 48 + i) / 48_000)) * 0.3;
          pcm[i * 2] = s;
          pcm[i * 2 + 1] = s;
        }
        const er = enc.enc_frame_f32(pcm);
        const pkt = new Uint8Array(er.encodedData);
        er.free();
        const dgram = mod.encodeSourceDatagram({
          shard: {
            payloadKind: mod.AudioPayloadKind.Opus,
            sampleFormat: mod.AudioSampleFormat.S16Le,
            flags: 0,
            sessionId: '1764900000000000222',
            configGeneration: 1,
            sampleRate: 48_000,
            frameCount: 48,
            epochId: BigInt(f),
            ptsSamples: BigInt(f * 48),
            groupId: 1,
            groupIndex: 0,
            groupCount: 1,
            channelStart: 0,
            channelCount: 2,
            fragmentIndex: 0,
            fragmentCount: 1,
            payloadOffset: 0,
            groupPayloadLen: pkt.byteLength,
          },
          payload: pkt,
          symbolSize: 72 + pkt.byteLength,
          blockId: f + 1,
        });
        const [ep] = reassembler.push(dgram);
        const [frame] = await dec.decode({
          codec: 'opus-custom',
          data: ep.payload,
          sampleRate: ep.sampleRate,
          channels: ep.channels,
          frames: ep.frameCount,
        });
        if (frame) {
          opusSamples += frame.frames;
          for (let i = 0; i < frame.channels[0].length; i++) {
            opusPeak = Math.max(opusPeak, Math.abs(frame.channels[0][i]));
          }
        }
      }
      const plcFrame = dec.conceal(48);
      enc.free();
      dec.close();

      // 7b. Real CustomLlHlsLane in Safari/WebKit fetching live /llhls/master.m3u8 + init.mp4 + fMP4 parts
      //     (zero hls.js, zero MSE) and demuxing real video + audio tracks!
      let llhlsVideoUnits = 0;
      let llhlsAudioUnits = 0;
      const hlsDone = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('WebKit CustomLlHlsLane timeout')), 4000);
        const lane = new mod.CustomLlHlsLane({
          url: `${origin}/llhls/master.m3u8?t=NTL1wk`,
          codec: 'pcm',
          sampleRate: 48_000,
          channels: 2,
          frameUs: 33_333,
          sink: {
            onVideoUnits: (u) => {
              llhlsVideoUnits += u.length;
            },
            onUnits: (u) => {
              llhlsAudioUnits += u.length;
              if (llhlsVideoUnits >= 2 && llhlsAudioUnits >= 2) {
                clearTimeout(t);
                lane.stop();
                resolve();
              }
            },
            onLoss: () => {},
            onArrivalGap: () => {},
            onFailure: (f) => {
              clearTimeout(t);
              reject(new Error(`WebKit LL-HLS failure: ${f.message}`));
            },
          },
        });
        void lane.start().catch((e) => {
          clearTimeout(t);
          reject(e);
        });
      });
      await hlsDone;

      // 7c. Real AudioWorklet module load & pure-JS PlanarRing compilation inside Safari/WebKit!
      let workletLoaded = false;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx({ sampleRate: 48_000 });
        const blob = new Blob([mod.buildWorkletSource()], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          await ctx.audioWorklet.addModule(url);
          const node = new AudioWorkletNode(ctx, mod.WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { channels: 2, capacityFrames: 48_000, targetFrames: 960, slackFrames: 1920, volume: 1 },
          });
          node.disconnect();
          workletLoaded = true;
        } finally {
          URL.revokeObjectURL(url);
          await ctx.close();
        }
      }

      // 7d. Real Safari/WebKit WebRTC Unreliable DataChannel SDP offer/answer negotiation (ordered: false, maxRetransmits: 0)
      const pcA = new RTCPeerConnection({ iceServers: [] });
      const pcB = new RTCPeerConnection({ iceServers: [] });
      const dcA = pcA.createDataChannel('wavey-aep1', { ordered: false, maxRetransmits: 0 });
      const offer = await pcA.createOffer();
      await pcA.setLocalDescription(offer);
      await pcB.setRemoteDescription(offer);
      const answer = await pcB.createAnswer();
      await pcB.setLocalDescription(answer);
      await pcA.setRemoteDescription(answer);
      const rtcApi = {
        ordered: dcA.ordered,
        maxRetransmits: dcA.maxRetransmits,
        hasDataChannelSdp: offer.sdp.includes('webrtc-datachannel') && answer.sdp.includes('webrtc-datachannel'),
      };
      pcA.close();
      pcB.close();

      return {
        userAgent: navigator.userAgent,
        opusBackend,
        opusSamples,
        opusPeak: Math.round(opusPeak * 1000) / 1000,
        plcFrames: plcFrame.frames,
        llhlsVideoUnits,
        llhlsAudioUnits,
        workletLoaded,
        rtcApi,
      };
    }, baseUrl);

    console.log('   WebKit / Safari Result:', JSON.stringify(wkResult));
    assert.ok(wkResult.userAgent.includes('AppleWebKit'), 'Expected AppleWebKit engine');
    assert.equal(wkResult.opusBackend, 'opus-wasm-custom');
    assert.equal(wkResult.opusSamples, 40 * 48);
    assert.ok(wkResult.opusPeak > 0.15, `Expected non-silent Opus Custom decode in Safari/WebKit, peak=${wkResult.opusPeak}`);
    assert.equal(wkResult.plcFrames, 48);
    assert.ok(wkResult.llhlsVideoUnits >= 2 && wkResult.llhlsAudioUnits >= 2, 'Expected CustomLlHlsLane fMP4 demuxing in Safari/WebKit');
    assert.equal(wkResult.workletLoaded, true, 'Expected inline AudioWorklet to load cleanly in Safari/WebKit');
    assert.equal(wkResult.rtcApi.ordered, false);
    assert.equal(wkResult.rtcApi.maxRetransmits, 0);
    assert.equal(wkResult.rtcApi.hasDataChannelSdp, true);
    assert.equal(wkErrors.length, 0, `WebKit page errors: ${wkErrors.join('; ')}`);
    console.log('   PASS: Real Safari / WebKit passed 1 ms Opus Custom WASM + CustomLlHlsLane + AudioWorklet + WebRTC UDP SDP!');
  } finally {
    await webkitBrowser.close();
  }

  console.log('\nALL 7 REAL MULTI-BROWSER (CHROMIUM + WEBKIT/SAFARI) E2E VERIFICATIONS PASSED!');
} finally {
  await browser.close();
  server.close();
}
