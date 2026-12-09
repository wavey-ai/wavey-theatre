// Dual-EWMA Adaptive Bitrate (ABR) Controller tuned for ultra-low-latency LL-HLS.
// Fast downward reaction (2s half-life, 600ms cooldown) prevents underruns under congestion;
// conservative upward stepping (6s half-life, 3s cooldown, 0.78 safety factor) eliminates oscillation.

import type { HlsVariant } from './transports/ll-hls';

export interface AbrConfig {
  /** Fraction of estimated bandwidth usable for a rendition (default 0.78). */
  safetyFactor?: number;
  /** Minimum ms between upward switches (default 3000). */
  stepUpCooldownMs?: number;
  /** Minimum ms between downward switches (default 600). */
  stepDownCooldownMs?: number;
  /** Initial conservative bandwidth estimate in bits/sec before first sample (default 1.5 Mbps). */
  initialBps?: number;
  /**
   * Optional initial manual lock instead of Auto ABR.
   * `'highest'` pins the highest-resolution (e.g. 4K / 2160p) variant immediately.
   */
  defaultManual?: 'highest' | number;
  /** Optional maximum vertical resolution (e.g. 1080) for Auto ABR; manual selection still overrides. */
  maxAutoHeight?: number;
  now?: () => number;
}

export interface AbrDecision {
  index: number;
  variant: HlsVariant;
  switched: boolean;
  reason: 'initial' | 'upgrade' | 'downgrade' | 'buffer_low' | 'hold';
  estimatedBps: number;
}

export class AbrController {
  private readonly variants: HlsVariant[];
  private readonly safety: number;
  private readonly upCooldownMs: number;
  private readonly downCooldownMs: number;
  private readonly maxAutoHeight: number | undefined;
  private readonly now: () => number;
  private fastBps: number;
  private slowBps: number;
  private samples = 0;
  private currentIdx: number;
  private manualIdx: number | null = null;
  private lastSwitchAt = 0;

  constructor(variants: readonly HlsVariant[], cfg: AbrConfig = {}) {
    // Sort ascending by bandwidth (index 0 = lowest bitrate, last = highest)
    this.variants = variants.slice().sort((a, b) => a.bandwidth - b.bandwidth);
    this.safety = cfg.safetyFactor ?? 0.78;
    this.upCooldownMs = cfg.stepUpCooldownMs ?? 3000;
    this.downCooldownMs = cfg.stepDownCooldownMs ?? 600;
    this.maxAutoHeight = cfg.maxAutoHeight;
    this.now = cfg.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
    const init = cfg.initialBps ?? 10_000_000;
    this.fastBps = init;
    this.slowBps = init;
    if (cfg.defaultManual !== undefined && this.variants.length > 0) {
      let pinnedIdx = 0;
      if (cfg.defaultManual === 'highest') {
        let bestHeight = -1;
        let bestBw = -1;
        for (let i = 0; i < this.variants.length; i++) {
          const v = this.variants[i]!;
          const h = v.height ?? 0;
          if (h > bestHeight || (h === bestHeight && v.bandwidth > bestBw)) {
            bestHeight = h;
            bestBw = v.bandwidth;
            pinnedIdx = i;
          }
        }
      } else {
        pinnedIdx = Math.max(0, Math.min(this.variants.length - 1, Math.floor(cfg.defaultManual)));
      }
      this.manualIdx = pinnedIdx;
      this.currentIdx = pinnedIdx;
    } else {
      this.currentIdx = this.pickBestIndex(init);
    }
  }

  get allVariants(): readonly HlsVariant[] {
    return this.variants;
  }

  /** Refreshes signed variant URIs in-place (e.g. after NTL1 ticket expiry) without losing ABR state. */
  updateVariantUris(freshVariants: readonly HlsVariant[]): void {
    const sorted = freshVariants.slice().sort((a, b) => a.bandwidth - b.bandwidth);
    if (sorted.length === this.variants.length) {
      for (let i = 0; i < this.variants.length; i++) {
        this.variants[i] = { ...this.variants[i]!, uri: sorted[i]!.uri };
      }
      return;
    }
    for (let i = 0; i < this.variants.length; i++) {
      const cur = this.variants[i]!;
      const match = sorted.find(
        (v) => (cur.height !== undefined && v.height === cur.height) || v.bandwidth === cur.bandwidth,
      );
      if (match) this.variants[i] = { ...cur, uri: match.uri };
    }
  }

  get mode(): 'auto' | 'manual' {
    return this.manualIdx === null ? 'auto' : 'manual';
  }

  get manualIndex(): number | null {
    return this.manualIdx;
  }

