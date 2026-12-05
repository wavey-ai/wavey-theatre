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
  state: 'idle' | 'buffering' | 'playing' = 'buffering';
  underruns = 0;
  droppedFrames = 0;
  playedFrames = 0;
  firstAudioAt = -1;

  constructor(targetFrames: number, slackFrames: number) {
    this.target = targetFrames;
    this.slack = slackFrames;
  }

  render(ring: PlanarRing, outputs: Float32Array[], frames: number): void {
    if (this.state === 'idle') {
      for (let c = 0; c < outputs.length; c++) outputs[c]!.fill(0);
      return;
    }
    if (this.state === 'buffering') {
      if (ring.size < this.target) {
        for (let c = 0; c < outputs.length; c++) outputs[c]!.fill(0);
        return;
      }
      this.state = 'playing';
      if (this.firstAudioAt < 0) this.firstAudioAt = ring.readTotal;
    }

    // Trim excessive buffer drift back near target so live latency stays razor-tight.
    const maxAllowed = this.target + this.slack;
    if (ring.size > maxAllowed) {
      this.droppedFrames += ring.skip(ring.size - this.target);
    }

    const got = ring.read(outputs, frames);
    this.playedFrames += got;
    if (got < frames) {
      this.underruns += 1;
      for (let c = 0; c < outputs.length; c++) {
        const ch = outputs[c]!;
        // Micro-fade to zero to eliminate click on underrun
        const last = got > 0 ? (ch[got - 1] ?? 0) : 0;
        const fade = Math.min(16, frames - got);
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
    if (this.marks.length > 64) this.marks.shift();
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
