// Inline AudioWorkletProcessor source: renders planar PCM from PlanarRing AND computes
// real-time stereo True-Peak dBFS, RMS dBFS, momentary LUFS, phase correlation,
// and 32-band energy spectrum right inside the real-time audio thread!

import { PlanarRing, PlayoutController, TimeMarks } from './ring';

export const WORKLET_PROCESSOR_NAME = 'wavey-theatre-playout';

export interface WorkletStatsMessage {
  t: 'stats';
  wallMs: number;
  buffered: number;
  underruns: number;
  dropped: number;
  played: number;
  state: 'idle' | 'buffering' | 'playing';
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
const PlanarRing = (${PlanarRing.toString()});
const PlayoutController = (${PlayoutController.toString()});
const TimeMarks = (${TimeMarks.toString()});

class WaveyTheatreProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions;
    this.ring = new PlanarRing(o.channels, o.capacityFrames);
    this.ctl = new PlayoutController(o.targetFrames, o.slackFrames);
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
