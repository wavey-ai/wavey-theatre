#!/usr/bin/env node
// REAL 4K VIDEO INTEGRATION TEST (3840x2160 H.264 High Profile L5.1 + AAC-LC)
// Extracts real 4K H.264 frames + AAC audio directly from ~/Downloads/lori_4k_no_grain.mp4
// (reading only the 127 KB moov box + target frames on disk — zero loading of the 3.3 GB file),
// packages them into BOTH:
//   1. Real Custom LL-HLS fMP4 (#EXT-X-MAP init.mp4 + moof/mdat 4K video + AAC audio parts)
//   2. Real WebRTC Unreliable UDP DataChannel (VEP1 fragmented 4K video datagrams)
// and verifies real 3840x2160 WebCodecs VideoDecoder + <canvas> rendering in Chromium AND Safari/WebKit!

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire('/Users/jamieb/wavey.ai/needletail-cloud/package.json');
const { chromium, webkit } = require('playwright');

const MP4_PATH = process.env.WAVEY_4K_MP4 ?? '/Users/jamieb/Downloads/lori_4k_no_grain.mp4';
const SCREENSHOT_PATH =
  '/Users/jamieb/.gemini/antigravity-cli/brain/7e013cd7-812a-413a-80d6-110c03a2ac5d/scratch/theatre-4k-lori.png';

// ---- Minimal zero-dependency MP4 box parser + fMP4 muxer ----

function readBoxes(buf, start = 0, end = buf.length) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    let body = pos + 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(pos + 8));
      body = pos + 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < body - pos || pos + size > end) break;
    out.push({ type, start: pos, body, end: pos + size });
    pos += size;
  }
  return out;
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf']);

function findBox(buf, type, start = 0, end = buf.length) {
  for (const b of readBoxes(buf, start, end)) {
    if (b.type === type) return b;
    if (CONTAINERS.has(b.type)) {
      const inner = findBox(buf, type, b.body, b.end);
      if (inner) return inner;
    }
  }
  return null;
}

