// WaveyPlayerEngine: lowest-latency multi-transport orchestrator.
// Transport ladder:
//   1. WebTransport (QUIC HTTP/3 unreliable datagrams — ~10-25 ms)
//   2. WebRTC Unreliable DataChannel (UDP/DTLS/SCTP ordered=false, maxRetransmits=0 — ~15-35 ms)
//   3. Custom Needletail LL-HLS (blocking reload + zero MSE buffer floor — ~60-180 ms)
// Plus an instant Studio AEP1 Loopback mode for local audiophile testing!

import {
  Aep1Reassembler,
  AudioPayloadKind,
  AudioSampleFormat,
  encodeSourceDatagram,
  type FecDecoder,
} from './aep1';
import { encodeInterleavedS24Le, WaveyAudioDecoder, type FlacWasmModule, type OpusWasmModule } from './codecs/opus-player';
import { buildWorkletSource, WORKLET_PROCESSOR_NAME, type WorkletStatsMessage } from './audio/worklet';
import type { AbrConfig } from './abr';
import { CustomLlHlsLane } from './transports/ll-hls';
import type { EncodedAudioUnit, MediaTransport, TransportFailure } from './transports/transport';
import { WebRtcUdpLane } from './transports/webrtc-udp';
import { WebTransportLane } from './transports/webtransport';
import type { RaptorQWasmModule } from './wrq1';
import { WaveyVideoPlayer, type EncodedVideoUnit } from './video/video-player';
import type {
  AbrTelemetry,
  AudioMeterFrame,
  BufferProfile,
  CodecKind,
  DvrTelemetry,
  EdgeCandidate,
  ListenSession,
  PlayerState,
  SignalPathTelemetry,
  TransportKind,
  TransportPreference,
} from './types';

export interface ConnectConfig {
  /** Wavey API base URL (default https://api.wavey.io). */
  apiUrl?: string;
  /** Listener access token (HS256 JWT with stream listen grant). */
  token: string;
  /** Preferred transport: 'auto' races lowest-latency ladder (WebTransport -> WebRTC UDP -> LL-HLS). */
  transport?: TransportPreference;
  /** Optional stream name override. */
  stream?: string;
  /** Optional preferred region (e.g. 'gb-lon', 'ap-northeast'). */
  region?: string;
  /** Optional allowlist of specific edge node names to connect to (e.g. ['lon-edge-1']). */
  edges?: string[];
  /** Optional SoundKit Opus WASM module (required for 1 ms Opus Custom). */
  opusWasm?: OpusWasmModule;
  /** Optional SoundKit FLAC WASM module (stateless cross-browser 24-bit FLAC decoding). */
  flacWasm?: FlacWasmModule;
  /** Optional RaptorQ FEC decoder for UDP repair datagrams. */
  fec?: () => FecDecoder;
  /** Target playout buffer override (ms). Defaults: 16ms WT, 22ms WebRTC-UDP, 65ms LL-HLS. */
  targetMs?: number;
  fetchImpl?: typeof fetch;
}

export interface EngineListeners {
  state?: (state: PlayerState) => void;
  telemetry?: (telemetry: SignalPathTelemetry) => void;
  meter?: (meter: AudioMeterFrame) => void;
  error?: (err: Error) => void;
  audioBlocked?: (blocked: boolean) => void;
  edgeSwitch?: (info: { from?: string; to: string; transport: TransportKind; reason: string }) => void;
  abrSwitch?: (info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }) => void;
}

interface BufferRecipeSpec {
  udpInitMs: number;
  hlsInitMs: number;
  udpCapMs: number;
  hlsCapMs: number;
  slackMs: number;
  hardOverMs: number;
  headroomMs: number;
  slowRate: number;
  fastRate: number;
}

export const BUFFER_RECIPES: Readonly<Record<BufferProfile, BufferRecipeSpec>> = {
  // Tight live monitoring / talkback: locked 1.000x steady pitch, brief one-shot catch-up only if backed up >140ms.
  'ultra-low': {
    udpInitMs: 24,
    hlsInitMs: 85,
    udpCapMs: 220,
    hlsCapMs: 320,
    slackMs: 140,
    hardOverMs: 180,
    headroomMs: 32,
    slowRate: 1.0,
    fastRate: 1.02,
  },
  // Broadcast Adaptive (default): locked 1.000x bit-exact pitch during normal jitter;
  // brief one-shot catch-up only if buffer genuinely overflows +220ms after a network hiccup.
  adaptive: {
    udpInitMs: 36,
    hlsInitMs: 95,
    udpCapMs: 360,
    hlsCapMs: 560,
    slackMs: 220,
    hardOverMs: 320,
    headroomMs: 45,
    slowRate: 1.0,
    fastRate: 1.015,
  },
  // Broadcast / Hi-Fi Zero-Warp: strict 1.000x sample-exact clock (zero speed-up or slow-down ever).
  stable: {
    udpInitMs: 180,
    hlsInitMs: 420,
    udpCapMs: 800,
    hlsCapMs: 1200,
    slackMs: 360,
    hardOverMs: 480,
    headroomMs: 90,
    slowRate: 1.0,
    fastRate: 1.0,
  },
};

export const MAX_DVR_WINDOW_SEC = 30;
export const MAX_BACK_CACHE_BYTES = 24 * 1024 * 1024;
const EDGE_FAILOVER_COOLDOWN_MS = 30_000;

interface BackCacheEntry {
  atMs: number;
  durationMs: number;
  bytes: number;
  audioUnits: EncodedAudioUnit[];
  videoUnits: EncodedVideoUnit[];
  hasKeyframe: boolean;
}

type DirectConnectSpec =
  | { kind: 'll-hls'; url: string; opts: Parameters<WaveyPlayerEngine['connectDirectLlHls']>[1] }
  | { kind: 'webtransport'; url: string; opts: Parameters<WaveyPlayerEngine['connectDirectWebTransport']>[1] }
  | { kind: 'webrtc-udp'; url: string; opts: Parameters<WaveyPlayerEngine['connectDirectWebRtcUdp']>[1] };

interface DirectWebRtcRestoreSpec {
  whepUrl: string;
  hlsUrl: string;
  edgeTicket?: string;
  aep1SessionId?: string;
  codec: CodecKind;
  sampleRate: number;
  channels: 1 | 2;
  frameUs: number;
  opusWasm?: OpusWasmModule;
  flacWasm?: FlacWasmModule;
  fetchImpl?: typeof fetch;
  RTCPeerConnectionCtor?: typeof RTCPeerConnection;
  edgeNode?: string;
  edgeRegion?: string;
  edgeSite?: string;
}

export class WaveyPlayerEngine {
  private listeners: EngineListeners = {};
  private ctx: AudioContext | undefined;
  private worklet: AudioWorkletNode | undefined;
  private decoder: WaveyAudioDecoder | undefined;
  private videoPlayer: WaveyVideoPlayer | undefined;
  private videoCanvas: HTMLCanvasElement | null = null;
  private lastAudioPtsSamples: number | null = null;
  private lastStatsCtxTime = 0;
  private lastStatsRate = 1.0;
  private activeTransport: MediaTransport | undefined;
  private loopbackTimer: ReturnType<typeof setInterval> | undefined;
  private session: ListenSession | undefined;
  private activeEdge: EdgeCandidate | undefined;
  private clockOffsetMs = 0;
  private state: PlayerState = 'idle';
  private volume = 1;
  private jitterMs = 0;
  private lastGapMs = 0;
  private peakGapMs = 0;
  private peakGapAt = 0;
  private lastPeakDecayAt = 0;
  private lostUnits = 0;
  private raptorqRepairs = 0;
  private bytesWindow = 0;
  private bytesWindowAt = Date.now();
  private kbpsIn = 0;
  private targetMs = 65;
  private bufferProfile: BufferProfile = 'adaptive';
  private measuredEdgeRttMs = 0;
  private lastCalmRelaxAt = Date.now();
  private lastUnderrunAt = 0;
  private lastAbrSwitchAt = 0;
  private connectStartedAt = 0;
  private firstPlayingAt = 0;
  private lastUnderruns = 0;
  private pushBatchCh: Float32Array[][] = [];
  private pushBatchFrames = 0;
  private pushBatchPubMs: number | undefined;
  private pushBatchPts: number | undefined;
  private currentCodec: CodecKind = 'pcm';
  private currentSampleRate = 48_000;
  private currentChannels: 1 | 2 = 2;
  private currentFrameUs = 10_000;
  private currentBitrateKbps = 0;

  // 30-second rolling back-cache & dynamic LL-HLS timeshift state
  private backCache: BackCacheEntry[] = [];
  private backCacheHead = 0;
  private backCacheBytes = 0;
  private serverDvrWindowSec = 0;
  private dvrMode: 'live' | 'cache' | 'server-hls' = 'live';
  private dvrBehindSec = 0;
  private dynamicHlsActive = false;
  private dvrCacheCursor = 0;
  private dvrAnchorWallMs = 0;
  private dvrAnchorEntryMs = 0;
  private dvrPacerTimer: ReturnType<typeof setInterval> | undefined;
  private directRtcSpec: DirectWebRtcRestoreSpec | undefined;
  private directConnectSpec: DirectConnectSpec | undefined;
  private failedOrigins = new Map<string, number>();
  private preservingFailedOrigins = false;
  private activeConnectCfg: ConnectConfig | undefined;
  private abrState: AbrTelemetry | undefined;
  private suspendedTelemetryTimer: ReturnType<typeof setInterval> | undefined;

  on(listeners: EngineListeners): () => void {
    this.listeners = { ...this.listeners, ...listeners };
    return () => {
      this.listeners = {};
    };
  }

  getState(): PlayerState {
    return this.state;
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    this.worklet?.port.postMessage({ t: 'volume', value: this.volume });
  }

  getBufferProfile(): BufferProfile {
    return this.bufferProfile;
  }

  /** Updates measured edge RTT (ms) and scales the absolute latency floor cleanly without interruption. */
  setEdgeRttMs(rttMs: number | null | undefined): void {
    const clean = typeof rttMs === 'number' && Number.isFinite(rttMs) && rttMs > 0 ? Math.min(1500, Math.round(rttMs)) : 0;
    this.measuredEdgeRttMs = clean;
    if (this.activeTransport) {
      const floorMs = this.recipeInitMs(this.activeTransport.kind);
      const capMs = this.recipeCapMs();
      if (this.targetMs < floorMs) {
        this.targetMs = Math.min(capMs, floorMs);
        this.pushRecipeToWorklet();
      }
    }
  }

  /** Switches buffering recipe live without disconnecting or interrupting playback. */
  setBufferProfile(profile: BufferProfile): void {
    this.bufferProfile = profile;
    const kind: TransportKind = this.loopbackTimer ? 'loopback' : (this.activeTransport?.kind ?? 'll-hls');
    const initMs = this.recipeInitMs(kind);
    const capMs = this.recipeCapMs();
    this.targetMs = Math.max(initMs, Math.min(capMs, initMs));
    this.peakGapMs = 0;
    this.lastPeakDecayAt = 0;
    this.lastCalmRelaxAt = Date.now();
    this.pushRecipeToWorklet();
  }

