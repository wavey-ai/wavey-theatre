// Low-Latency WebCodecs VideoDecoder + Audio-Master A/V Sync Canvas Renderer.
// Zero <video>/MSE buffering: decodes H.264/HEVC/VP8/VP9/AV1 with `optimizeForLatency: true`,
// gates strictly on keyframes so UDP packet drops never crash the decoder, locks presentation
// against the 48 kHz audio master clock (or live low-latency free-run), and closes every VideoFrame immediately.

export interface EncodedVideoUnit {
  codec: string;
  isKeyframe: boolean;
  /** Presentation timestamp in microseconds. */
  ptsUs: number;
  durationUs?: number;
  width?: number;
  height?: number;
  description?: Uint8Array;
  data: Uint8Array;
}

export interface VideoStats {
  codec: string;
  width: number;
  height: number;
  decodedFrames: number;
  renderedFrames: number;
  droppedFrames: number;
  waitingForKeyframe: boolean;
  /** Video PTS minus Audio master clock in ms (+ = video ahead, - = video late). */
  avDriftMs: number;
  /** Estimated output FPS over the last second. */
  fps: number;
  /** Average WebCodecs decode time in ms. */
  decodeLatencyMs: number;
}

export interface VideoPlayerOptions {
  canvas?: HTMLCanvasElement | null;
  fit?: 'contain' | 'cover';
  /** Returns current audio master clock in microseconds, or null when video-only. */
  getAudioClockUs?: () => number | null;
  onStats?: (stats: VideoStats) => void;
  onError?: (err: Error) => void;
}

export class WaveyVideoPlayer {
  private readonly opts: VideoPlayerOptions;
  private canvas: HTMLCanvasElement | null;
  private decoder: VideoDecoder | null = null;
  private configuredKey = '';
  private waitingForKeyframe = true;
  private queue: { frame: VideoFrame; ptsUs: number }[] = [];
  private decodeStartByPts = new Map<number, number>();
  private rafId: number | null = null;
  private running = false;

  // Live clock anchoring for video-only low-latency pacing (and fallback if audio stalls)
  private basePtsUs: number | null = null;
  private baseWallMs = 0;
  private lastAudioUs: number | null = null;
  private lastAudioAdvanceMs = 0;

  // Metrics
  private codec = '';
  private width = 0;
  private height = 0;
  private decodedFrames = 0;
  private renderedFrames = 0;
  private droppedFrames = 0;
  private avDriftMs = 0;
  private decodeLatencyMs = 0;
  private fpsFrames = 0;
  private fpsWindowAt = 0;
  private fps = 0;

