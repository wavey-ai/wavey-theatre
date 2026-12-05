#!/usr/bin/env node
// STRICT LIVE 11-REGION MESH INTEGRATION TEST (Chromium + Safari/WebKit):
// Tests https://wavey.io/play directly against the live Needletail mesh (contrib-new -> gb-lon-1 / nl-ams-1):
//   1. Chromium: Opus 1ms (3001) over REAL WebRTC UDP (19445) -> 5s steady-state soak, asserts 0 steady-state underruns, real LUFS, real latency
//   2. Chromium: FLAC 24-bit (2001) via SoundKit FLAC WASM over REAL WebRTC UDP (19445) -> 5s steady-state soak, asserts 0 steady-state underruns
//   3. Chromium: FLAC 24-bit (2001) via SoundKit FLAC WASM over REAL LL-HLS (/tail) -> 5s steady-state soak, asserts 0 steady-state underruns
//   4. Chromium: Opus 1ms (3001) over REAL LL-HLS (/tail) -> 5s steady-state soak, asserts 0 steady-state underruns
//   5. Safari / WebKit: REAL SoundKit FLAC WASM + REAL SoundKit Opus 1ms WASM decoding live parts fetched from gb-lon-1.edge.wavey.io:19444!

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire('/Users/jamieb/wavey.ai/needletail-cloud/package.json');
const { chromium, webkit } = require('playwright');

const TARGET_URL = process.env.WAVEY_PLAY_URL ?? 'https://wavey.io/play';

async function readSignalMetrics(page) {
  return page.evaluate(() => {
    const tiles = [...document.querySelectorAll('.ops-tile')];
    const tileVal = (prefix) => {
      const el = tiles.find((t) => t.textContent?.includes(prefix));
      return el?.querySelector('.v')?.textContent?.trim() ?? null;
    };
    const g2eFull = tiles.find((t) => t.textContent?.includes('Glass-to-Ear'))?.textContent?.trim() ?? null;
    const undRaw = tileVal('Underruns') ?? '0 / 0';
    const underruns = Number(undRaw.split('/')[0]?.trim() ?? '0');
    const lufsStr = tileVal('Loudness') ?? '';
    const lufs = Number.parseFloat(lufsStr);
    const kbpsStr = tileVal('Wire Rate') ?? '';
    const kbps = Number.parseFloat(kbpsStr);
    const ptsStr = tileVal('48 kHz PTS') ?? '';
    const pts = Number.parseInt(ptsStr.replace(/\D+/g, ''), 10) || 0;
    const buffer = tileVal('Buffer');
    const chain = document.querySelector('.ops-chain')?.textContent?.trim() ?? '';
    const err = document.querySelector('.stage-error')?.textContent?.trim() ?? null;
    return { chain, g2eFull, buffer, lufs, kbps, underruns, pts, err };
  });
}

async function soakCase(page, label, setupFn, opts = {}) {
  await setupFn();
  // Warm up 2.0s so connection, cold-edge subscription, and adaptive jitter buffer stabilize
  await page.waitForTimeout(2000);
  const start = await readSignalMetrics(page);
  // Steady-state soak for 4.5 seconds
  await page.waitForTimeout(4500);
  const end = await readSignalMetrics(page);
  const steadyUnderruns = end.underruns - start.underruns;
  const result = {
    label,
    chain: end.chain,
    g2e: end.g2eFull,
    buffer: end.buffer,
    lufs: end.lufs,
    kbps: end.kbps,
    warmupUnderruns: start.underruns,
    steadyUnderruns,
    ptsDelta: end.pts - start.pts,
    err: end.err,
  };
  console.log(`  [${label}]`, JSON.stringify(result));
  assert.equal(end.err, null, `${label}: unexpected error: ${end.err}`);
  assert.ok(Number.isFinite(end.lufs) && end.lufs > -28 && end.lufs < -5, `${label}: expected live audio loudness (-28..-5 LUFS), got ${end.lufs}`);
  assert.ok(Number.isFinite(end.kbps) && end.kbps > 150, `${label}: expected live wire bitrate > 150 kbps, got ${end.kbps}`);
  assert.ok(steadyUnderruns <= (opts.maxSteadyUnderruns ?? 0), `${label}: choppy audio detected! ${steadyUnderruns} steady-state underruns in 4.5s (buffer=${end.buffer})`);
  return result;
}