  private rttFloorBoostMs(kind: TransportKind): number {
    if (kind === 'loopback' || this.measuredEdgeRttMs <= 0) return 0;
    const rtt = this.measuredEdgeRttMs;
    if (kind === 'll-hls') {
      if (this.bufferProfile === 'ultra-low') return Math.round(rtt * 1.15) + 30;
      if (this.bufferProfile === 'stable') return Math.round(rtt * 3.0) + 220;
      return Math.round(rtt * 1.25) + 40;
    }
    // FEC-protected unreliable UDP (webtransport / webrtc-udp): 0-RTT FEC heals without adding RTT jitter.
    if (this.bufferProfile === 'ultra-low') return Math.min(70, Math.round(rtt * 0.3));
    if (this.bufferProfile === 'stable') return Math.round(rtt * 1.5) + 80;
    return Math.min(95, Math.round(rtt * 0.35) + 10);
  }

  private recipeInitMs(kind: TransportKind): number {
    if (kind === 'loopback') return 36;
    const r = BUFFER_RECIPES[this.bufferProfile];
    let base = kind === 'll-hls' ? r.hlsInitMs : r.udpInitMs;
    // Mobile Wi-Fi radios (iOS/Android) use ~100ms DTIM beacon sleep intervals; add a small 30ms shield
    // in Adaptive LL-HLS on coarse-pointer phones so routine Wi-Fi wake bursts never trigger audio underruns.
    if (
      kind === 'll-hls' &&
      this.bufferProfile === 'adaptive' &&
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches
    ) {
      base = Math.max(base, 105);
    }
    return Math.max(base, this.rttFloorBoostMs(kind));
  }

  private recipeCapMs(): number {
    const kind: TransportKind = this.activeTransport?.kind ?? 'll-hls';
    const r = BUFFER_RECIPES[this.bufferProfile];
    const baseCap = kind === 'll-hls' ? r.hlsCapMs : r.udpCapMs;
    const floorMs = this.recipeInitMs(kind);
    return Math.max(baseCap, floorMs + (this.bufferProfile === 'stable' ? 900 : 500));
  }

  private pushRecipeToWorklet(): void {
    if (!this.worklet) return;
    const r = BUFFER_RECIPES[this.bufferProfile];
    const targetFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
    // Pure deltas above target (worklet computes maxAllowed = target + slack, hardLimit = maxAllowed + hardOver).
    const dynamicSlackMs = Math.max(r.slackMs, Math.round(this.measuredEdgeRttMs * 0.5) + 60);
    const dynamicHardOverMs = r.hardOverMs;
    const slackFrames = Math.round((dynamicSlackMs * this.currentSampleRate) / 1000);
    const hardOverFrames = Math.round((dynamicHardOverMs * this.currentSampleRate) / 1000);
    this.worklet.port.postMessage({
      t: 'recipe',
      target: targetFrames,
      slack: slackFrames,
      slowRate: r.slowRate,
      fastRate: r.fastRate,
      hardOver: hardOverFrames,
    });
  }

  /** Attaches the <canvas> element where decoded WebCodecs video frames are painted. */
  setVideoCanvas(canvas: HTMLCanvasElement | null): void {
    this.videoCanvas = canvas;
    this.videoPlayer?.setCanvas(canvas);
  }

  resync(): void {
    if (this.dvrMode !== 'live' || this.dynamicHlsActive) {
      void this.returnToLive();
      return;
    }
    this.activeTransport?.resync?.();
    this.videoPlayer?.requestKeyframeSync();
    const keepFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
    this.worklet?.port.postMessage({ t: 'trim', keep: keepFrames });
  }

  /** Selects a manual ABR rendition index (0..N-1) or null to restore Auto ABR. */
  async setAbrVariant(index: number | null): Promise<void> {
    if (!this.activeTransport?.setManualVariant) return;
    await this.activeTransport.setManualVariant(index);
  }

  /** Returns current 30-second rolling back-cache / DVR scrub state. */
  getDvrTelemetry(): DvrTelemetry {
    const cacheSec = this.getClientCacheSeconds();
    const availableSec = Math.min(MAX_DVR_WINDOW_SEC, Math.max(cacheSec, this.serverDvrWindowSec));
    let behindLiveSec = 0;
    if (this.dvrMode === 'server-hls') {
      behindLiveSec = Math.min(availableSec, this.dvrBehindSec);
    } else if (this.dvrMode === 'cache') {
      const cur = this.backCache[this.dvrCacheCursor];
      const latest = this.backCache[this.backCache.length - 1];
      if (cur && latest) {
        behindLiveSec = Math.max(0, Math.min(MAX_DVR_WINDOW_SEC, (latest.atMs - cur.atMs) / 1000));
      } else {
        behindLiveSec = this.dvrBehindSec;
      }
    }
    return {
      maxWindowSec: MAX_DVR_WINDOW_SEC,
      availableSec: Math.round(availableSec * 10) / 10,
      behindLiveSec: Math.round(behindLiveSec * 10) / 10,
      timeshifted: this.dvrMode !== 'live',
      dynamicHlsActive: this.dynamicHlsActive,
    };
  }

  /**
   * Seeks backward into the 30-second rolling back-cache (or server HLS DVR playlist).
   * If currently on a live UDP lane (WebRTC UDP / WebTransport), dynamically switches into
   * LL-HLS mode for timeshift while maintaining the rolling cache, then restores live UDP on returnToLive().
   */
  async seekBehindLive(secondsBehind: number): Promise<void> {
    const clamped = Math.max(0, Math.min(MAX_DVR_WINDOW_SEC, secondsBehind));
    if (clamped < 0.5) {
      await this.returnToLive();
      return;
    }

    // Dynamic UDP -> LL-HLS switch when scrubbing behind live on a live UDP audio lane!
    if (this.activeTransport && this.activeTransport.kind !== 'll-hls' && !this.loopbackTimer) {
      await this.switchToDynamicHlsForTimeshift();
    }

    const cacheSec = this.getClientCacheSeconds();
    const cacheLen = this.backCache.length - this.backCacheHead;
    const preferServerHls =
      this.activeTransport?.kind === 'll-hls' &&
      this.serverDvrWindowSec >= 2 &&
      (clamped > cacheSec + 0.5 || cacheLen === 0);

    if (preferServerHls && this.activeTransport?.seekBehindLive) {
      this.stopCacheDvrPacer();
      this.resetPlayoutForSeek();
      const handled = await this.activeTransport.seekBehindLive(clamped);
      if (handled) {
        this.dvrMode = 'server-hls';
        this.dvrBehindSec = Math.min(clamped, Math.min(MAX_DVR_WINDOW_SEC, this.serverDvrWindowSec));
        return;
      }
    }

    // Instant zero-wait scrub inside our 30-second rolling back-cache!
    if (cacheLen === 0) return;
    const latestAt = this.backCache[this.backCache.length - 1]!.atMs;
    const targetAt = latestAt - clamped * 1000;

    let startIdx = this.backCacheHead;
    for (let i = this.backCache.length - 1; i >= this.backCacheHead; i--) {
      if (this.backCache[i]!.atMs <= targetAt) {
        startIdx = i;
        break;
      }
    }

    // If video units exist in the back-cache, align backward to the nearest keyframe so H.264 decodes cleanly!
    let hasVideoCache = false;
    for (let i = this.backCacheHead; i < this.backCache.length; i++) {
      if (this.backCache[i]!.videoUnits.length > 0) {
        hasVideoCache = true;
        break;
      }
    }
    if (hasVideoCache) {
      for (let i = startIdx; i >= this.backCacheHead; i--) {
        if (this.backCache[i]!.hasKeyframe) {
          startIdx = i;
          break;
        }
      }
    }

    this.dvrMode = 'cache';
    this.dvrBehindSec = Math.max(0, Math.min(MAX_DVR_WINDOW_SEC, (latestAt - this.backCache[startIdx]!.atMs) / 1000));
    this.dvrCacheCursor = startIdx;
    this.dvrAnchorWallMs = Date.now();
    this.dvrAnchorEntryMs = this.backCache[startIdx]!.atMs;
    this.resetPlayoutForSeek();
    this.startCacheDvrPacer();
  }

  /** Exits timeshift, snaps back to the live edge, resets inflated jitter cushion, and restores live UDP if needed. */
  async returnToLive(): Promise<void> {
    this.stopCacheDvrPacer();
    const wasServerDvr = this.dvrMode === 'server-hls';
    this.dvrMode = 'live';
    this.dvrBehindSec = 0;
    this.peakGapMs = 0;
    this.peakGapAt = Date.now();
    this.lastPeakDecayAt = 0;
    this.lastCalmRelaxAt = Date.now();
    this.connectStartedAt = Date.now();
    this.firstPlayingAt = 0;
    const kind: TransportKind = this.loopbackTimer ? 'loopback' : (this.activeTransport?.kind ?? 'll-hls');
    this.targetMs = this.recipeInitMs(kind);
    this.pushRecipeToWorklet();
    this.resetPlayoutForSeek();

    if (this.dynamicHlsActive) {
      this.dynamicHlsActive = false;
      await this.restoreLiveUdpFromDynamicHls();
      return;
    }

    if (wasServerDvr && this.activeTransport?.returnToLive) {
      this.activeTransport.returnToLive();
    } else {
      this.activeTransport?.resync?.();
    }
  }

  private clearBackCache(): void {
    this.backCache = [];
    this.backCacheHead = 0;
    this.backCacheBytes = 0;
    this.dvrCacheCursor = 0;
  }

  private getClientCacheSeconds(): number {
    if (this.backCache.length - this.backCacheHead < 2) return 0;
    const spanMs = this.backCache[this.backCache.length - 1]!.atMs - this.backCache[this.backCacheHead]!.atMs;
    return Math.max(0, Math.min(MAX_DVR_WINDOW_SEC, spanMs / 1000));
  }

  private resetPlayoutForSeek(): void {
    this.lastAudioPtsSamples = null;
    this.lastStatsCtxTime = 0;
    this.lastStatsRate = 1.0;
    this.pushBatchCh = [];
    this.pushBatchFrames = 0;
    this.pushBatchPubMs = undefined;
    this.pushBatchPts = undefined;
    this.worklet?.port.postMessage({ t: 'reset' });
    this.videoPlayer?.resetForSeek();
  }

  private stopCacheDvrPacer(): void {
    if (this.dvrPacerTimer) {
      clearInterval(this.dvrPacerTimer);
      this.dvrPacerTimer = undefined;
    }
  }