  /** Pins a specific variant index (0..N-1), or passes null to restore Auto ABR. */
  setManualIndex(index: number | null): AbrDecision | null {
    if (this.variants.length === 0) return null;
    if (index === null) {
      this.manualIdx = null;
      const desired = this.pickBestIndex(this.estimatedBps);
      const switched = desired !== this.currentIdx;
      this.currentIdx = desired;
      this.lastSwitchAt = this.now();
      return {
        index: this.currentIdx,
        variant: this.variants[this.currentIdx]!,
        switched,
        reason: switched ? (desired > this.currentIdx ? 'upgrade' : 'downgrade') : 'hold',
        estimatedBps: this.estimatedBps,
      };
    }
    const clamped = Math.max(0, Math.min(this.variants.length - 1, Math.floor(index)));
    this.manualIdx = clamped;
    const switched = clamped !== this.currentIdx;
    this.currentIdx = clamped;
    this.lastSwitchAt = this.now();
    return {
      index: this.currentIdx,
      variant: this.variants[this.currentIdx]!,
      switched,
      reason: switched ? 'upgrade' : 'hold',
      estimatedBps: this.estimatedBps,
    };
  }

  get currentVariant(): HlsVariant | undefined {
    return this.variants[this.currentIdx];
  }

  get currentIndex(): number {
    return this.currentIdx;
  }

  get estimatedBps(): number {
    return Math.round(Math.min(this.fastBps, this.slowBps));
  }

  /** Records one completed LL-HLS part download (`bytes`, `durationMs`) and returns the ABR decision. */
  observe(bytes: number, durationMs: number, bufferHealth?: { bufferMs: number; targetMs: number }): AbrDecision | null {
    if (this.variants.length === 0) return null;
    const durS = Math.max(0.002, durationMs / 1000);
    const instBps = (bytes * 8) / durS;

    if (this.samples === 0) {
      this.fastBps = instBps;
      this.slowBps = instBps;
    } else {
      // Exponential weights: fast reacts within ~2-3 parts, slow averages ~8-12 parts
      this.fastBps = this.fastBps * 0.55 + instBps * 0.45;
      this.slowBps = this.slowBps * 0.85 + instBps * 0.15;
    }
    this.samples += 1;

    const est = this.estimatedBps;
    if (this.manualIdx !== null) {
      return { index: this.currentIdx, variant: this.variants[this.currentIdx]!, switched: false, reason: 'hold', estimatedBps: est };
    }
    const t = this.now();
    const emergencyLowBuffer =
      bufferHealth !== undefined && bufferHealth.targetMs > 0 && bufferHealth.bufferMs < bufferHealth.targetMs * 0.45;

    let desired = this.pickBestIndex(est);
    if (emergencyLowBuffer && this.currentIdx > 0 && desired >= this.currentIdx) {
      desired = this.currentIdx - 1;
    }

    if (desired === this.currentIdx) {
      return { index: this.currentIdx, variant: this.variants[this.currentIdx]!, switched: false, reason: 'hold', estimatedBps: est };
    }

    const elapsed = t - this.lastSwitchAt;
    if (desired < this.currentIdx) {
      if (this.samples >= 2 && (elapsed >= this.downCooldownMs || emergencyLowBuffer)) {
        this.currentIdx = desired;
        this.lastSwitchAt = t;
        return {
          index: this.currentIdx,
          variant: this.variants[this.currentIdx]!,
          switched: true,
          reason: emergencyLowBuffer ? 'buffer_low' : 'downgrade',
          estimatedBps: est,
        };
      }
    } else if (this.samples >= 3 && elapsed >= this.upCooldownMs) {
      // Step up smoothly by at most one rung per upgrade window to avoid overshoot
      this.currentIdx = Math.min(desired, this.currentIdx + 1);
      this.lastSwitchAt = t;
      return {
        index: this.currentIdx,
        variant: this.variants[this.currentIdx]!,
        switched: true,
        reason: 'upgrade',
        estimatedBps: est,
      };
    }

    return { index: this.currentIdx, variant: this.variants[this.currentIdx]!, switched: false, reason: 'hold', estimatedBps: est };
  }

  private pickBestIndex(estBps: number): number {
    if (this.variants.length === 0) return 0;
    const budget = estBps * this.safety;
    let best = 0;
    for (let i = 0; i < this.variants.length; i++) {
      const v = this.variants[i]!;
      if (this.maxAutoHeight !== undefined && v.height !== undefined && v.height > this.maxAutoHeight) {
        continue;
      }
      if (v.bandwidth <= budget) best = i;
    }
    return best;
  }
}