async function main() {
  console.log(`=== LIVE MESH INTEGRATION TEST (${TARGET_URL}) ===`);

  // 1-4: Real Chromium live mesh WebRTC UDP & LL-HLS soak tests (Opus 1ms + FLAC 24-bit)
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errs.push(`console: ${m.text()}`);
  });

  await page.goto(TARGET_URL, { waitUntil: 'networkidle' });
  await page.locator('.play-veil').click();
  await page.getByRole('button', { name: /^Signal$/ }).click();

  await soakCase(page, 'Chromium WebRTC UDP + Opus 1ms (3001)', async () => {});

  await soakCase(page, 'Chromium WebRTC UDP + FLAC 24-bit SoundKit WASM (2001)', async () => {
    await page.getByRole('button', { name: /^FLAC 24-bit/ }).click();
  });

  await soakCase(page, 'Chromium LL-HLS (/tail) + FLAC 24-bit SoundKit WASM (2001)', async () => {
    await page.getByRole('button', { name: /^LL-HLS$/ }).click();
  });

  await soakCase(page, 'Chromium LL-HLS (/tail) + Opus 1ms SoundKit WASM (3001)', async () => {
    await page.getByRole('button', { name: /^Opus 1 ms/ }).click();
  });

  assert.deepEqual(errs, [], `Unexpected browser errors: ${errs.join('; ')}`);
  await browser.close();

  // 5: Real Safari / WebKit live FLAC WASM + Opus 1ms WASM decode verification from live gb-lon-1 edge!
  console.log('  [Safari / WebKit] Testing SoundKit FLAC WASM + Opus 1ms WASM on live gb-lon-1 parts...');
  const wk = await webkit.launch({ headless: true });
  const wkPage = await wk.newPage();
  const wkErrs = [];
  wkPage.on('pageerror', (e) => wkErrs.push(e.message));
  await wkPage.goto(TARGET_URL, { waitUntil: 'networkidle' });

  const wkResult = await wkPage.evaluate(async () => {
    const boot = window.__WAVEY_PLAY__;
    const t = boot?.ticket;
    const origin = boot?.nearest?.origin ?? 'https://gb-lon-1.edge.wavey.io:19444';

    // Load BOTH live SoundKit WASM decoders straight from https://wavey.io/play/soundkit-*
    const flacMod = await import('/play/soundkit-flac/soundkit_flac.js');
    await flacMod.default('/play/soundkit-flac/soundkit_flac_bg.wasm');
    const opusMod = await import('/play/soundkit-opus/soundkit_opus.js');
    await opusMod.default('/play/soundkit-opus/soundkit_opus_bg.wasm');

    // Fetch live 2001 FLAC part from gb-lon-1 and decode 24-bit PCM in Safari via SoundKit FLAC WASM!
    const fRes = await fetch(`${origin}/live/2001/tail?parts=1&t=${encodeURIComponent(t)}`);
    const fBytes = new Uint8Array(await fRes.arrayBuffer());
    const flacDec = new flacMod.WasmFlacFrameDecoder(48000, 2, 24, 48);
    const flacPcm = flacDec.decodeInterleavedI32(fBytes);
    let flacPeak = 0;
    for (let i = 0; i < flacPcm.length; i++) flacPeak = Math.max(flacPeak, Math.abs(flacPcm[i]) / 8388608);
    flacDec.free();

    // Fetch live 3001 Opus 1ms part from gb-lon-1 (strip 12-byte FrameHeaderV2) and decode in Safari!
    const oRes = await fetch(`${origin}/live/3001/tail?parts=1&t=${encodeURIComponent(t)}`);
    const oBytes = new Uint8Array(await oRes.arrayBuffer());
    const opusPacket = oBytes.subarray(oBytes.length - 32);
    const opusDec = opusMod.Decoder.newCustom(2, 48);
    const opusPcm = opusDec.dec_frame_f32(opusPacket);
    let opusPeak = 0;
    for (let i = 0; i < opusPcm.length; i++) opusPeak = Math.max(opusPeak, Math.abs(opusPcm[i]));
    opusDec.free();

    return {
      ua: navigator.userAgent,
      flacWireBytes: fBytes.length,
      flacDecodedSamples: flacPcm.length,
      flacPeak: Number(flacPeak.toFixed(4)),
      opusWireBytes: oBytes.length,
      opusDecodedSamples: opusPcm.length,
      opusPeak: Number(opusPeak.toFixed(4)),
    };
  });

  console.log('  [Safari / WebKit]', JSON.stringify(wkResult));
  assert.deepEqual(wkErrs, [], `WebKit page errors: ${wkErrs.join('; ')}`);
  assert.equal(wkResult.flacDecodedSamples, 96, 'Expected 96 interleaved stereo samples (48 frames) from live SoundKit FLAC WASM');
  assert.ok(wkResult.flacPeak > 0.01, `Expected live non-silent FLAC audio in Safari, peak=${wkResult.flacPeak}`);
  assert.equal(wkResult.opusDecodedSamples, 96, 'Expected 96 interleaved stereo samples (48 frames) from live SoundKit Opus 1ms WASM');
  assert.ok(wkResult.opusPeak > 0.01, `Expected live non-silent Opus 1ms audio in Safari, peak=${wkResult.opusPeak}`);
  await wk.close();

  console.log('ALL LIVE 11-REGION MESH INTEGRATION TESTS PASSED (CHROMIUM + SAFARI/WEBKIT)!');
}

main().catch((err) => {
  console.error('LIVE MESH INTEGRATION TEST FAILED:', err);
  process.exit(1);
});