  private startCacheDvrPacer(): void {
    this.stopCacheDvrPacer();
    const LEAD_MS = 220;
    const pump = () => {
      if (this.dvrMode !== 'cache') {
        this.stopCacheDvrPacer();
        return;
      }
      const targetEntryMs = this.dvrAnchorEntryMs + (Date.now() - this.dvrAnchorWallMs) + LEAD_MS;
      let emitted = 0;
      while (this.dvrCacheCursor < this.backCache.length && emitted < 48) {
        const entry = this.backCache[this.dvrCacheCursor]!;
        if (entry.atMs > targetEntryMs) break;
        this.dvrCacheCursor += 1;
        emitted += 1;
        if (entry.videoUnits.length > 0) {
          const vp = this.ensureVideoPlayer();
          for (const u of entry.videoUnits) vp.push(u);
        }
        if (entry.audioUnits.length > 0) {
          this.decodeAndEnqueueAudioUnits(entry.audioUnits);
        }
      }
      // If playback caught right up to the live tail, snap cleanly back to live!
      if (this.dvrCacheCursor >= this.backCache.length && Date.now() - this.dvrAnchorWallMs > 800) {
        const latest = this.backCache[this.backCache.length - 1];
        if (!latest || targetEntryMs - LEAD_MS >= latest.atMs - 150) {
          void this.returnToLive();
        }
      }
    };
    pump();
    this.dvrPacerTimer = setInterval(pump, 20);
  }

  private async switchToDynamicHlsForTimeshift(): Promise<void> {
    const hlsUrl = this.directRtcSpec?.hlsUrl ?? this.activeEdge?.lanes.hls?.url;
    if (!hlsUrl) return;
    const prevTransport = this.activeTransport;
    const fetchImpl = this.directRtcSpec?.fetchImpl ?? this.activeConnectCfg?.fetchImpl;
    const lane = new CustomLlHlsLane({
      url: hlsUrl,
      codec: this.currentCodec,
      sampleRate: this.currentSampleRate,
      channels: this.currentChannels,
      frameUs: this.currentFrameUs,
      mode: 'tail',
      tailParts: this.currentFrameUs <= 2_500 ? 45 : Math.max(2, Math.round(50_000 / this.currentFrameUs)),
      ...(fetchImpl ? { fetchImpl } : {}),
      sink: this.makeDirectSink(),
    });
    try {
      prevTransport?.stop();
      this.activeTransport = lane;
      this.dynamicHlsActive = true;
      this.targetMs = this.recipeInitMs('ll-hls');
      this.pushRecipeToWorklet();
      await lane.start();
      this.listeners.edgeSwitch?.({
        ...(this.activeEdge?.node ? { from: this.activeEdge.node } : {}),
        to: this.activeEdge?.node ?? 'edge',
        transport: 'll-hls',
        reason: 'timeshift-dynamic-hls',
      });
    } catch {
      // Keep playing from client 30s back-cache even if LL-HLS handoff transiently fails
      this.dynamicHlsActive = true;
    }
  }

  private async restoreLiveUdpFromDynamicHls(): Promise<void> {
    if (this.directRtcSpec) {
      const spec = this.directRtcSpec;
      const prev = this.activeTransport;
      const lane = new WebRtcUdpLane({
        url: spec.whepUrl,
        ...(spec.edgeTicket ? { edgeTicket: spec.edgeTicket } : {}),
        ...(spec.aep1SessionId ? { aep1SessionId: spec.aep1SessionId } : {}),
        ...(spec.fetchImpl ? { fetchImpl: spec.fetchImpl } : {}),
        ...(spec.RTCPeerConnectionCtor ? { RTCPeerConnectionCtor: spec.RTCPeerConnectionCtor } : {}),
        sink: this.makeDirectSink(),
      });
      try {
        prev?.stop();
        this.targetMs = this.recipeInitMs('webrtc-udp');
        this.pushRecipeToWorklet();
        this.activeTransport = lane;
        await lane.start();
        this.listeners.edgeSwitch?.({
          ...(this.activeEdge?.node ? { from: this.activeEdge.node } : {}),
          to: this.activeEdge?.node ?? 'edge',
          transport: 'webrtc-udp',
          reason: 'return-to-live-udp',
        });
      } catch {
        // Fallback: stay on live-edge LL-HLS if UDP reconnect fails
        this.activeTransport?.resync?.();
      }
      return;
    }

    if (this.activeEdge && this.activeConnectCfg) {
      const prev = this.activeTransport;
      const preferred = this.activeEdge.lanes.rtc ? 'webrtc-udp' : this.activeEdge.lanes.wt ? 'webtransport' : null;
      if (preferred) {
        const lane = this.buildTransport(preferred, this.activeEdge, this.activeConnectCfg);
        if (lane) {
          try {
            prev?.stop();
            this.targetMs = this.recipeInitMs(preferred);
            this.pushRecipeToWorklet();
            this.activeTransport = lane;
            await lane.start();
            return;
          } catch {
            // stay on live LL-HLS
          }
        }
      }
    }
    this.activeTransport?.resync?.();
  }

  private recordBackCache(audioUnits: EncodedAudioUnit[], videoUnits: EncodedVideoUnit[]): void {
    if (this.dvrMode === 'server-hls') return;
    const now = Date.now();
    let durationMs = 0;
    let addedBytes = 0;
    for (const u of audioUnits) {
      durationMs += (u.frames * 1000) / Math.max(1, u.sampleRate);
      addedBytes += u.data.byteLength;
    }
    for (const v of videoUnits) {
      addedBytes += v.data.byteLength;
    }
    if (durationMs === 0 && videoUnits.length > 0) {
      for (const v of videoUnits) {
        durationMs += (v.durationUs ?? 40_000) / 1000;
      }
    }
    const hasKeyframe = videoUnits.some((v) => v.isKeyframe);
    // Coalesce back-to-back video+audio arrivals from the same fMP4 part (within 6ms) into one entry
    const hasEntries = this.backCache.length > this.backCacheHead;
    const tail = hasEntries ? this.backCache[this.backCache.length - 1] : undefined;
    if (tail && now - tail.atMs <= 6 && ((audioUnits.length > 0 && tail.audioUnits.length === 0) || (videoUnits.length > 0 && tail.videoUnits.length === 0))) {
      if (audioUnits.length > 0) tail.audioUnits.push(...audioUnits);
      if (videoUnits.length > 0) tail.videoUnits.push(...videoUnits);
      if (hasKeyframe) tail.hasKeyframe = true;
      tail.durationMs = Math.max(tail.durationMs, durationMs);
      tail.bytes += addedBytes;
    } else {
      this.backCache.push({
        atMs: now,
        durationMs,
        bytes: addedBytes,
        audioUnits: audioUnits.slice(),
        videoUnits: videoUnits.slice(),
        hasKeyframe,
      });
    }
    this.backCacheBytes += addedBytes;

    // Evict entries older than 32s OR exceeding 24 MiB byte cap and release buffer references promptly.
    const cutoff = now - (MAX_DVR_WINDOW_SEC + 2) * 1000;
    while (
      this.backCache.length - this.backCacheHead > 1 &&
      (this.backCache[this.backCacheHead]!.atMs < cutoff || this.backCacheBytes > MAX_BACK_CACHE_BYTES)
    ) {
      const evicted = this.backCache[this.backCacheHead]!;
      this.backCacheBytes = Math.max(0, this.backCacheBytes - evicted.bytes);
      evicted.audioUnits = [];
      evicted.videoUnits = [];
      this.backCacheHead += 1;
    }
    if (this.dvrMode === 'cache' && this.dvrCacheCursor < this.backCacheHead) {
      this.dvrCacheCursor = this.backCacheHead;
    }
    if (this.backCacheHead >= 64 && this.backCacheHead * 2 >= this.backCache.length) {
      this.backCache = this.backCache.slice(this.backCacheHead);
      if (this.dvrMode === 'cache') {
        this.dvrCacheCursor = Math.max(0, this.dvrCacheCursor - this.backCacheHead);
      }
      this.backCacheHead = 0;
    }
  }

