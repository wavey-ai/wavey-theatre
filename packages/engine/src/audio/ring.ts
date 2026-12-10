// Lock-free planar audio ring buffer, adaptive low-latency playout controller,
// and 48 kHz sample-accurate PTS + wall-clock time-mark tracker.
// Self-contained classes so they serialize cleanly into the inline AudioWorkletProcessor.

export class PlanarRing {
  readonly channels: number;
  readonly capacity: number;
  readonly buffers: Float32Array[];
  readPos = 0;
  writePos = 0;
  size = 0;
  writtenTotal = 0;
  readTotal = 0;

  constructor(channels: number, capacity: number) {
    this.channels = channels;
    this.capacity = capacity;
    this.buffers = Array.from({ length: channels }, () => new Float32Array(capacity));
  }

  write(planar: Float32Array[], frames: number): number {
    const space = this.capacity - this.size;
    const n = frames < space ? frames : space;
    if (n <= 0) return 0;
    const first = Math.min(n, this.capacity - this.writePos);
    const second = n - first;
    for (let c = 0; c < this.channels; c++) {
      const src = planar[c] ?? planar[0]!;
      const dst = this.buffers[c]!;
      dst.set(src.subarray(0, first), this.writePos);
      if (second > 0) dst.set(src.subarray(first, n), 0);
    }
    this.writePos = (this.writePos + n) % this.capacity;
    this.size += n;
    this.writtenTotal += n;
    return n;
  }

  read(outputs: Float32Array[], frames: number): number {
    const n = frames < this.size ? frames : this.size;
    if (n <= 0) return 0;
    const first = Math.min(n, this.capacity - this.readPos);
    const second = n - first;
    for (let c = 0; c < outputs.length; c++) {
      const src = this.buffers[c < this.channels ? c : 0]!;
      const dst = outputs[c]!;
      dst.set(src.subarray(this.readPos, this.readPos + first), 0);
      if (second > 0) dst.set(src.subarray(0, second), first);
    }
    this.readPos = (this.readPos + n) % this.capacity;
    this.size -= n;
    this.readTotal += n;
    return n;
  }

  readResampled(outputs: Float32Array[], frames: number, rate: number, fracRef: { v: number }): number {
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
          const src = this.buffers[c < this.channels ? c : 0]!;
          const y1 = src[idx1]!;
          const y2 = src[idx2]!;
          const y0 = hasPrev ? src[idx0]! : 2 * y1 - y2;
          const y3 = src[idx3]!;
          const c0 = y1;
          const c1 = 0.5 * (y2 - y0);
          const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
          const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
          outputs[c]![outIdx] = ((c3 * t + c2) * t + c1) * t + c0;
        }
      } else {
        const w1 = frac;
        const w0 = 1 - w1;
        for (let c = 0; c < outputs.length; c++) {
          const src = this.buffers[c < this.channels ? c : 0]!;
          outputs[c]![outIdx] = src[idx1]! * w0 + src[idx2]! * w1;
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

  skip(frames: number): number {
    const n = frames < this.size ? frames : this.size;
    if (n <= 0) return 0;
    this.readPos = (this.readPos + n) % this.capacity;
    this.size -= n;
    this.readTotal += n;
    return n;
  }

  clear(): void {
    this.readPos = 0;
    this.writePos = 0;
    this.size = 0;
  }
}

export class PlayoutController {
  target: number;
  slack: number;
  slowRate: number;
  fastRate: number;
  hardOver: number;
  state: 'idle' | 'buffering' | 'playing' = 'buffering';
  underruns = 0;
  droppedFrames = 0;
  playedFrames = 0;
  firstAudioAt = -1;
  fadeInLeft = 0;
  fadeInTotal = 192;
  fracRef = { v: 0 };
  lastRate = 1.0;
  catchingUp = false;
  cooldownFrames = 0;

  constructor(
    targetFrames: number,
    slackFrames: number,
    slowRate = 1.0,
    fastRate = 1.015,
    hardOverFrames = 15360,
  ) {
    this.target = targetFrames;
    this.slack = slackFrames;
    this.slowRate = slowRate;
    this.fastRate = fastRate;
    this.hardOver = hardOverFrames;
  }

  render(ring: PlanarRing, outputs: Float32Array[], frames: number): void {
    if (this.state === 'idle') {
      for (let c = 0; c < outputs.length; c++) outputs[c]!.fill(0);
      this.lastRate = 1.0;
      return;
    }
    if (this.state === 'buffering') {
      if (ring.size < this.target) {
        for (let c = 0; c < outputs.length; c++) outputs[c]!.fill(0);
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
      this.catchingUp = false;
      this.cooldownFrames = 240000; // 5s at 48 kHz
    }

    if (this.cooldownFrames > 0) {
      this.cooldownFrames = Math.max(0, this.cooldownFrames - frames);
    }

    // Hysteresis-latched one-shot catch-up: keep exact 1.0000x sample-accurate pitch
    // during normal playback so music never experiences variable-pitch warble.
    const releaseLevel = this.target + Math.max(1680, Math.round(this.slack * 0.2));
    if (!this.catchingUp) {
      if (
        this.fastRate > 1.0001 &&
        this.cooldownFrames === 0 &&
        ring.size > maxAllowed &&
        ring.size >= frames + 8
      ) {
        this.catchingUp = true;
      }
    } else if (ring.size <= releaseLevel || ring.size < frames + 8 || this.fastRate <= 1.0001) {
      this.catchingUp = false;
      this.fracRef.v = 0;
      this.cooldownFrames = 240000; // Lock at exact 1.0000x for >=5s after adjustment
    }

    let got: number;
    if (this.catchingUp) {
      const catchRate = Math.min(this.fastRate, 1.02);
      this.lastRate = catchRate;
      got = ring.readResampled(outputs, frames, catchRate, this.fracRef);
    } else {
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
        for (let c = 0; c < outputs.length; c++) outputs[c]![i] = outputs[c]![i]! * ramp;
      }
      this.fadeInLeft -= count;
    }
    if (got < frames) {
      this.underruns += 1;
      for (let c = 0; c < outputs.length; c++) {
        const ch = outputs[c]!;
        const last = got > 0 ? (ch[got - 1] ?? 0) : 0;
        const fade = Math.min(32, frames - got);
        for (let i = 0; i < fade; i++) ch[got + i] = last * (1 - (i + 1) / (fade + 1));
        ch.fill(0, got + fade);
      }
      this.state = 'buffering';
    }
  }
}

export class TimeMarks {
  readonly sampleRate: number;
  private marks: { sample: number; pubMs?: number; pts?: number }[] = [];

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
  }

  mark(writtenSample: number, pubMs?: number, pts?: number): void {
    this.marks.push({
      sample: writtenSample,
      ...(pubMs !== undefined ? { pubMs } : {}),
      ...(pts !== undefined ? { pts } : {}),
    });
    if (this.marks.length > 512) this.marks.shift();
  }

  lookup(readSample: number): { pubMs?: number; pts?: number } {
    let best: { sample: number; pubMs?: number; pts?: number } | undefined;
    for (let i = this.marks.length - 1; i >= 0; i--) {
      if (this.marks[i]!.sample <= readSample) {
        best = this.marks[i];
        break;
      }
    }
    if (!best) return {};
    const delta = readSample - best.sample;
    const out: { pubMs?: number; pts?: number } = {};
    if (best.pubMs !== undefined) out.pubMs = best.pubMs + (delta * 1000) / this.sampleRate;
    if (best.pts !== undefined) out.pts = best.pts + delta;
    return out;
  }

  clear(): void {
    this.marks = [];
  }
}
