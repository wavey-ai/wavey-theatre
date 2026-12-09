// Inline AudioWorkletProcessor source written as pure, self-contained ES2020 JS
// (never relies on Function.prototype.toString() of transpiled/minified TS classes,
// so Vite / Rollup / esbuild / Terser production builds never inject missing helpers like __publicField).

export const WORKLET_PROCESSOR_NAME = 'wavey-theatre-playout';

export interface WorkletStatsMessage {
  t: 'stats';
  wallMs: number;
  buffered: number;
  underruns: number;
  dropped: number;
  played: number;
  state: 'idle' | 'buffering' | 'playing';
  rate?: number;
  playingPubMs?: number;
  playingPts?: number;
  meter: {
    peakL: number;
    peakR: number;
    rmsL: number;
    rmsR: number;
    lufs: number;
    correlation: number;
    bands: number[];
  };
}

export function buildWorkletSource(): string {
  return `"use strict";
class PlanarRing {
  constructor(channels, capacity) {
    this.channels = channels;
    this.capacity = capacity;
    this.buffers = [];
    for (let c = 0; c < channels; c++) this.buffers.push(new Float32Array(capacity));
    this.readPos = 0;
    this.writePos = 0;
    this.size = 0;
    this.writtenTotal = 0;
    this.readTotal = 0;
  }
  write(planar, frames) {
    const space = this.capacity - this.size;
    const n = frames < space ? frames : space;
    if (n <= 0) return 0;
    const first = Math.min(n, this.capacity - this.writePos);
    const second = n - first;
    for (let c = 0; c < this.channels; c++) {
      const src = planar[c] || planar[0];
      const dst = this.buffers[c];
      dst.set(src.subarray(0, first), this.writePos);
      if (second > 0) dst.set(src.subarray(first, n), 0);
    }
    this.writePos = (this.writePos + n) % this.capacity;
    this.size += n;
    this.writtenTotal += n;
    return n;
  }
  read(outputs, frames) {
    const n = frames < this.size ? frames : this.size;
    if (n <= 0) return 0;
    const first = Math.min(n, this.capacity - this.readPos);
    const second = n - first;
    for (let c = 0; c < outputs.length; c++) {
      const src = this.buffers[c < this.channels ? c : 0];
      const dst = outputs[c];
      dst.set(src.subarray(this.readPos, this.readPos + first), 0);
      if (second > 0) dst.set(src.subarray(0, second), first);
    }
    this.readPos = (this.readPos + n) % this.capacity;
    this.size -= n;
    this.readTotal += n;
    return n;
  }
  readResampled(outputs, frames, rate, fracRef) {
    // 4-point Hermite cubic interpolation (Catmull-Rom) for artifact-free micro-time-scaling
    // without high-frequency linear roll-off; falls back to linear when size < 4.
    let frac = fracRef.v;
    let outIdx = 0;
    const cap = this.capacity;
    while (outIdx < frames && this.size >= 2) {
      const idx1 = this.readPos;
      const idx2 = idx1 + 1 < cap ? idx1 + 1 : 0;
      if (this.size >= 4) {
        const idx3 = idx2 + 1 < cap ? idx2 + 1 : 0;
        const hasPrev = this.readTotal > 0 && this.size < cap;
        const idx0 = idx1 > 0 ? idx1 - 1 : cap - 1;
        const t = frac;
        for (let c = 0; c < outputs.length; c++) {
          const src = this.buffers[c < this.channels ? c : 0];
          const y1 = src[idx1];
          const y2 = src[idx2];
          const y0 = hasPrev ? src[idx0] : (2 * y1 - y2);
          const y3 = src[idx3];
          const c0 = y1;
          const c1 = 0.5 * (y2 - y0);
          const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
          const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
          outputs[c][outIdx] = ((c3 * t + c2) * t + c1) * t + c0;
        }
      } else {
        const w1 = frac;
        const w0 = 1 - w1;
        for (let c = 0; c < outputs.length; c++) {
          const src = this.buffers[c < this.channels ? c : 0];
          outputs[c][outIdx] = src[idx1] * w0 + src[idx2] * w1;
        }
      }
      outIdx++;
      frac += rate;
      if (frac >= 1) {
        const adv = Math.floor(frac);
        frac -= adv;
        const step = adv < this.size ? adv : this.size;
        this.readPos = (this.readPos + step) % cap;
        this.size -= step;
        this.readTotal += step;
      }
    }
    fracRef.v = frac;
    return outIdx;
  }
  skip(frames) {
    const n = frames < this.size ? frames : this.size;
    if (n <= 0) return 0;
    this.readPos = (this.readPos + n) % this.capacity;
    this.size -= n;
    this.readTotal += n;
    return n;
  }
  clear() {
    this.readPos = 0;
    this.writePos = 0;
    this.size = 0;
  }
}

class PlayoutController {
  constructor(targetFrames, slackFrames, slowRate, fastRate, hardOverFrames) {
    this.target = targetFrames;
    this.slack = slackFrames;
    this.slowRate = typeof slowRate === 'number' ? slowRate : 0.9985;
    this.fastRate = typeof fastRate === 'number' ? fastRate : 1.0015;
    this.hardOver = typeof hardOverFrames === 'number' ? hardOverFrames : 13440;
    this.state = 'buffering';
    this.underruns = 0;
    this.droppedFrames = 0;
    this.playedFrames = 0;
    this.firstAudioAt = -1;
    this.fadeInLeft = 0;
    this.fadeInTotal = 192;
    this.fracRef = { v: 0 };
    this.lastRate = 1.0;
  }
  render(ring, outputs, frames) {
    if (this.state === 'idle') {
      for (let c = 0; c < outputs.length; c++) outputs[c].fill(0);
      this.lastRate = 1.0;
      return;
    }
    if (this.state === 'buffering') {
      if (ring.size < this.target) {
        for (let c = 0; c < outputs.length; c++) outputs[c].fill(0);
        this.lastRate = 1.0;
        return;
      }
      this.state = 'playing';
      this.fracRef.v = 0;
      if (this.underruns > 0) this.fadeInLeft = this.fadeInTotal;
      if (this.firstAudioAt < 0) this.firstAudioAt = ring.readTotal;
    }
    const maxAllowed = this.target + this.slack;
    const hardLimit = maxAllowed + this.hardOver;
    if (ring.size > hardLimit) {
      this.droppedFrames += ring.skip(ring.size - this.target);
      this.fracRef.v = 0;
      this.fadeInLeft = Math.max(this.fadeInLeft, 192);
    }
    let got;
    const deficit = this.target - ring.size;
    const midAllowed = this.target + Math.max(1920, Math.round(this.slack * 0.5));
    if (this.slowRate < 0.9999 && deficit > 720 && ring.size >= frames + 4) {
      // Recipe-controlled gentle cushion growth (Adaptive: 0.996x; Ultra-Low: 0.988x).
      this.lastRate = this.slowRate;
      got = ring.readResampled(outputs, frames, this.slowRate, this.fracRef);
    } else if (this.fastRate > 1.0001 && ring.size > maxAllowed && ring.size >= frames + 8) {
      // Gear 2 above maxAllowed: brisk smooth edge-chase (1.035x drains 35 ms/s cleanly without clicks).
      const gear2Rate = Math.max(this.fastRate, 1.035);
      this.lastRate = gear2Rate;
      got = ring.readResampled(outputs, frames, gear2Rate, this.fracRef);
    } else if (this.fastRate > 1.0001 && ring.size > midAllowed && ring.size >= frames + 8) {
      // Gear 1.5 above target + half-slack: fights back toward live edge (1.015x drains 15 ms/s).
      const gear15Rate = Math.max(this.fastRate, 1.015);
      this.lastRate = gear15Rate;
      got = ring.readResampled(outputs, frames, gear15Rate, this.fracRef);
    } else if (this.fastRate > 1.0001 && ring.size > this.target + 720 && ring.size >= frames + 8) {
      // Gear 1 whenever > +15 ms above target (Adaptive: 1.006x; Ultra-Low: 1.012x).
      this.lastRate = this.fastRate;
      got = ring.readResampled(outputs, frames, this.fastRate, this.fracRef);
    } else {
      // Strict 1.000x bit-exact sample copy (always used by Stable, and inside target band for Adaptive/Ultra-Low).
      this.fracRef.v = 0;
      this.lastRate = 1.0;
      got = ring.read(outputs, frames);
    }
    this.playedFrames += got;
    if (this.fadeInLeft > 0 && got > 0) {
      const total = this.fadeInTotal;
      const done = total - this.fadeInLeft;
      const count = Math.min(got, this.fadeInLeft);
      for (let i = 0; i < count; i++) {
        const ramp = 0.5 - 0.5 * Math.cos((Math.PI * (done + i + 1)) / total);
        for (let c = 0; c < outputs.length; c++) outputs[c][i] *= ramp;
      }
      this.fadeInLeft -= count;
    }
    if (got < frames) {
      this.underruns += 1;
      for (let c = 0; c < outputs.length; c++) {
        const ch = outputs[c];
        const last = got > 0 ? ch[got - 1] : 0;
        const fade = Math.min(32, frames - got);
        for (let i = 0; i < fade; i++) ch[got + i] = last * (1 - (i + 1) / (fade + 1));
        ch.fill(0, got + fade);
      }
      this.state = 'buffering';
    }
  }
}

class TimeMarks {
  constructor(rate) {
    this.sampleRate = rate;
    this.marks = [];
  }
  mark(writtenSample, pubMs, pts) {
    const entry = { sample: writtenSample };
    if (pubMs !== undefined) entry.pubMs = pubMs;
    if (pts !== undefined) entry.pts = pts;
    this.marks.push(entry);
    if (this.marks.length > 512) this.marks.shift();
  }
  lookup(readSample) {
    let best = null;
    for (let i = this.marks.length - 1; i >= 0; i--) {
      if (this.marks[i].sample <= readSample) {
        best = this.marks[i];
        break;
      }
    }
    if (!best) return {};
    const delta = readSample - best.sample;
    const out = {};
    if (best.pubMs !== undefined) out.pubMs = best.pubMs + (delta * 1000) / this.sampleRate;
    if (best.pts !== undefined) out.pts = best.pts + delta;
    return out;
  }
  clear() {
    this.marks = [];
  }
}

class WaveyTheatreProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.ring = new PlanarRing(o.channels, o.capacityFrames);
    this.ctl = new PlayoutController(o.targetFrames, o.slackFrames, o.slowRate, o.fastRate, o.hardOverFrames);
    this.marks = new TimeMarks(sampleRate);
    this.gain = typeof o.volume === 'number' ? o.volume : 1;
    this.lastStatsAt = -1;
    this.peakL = 0;
    this.peakR = 0;
    this.sqL = 0;
    this.sqR = 0;
    this.dotLR = 0;
    this.meterN = 0;
    this.bandAccum = new Float32Array(32);
    this.phase = 0;
    this.port.onmessage = (e) => this.onMsg(e.data);
  }
  onMsg(m) {
    if (m.t === 'push') {
      const frames = m.ch[0] ? m.ch[0].length : 0;
      if (m.pub !== undefined || m.pts !== undefined) {
        this.marks.mark(this.ring.writtenTotal, m.pub, m.pts);
      }
      this.ring.write(m.ch, frames);
    } else if (m.t === 'target') {
      this.ctl.target = m.target;
      this.ctl.slack = m.slack;
    } else if (m.t === 'recipe') {
      this.ctl.target = m.target;
      this.ctl.slack = m.slack;
      this.ctl.slowRate = m.slowRate;
      this.ctl.fastRate = m.fastRate;
      this.ctl.hardOver = m.hardOver;
    } else if (m.t === 'trim') {
      const extra = this.ring.size - m.keep;
      if (extra > 0) this.ctl.droppedFrames += this.ring.skip(extra);
    } else if (m.t === 'volume') {
      this.gain = m.value;
    } else if (m.t === 'reset') {
      this.ring.clear();
      this.marks.clear();
      this.ctl.state = 'buffering';
    } else if (m.t === 'pause') {
      this.ctl.state = 'idle';
    } else if (m.t === 'resume') {
      if (this.ctl.state === 'idle') this.ctl.state = 'buffering';
    }
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const frames = out[0].length;
    this.ctl.render(this.ring, out, frames);

    const chL = out[0];
    const chR = out.length > 1 ? out[1] : chL;
    const g = this.gain;
    for (let i = 0; i < frames; i++) {
      const l = chL[i] * g;
      const r = chR[i] * g;
      chL[i] = l;
      if (out.length > 1) chR[i] = r;
      const al = Math.abs(l);
      const ar = Math.abs(r);
      if (al > this.peakL) this.peakL = al;
      if (ar > this.peakR) this.peakR = ar;
      this.sqL += l * l;
      this.sqR += r * r;
      this.dotLR += l * r;
      const mono = 0.5 * (l + r);
      const b = (this.phase++ & 31);
      this.bandAccum[b] += Math.abs(mono);
    }
    this.meterN += frames;

    if (currentTime - this.lastStatsAt >= 0.033) {
      this.lastStatsAt = currentTime;
      const n = Math.max(1, this.meterN);
      const rmsL = Math.sqrt(this.sqL / n);
      const rmsR = Math.sqrt(this.sqR / n);
      const denom = Math.sqrt(this.sqL * this.sqR);
      const corr = denom > 1e-10 ? Math.max(-1, Math.min(1, this.dotLR / denom)) : 1;
      const toDb = (v) => (v > 1e-5 ? Math.max(-96, 20 * Math.log10(v)) : -96);
      const meanSq = 0.5 * (this.sqL + this.sqR) / n;
      const lufs = meanSq > 1e-10 ? Math.max(-72, -0.691 + 10 * Math.log10(meanSq)) : -72;
      const bands = new Array(32);
      const perBand = Math.max(1, n / 32);
      for (let b = 0; b < 32; b++) {
        const avg = this.bandAccum[b] / perBand;
        bands[b] = Math.min(1, Math.pow(avg * 3.2, 0.65));
        this.bandAccum[b] = 0;
      }

      const mark = this.marks.lookup(this.ring.readTotal);
      const msg = {
        t: 'stats',
        wallMs: Date.now(),
        buffered: this.ring.size,
        underruns: this.ctl.underruns,
        dropped: this.ctl.droppedFrames,
        played: this.ctl.playedFrames,
        state: this.ctl.state,
        rate: this.ctl.lastRate,
        meter: {
          peakL: toDb(this.peakL),
          peakR: toDb(this.peakR),
          rmsL: toDb(rmsL),
          rmsR: toDb(rmsR),
          lufs,
          correlation: corr,
          bands,
        },
      };
      if (mark.pubMs !== undefined) msg.playingPubMs = mark.pubMs;
      if (mark.pts !== undefined) msg.playingPts = mark.pts;
      this.port.postMessage(msg);

      this.peakL = 0;
      this.peakR = 0;
      this.sqL = 0;
      this.sqR = 0;
      this.dotLR = 0;
      this.meterN = 0;
    }
    return true;
  }
}

registerProcessor(${JSON.stringify(WORKLET_PROCESSOR_NAME)}, WaveyTheatreProcessor);
`;
}