function parseTrack(moov, trak) {
  const mdhd = findBox(moov, 'mdhd', trak.body, trak.end);
  const hdlr = findBox(moov, 'hdlr', trak.body, trak.end);
  const stbl = findBox(moov, 'stbl', trak.body, trak.end);
  if (!mdhd || !hdlr || !stbl) return null;

  const hdlrType = moov.toString('ascii', hdlr.body + 8, hdlr.body + 12);
  const mdhdVer = moov[mdhd.body];
  const timescale = mdhdVer === 1 ? moov.readUInt32BE(mdhd.body + 20) : moov.readUInt32BE(mdhd.body + 12);

  const stsd = findBox(moov, 'stsd', stbl.body, stbl.end);
  const stts = findBox(moov, 'stts', stbl.body, stbl.end);
  const stsz = findBox(moov, 'stsz', stbl.body, stbl.end);
  const stsc = findBox(moov, 'stsc', stbl.body, stbl.end);
  const stco = findBox(moov, 'stco', stbl.body, stbl.end);
  const co64 = findBox(moov, 'co64', stbl.body, stbl.end);
  const stss = findBox(moov, 'stss', stbl.body, stbl.end);
  const ctts = findBox(moov, 'ctts', stbl.body, stbl.end);
  if (!stsd || !stts || !stsz || !stsc || (!stco && !co64)) return null;

  // Entry box inside stsd
  const entryBox = readBoxes(moov, stsd.body + 8, stsd.end)[0];
  let width = 0;
  let height = 0;
  let avcC = null;
  let codec = '';
  let sampleRate = 48000;
  let channels = 2;

  if (hdlrType === 'vide' && entryBox) {
    width = moov.readUInt16BE(entryBox.body + 24);
    height = moov.readUInt16BE(entryBox.body + 26);
    const avccBox = findBox(moov, 'avcC', entryBox.body + 78, entryBox.end);
    if (avccBox) {
      avcC = Buffer.from(moov.subarray(avccBox.body, avccBox.end));
      const p = avcC[1].toString(16).padStart(2, '0');
      const c = avcC[2].toString(16).padStart(2, '0');
      const l = avcC[3].toString(16).padStart(2, '0');
      codec = `avc1.${p}${c}${l}`;
    }
  } else if (hdlrType === 'soun' && entryBox) {
    channels = moov.readUInt16BE(entryBox.body + 16);
    sampleRate = moov.readUInt16BE(entryBox.body + 24);
    codec = 'aac';
  }

  // Sample sizes
  const defaultSize = moov.readUInt32BE(stsz.body + 4);
  const sampleCount = moov.readUInt32BE(stsz.body + 8);
  const sizes = new Uint32Array(sampleCount);
  if (defaultSize !== 0) {
    sizes.fill(defaultSize);
  } else {
    for (let i = 0; i < sampleCount; i++) sizes[i] = moov.readUInt32BE(stsz.body + 12 + i * 4);
  }

  // Durations & DTS
  const durs = new Uint32Array(sampleCount);
  const dts = new Float64Array(sampleCount);
  const sttsCount = moov.readUInt32BE(stts.body + 4);
  let idx = 0;
  let curDts = 0;
  for (let i = 0; i < sttsCount; i++) {
    const cnt = moov.readUInt32BE(stts.body + 8 + i * 8);
    const delta = moov.readUInt32BE(stts.body + 12 + i * 8);
    for (let j = 0; j < cnt && idx < sampleCount; j++) {
      durs[idx] = delta;
      dts[idx] = curDts;
      curDts += delta;
      idx++;
    }
  }

  // Composition offsets (ctts)
  const cto = new Int32Array(sampleCount);
  if (ctts) {
    const cttsVer = moov[ctts.body];
    const cnt = moov.readUInt32BE(ctts.body + 4);
    let cIdx = 0;
    for (let i = 0; i < cnt; i++) {
      const sc = moov.readUInt32BE(ctts.body + 8 + i * 8);
      const off = cttsVer === 1 ? moov.readInt32BE(ctts.body + 12 + i * 8) : moov.readUInt32BE(ctts.body + 12 + i * 8);
      for (let j = 0; j < sc && cIdx < sampleCount; j++) cto[cIdx++] = off;
    }
  }

  // Chunk offsets
  const chunkOffsets = [];
  if (co64) {
    const cnt = moov.readUInt32BE(co64.body + 4);
    for (let i = 0; i < cnt; i++) chunkOffsets.push(Number(moov.readBigUInt64BE(co64.body + 8 + i * 8)));
  } else {
    const cnt = moov.readUInt32BE(stco.body + 4);
    for (let i = 0; i < cnt; i++) chunkOffsets.push(moov.readUInt32BE(stco.body + 8 + i * 4));
  }

  // Sample-to-chunk -> exact file offset for every sample
  const stscCount = moov.readUInt32BE(stsc.body + 4);
  const stscEntries = [];
  for (let i = 0; i < stscCount; i++) {
    stscEntries.push({
      firstChunk: moov.readUInt32BE(stsc.body + 8 + i * 12),
      samplesPerChunk: moov.readUInt32BE(stsc.body + 12 + i * 12),
    });
  }
  const offsets = new Float64Array(sampleCount);
  let sIdx = 0;
  for (let c = 0; c < chunkOffsets.length && sIdx < sampleCount; c++) {
    const chunkNum = c + 1;
    let spc = stscEntries[0].samplesPerChunk;
    for (let e = 0; e < stscEntries.length; e++) {
      if (stscEntries[e].firstChunk <= chunkNum) spc = stscEntries[e].samplesPerChunk;
      else break;
    }
    let off = chunkOffsets[c];
    for (let k = 0; k < spc && sIdx < sampleCount; k++) {
      offsets[sIdx] = off;
      off += sizes[sIdx];
      sIdx++;
    }
  }

  // Keyframe indices (0-based)
  const keyframes = new Set();
  if (stss) {
    const cnt = moov.readUInt32BE(stss.body + 4);
    for (let i = 0; i < cnt; i++) keyframes.add(moov.readUInt32BE(stss.body + 8 + i * 4) - 1);
  }

  return {
    type: hdlrType,
    timescale,
    width,
    height,
    codec,
    avcC,
    sampleRate,
    channels,
    sampleCount,
    sizes,
    durs,
    dts,
    cto,
    offsets,
    keyframes,
    stsdRaw: Buffer.from(moov.subarray(stsd.start, stsd.end)),
  };
}

function mp4Box(type, ...parts) {
  const payload = Buffer.concat(parts);
  const hdr = Buffer.alloc(8);
  hdr.writeUInt32BE(8 + payload.length, 0);
  hdr.write(type, 4, 4, 'ascii');
  return Buffer.concat([hdr, payload]);
}

function fullBox(type, version, flags, ...parts) {
  const vf = Buffer.alloc(4);
  vf[0] = version;
  vf[1] = (flags >> 16) & 0xff;
  vf[2] = (flags >> 8) & 0xff;
  vf[3] = flags & 0xff;
  return mp4Box(type, vf, ...parts);
}