  /** Direct connection to a custom LL-HLS playlist URL (video + audio fMP4 or SoundKit), bypassing /v1/listen. */
  async connectDirectLlHls(
    playlistUrl: string,
    opts: {
      codec?: CodecKind;
      sampleRate?: number;
      channels?: 1 | 2;
      frameUs?: number;
      mode?: 'auto' | 'parts' | 'tail' | 'tail-stream';
      tailParts?: number;
      abr?: AbrConfig;
      opusWasm?: OpusWasmModule;
      flacWasm?: FlacWasmModule;
      raptorqWasm?: RaptorQWasmModule;
      wrqDeadlineMs?: number;
      wrqSyntheticLossPct?: number;
      fetchImpl?: typeof fetch;
      canvas?: HTMLCanvasElement | null;
      edgeNode?: string;
      edgeRegion?: string;
      edgeSite?: string;
      edgeRttMs?: number;
    } = {},
  ): Promise<void> {
    this.stop();
    this.connectStartedAt = Date.now();
    this.directConnectSpec = { kind: 'll-hls', url: playlistUrl, opts };
    if (opts.edgeRttMs !== undefined) this.measuredEdgeRttMs = Math.max(0, Math.min(1500, Math.round(opts.edgeRttMs)));
    if (opts.canvas !== undefined) this.videoCanvas = opts.canvas;
    this.setState('connecting');
    this.currentCodec = opts.codec ?? 'pcm';
    this.currentSampleRate = opts.sampleRate ?? 48_000;
    this.currentChannels = opts.channels ?? 2;
    this.currentFrameUs = opts.frameUs ?? 20_000;
    this.targetMs = this.recipeInitMs('ll-hls');
    this.activeEdge = {
      node: opts.edgeNode ?? new URL(playlistUrl).host,
      region: opts.edgeRegion ?? 'direct',
      site: opts.edgeSite ?? 'LL-HLS Direct',
      distance_km: 0,
      load: 0,
      lanes: { hls: { url: playlistUrl } },
    };

    await this.setupAudioPipeline(opts.opusWasm, opts.flacWasm);
    this.ensureVideoPlayer();
    const lane = new CustomLlHlsLane({
      url: playlistUrl,
      codec: this.currentCodec,
      sampleRate: this.currentSampleRate,
      channels: this.currentChannels,
      frameUs: this.currentFrameUs,
      ...(opts.mode ? { mode: opts.mode } : {}),
      ...(opts.tailParts ? { tailParts: opts.tailParts } : {}),
      ...(opts.abr ? { abr: opts.abr } : {}),
      ...(this.measuredEdgeRttMs > 0 ? { edgeRttMs: this.measuredEdgeRttMs } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      sink: this.makeDirectSink(),
    });
    this.activeTransport = lane;
    this.pushRecipeToWorklet();
    await lane.start();
    this.setState('playing');
  }

  /**
   * Direct connection to a WebTransport HTTP/3 Unreliable Datagram endpoint (`WRQ1` / `AEP1`),
   * with optional automatic fallback to WebRTC Unreliable DataChannel (`fallbackRtcUrl`).
   */
  async connectDirectWebTransport(
    wtUrl: string,
    opts: {
      fallbackRtcUrl?: string;
      fallbackHlsUrl?: string;
      certHashes?: string[];
      edgeTicket?: string;
      aep1SessionId?: string;
      codec?: CodecKind;
      sampleRate?: number;
      channels?: 1 | 2;
      frameUs?: number;
      opusWasm?: OpusWasmModule;
      flacWasm?: FlacWasmModule;
      raptorqWasm?: RaptorQWasmModule;
      wrqDeadlineMs?: number;
      wrqSyntheticLossPct?: number;
      fetchImpl?: typeof fetch;
      WebTransportCtor?: typeof WebTransport;
      RTCPeerConnectionCtor?: typeof RTCPeerConnection;
      canvas?: HTMLCanvasElement | null;
      edgeNode?: string;
      edgeRegion?: string;
      edgeSite?: string;
      edgeRttMs?: number;
    } = {},
  ): Promise<void> {
    this.stop();
    this.connectStartedAt = Date.now();
    this.directConnectSpec = { kind: 'webtransport', url: wtUrl, opts };
    if (opts.edgeRttMs !== undefined) this.measuredEdgeRttMs = Math.max(0, Math.min(1500, Math.round(opts.edgeRttMs)));
    if (opts.canvas !== undefined) this.videoCanvas = opts.canvas;
    this.setState('connecting');
    this.currentCodec = opts.codec ?? 'pcm';
    this.currentSampleRate = opts.sampleRate ?? 48_000;
    this.currentChannels = opts.channels ?? 2;
    this.currentFrameUs = opts.frameUs ?? 20_000;
    this.targetMs = this.recipeInitMs('webtransport');
    this.activeEdge = {
      node: opts.edgeNode ?? new URL(wtUrl).host,
      region: opts.edgeRegion ?? 'direct',
      site: opts.edgeSite ?? 'WebTransport Direct',
      distance_km: 0,
      load: 0,
      lanes: {
        wt: { url: wtUrl },
        ...(opts.fallbackRtcUrl ? { rtc: { url: opts.fallbackRtcUrl } } : {}),
        ...(opts.fallbackHlsUrl ? { hls: { url: opts.fallbackHlsUrl } } : {}),
      },
    };

    await this.setupAudioPipeline(opts.opusWasm, opts.flacWasm);
    this.ensureVideoPlayer();
    const lane = new WebTransportLane({
      url: wtUrl,
      ...(opts.certHashes ? { certHashes: opts.certHashes } : {}),
      ...(opts.edgeTicket ? { edgeTicket: opts.edgeTicket } : {}),
      ...(opts.aep1SessionId ? { aep1SessionId: opts.aep1SessionId } : {}),
      ...(opts.raptorqWasm ? { raptorqWasm: opts.raptorqWasm } : {}),
      ...(opts.wrqDeadlineMs !== undefined ? { wrqDeadlineMs: opts.wrqDeadlineMs } : {}),
      ...(opts.wrqSyntheticLossPct !== undefined ? { wrqSyntheticLossPct: opts.wrqSyntheticLossPct } : {}),
      ...(opts.WebTransportCtor ? { WebTransportCtor: opts.WebTransportCtor } : {}),
      sink: this.makeDirectSink(),
    });
    this.activeTransport = lane;
    this.pushRecipeToWorklet();
    try {
      await lane.start();
      this.setState('playing');
    } catch (wtErr) {
      if (opts.fallbackRtcUrl) {
        await this.connectDirectWebRtcUdp(opts.fallbackRtcUrl, {
          ...(opts.fallbackHlsUrl ? { fallbackHlsUrl: opts.fallbackHlsUrl } : {}),
          ...(opts.edgeTicket ? { edgeTicket: opts.edgeTicket } : {}),
          ...(opts.aep1SessionId ? { aep1SessionId: opts.aep1SessionId } : {}),
          ...(opts.codec ? { codec: opts.codec } : {}),
          ...(opts.sampleRate ? { sampleRate: opts.sampleRate } : {}),
          ...(opts.channels ? { channels: opts.channels } : {}),
          ...(opts.frameUs ? { frameUs: opts.frameUs } : {}),
          ...(opts.opusWasm ? { opusWasm: opts.opusWasm } : {}),
          ...(opts.flacWasm ? { flacWasm: opts.flacWasm } : {}),
          ...(opts.raptorqWasm ? { raptorqWasm: opts.raptorqWasm } : {}),
          ...(opts.wrqDeadlineMs !== undefined ? { wrqDeadlineMs: opts.wrqDeadlineMs } : {}),
          ...(opts.wrqSyntheticLossPct !== undefined ? { wrqSyntheticLossPct: opts.wrqSyntheticLossPct } : {}),
          ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
          ...(opts.RTCPeerConnectionCtor ? { RTCPeerConnectionCtor: opts.RTCPeerConnectionCtor } : {}),
          ...(opts.canvas !== undefined ? { canvas: opts.canvas } : {}),
          ...(opts.edgeNode ? { edgeNode: opts.edgeNode } : {}),
          ...(opts.edgeRegion ? { edgeRegion: opts.edgeRegion } : {}),
          ...(opts.edgeSite ? { edgeSite: opts.edgeSite } : {}),
          ...(opts.edgeRttMs !== undefined ? { edgeRttMs: opts.edgeRttMs } : {}),
        });
        return;
      }
      throw wtErr;
    }
  }

  /** Direct connection to a WHEP Unreliable WebRTC UDP DataChannel endpoint carrying AEP1 + VEP1 + WSK2 datagrams. */
  async connectDirectWebRtcUdp(
    whepUrl: string,
    opts: {
      fallbackHlsUrl?: string;
      edgeTicket?: string;
      aep1SessionId?: string;
      codec?: CodecKind;
      sampleRate?: number;
      channels?: 1 | 2;
      frameUs?: number;
      opusWasm?: OpusWasmModule;
      flacWasm?: FlacWasmModule;
      raptorqWasm?: RaptorQWasmModule;
      wrqDeadlineMs?: number;
      wrqSyntheticLossPct?: number;
      fetchImpl?: typeof fetch;
      RTCPeerConnectionCtor?: typeof RTCPeerConnection;
      canvas?: HTMLCanvasElement | null;
      edgeNode?: string;
      edgeRegion?: string;
      edgeSite?: string;
      edgeRttMs?: number;
    } = {},
  ): Promise<void> {
    this.stop();
    this.connectStartedAt = Date.now();
    this.directConnectSpec = { kind: 'webrtc-udp', url: whepUrl, opts };
    if (opts.edgeRttMs !== undefined) this.measuredEdgeRttMs = Math.max(0, Math.min(1500, Math.round(opts.edgeRttMs)));
    if (opts.canvas !== undefined) this.videoCanvas = opts.canvas;
    this.setState('connecting');
    this.currentCodec = opts.codec ?? 'pcm';
    this.currentSampleRate = opts.sampleRate ?? 48_000;
    this.currentChannels = opts.channels ?? 2;
    this.currentFrameUs = opts.frameUs ?? (this.currentCodec === 'opus-custom' ? 1_000 : 10_000);
    this.targetMs = this.recipeInitMs('webrtc-udp');
    this.activeEdge = {
      node: opts.edgeNode ?? new URL(whepUrl).host,
      region: opts.edgeRegion ?? 'direct',
      site: opts.edgeSite ?? 'WebRTC UDP Direct',
      distance_km: 0,
      load: 0,
      lanes: {
        rtc: { url: whepUrl },
        ...(opts.fallbackHlsUrl ? { hls: { url: opts.fallbackHlsUrl } } : {}),
      },
    };
    if (opts.fallbackHlsUrl) {
      this.directRtcSpec = {
        whepUrl,
        hlsUrl: opts.fallbackHlsUrl,
        codec: this.currentCodec,
        sampleRate: this.currentSampleRate,
        channels: this.currentChannels,
        frameUs: this.currentFrameUs,
        ...(opts.edgeTicket ? { edgeTicket: opts.edgeTicket } : {}),
        ...(opts.aep1SessionId ? { aep1SessionId: opts.aep1SessionId } : {}),
        ...(opts.opusWasm ? { opusWasm: opts.opusWasm } : {}),
        ...(opts.flacWasm ? { flacWasm: opts.flacWasm } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        ...(opts.RTCPeerConnectionCtor ? { RTCPeerConnectionCtor: opts.RTCPeerConnectionCtor } : {}),
        ...(opts.edgeNode ? { edgeNode: opts.edgeNode } : {}),
        ...(opts.edgeRegion ? { edgeRegion: opts.edgeRegion } : {}),
        ...(opts.edgeSite ? { edgeSite: opts.edgeSite } : {}),
      };
    }

    await this.setupAudioPipeline(opts.opusWasm, opts.flacWasm);
    this.ensureVideoPlayer();
    const lane = new WebRtcUdpLane({
      url: whepUrl,
      ...(opts.edgeTicket ? { edgeTicket: opts.edgeTicket } : {}),
      ...(opts.aep1SessionId ? { aep1SessionId: opts.aep1SessionId } : {}),
      ...(opts.raptorqWasm ? { raptorqWasm: opts.raptorqWasm } : {}),
      ...(opts.wrqDeadlineMs !== undefined ? { wrqDeadlineMs: opts.wrqDeadlineMs } : {}),
      ...(opts.wrqSyntheticLossPct !== undefined ? { wrqSyntheticLossPct: opts.wrqSyntheticLossPct } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.RTCPeerConnectionCtor ? { RTCPeerConnectionCtor: opts.RTCPeerConnectionCtor } : {}),
      sink: this.makeDirectSink(),
    });
    this.activeTransport = lane;
    this.pushRecipeToWorklet();
    await lane.start();
    this.setState('playing');
  }

  /** Connects to a live Wavey Cloud stream via POST /v1/listen and starts the lowest-latency transport available. */
  async connect(cfg: ConnectConfig): Promise<ListenSession> {
    this.stop();
    this.connectStartedAt = Date.now();
    this.activeConnectCfg = cfg;
    this.setState('connecting');

    const base = (cfg.apiUrl ?? 'https://api.wavey.io').replace(/\/+$/, '');
    const fetchFn = cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const laneReq = cfg.transport === 'll-hls' ? 'hls' : cfg.transport === 'webtransport' ? 'webtransport' : 'auto';
    const started = Date.now();

    const res = await fetchFn(`${base}/v1/listen`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        lane: laneReq,
        ...(cfg.stream ? { stream: cfg.stream } : {}),
        ...(cfg.region ? { region: cfg.region } : {}),
        ...(cfg.edges?.length ? { edges: cfg.edges } : {}),
        client: { sdk: '@wavey/player-engine', version: '0.1.0' },
      }),
    });

    const ended = Date.now();
    const json = (await res.json().catch(() => null)) as ListenSession | { error?: { message?: string } } | null;
    if (!res.ok || !json || !('edges' in json)) {
      const msg = (json && 'error' in json && json.error?.message) || `POST /v1/listen failed (HTTP ${res.status})`;
      this.setState('failed');
      throw new Error(msg);
    }