  constructor(opts: VideoPlayerOptions = {}) {
    this.opts = opts;
    this.canvas = opts.canvas ?? null;
    this.fpsWindowAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  setCanvas(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas;
  }

  getStats(): VideoStats {
    return {
      codec: this.codec,
      width: this.width,
      height: this.height,
      decodedFrames: this.decodedFrames,
      renderedFrames: this.renderedFrames,
      droppedFrames: this.droppedFrames,
      waitingForKeyframe: this.waitingForKeyframe,
      avDriftMs: Math.round(this.avDriftMs * 10) / 10,
      fps: this.fps,
      decodeLatencyMs: Math.round(this.decodeLatencyMs * 10) / 10,
    };
  }

  /** Resets keyframe gate (e.g. after UDP frame loss or LL-HLS resync jump). */
  requestKeyframeSync(): void {
    this.waitingForKeyframe = true;
    this.basePtsUs = null;
    this.lastAudioUs = null;
    this.lastAudioAdvanceMs = 0;
    this.flushQueue();
  }

  /** Hard-resets the WebCodecs decoder & A/V clock anchor across timeline discontinuities (DVR seek / return to live). */
  resetForSeek(): void {
    this.requestKeyframeSync();
    try {
      this.decoder?.close();
    } catch {
      // ignore
    }
    this.decoder = null;
    this.configuredKey = '';
  }

  /** Configures (if needed) and feeds one encoded video access unit to WebCodecs VideoDecoder. */
  push(unit: EncodedVideoUnit): void {
    const VD = (globalThis as { VideoDecoder?: typeof VideoDecoder }).VideoDecoder;
    const EVC = (globalThis as { EncodedVideoChunk?: typeof EncodedVideoChunk }).EncodedVideoChunk;
    if (!VD || !EVC) return;

    let descKey = 'none';
    if (unit.description) {
      let hash = 2166136261;
      for (let i = 0; i < unit.description.byteLength; i++) {
        hash ^= unit.description[i]!;
        hash = Math.imul(hash, 16777619);
      }
      descKey = `${unit.description.byteLength}:${hash >>> 0}`;
    }
    const cfgKey = `${unit.codec}:${unit.width ?? 0}x${unit.height ?? 0}:${descKey}`;

    if (!this.decoder || this.decoder.state === 'closed' || this.configuredKey !== cfgKey) {
      if (!unit.isKeyframe) {
        this.waitingForKeyframe = true;
        return;
      }
      this.reconfigure(VD, unit, cfgKey);
    }

    if (this.waitingForKeyframe) {
      if (!unit.isKeyframe) {
        this.droppedFrames += 1;
        return;
      }
      this.waitingForKeyframe = false;
    }

    if (!this.decoder || this.decoder.state !== 'configured') return;

    // Backpressure protection: only shed non-keyframes if the hardware decoder queue backs up
    // > 45 frames (~1.5s @ 30fps). A small threshold (like 6) falsely trips on normal HTTP/LL-HLS
    // bursts (8–15 frames arriving in one TCP segment) and freezes video until the next keyframe!
    if (this.decoder.decodeQueueSize > 45 && !unit.isKeyframe) {
      this.droppedFrames += 1;
      this.waitingForKeyframe = true;
      return;
    }

    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.decodeStartByPts.set(unit.ptsUs, nowMs);
    if (this.decodeStartByPts.size > 64) {
      const oldest = this.decodeStartByPts.keys().next().value;
      if (oldest !== undefined) this.decodeStartByPts.delete(oldest);
    }

    try {
      this.decoder.decode(
        new EVC({
          type: unit.isKeyframe ? 'key' : 'delta',
          timestamp: unit.ptsUs,
          ...(unit.durationUs !== undefined ? { duration: unit.durationUs } : {}),
          data: unit.data,
        }),
      );
    } catch (err) {
      this.waitingForKeyframe = true;
      this.opts.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  stop(): void {
    this.running = false;
    if (this.rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.flushQueue();
    try {
      this.decoder?.close();
    } catch {
      // ignore
    }
    this.decoder = null;
    this.configuredKey = '';
    this.waitingForKeyframe = true;
    this.basePtsUs = null;
    this.lastAudioUs = null;
    this.lastAudioAdvanceMs = 0;
    this.decodedFrames = 0;
    this.renderedFrames = 0;
    this.droppedFrames = 0;
  }

  private reconfigure(VD: typeof VideoDecoder, unit: EncodedVideoUnit, cfgKey: string): void {
    try {
      this.decoder?.close();
    } catch {
      // ignore
    }
    this.flushQueue();

    const decoder = new VD({
      output: (frame: VideoFrame) => {
        const ptsUs = frame.timestamp;
        this.decodedFrames += 1;
        this.width = frame.displayWidth || frame.codedWidth;
        this.height = frame.displayHeight || frame.codedHeight;

        const started = this.decodeStartByPts.get(ptsUs);
        if (started !== undefined) {
          this.decodeStartByPts.delete(ptsUs);
          const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
          this.decodeLatencyMs = this.decodeLatencyMs === 0 ? nowMs - started : this.decodeLatencyMs * 0.8 + (nowMs - started) * 0.2;
        }

        // Keep decoded queue bounded (~90 frames / 3.0s @ 30fps) so A/V-synced frames waiting
        // behind Stable or transatlantic RTT audio buffers (>800ms) are NEVER prematurely evicted
        // before the audio clock reaches their PTS!
        while (this.queue.length >= 90) {
          const old = this.queue.shift();
          old?.frame.close();
          this.droppedFrames += 1;
        }
        this.queue.push({ frame, ptsUs });
        // Paint the very first frame immediately so viewers never stare at a black canvas while audio primes.
        if (this.renderedFrames === 0 && this.queue.length === 1) {
          this.paintToCanvas(frame);
        }
        this.ensureRenderLoop();
      },
      error: (err: DOMException) => {
        // Recover cleanly on the next keyframe (e.g. mid-GOP ABR rendition switch) instead of leaving decoder closed.
        this.resetForSeek();
        if (this.decodedFrames === 0) {
          this.opts.onError?.(new Error(`VideoDecoder error: ${err.message}`));
        }
      },
    });

    const config: VideoDecoderConfig = {
      codec: unit.codec,
      optimizeForLatency: true,
      hardwareAcceleration: 'no-preference',
      ...(unit.width ? { codedWidth: unit.width } : {}),
      ...(unit.height ? { codedHeight: unit.height } : {}),
      ...(unit.description ? { description: unit.description } : {}),
    };
    decoder.configure(config);
    this.decoder = decoder;
    this.codec = unit.codec;
    this.configuredKey = cfgKey;
  }

  private ensureRenderLoop(): void {
    if (this.running) return;
    this.running = true;
    const tick = () => {
      if (!this.running) return;
      this.renderDueFrames();
      if (typeof requestAnimationFrame === 'function') {
        this.rafId = requestAnimationFrame(tick);
      } else {
        setTimeout(tick, 16);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      this.rafId = requestAnimationFrame(tick);
    } else {
      setTimeout(tick, 0);
    }
  }

  private renderDueFrames(): void {
    if (this.queue.length === 0) return;
    const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const audioUs = this.opts.getAudioClockUs?.() ?? null;

    let chosen: { frame: VideoFrame; ptsUs: number } | undefined;

    // Detect if the audio clock is actively advancing; if audio pauses/stops for > 150 ms, fall back to wall pacing
    let useAudioClock = false;
    if (audioUs !== null) {
      if (this.lastAudioUs === null || audioUs !== this.lastAudioUs) {
        this.lastAudioUs = audioUs;
        this.lastAudioAdvanceMs = nowMs;
      }
      useAudioClock = nowMs - this.lastAudioAdvanceMs < 150;
    }

    if (useAudioClock && audioUs !== null) {
      // Audio-Master A/V Sync: present the freshest frame whose PTS <= audioClock + 16ms;
      // drop stale frames > 45ms behind, and break out of impossible >2500ms timeline skew.
      while (this.queue.length > 0) {
        const head = this.queue[0]!;
        const driftMs = (head.ptsUs - audioUs) / 1000;
        if (driftMs < -45 && this.queue.length > 1) {
          this.queue.shift()!.frame.close();
          this.droppedFrames += 1;
          continue;
        }
        if (driftMs <= 16 || driftMs > 2500) {
          if (chosen) {
            chosen.frame.close();
            this.droppedFrames += 1;
          }
          chosen = this.queue.shift()!;
          this.avDriftMs = driftMs;
          if (driftMs > 2500) break;
        } else {
          // Frame is early; wait for audio clock to catch up
          this.avDriftMs = driftMs;
          break;
        }
      }
    } else {
      // Video-only low-latency live pacing: anchor first frame to wall clock, render immediately when due
      const first = this.queue[0]!;
      if (this.basePtsUs === null) {
        this.basePtsUs = first.ptsUs;
        this.baseWallMs = nowMs;
      }
      const mediaNowUs = this.basePtsUs + (nowMs - this.baseWallMs) * 1000;
      while (this.queue.length > 0) {
        const head = this.queue[0]!;
        const driftMs = (head.ptsUs - mediaNowUs) / 1000;
        if (driftMs <= 12 || this.queue.length > 2) {
          if (chosen) {
            chosen.frame.close();
            this.droppedFrames += 1;
          }
          chosen = this.queue.shift()!;
          this.avDriftMs = driftMs;
        } else {
          break;
        }
      }
    }

    if (!chosen) return;
    try {
      this.paintToCanvas(chosen.frame);
      this.renderedFrames += 1;
      this.fpsFrames += 1;
      if (nowMs - this.fpsWindowAt >= 500) {
        this.fps = Math.round((this.fpsFrames * 1000) / (nowMs - this.fpsWindowAt));
        this.fpsFrames = 0;
        this.fpsWindowAt = nowMs;
      }
      this.opts.onStats?.(this.getStats());
    } finally {
      chosen.frame.close();
    }
  }

  private paintToCanvas(frame: VideoFrame): void {
    const canvas = this.canvas;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const fw = frame.displayWidth || frame.codedWidth || 1;
    const fh = frame.displayHeight || frame.codedHeight || 1;
    if (fw > 1 && fh > 1 && fw <= 3840 && fh <= 2160 && (canvas.width !== fw || canvas.height !== fh)) {
      canvas.width = fw;
      canvas.height = fh;
    }
    const cw = canvas.width;
    const ch = canvas.height;
    if (cw <= 0 || ch <= 0) return;

    ctx.fillStyle = '#020204';
    ctx.fillRect(0, 0, cw, ch);

    const fit = this.opts.fit ?? 'contain';
    const scale = fit === 'cover' ? Math.max(cw / fw, ch / fh) : Math.min(cw / fw, ch / fh);
    const dw = Math.round(fw * scale);
    const dh = Math.round(fh * scale);
    const dx = Math.floor((cw - dw) / 2);
    const dy = Math.floor((ch - dh) / 2);
    ctx.drawImage(frame, dx, dy, dw, dh);
  }

  private flushQueue(): void {
    while (this.queue.length > 0) {
      this.queue.shift()?.frame.close();
    }
  }
}
