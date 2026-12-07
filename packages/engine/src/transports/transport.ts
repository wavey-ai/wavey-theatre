// Unified MediaTransport interface implemented by WebTransport, WebRTC Unreliable UDP, and Custom LL-HLS.

import type { AudioSampleFormat } from '../aep1';
import type { AbrTelemetry, CodecKind, TransportKind } from '../types';
import type { EncodedVideoUnit } from '../video/video-player';

export interface EncodedAudioUnit {
  codec: CodecKind;
  data: Uint8Array;
  sampleRate: number;
  channels: 1 | 2;
  frames: number;
  /** Only set when codec === 'pcm'. */
  pcmFormat?: AudioSampleFormat;
  /** Optional raw codec-specific AudioSpecificConfig bytes (e.g. parsed from fMP4 `esds`). */
  audioConfig?: Uint8Array;
  /** Publisher wall-clock Unix ms (for glass-to-ear latency). */
  publishedMs?: number;
  /** 48 kHz sample PTS (for Same-Beat sync). */
  ptsSamples?: number;
  /** True when recovered via RaptorQ FEC. */
  repaired?: boolean;
}

export interface TransportFailure {
  kind: 'drain' | 'overload' | 'unavailable' | 'network' | 'media';
  message: string;
  status?: number;
  alternates?: string[];
  recoverable: boolean;
}

export interface TransportSink {
  onUnits(units: EncodedAudioUnit[], meta: { bytes: number; behindMs?: number; raptorqRepairs?: number }): void;
  onVideoUnits?(units: EncodedVideoUnit[], meta: { bytes: number; droppedVideoFrames?: number; needsKeyframe?: boolean }): void;
  onLoss(lostUnits: number): void;
  onArrivalGap(gapMs: number): void;
  onFailure(failure: TransportFailure): void;
  onResync?(skipped: { parts: number; ms: number }): void;
  onAbrSwitch?(info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }): void;
  onAbrState?(info: AbrTelemetry): void;
  onServerDvrWindow?(seconds: number): void;
  onClockOffset?(offsetMs: number): void;
}

export interface MediaTransport {
  readonly kind: TransportKind;
  readonly isUnreliableUdp: boolean;
  start(): Promise<void>;
  stop(): void;
  resync?(): void;
  seekBehindLive?(secondsBehind: number): Promise<boolean>;
  returnToLive?(): void;
  setManualVariant?(index: number | null): Promise<void>;
}

export function parseAlternatesHeader(headers: Headers): string[] {
  const raw = headers.get('x-needletail-alternate-edges');
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function payloadKindToCodec(kind: number, frameCount: number, sampleRate: number): CodecKind {
  if (kind === 1) return 'pcm';
  if (kind === 3) return 'flac';
  // Standard Opus frames are multiples of 2.5 ms (120 samples at 48 kHz); 48/64/72 are 1 ms Opus Custom.
  const unit = (sampleRate * 2.5) / 1000;
  return frameCount > 0 && frameCount % unit !== 0 ? 'opus-custom' : 'opus';
}