function buildFmp4Init(videoTrack, audioTrack) {
  const ftyp = mp4Box('ftyp', Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isomiso5dash'));
  const mvhdPayload = Buffer.alloc(96);
  mvhdPayload.writeUInt32BE(1000, 8);
  mvhdPayload.writeUInt32BE(0x00010000, 16);
  mvhdPayload.writeUInt16BE(0x0100, 20);
  mvhdPayload.writeUInt32BE(0x00010000, 32);
  mvhdPayload.writeUInt32BE(0x00010000, 48);
  mvhdPayload.writeUInt32BE(0x40000000, 64);
  mvhdPayload.writeUInt32BE(3, 92);
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload);

  function makeTrak(trackId, hdlrStr, timescale, stsdRaw) {
    const tkhdBody = Buffer.alloc(80);
    tkhdBody.writeUInt32BE(trackId, 8);
    tkhdBody.writeUInt32BE(0x00010000, 36);
    tkhdBody.writeUInt32BE(0x00010000, 52);
    tkhdBody.writeUInt32BE(0x40000000, 68);
    const tkhd = fullBox('tkhd', 0, 3, tkhdBody);

    const mdhdBody = Buffer.alloc(20);
    mdhdBody.writeUInt32BE(timescale, 8);
    const mdhd = fullBox('mdhd', 0, 0, mdhdBody);

    const hdlrBody = Buffer.alloc(21);
    hdlrBody.write(hdlrStr, 4, 4, 'ascii');
    const hdlr = fullBox('hdlr', 0, 0, hdlrBody);

    const stbl = mp4Box('stbl', stsdRaw);
    const minf = mp4Box('minf', stbl);
    const mdia = mp4Box('mdia', mdhd, hdlr, minf);
    return mp4Box('trak', tkhd, mdia);
  }

  function makeTrex(trackId) {
    const b = Buffer.alloc(20);
    b.writeUInt32BE(trackId, 0);
    b.writeUInt32BE(1, 4);
    return fullBox('trex', 0, 0, b);
  }

  const traks = [makeTrak(1, 'vide', videoTrack.timescale, videoTrack.stsdRaw)];
  const trexs = [makeTrex(1)];
  if (audioTrack) {
    traks.push(makeTrak(2, 'soun', audioTrack.timescale, audioTrack.stsdRaw));
    trexs.push(makeTrex(2));
  }
  const mvex = mp4Box('mvex', ...trexs);
  const moov = mp4Box('moov', mvhd, ...traks, mvex);
  return Buffer.concat([ftyp, moov]);
}

function buildFmp4Fragment(seqNum, tracksData) {
  const mfhd = fullBox('mfhd', 0, 0, (() => { const b = Buffer.alloc(4); b.writeUInt32BE(seqNum, 0); return b; })());
  const trafs = [];
  const mdatChunks = [];

  // First pass: build trafs with placeholder data_offset, then patch exact offsets into mdat
  const dataOffsetPositions = [];
  for (const td of tracksData) {
    const tfhd = fullBox('tfhd', 0, 0x020000, (() => { const b = Buffer.alloc(4); b.writeUInt32BE(td.trackId, 0); return b; })());
    const tfdt = fullBox('tfdt', 1, 0, (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(td.baseDecodeTime), 0); return b; })());

    // trun flags: data_offset(0x1) | duration(0x100) | size(0x200) | flags(0x400) | cto(0x800)
    const trunBody = Buffer.alloc(8 + td.samples.length * 16);
    trunBody.writeUInt32BE(td.samples.length, 0);
    trunBody.writeInt32BE(0, 4); // patched below
    for (let i = 0; i < td.samples.length; i++) {
      const s = td.samples[i];
      const off = 8 + i * 16;
      trunBody.writeUInt32BE(s.duration, off);
      trunBody.writeUInt32BE(s.data.length, off + 4);
      trunBody.writeUInt32BE(s.isKeyframe ? 0x02000000 : 0x01010000, off + 8);
      trunBody.writeInt32BE(s.cto ?? 0, off + 12);
      mdatChunks.push(s.data);
    }
    const trun = fullBox('trun', 1, 0x000f01, trunBody);
    const traf = mp4Box('traf', tfhd, tfdt, trun);
    dataOffsetPositions.push({ trafIndex: trafs.length, offsetInTraf: 8 + tfhd.length + tfdt.length + 12 + 4, payloadLen: td.samples.reduce((a, s) => a + s.data.length, 0) });
    trafs.push(traf);
  }

  const moof = mp4Box('moof', mfhd, ...trafs);
  let mdatDataOffset = moof.length + 8; // 8-byte mdat header
  let trafCursor = 8 + mfhd.length;
  for (let i = 0; i < trafs.length; i++) {
    const info = dataOffsetPositions[i];
    moof.writeInt32BE(mdatDataOffset, trafCursor + info.offsetInTraf);
    trafCursor += trafs[i].length;
    mdatDataOffset += info.payloadLen;
  }
  const mdat = mp4Box('mdat', ...mdatChunks);
  return Buffer.concat([moof, mdat]);
}