    this.session = json;
    if (typeof json.server_time_ms === 'number') {
      this.clockOffsetMs = json.server_time_ms - (started + ended) / 2;
    }

    this.currentCodec = json.stream.codec;
    this.currentSampleRate = json.stream.sample_rate;
    this.currentChannels = json.stream.channels;
    this.currentFrameUs = json.stream.frame_us;
    this.currentBitrateKbps = Math.round(json.stream.bitrate / 1000);

    await this.setupAudioPipeline(cfg.opusWasm, cfg.flacWasm);
    await this.connectBestEdge(json.edges, cfg);
    return json;
  }

  /**
   * Starts a real-time local Studio AEP1 Loopback session:
   * Synthesizes a lush 48 kHz stereo harmonic chord -> packs genuine CRC-32 AEP1/RQD2/MAE1 datagrams ->
   * parses through Aep1Reassembler -> decodes through WaveyAudioDecoder -> renders through the live AudioWorklet!
   * Useful for instant zero-token verification of the full player, meters, and Signal Path HUD.
   */
  async startLoopback(opts: { transportLabel?: TransportKind; edgeNode?: string; edgeRegion?: string; codec?: CodecKind } = {}): Promise<void> {
    this.stop();
    this.setState('buffering');
    this.currentCodec = opts.codec ?? 'pcm';
    this.currentSampleRate = 48_000;
    this.currentChannels = 2;
    this.currentFrameUs = 10_000; // 10 ms epochs (480 samples)
    this.currentBitrateKbps = this.currentCodec === 'pcm' ? 2304 : 256;
    this.targetMs = this.recipeInitMs('loopback');
    this.activeEdge = {
      node: opts.edgeNode ?? 'gb-lon-1',
      region: opts.edgeRegion ?? 'gb-lon',
      site: 'Studio Reference Loopback',
      distance_km: 12,
      load: 0.04,
      lanes: {},
    };

    await this.setupAudioPipeline(undefined);

    // Lock sample rate to the actual AudioContext hardware rate so worklet consumption
    // and producer generation never drift (even on 44.1 kHz Bluetooth headphones).
    const sampleRate = this.ctx?.sampleRate ?? 48_000;
    this.currentSampleRate = sampleRate;
    const frameCount = Math.round(sampleRate / 100); // exact 10 ms epoch at hardware rate
    const reassembler = new Aep1Reassembler();
    const sessionStartNs = BigInt(Date.now()) * 1_000_000n;
    let epochId = 0n;
    let sampleIndex = 0;
    let blockId = 1;

    // Phase-continuous oscillators (C-infinity smooth, zero clicks on chord transitions)
    const roots = [110, 130.81, 146.83, 98.0]; // A2, C3, D3, G2
    let currentRoot = roots[0]!;
    let phL1 = 0, phL2 = 0.4, phL3 = 0;
    let phR1 = 0.2, phR2 = 0, phR3 = 0.7;
    let phShim = 0, phLfo = 0, phKick = 0;
    let prevBeatIdx = -1;
    const twoPiOverSr = (2 * Math.PI) / sampleRate;

    const synthTransport: MediaTransport = {
      kind: opts.transportLabel ?? 'webtransport',
      isUnreliableUdp: (opts.transportLabel ?? 'webtransport') !== 'll-hls',
      start: async () => undefined,
      stop: () => undefined,
    };
    this.activeTransport = synthTransport;

    const emitEpoch = (pubMs: number) => {
      const chL = new Float32Array(frameCount);
      const chR = new Float32Array(frameCount);
      const bar = Math.floor(sampleIndex / (sampleRate * 2)) % roots.length;
      const targetRoot = roots[bar]!;

      for (let i = 0; i < frameCount; i++) {
        // Smooth exponential portamento (~35 ms glide) so chord changes never click
        currentRoot += (targetRoot - currentRoot) * 0.0006;

        const t = (sampleIndex + i) / sampleRate;
        const beatPos = t * 2; // 120 BPM
        const beatIdx = Math.floor(beatPos);
        const beatPhase = beatPos - beatIdx;
        if (beatIdx !== prevBeatIdx) {
          prevBeatIdx = beatIdx;
          phKick = 0;
        }
        // Soft attack (2 ms) + smooth decay sub-kick with phase-continuous pitch sweep
        const attack = beatPhase < 0.004 ? beatPhase / 0.004 : 1;
        const kickFreq = 46 + 74 * Math.exp(-beatPhase * 26);
        phKick += twoPiOverSr * kickFreq;
        const kick = Math.sin(phKick) * attack * Math.exp(-beatPhase * 11) * 0.34;

        phL1 += twoPiOverSr * currentRoot;
        phL2 += twoPiOverSr * (currentRoot * 1.5);
        phL3 += twoPiOverSr * (currentRoot * 2.003);
        phR1 += twoPiOverSr * (currentRoot * 1.0015);
        phR2 += twoPiOverSr * (currentRoot * 1.4985);
        phR3 += twoPiOverSr * (currentRoot * 2.5);
        phShim += twoPiOverSr * (currentRoot * 4);
        phLfo += twoPiOverSr * 0.35;

        const padL = 0.16 * Math.sin(phL1) + 0.11 * Math.sin(phL2) + 0.07 * Math.sin(phL3);
        const padR = 0.16 * Math.sin(phR1) + 0.11 * Math.sin(phR2) + 0.07 * Math.sin(phR3);
        const shimmer = 0.035 * Math.sin(phShim) * (0.5 + 0.5 * Math.sin(phLfo));
        const startRamp = Math.min(1, (sampleIndex + i) / (sampleRate * 0.025));

        chL[i] = Math.tanh((kick + padL + shimmer) * startRamp);
        chR[i] = Math.tanh((kick + padR - shimmer * 0.7) * startRamp);
      }

      // Wrap phases periodically to preserve Float64 precision over long sessions
      const twoPi = 2 * Math.PI;
      phL1 %= twoPi; phL2 %= twoPi; phL3 %= twoPi;
      phR1 %= twoPi; phR2 %= twoPi; phR3 %= twoPi;
      phShim %= twoPi; phLfo %= twoPi; phKick %= twoPi;

      const s24 = encodeInterleavedS24Le([chL, chR]);
      const dgram = encodeSourceDatagram({
        shard: {
          payloadKind: AudioPayloadKind.Pcm,
          sampleFormat: AudioSampleFormat.S24Le,
          flags: 0,
          sessionId: sessionStartNs.toString(),
          configGeneration: 1,
          sampleRate,
          frameCount,
          epochId,
          ptsSamples: BigInt(sampleIndex),
          groupId: 1,
          groupIndex: 0,
          groupCount: 1,
          channelStart: 0,
          channelCount: 2,
          fragmentIndex: 0,
          fragmentCount: 1,
          payloadOffset: 0,
          groupPayloadLen: s24.byteLength,
        },
        payload: s24,
        symbolSize: 72 + s24.byteLength,
        blockId: blockId++,
      });

      epochId += 1n;
      sampleIndex += frameCount;

      const assembled = reassembler.push(dgram);
      for (const ep of assembled) {
        this.handleUnits(
          [
            {
              codec: 'pcm',
              data: ep.payload,
              sampleRate: ep.sampleRate,
              channels: 2,
              frames: ep.frameCount,
              pcmFormat: ep.sampleFormat,
              publishedMs: pubMs,
              ptsSamples: Number(ep.ptsSamples),
            },
          ],
          { bytes: dgram.byteLength },
        );
      }
    };

    // Clock-locked catch-up scheduler anchored to AudioContext.currentTime (or performance.now fallback).
    // Keeps a steady ~45 ms cushion in the worklet ring buffer so browser timer jitter never underruns.
    const startWall = performance.now();
    const startCtx = this.ctx ? this.ctx.currentTime : 0;
    const leadSamples = Math.round((0.048 * sampleRate)); // 48 ms lead (comfortably above 36 ms target, below 96 ms max)

    const pump = () => {
      const elapsedSec =
        this.ctx && this.ctx.state === 'running'
          ? Math.max(0, this.ctx.currentTime - startCtx)
          : Math.max(0, (performance.now() - startWall) / 1000);
      const targetSamples = Math.floor(elapsedSec * sampleRate) + leadSamples;
      const nowMs = Date.now();
      let emitted = 0;
      while (sampleIndex < targetSamples && emitted < 8) {
        emitEpoch(nowMs);
        emitted++;
      }
    };

    pump();
    this.loopbackTimer = setInterval(pump, 10);
  }

  /** Seamlessly updates active loopback transport/edge metadata & target buffer without stopping playback. */
  setLoopbackMeta(opts: { transportLabel?: TransportKind; edgeNode?: string; edgeRegion?: string }): void {
    if (!this.loopbackTimer) return;
    if (opts.transportLabel && this.activeTransport) {
      this.activeTransport = {
        ...this.activeTransport,
        kind: opts.transportLabel,
        isUnreliableUdp: opts.transportLabel !== 'll-hls',
      };
      this.targetMs = opts.transportLabel === 'll-hls' ? 65 : opts.transportLabel === 'webrtc-udp' ? 40 : 36;
      const targetFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
      const slackFrames = Math.max(targetFrames, Math.round((45 * this.currentSampleRate) / 1000));
      this.worklet?.port.postMessage({ t: 'target', target: targetFrames, slack: slackFrames });
    }
    if ((opts.edgeNode || opts.edgeRegion) && this.activeEdge) {
      this.activeEdge = {
        ...this.activeEdge,
        ...(opts.edgeNode ? { node: opts.edgeNode } : {}),
        ...(opts.edgeRegion ? { region: opts.edgeRegion } : {}),
      };
    }
  }

  stop(): void {
    this.stopCacheDvrPacer();
    this.clearBackCache();
    this.serverDvrWindowSec = 0;
    this.dvrMode = 'live';
    this.dvrBehindSec = 0;
    this.dynamicHlsActive = false;
    this.directRtcSpec = undefined;
    this.directConnectSpec = undefined;
    if (!this.preservingFailedOrigins) {
      this.failedOrigins.clear();
    }
    this.activeConnectCfg = undefined;
    this.abrState = undefined;
    if (this.suspendedTelemetryTimer) {
      clearInterval(this.suspendedTelemetryTimer);
      this.suspendedTelemetryTimer = undefined;
    }
    if (this.loopbackTimer) {
      clearInterval(this.loopbackTimer);
      this.loopbackTimer = undefined;
    }
    this.activeTransport?.stop();
    this.activeTransport = undefined;
    this.videoPlayer?.stop();
    this.videoPlayer = undefined;
    this.lastAudioPtsSamples = null;
    this.lastStatsCtxTime = 0;
    this.lastStatsRate = 1.0;
    this.clockOffsetMs = 0;
    this.firstPlayingAt = 0;
    this.lastPeakDecayAt = 0;
    this.lastUnderruns = 0;
    this.lastUnderrunAt = 0;
    this.lastAbrSwitchAt = 0;
    this.jitterMs = 0;
    this.lastGapMs = 0;
    this.peakGapMs = 0;
    this.peakGapAt = 0;
    this.pushBatchCh = [];
    this.pushBatchFrames = 0;
    this.pushBatchPubMs = undefined;
    this.pushBatchPts = undefined;
    this.decoder?.close();
    this.decoder = undefined;
    try {
      this.worklet?.disconnect();
    } catch {
      // ignore
    }
    this.worklet = undefined;
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = undefined;
    }
    this.listeners.audioBlocked?.(false);
    if (this.state !== 'idle') this.setState('stopped');
  }

  private async setupAudioPipeline(opusWasm?: OpusWasmModule, flacWasm?: FlacWasmModule): Promise<void> {
    const frameSamples = Math.max(48, Math.round((this.currentFrameUs * this.currentSampleRate) / 1_000_000));
    this.decoder = new WaveyAudioDecoder({
      codec: this.currentCodec,
      sampleRate: this.currentSampleRate,
      channels: this.currentChannels,
      frameSamples,
      ...(opusWasm ? { opusWasm } : {}),
      ...(flacWasm ? { flacWasm } : {}),
      onDecoded: (f) => this.enqueueDecodedFrame(f.channels, f.publishedMs, f.ptsSamples),
    });
    await this.decoder.init();

    const AudioCtx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    if (!AudioCtx) return;

    // On iOS Safari, switch AudioSession to 'playback' so audio plays even if the physical ringer switch is muted.
    try {
      const nav = navigator as unknown as { audioSession?: { type?: string } };
      if (nav?.audioSession && nav.audioSession.type !== 'playback') {
        nav.audioSession.type = 'playback';
      }
    } catch {
      // ignore on browsers without Navigator.audioSession
    }

    const ctx = new AudioCtx({ sampleRate: this.currentSampleRate, latencyHint: 'interactive' });
    this.ctx = ctx;
    const emitBlocked = () => {
      if (this.ctx === ctx) {
        const blocked = ctx.state !== 'running';
        this.listeners.audioBlocked?.(blocked);
        if (blocked) {
          if (!this.suspendedTelemetryTimer) {
            this.suspendedTelemetryTimer = setInterval(() => this.emitSnapshotTelemetry(), 200);
          }
        } else if (this.suspendedTelemetryTimer) {
          clearInterval(this.suspendedTelemetryTimer);
          this.suspendedTelemetryTimer = undefined;
        }
      }
    };
    ctx.addEventListener?.('statechange', emitBlocked);
    if (ctx.state === 'suspended') {
      // Bound resume() wait so autoplay on page navigation never hangs when a browser requires a gesture for audio.
      await Promise.race([
        ctx.resume().catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 150)),
      ]);
    }
    emitBlocked();

    const blob = new Blob([buildWorkletSource()], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    const r = BUFFER_RECIPES[this.bufferProfile];
    const targetFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
    const dynamicSlackMs = Math.max(r.slackMs, Math.round(this.measuredEdgeRttMs * 0.5) + 60);
    const slackFrames = Math.round((dynamicSlackMs * this.currentSampleRate) / 1000);
    const hardOverFrames = Math.round((r.hardOverMs * this.currentSampleRate) / 1000);
    const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [this.currentChannels],
      processorOptions: {
        channels: this.currentChannels,
        capacityFrames: this.currentSampleRate * 3,
        targetFrames,
        slackFrames,
        slowRate: r.slowRate,
        fastRate: r.fastRate,
        hardOverFrames,
        volume: this.volume,
      },
    });
    node.connect(ctx.destination);
    node.port.onmessage = (ev: MessageEvent<WorkletStatsMessage>) => this.handleWorkletStats(ev.data);
    this.worklet = node;
  }

  private async connectBestEdge(edges: EdgeCandidate[], cfg: ConnectConfig): Promise<void> {
    const order = transportOrder(cfg.transport ?? 'auto', {
      edgeRttMs: this.measuredEdgeRttMs,
      bitrateKbps: this.currentBitrateKbps,
    });
    let lastErr: Error | undefined;

    for (const edge of edges) {
      for (const kind of order) {
        const lane = this.buildTransport(kind, edge, cfg);
        if (!lane) continue;
        try {
          this.targetMs = cfg.targetMs ?? this.recipeInitMs(kind);
          this.pushRecipeToWorklet();
          await lane.start();
          const prevEdge = this.activeEdge?.node;
          this.activeTransport = lane;
          this.activeEdge = edge;
          this.setState('buffering');
          this.listeners.edgeSwitch?.({
            ...(prevEdge ? { from: prevEdge } : {}),
            to: edge.node,
            transport: kind,
            reason: prevEdge ? 'failover' : 'connect',
          });
          return;
        } catch (err) {
          lane.stop();
          lastErr = err instanceof Error ? err : new Error(String(err));
        }
      }
    }

    this.setState('failed');
    throw lastErr ?? new Error('No compatible transport could connect to any edge');
  }

  /** Resumes a suspended AudioContext after browser autoplay gating and aligns worklet to the live edge. */
  async resumeAudio(): Promise<boolean> {
    const ctx = this.ctx;
    if (!ctx) return false;
    try {
      const nav = navigator as unknown as { audioSession?: { type?: string } };
      if (nav?.audioSession && nav.audioSession.type !== 'playback') {
        nav.audioSession.type = 'playback';
      }
    } catch {
      // ignore
    }
    const wasSuspended = ctx.state !== 'running';
    if (wasSuspended) {
      // iOS WebKit synchronous gesture unlock: kick a 1-sample silent source + call resume() before any await.
      try {
        if (typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
          const src = ctx.createBufferSource();
          src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate || 48_000);
          src.connect(ctx.destination);
          src.start(0);
        }
      } catch {
        // ignore
      }
      await Promise.race([
        ctx.resume().catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 400)),
      ]);
    }
    const running = ctx.state === 'running';
    if (running && wasSuspended) {
      this.worklet?.port.postMessage({ t: 'reset' });
    }
    this.listeners.audioBlocked?.(!running);
    return running;
  }

  private ensureVideoPlayer(): WaveyVideoPlayer {
    if (!this.videoPlayer) {
      this.videoPlayer = new WaveyVideoPlayer({
        canvas: this.videoCanvas,
        getAudioClockUs: () => {
          if (this.lastAudioPtsSamples === null) return null;
          if (this.ctx && this.ctx.state !== 'running') return null;
          const basePtsUs = (this.lastAudioPtsSamples * 1_000_000) / this.currentSampleRate;
          if (!this.ctx) return Math.round(basePtsUs);
          const elapsedSec = Math.max(0, Math.min(0.25, this.ctx.currentTime - this.lastStatsCtxTime));
          const hwLatencySec =
            (this.ctx.baseLatency ?? 0) + ((this.ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0);
          const clampedHwSec = Number.isFinite(hwLatencySec) && hwLatencySec > 0 ? Math.min(0.5, hwLatencySec) : 0;
          return Math.round(basePtsUs + (elapsedSec * this.lastStatsRate - clampedHwSec) * 1_000_000);
        },
        onError: (err) => this.listeners.error?.(err),
      });
    }
    return this.videoPlayer;
  }

  private applyClockOffset(offsetMs: number): void {
    if (Number.isFinite(offsetMs) && Math.abs(offsetMs) < 3_600_000) {
      this.clockOffsetMs = this.clockOffsetMs === 0 ? offsetMs : this.clockOffsetMs * 0.7 + offsetMs * 0.3;
    }
  }

  private tryDirectEdgeFailover(f: TransportFailure): boolean {
    if ((f.kind !== 'drain' && f.kind !== 'overload') || !f.alternates?.length || !this.directConnectSpec) {
      return false;
    }
    const spec = this.directConnectSpec;
    const now = Date.now();
    // Prune expired 30s cooldown entries
    for (const [origin, at] of this.failedOrigins) {
      if (now - at >= EDGE_FAILOVER_COOLDOWN_MS) this.failedOrigins.delete(origin);
    }

    let curUrl: URL;
    try {
      curUrl = new URL(spec.url);
    } catch {
      return false;
    }
    this.failedOrigins.set(curUrl.origin, now);

    let chosenOrigin: string | null = null;
    let chosenHost = '';
    for (const alt of f.alternates) {
      try {
        const u = new URL(alt.includes('://') ? alt : `${curUrl.protocol}//${alt}`);
        if (u.origin === curUrl.origin) continue;
        const failedAt = this.failedOrigins.get(u.origin);
        if (failedAt !== undefined && now - failedAt < EDGE_FAILOVER_COOLDOWN_MS) continue;
        chosenOrigin = u.origin;
        chosenHost = u.host;
        break;
      } catch {
        // ignore malformed alternate header entry
      }
    }
    if (!chosenOrigin) return false;

    const rewriteOrigin = (rawUrl: string): string => {
      try {
        const parsed = new URL(rawUrl);
        if (parsed.origin === curUrl.origin) {
          return `${chosenOrigin}${parsed.pathname}${parsed.search}${parsed.hash}`;
        }
      } catch {
        // ignore
      }
      return rawUrl;
    };

    const prevEdge = this.activeEdge?.node;
    const nextUrl = `${chosenOrigin}${curUrl.pathname}${curUrl.search}${curUrl.hash}`;
    this.setState('moving');
    this.listeners.edgeSwitch?.({
      ...(prevEdge ? { from: prevEdge } : {}),
      to: chosenHost,
      transport: spec.kind,
      reason: f.kind,
    });

    const reconnect = async () => {
      this.preservingFailedOrigins = true;
      try {
        if (spec.kind === 'll-hls') {
          await this.connectDirectLlHls(nextUrl, {
            ...(spec.opts ?? {}),
            edgeNode: chosenHost,
          });
        } else if (spec.kind === 'webtransport') {
          const opts = spec.opts ?? {};
          await this.connectDirectWebTransport(nextUrl, {
            ...opts,
            ...(opts.fallbackRtcUrl ? { fallbackRtcUrl: rewriteOrigin(opts.fallbackRtcUrl) } : {}),
            ...(opts.fallbackHlsUrl ? { fallbackHlsUrl: rewriteOrigin(opts.fallbackHlsUrl) } : {}),
            edgeNode: chosenHost,
          });
        } else {
          const opts = spec.opts ?? {};
          await this.connectDirectWebRtcUdp(nextUrl, {
            ...opts,
            ...(opts.fallbackHlsUrl ? { fallbackHlsUrl: rewriteOrigin(opts.fallbackHlsUrl) } : {}),
            edgeNode: chosenHost,
          });
        }
      } catch (err) {
        this.listeners.error?.(err instanceof Error ? err : new Error(String(err)));
        this.setState('failed');
      } finally {
        this.preservingFailedOrigins = false;
      }
    };
    void reconnect();
    return true;
  }

  private makeDirectSink() {
    return {
      onUnits: (units: EncodedAudioUnit[], meta: { bytes: number; behindMs?: number; raptorqRepairs?: number }) =>
        this.handleUnits(units, meta),
      onVideoUnits: (units: EncodedVideoUnit[], meta: { bytes: number; needsKeyframe?: boolean }) =>
        this.handleVideoUnits(units, meta),
      onLoss: (lost: number) => {
        this.lostUnits += lost;
        if (this.decoder) {
          const frameSamples = Math.max(48, Math.round((this.currentFrameUs * this.currentSampleRate) / 1_000_000));
          const count = Math.min(8, Math.max(1, lost));
          for (let i = 0; i < count; i++) {
            const concealed = this.decoder.conceal(frameSamples);
            this.enqueueDecodedFrame(concealed.channels, undefined, undefined);
          }
          this.flushDecodedBatch();
        }
      },
      onArrivalGap: (gapMs: number) => this.handleArrivalGap(gapMs),
      onClockOffset: (offsetMs: number) => this.applyClockOffset(offsetMs),
      onAbrSwitch: (info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }) => {
        this.currentBitrateKbps = Math.round(info.toBandwidth / 1000);
        this.lastAbrSwitchAt = Date.now();
        this.peakGapMs = 0;
        this.lastPeakDecayAt = 0;
        this.clearBackCache();
        this.videoPlayer?.resetForSeek();
        if (info.toBandwidth > info.fromBandwidth) {
          const floorMs = this.recipeInitMs(this.activeTransport?.kind ?? 'll-hls');
          if (this.targetMs > floorMs + 40) {
            this.targetMs = floorMs + 40;
            this.pushRecipeToWorklet();
          }
        }
        // Trim excess audio gently instead of hard-resetting to silence, eliminating ABR switch audio dropouts.
        const keepFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
        this.worklet?.port.postMessage({ t: 'trim', keep: keepFrames });
        this.listeners.abrSwitch?.(info);
      },
      onAbrState: (info: AbrTelemetry) => {
        this.abrState = info;
        this.emitSnapshotTelemetry();
      },
      onServerDvrWindow: (seconds: number) => {
        this.serverDvrWindowSec = Math.max(0, Math.min(MAX_DVR_WINDOW_SEC, seconds));
      },
      onFailure: (f: TransportFailure) => {
        if (this.tryDirectEdgeFailover(f)) return;
        this.listeners.error?.(new Error(`${f.kind}: ${f.message}`));
        if (!f.recoverable) this.setState('failed');
      },
    };
  }

  private handleVideoUnits(units: EncodedVideoUnit[], meta: { bytes: number; needsKeyframe?: boolean }): void {
    this.bytesWindow += meta.bytes;
    this.recordBackCache([], units);
    if (this.dvrMode === 'cache') return;
    const vp = this.ensureVideoPlayer();
    if (meta.needsKeyframe) vp.requestKeyframeSync();
    for (const u of units) vp.push(u);
  }

  private buildTransport(kind: TransportKind, edge: EdgeCandidate, cfg: ConnectConfig): MediaTransport | null {
    const sink = {
      onUnits: (units: EncodedAudioUnit[], meta: { bytes: number; behindMs?: number; raptorqRepairs?: number }) =>
        this.handleUnits(units, meta),
      onVideoUnits: (units: EncodedVideoUnit[], meta: { bytes: number; needsKeyframe?: boolean }) =>
        this.handleVideoUnits(units, meta),
      onLoss: (lost: number) => {
        this.lostUnits += lost;
        if (this.decoder) {
          const frameSamples = Math.max(48, Math.round((this.currentFrameUs * this.currentSampleRate) / 1_000_000));
          const count = Math.min(8, Math.max(1, lost));
          for (let i = 0; i < count; i++) {
            const concealed = this.decoder.conceal(frameSamples);
            this.enqueueDecodedFrame(concealed.channels, undefined, undefined);
          }
          this.flushDecodedBatch();
        }
      },
      onArrivalGap: (gapMs: number) => this.handleArrivalGap(gapMs),
      onClockOffset: (offsetMs: number) => this.applyClockOffset(offsetMs),
      onAbrSwitch: (info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }) => {
        this.currentBitrateKbps = Math.round(info.toBandwidth / 1000);
        this.lastAbrSwitchAt = Date.now();
        this.peakGapMs = 0;
        this.lastPeakDecayAt = 0;
        this.clearBackCache();
        this.videoPlayer?.resetForSeek();
        if (info.toBandwidth > info.fromBandwidth) {
          const floorMs = this.recipeInitMs(this.activeTransport?.kind ?? 'll-hls');
          if (this.targetMs > floorMs + 40) {
            this.targetMs = floorMs + 40;
            this.pushRecipeToWorklet();
          }
        }
        // Trim excess audio gently instead of hard-resetting to silence, eliminating ABR switch audio dropouts.
        const keepFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
        this.worklet?.port.postMessage({ t: 'trim', keep: keepFrames });
        this.listeners.abrSwitch?.(info);
      },
      onAbrState: (info: AbrTelemetry) => {
        this.abrState = info;
        this.emitSnapshotTelemetry();
      },
      onServerDvrWindow: (seconds: number) => {
        this.serverDvrWindowSec = Math.max(0, Math.min(MAX_DVR_WINDOW_SEC, seconds));
      },
      onFailure: (f: TransportFailure) => {
        this.listeners.error?.(new Error(`${f.kind}: ${f.message}`));
        if (!f.recoverable && this.session) {
          const remaining = this.session.edges.filter((e) => e.node !== edge.node);
          if (remaining.length > 0) {
            this.setState('moving');
            void this.connectBestEdge(remaining, cfg).catch((e) => {
              this.listeners.error?.(e instanceof Error ? e : new Error(String(e)));
            });
          } else {
            this.setState('failed');
          }
        }
      },
    };

    if (kind === 'webtransport' && edge.lanes.wt) {
      return new WebTransportLane({
        url: edge.lanes.wt.url,
        ...(edge.lanes.wt.cert_hashes ? { certHashes: edge.lanes.wt.cert_hashes } : {}),
        ...(edge.lanes.wt.aep1_session_id ? { aep1SessionId: edge.lanes.wt.aep1_session_id } : {}),
        ...(this.session?.edge_ticket ? { edgeTicket: this.session.edge_ticket } : {}),
        ...(cfg.fec ? { fec: cfg.fec() } : {}),
        sink,
      });
    }
    if (kind === 'webrtc-udp' && edge.lanes.rtc) {
      return new WebRtcUdpLane({
        url: edge.lanes.rtc.url,
        ...(edge.lanes.rtc.ice_servers ? { iceServers: edge.lanes.rtc.ice_servers } : {}),
        ...(edge.lanes.rtc.channel_label ? { channelLabel: edge.lanes.rtc.channel_label } : {}),
        ...(edge.lanes.rtc.aep1_session_id ? { aep1SessionId: edge.lanes.rtc.aep1_session_id } : {}),
        ...(this.session?.edge_ticket ? { edgeTicket: this.session.edge_ticket } : {}),
        ...(cfg.fec ? { fec: cfg.fec() } : {}),
        ...(cfg.fetchImpl ? { fetchImpl: cfg.fetchImpl } : {}),
        sink,
      });
    }
    if (kind === 'll-hls' && edge.lanes.hls) {
      return new CustomLlHlsLane({
        url: edge.lanes.hls.url,
        codec: this.currentCodec,
        sampleRate: this.currentSampleRate,
        channels: this.currentChannels,
        frameUs: this.currentFrameUs,
        ...(this.measuredEdgeRttMs > 0 ? { edgeRttMs: this.measuredEdgeRttMs } : {}),
        ...(cfg.fetchImpl ? { fetchImpl: cfg.fetchImpl } : {}),
        sink,
      });
    }
    return null;
  }

  private getCoalesceThreshold(): number {
    // Micro-epochs (<= 2 ms, e.g. 1 ms 48-sample Opus) coalesce at 96 samples (2 ms) to save +2 ms latency.
    return this.currentFrameUs <= 2_000 ? 96 : 192;
  }

  private enqueueDecodedFrame(channels: Float32Array[], pubMs?: number, ptsSamples?: number): void {
    const frames = channels[0]?.length ?? 0;
    if (frames <= 0) return;
    if (this.pushBatchFrames === 0) {
      this.pushBatchPubMs = pubMs;
      this.pushBatchPts = ptsSamples;
    }
    this.pushBatchCh.push(channels);
    this.pushBatchFrames += frames;
    if (this.pushBatchFrames >= this.getCoalesceThreshold()) {
      this.flushDecodedBatch();
    }
  }

  private flushDecodedBatch(): void {
    if (this.pushBatchFrames === 0 || !this.worklet) {
      this.pushBatchCh = [];
      this.pushBatchFrames = 0;
      return;
    }
    const chCount = this.pushBatchCh[0]?.length ?? this.currentChannels;
    let outCh: Float32Array[];
    if (this.pushBatchCh.length === 1) {
      outCh = this.pushBatchCh[0]!;
    } else {
      outCh = Array.from({ length: chCount }, () => new Float32Array(this.pushBatchFrames));
      let off = 0;
      for (const chunk of this.pushBatchCh) {
        const len = chunk[0]?.length ?? 0;
        for (let c = 0; c < chCount; c++) {
          outCh[c]!.set(chunk[c] ?? chunk[0]!, off);
        }
        off += len;
      }
    }
    const transfer = Array.from(new Set(outCh.map((c) => c.buffer)));
    this.worklet.port.postMessage(
      {
        t: 'push',
        ch: outCh,
        ...(this.pushBatchPubMs !== undefined ? { pub: this.pushBatchPubMs } : {}),
        ...(this.pushBatchPts !== undefined ? { pts: this.pushBatchPts } : {}),
      },
      transfer,
    );
    this.pushBatchCh = [];
    this.pushBatchFrames = 0;
    this.pushBatchPubMs = undefined;
    this.pushBatchPts = undefined;
  }

  private handleArrivalGap(gapMs: number): void {
    const diff = Math.abs(gapMs - this.lastGapMs);
    this.lastGapMs = gapMs;
    this.jitterMs = this.jitterMs * 0.85 + diff * 0.15;

    // NetEQ-style proactive jitter-envelope sizing:
    // Measure excess gap above nominal frame/part cadence so 25/30fps video never falsely inflates.
    if (this.loopbackTimer || gapMs > 600) return;
    const now = Date.now();
    // Ignore startup keyframe-join gaps (1.5s) and intentional ABR rendition-switch pauses (2.0s).
    if (this.firstPlayingAt === 0 || now - this.firstPlayingAt < 1500) return;
    if (this.lastAbrSwitchAt > 0 && now - this.lastAbrSwitchAt < 2000) return;

    const hasVideo = (this.videoPlayer?.getStats().decodedFrames ?? 0) > 0;
    const expectedPartMs = hasVideo ? Math.max(40, this.currentFrameUs / 1000) : Math.max(1, this.currentFrameUs / 1000);
    const excessGapMs = Math.max(0, gapMs - expectedPartMs);
    if (excessGapMs <= 20) return;

    const r = BUFFER_RECIPES[this.bufferProfile];
    const maxCapMs = this.recipeCapMs();
    const desiredMs = Math.min(maxCapMs, Math.ceil(excessGapMs + r.headroomMs));
    // Only refresh peakGapAt for genuinely significant spikes (>= 85% of current peak or pushing targetMs higher),
    // so benign 25-35ms Wi-Fi wiggles never trap calm relaxation when targetMs is already well above them!
    if (excessGapMs >= this.peakGapMs || (desiredMs > this.targetMs && excessGapMs >= 25)) {
      this.peakGapMs = Math.max(this.peakGapMs, excessGapMs);
      this.peakGapAt = now;
      this.lastPeakDecayAt = now;
    }
    const targetFromPeak = Math.min(maxCapMs, Math.ceil(this.peakGapMs + r.headroomMs));
    if (targetFromPeak > this.targetMs) {
      this.targetMs = targetFromPeak;
      this.pushRecipeToWorklet();
    }
  }

  /** Aggressively decays peakGapMs and hunts targetMs back down to floorMs during calm stretches. */
  private relaxBufferIfCalm(now: number): void {
    if (this.loopbackTimer || (this.bufferProfile !== 'adaptive' && this.bufferProfile !== 'ultra-low')) return;
    if (this.firstPlayingAt === 0 || now - this.firstPlayingAt < 1500) return;

    // Exponentially decay peakGapMs every 2s when calm so transient Wi-Fi/GC spikes never trap latency.
    if (this.peakGapMs > 0 && now - this.peakGapAt >= 2_000) {
      const refAt = Math.max(this.peakGapAt, this.lastPeakDecayAt);
      const elapsed = now - refAt;
      if (elapsed >= 2_000) {
        const steps = Math.floor(elapsed / 2_000);
        const factor = now - this.peakGapAt >= 6_000 ? 0.55 : 0.78;
        this.peakGapMs *= Math.pow(factor, steps);
        if (this.peakGapMs < 1) this.peakGapMs = 0;
        this.lastPeakDecayAt = refAt + steps * 2_000;
      }
    }

    if (now - this.lastUnderrunAt >= 5_000 && now - this.peakGapAt >= 4_000 && now - this.lastCalmRelaxAt >= 2_000) {
      const floorMs = this.recipeInitMs(this.activeTransport?.kind ?? 'll-hls');
      const r = BUFFER_RECIPES[this.bufferProfile];
      const calmTarget = this.peakGapMs > 1 ? Math.max(floorMs, Math.ceil(this.peakGapMs + r.headroomMs)) : floorMs;
      if (this.targetMs > calmTarget) {
        const over = this.targetMs - calmTarget;
        const stepMs = over > 120 ? 40 : over > 60 ? 25 : 20;
        this.targetMs = Math.max(calmTarget, this.targetMs - stepMs);
        this.lastCalmRelaxAt = now;
        this.pushRecipeToWorklet();
      }
    }
  }

  private handleUnits(units: EncodedAudioUnit[], meta: { bytes: number; behindMs?: number; raptorqRepairs?: number }): void {
    this.bytesWindow += meta.bytes;
    const now = Date.now();
    if (now - this.bytesWindowAt >= 500) {
      this.kbpsIn = Math.round(((this.bytesWindow * 8) / (now - this.bytesWindowAt)) * 10) / 10;
      this.bytesWindow = 0;
      this.bytesWindowAt = now;
    }
    if (meta.raptorqRepairs !== undefined) this.raptorqRepairs = meta.raptorqRepairs;
    this.recordBackCache(units, []);
    if (this.dvrMode === 'cache') return;
    this.decodeAndEnqueueAudioUnits(units);
  }

  private decodeAndEnqueueAudioUnits(units: EncodedAudioUnit[]): void {
    if (!this.decoder) return;
    const threshold = this.getCoalesceThreshold();

    for (const unit of units) {
      const syncFrames = this.decoder.decodeSync(unit);
      if (syncFrames !== null) {
        for (const f of syncFrames) {
          this.enqueueDecodedFrame(f.channels, f.publishedMs, f.ptsSamples);
        }
        continue;
      }
      void this.decoder.decode(unit).then((frames) => {
        for (const f of frames) {
          this.enqueueDecodedFrame(f.channels, f.publishedMs, f.ptsSamples);
        }
        if (this.pushBatchFrames >= threshold || units.length > 1) {
          this.flushDecodedBatch();
        }
      });
    }
    if (this.pushBatchFrames >= threshold || units.length > 1) {
      this.flushDecodedBatch();
    }
  }

  private handleWorkletStats(m: WorkletStatsMessage): void {
    if (m.t !== 'stats') return;
    if (this.suspendedTelemetryTimer) {
      clearInterval(this.suspendedTelemetryTimer);
      this.suspendedTelemetryTimer = undefined;
    }
    const now = Date.now();
    if (m.state === 'playing') {
      if (this.firstPlayingAt === 0) {
        this.firstPlayingAt = now;
        // Trim any excess audio accumulated during initial keyframe lookback burst so audio starts pinned
        // right at targetMs (and stays tightly lip-synced with video instead of lagging 400-900ms behind).
        const startBufMs = (m.buffered * 1000) / this.currentSampleRate;
        if (startBufMs > this.targetMs + 25) {
          const keepFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
          this.worklet?.port.postMessage({ t: 'trim', keep: keepFrames });
        }
      }
      if (this.state !== 'playing') this.setState('playing');
    }
    if (m.playingPts !== undefined) {
      this.lastAudioPtsSamples = m.playingPts;
      this.lastStatsCtxTime = this.ctx ? this.ctx.currentTime : performance.now() / 1000;
      this.lastStatsRate = typeof m.rate === 'number' && Number.isFinite(m.rate) && m.rate > 0 ? m.rate : 1.0;
    }

    // Self-healing fallback: if an underrun occurs after startup/ABR grace, expand cushion cleanly within recipe bounds.
    if (m.underruns > this.lastUnderruns && !this.loopbackTimer) {
      this.lastUnderruns = m.underruns;
      const inAbrGrace = this.lastAbrSwitchAt > 0 && now - this.lastAbrSwitchAt < 2000;
      if (!inAbrGrace && this.firstPlayingAt > 0 && now - this.firstPlayingAt >= 1500) {
        this.lastUnderrunAt = now;
        const r = BUFFER_RECIPES[this.bufferProfile];
        const maxCapMs = this.recipeCapMs();
        const bumpMs = this.bufferProfile === 'stable' ? 45 : 25;
        const nextTarget = Math.min(maxCapMs, Math.max(this.targetMs + bumpMs, Math.ceil(this.peakGapMs + r.headroomMs)));
        if (nextTarget > this.targetMs) {
          this.targetMs = nextTarget;
          this.pushRecipeToWorklet();
        }
      }
    }

    this.relaxBufferIfCalm(now);
    this.listeners.meter?.(m.meter);

    const bufferMs = Math.round((m.buffered * 1000) / this.currentSampleRate);
    const latencyMs =
      m.playingPubMs !== undefined
        ? Math.max(0, Math.round(m.wallMs + this.clockOffsetMs - m.playingPubMs))
        : null;
    const vStats = this.videoPlayer?.getStats();

    this.listeners.telemetry?.({
      state: this.state,
      transport: this.activeTransport?.kind ?? null,
      edgeNode: this.activeEdge?.node ?? '—',
      edgeRegion: this.activeEdge?.region ?? '—',
      edgeSite: this.activeEdge?.site ?? '—',
      codec: this.currentCodec,
      sampleRate: this.currentSampleRate,
      channels: this.currentChannels,
      frameUs: this.currentFrameUs,
      bitrateKbps: this.currentBitrateKbps,
      latencyMs,
      bufferMs,
      targetMs: this.targetMs,
      bufferProfile: this.bufferProfile,
      jitterMs: Math.round(this.jitterMs * 10) / 10,
      underruns: m.underruns,
      raptorqRepairs: this.raptorqRepairs,
      lostUnits: this.lostUnits,
      playedFrames: m.played,
      playingPtsSamples: m.playingPts ?? 0,
      kbpsIn: this.kbpsIn,
      isUnreliableUdp: this.activeTransport?.isUnreliableUdp ?? false,
      dvr: this.getDvrTelemetry(),
      ...(this.abrState ? { abr: this.abrState } : {}),
      ...(vStats && vStats.decodedFrames > 0 ? { video: vStats } : {}),
    });
  }

  private emitSnapshotTelemetry(): void {
    if (this.state === 'idle' || this.state === 'stopped' || this.state === 'failed') return;
    const vStats = this.videoPlayer?.getStats();
    if (vStats && vStats.decodedFrames > 0 && this.state !== 'playing') {
      this.setState('playing');
    }
    this.listeners.telemetry?.({
      state: this.state,
      transport: this.activeTransport?.kind ?? null,
      edgeNode: this.activeEdge?.node ?? '—',
      edgeRegion: this.activeEdge?.region ?? '—',
      edgeSite: this.activeEdge?.site ?? '—',
      codec: this.currentCodec,
      sampleRate: this.currentSampleRate,
      channels: this.currentChannels,
      frameUs: this.currentFrameUs,
      bitrateKbps: this.currentBitrateKbps,
      latencyMs: null,
      bufferMs: 0,
      targetMs: this.targetMs,
      bufferProfile: this.bufferProfile,
      jitterMs: Math.round(this.jitterMs * 10) / 10,
      underruns: this.lastUnderruns,
      raptorqRepairs: this.raptorqRepairs,
      lostUnits: this.lostUnits,
      playedFrames: 0,
      playingPtsSamples: 0,
      kbpsIn: this.kbpsIn,
      isUnreliableUdp: this.activeTransport?.isUnreliableUdp ?? false,
      dvr: this.getDvrTelemetry(),
      ...(this.abrState ? { abr: this.abrState } : {}),
      ...(vStats && vStats.decodedFrames > 0 ? { video: vStats } : {}),
    });
  }

  private setState(next: PlayerState): void {
    if (this.state === next) return;
    this.state = next;
    this.listeners.state?.(next);
  }
}

export function transportOrder(
  pref: TransportPreference,
  opts?: { edgeRttMs?: number; bitrateKbps?: number },
): TransportKind[] {
  if (pref === 'webtransport') return ['webtransport'];
  if (pref === 'webrtc-udp') return ['webrtc-udp'];
  if (pref === 'll-hls') return ['ll-hls'];
  // Avoid single-SCTP WebRTC DataChannel for high-RTT high-bitrate video (rtc-sctp NewReno cwnd cliff).
  if ((opts?.edgeRttMs ?? 0) > 50 && (opts?.bitrateKbps ?? 0) > 4000) {
    return ['webtransport', 'll-hls'];
  }
  // Lowest-latency ladder: QUIC UDP -> WebRTC Unreliable DataChannel UDP -> Custom LL-HLS
  return ['webtransport', 'webrtc-udp', 'll-hls'];
}