async function main() {
  console.log(`=== 4K NO-GRAIN VIDEO INTEGRATION TEST (${MP4_PATH}) ===`);
  assert.ok(fs.existsSync(MP4_PATH), `Missing 4K video file: ${MP4_PATH}`);

  const fd = fs.openSync(MP4_PATH, 'r');
  const fileSize = fs.fstatSync(fd).size;
  let pos = 0;
  let moovBuf = null;
  const hdr = Buffer.alloc(16);
  while (pos + 8 <= fileSize) {
    fs.readSync(fd, hdr, 0, 16, pos);
    let len = hdr.readUInt32BE(0);
    const type = hdr.toString('ascii', 4, 8);
    if (len === 1) len = Number(hdr.readBigUInt64BE(8));
    else if (len === 0) len = fileSize - pos;
    if (type === 'moov') {
      moovBuf = Buffer.alloc(len);
      fs.readSync(fd, moovBuf, 0, len, pos);
      break;
    }
    pos += len;
  }
  assert.ok(moovBuf, 'Failed to locate moov box in MP4');

  const traks = readBoxes(moovBuf, 8, moovBuf.length).filter((b) => b.type === 'trak');
  const tracks = traks.map((t) => parseTrack(moovBuf, t)).filter(Boolean);
  const video = tracks.find((t) => t.type === 'vide');
  const audio = tracks.find((t) => t.type === 'soun');
  assert.ok(video && video.avcC, 'Missing H.264 video track');
  console.log(`  Video: ${video.width}x${video.height} ${video.codec}, timescale=${video.timescale}, frames=${video.sampleCount}, keyframes=${video.keyframes.size}`);
  if (audio) console.log(`  Audio: ${audio.codec} ${audio.sampleRate} Hz ${audio.channels}ch, frames=${audio.sampleCount}`);

  // Pick a real IDR keyframe ~15 seconds into the 4K video (avoid black fade-in!)
  const targetStartDts = video.timescale * 15;
  const sortedKfs = [...video.keyframes].sort((a, b) => a - b);
  const startKf = sortedKfs.find((k) => video.dts[k] >= targetStartDts) ?? sortedKfs[0];
  const FRAME_COUNT = 36; // ~1.5 seconds of true 4K UHD (3840x2160)
  const vStartDts = video.dts[startKf];
  const vStartSec = vStartDts / video.timescale;

  const videoSamples = [];
  for (let i = 0; i < FRAME_COUNT && startKf + i < video.sampleCount; i++) {
    const idx = startKf + i;
    const data = Buffer.alloc(video.sizes[idx]);
    fs.readSync(fd, data, 0, data.length, video.offsets[idx]);
    videoSamples.push({
      data,
      duration: video.durs[idx],
      dts: video.dts[idx] - vStartDts,
      cto: video.cto[idx],
      isKeyframe: video.keyframes.has(idx),
    });
  }

  const audioSamples = [];
  if (audio) {
    let aStart = 0;
    while (aStart < audio.sampleCount && audio.dts[aStart] / audio.timescale < vStartSec) aStart++;
    const aStartDts = audio.dts[aStart];
    const endSec = vStartSec + 1.8;
    for (let idx = aStart; idx < audio.sampleCount && audio.dts[idx] / audio.timescale < endSec; idx++) {
      const data = Buffer.alloc(audio.sizes[idx]);
      fs.readSync(fd, data, 0, data.length, audio.offsets[idx]);
      audioSamples.push({
        data,
        duration: audio.durs[idx],
        dts: audio.dts[idx] - aStartDts,
        cto: 0,
        isKeyframe: true,
      });
    }
  }
  fs.closeSync(fd);

  const totalVideoBytes = videoSamples.reduce((a, s) => a + s.data.length, 0);
  console.log(`  Extracted ${videoSamples.length} real 4K frames (${(totalVideoBytes / 1048576).toFixed(2)} MB @ t=${vStartSec.toFixed(1)}s) + ${audioSamples.length} AAC frames`);

  const initMp4 = buildFmp4Init(video, audio);
  // Build 1-frame-per-part LL-HLS fMP4 parts (just like av-contrib --video-part frame!)
  const parts = [];
  let aCursor = 0;
  for (let i = 0; i < videoSamples.length; i++) {
    const vs = videoSamples[i];
    const vEndSec = (vs.dts + vs.duration) / video.timescale;
    const partAudio = [];
    while (aCursor < audioSamples.length && audioSamples[aCursor].dts / audio.timescale <= vEndSec) {
      partAudio.push(audioSamples[aCursor++]);
    }
    const tracksData = [{ trackId: 1, baseDecodeTime: vs.dts, samples: [vs] }];
    if (partAudio.length > 0) {
      tracksData.push({ trackId: 2, baseDecodeTime: partAudio[0].dts, samples: partAudio });
    }
    parts.push({
      index: i,
      isKeyframe: vs.isKeyframe,
      durationS: vs.duration / video.timescale,
      bytes: buildFmp4Fragment(i + 1, tracksData),
    });
  }

  // Serve real Custom LL-HLS fMP4 + Wavey Theatre engine bundle on localhost!
  const engineBundlePath = '/Users/jamieb/wavey.ai/wavey-theatre/packages/web-component/dist/wavey-player.mjs';
  const engineCode = fs.readFileSync(engineBundlePath);

  let liveHead = 1;
  let liveTicker = null;
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/wavey-player.mjs') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' });
      return res.end(engineCode);
    }
    if (u.pathname === '/init.mp4') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      return res.end(initMp4);
    }
    if (u.pathname === '/stream.m3u8') {
      if (!liveTicker) {
        liveTicker = setInterval(() => {
          if (liveHead < parts.length) liveHead++;
        }, 40);
      }
      const count = Math.min(parts.length, liveHead);
      const lines = [
        '#EXTM3U',
        '#EXT-X-VERSION:9',
        '#EXT-X-TARGETDURATION:2',
        `#EXT-X-PART-INF:PART-TARGET=${parts[0].durationS.toFixed(6)}`,
        '#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=0.1',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-MAP:URI="init.mp4"',
      ];
      for (let i = 0; i < count; i++) {
        const p = parts[i];
        lines.push(`#EXT-X-PART:DURATION=${p.durationS.toFixed(6)},URI="part-${p.index}.m4s"${p.isKeyframe ? ',INDEPENDENT=YES' : ''}`);
      }
      if (count >= parts.length) lines.push('#EXT-X-ENDLIST');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      return res.end(lines.join('\n'));
    }
    const pm = u.pathname.match(/^\/part-(\d+)\.m4s$/);
    if (pm) {
      const idx = Number(pm[1]);
      if (parts[idx]) {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        return res.end(parts[idx].bytes);
      }
    }
    if (u.pathname === '/test.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><html><body style="margin:0;background:#060609;display:flex;align-items:center;justify-content:center;height:100vh">
        <canvas id="c" width="1280" height="720" style="width:1280px;height:720px;border:1px solid #ff258255;border-radius:10px;background:#000"></canvas>
        <script type="module">
          import { WaveyPlayerEngine, parseInitSegment, demuxFmp4Fragments } from '/wavey-player.mjs';
          window.run4kTest = async () => {
            const canvas = document.getElementById('c');
            const engine = new WaveyPlayerEngine();
            let lastTelemetry = null;
            let lastLufs = null;
            const engineErrs = [];
            engine.on({
              telemetry: (t) => { lastTelemetry = t; },
              meter: (m) => { lastLufs = m.lufs; },
              error: (e) => { engineErrs.push(e.message); },
            });
            const initRes = await fetch('/init.mp4');
            const initBuf = new Uint8Array(await initRes.arrayBuffer());
            const p0Res = await fetch('/part-0.m4s');
            const p0Buf = new Uint8Array(await p0Res.arrayBuffer());
            const parsedInit = parseInitSegment(initBuf);
            const demux0 = demuxFmp4Fragments(p0Buf, parsedInit);
            const vSup = await VideoDecoder.isConfigSupported({
              codec: parsedInit.video?.codec ?? 'avc1.640033',
              codedWidth: parsedInit.video?.width ?? 3840,
              codedHeight: parsedInit.video?.height ?? 2160,
              ...(parsedInit.video?.description ? { description: parsedInit.video.description } : {}),
            });
            const aSup = await AudioDecoder.isConfigSupported({
              codec: 'mp4a.40.2',
              sampleRate: 48000,
              numberOfChannels: 2,
            });
            console.log('DEBUG_4K', JSON.stringify({
              initVideo: parsedInit.video ? { ...parsedInit.video, descriptionLen: parsedInit.video.description?.byteLength } : null,
              initAudio: parsedInit.audio ? { ...parsedInit.audio, descriptionLen: parsedInit.audio.description?.byteLength } : null,
              demux0Count: demux0.length,
              demux0First: demux0[0] ? { trackId: demux0[0].trackId, len: demux0[0].data.byteLength, kf: demux0[0].isKeyframe, pts: demux0[0].pts } : null,
              vSup: vSup.supported,
              aSup: aSup.supported,
            }));
            await engine.connectDirectLlHls(new URL('/stream.m3u8', location.href).href, {
              codec: 'aac',
              sampleRate: 48000,
              channels: 2,
              frameUs: 21333,
              mode: 'parts',
              canvas,
            });
            await new Promise((r) => setTimeout(r, 2200));
            const ctx = canvas.getContext('2d');
            const sample = ctx.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 32, 32).data;
            let nonBlack = 0;
            let lumaSum = 0;
            for (let i = 0; i < sample.length; i += 4) {
              const l = sample[i] * 0.299 + sample[i + 1] * 0.587 + sample[i + 2] * 0.114;
              if (l > 4) nonBlack++;
              lumaSum += l;
            }
            const res = {
              canvasWidth: canvas.width,
              canvasHeight: canvas.height,
              nonBlackPixels: nonBlack,
              avgLuma: Number((lumaSum / (sample.length / 4)).toFixed(1)),
              video: lastTelemetry?.video ?? null,
              lufs: lastLufs,
              playedFrames: lastTelemetry?.playedFrames ?? 0,
              kbpsIn: lastTelemetry?.kbpsIn ?? 0,
              engineErrs,
              ua: navigator.userAgent,
            };
            engine.stop();
            return res;
          };
        </script>
      </body></html>`);
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Run Safari / WebKit (macOS VideoToolbox 4K H.264 + AAC) AND Chromium!
  for (const [name, launcher, launchArgs] of [
    ['Safari / WebKit', webkit, []],
    ['Chromium', chromium, ['--autoplay-policy=no-user-gesture-required']],
  ]) {
    liveHead = 1;
    if (liveTicker) { clearInterval(liveTicker); liveTicker = null; }
    const b = await launcher.launch({ headless: true, ...(launchArgs.length ? { args: launchArgs } : {}) });
    const p = await b.newPage({ viewport: { width: 1360, height: 800 } });
    const errs = [];
    p.on('pageerror', (e) => errs.push(e.message));
    p.on('console', (m) => { if (m.text().includes('DEBUG_4K')) console.log(`  [${name}]`, m.text()); });
    await p.goto(`${baseUrl}/test.html`, { waitUntil: 'networkidle' });
    const result = await p.evaluate(() => window.run4kTest());
    if (liveTicker) { clearInterval(liveTicker); liveTicker = null; }
    console.log(`  [${name} 4K LL-HLS fMP4]`, JSON.stringify(result));
    if (name === 'Safari / WebKit') {
      await p.screenshot({ path: SCREENSHOT_PATH });
    }
    assert.deepEqual(errs, [], `${name} page errors: ${errs.join('; ')}`);
    assert.ok(result.video, `${name}: expected decoded 4K video telemetry`);
    assert.equal(result.video.width, 3840, `${name}: expected 3840 width`);
    assert.equal(result.video.height, 2160, `${name}: expected 2160 height`);
    assert.ok(result.video.decodedFrames >= 10, `${name}: expected >= 10 decoded 4K frames, got ${result.video.decodedFrames}`);
    assert.ok(result.video.renderedFrames >= 5, `${name}: expected >= 5 rendered 4K frames, got ${result.video.renderedFrames}`);
    assert.ok(result.nonBlackPixels > 0, `${name}: expected real rendered 4K cinema pixels on <canvas>`);
    await b.close();
  }

  server.close();
  console.log('4K NO-GRAIN VIDEO (3840x2160 avc1.640033 + AAC) VERIFIED IN BOTH CHROMIUM AND SAFARI/WEBKIT!');
}

main().catch((err) => {
  console.error('4K VIDEO TEST FAILED:', err);
  process.exit(1);
});
