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
import { encodeInterleavedS24Le, WaveyAudioDecoder, type OpusWasmModule } from './codecs/opus-player';
import { buildWorkletSource, WORKLET_PROCESSOR_NAME, type WorkletStatsMessage } from './audio/worklet';
import type { AbrConfig } from './abr';
import { CustomLlHlsLane } from './transports/ll-hls';
import type { EncodedAudioUnit, MediaTransport, TransportFailure } from './transports/transport';
import { WebRtcUdpLane } from './transports/webrtc-udp';
import { WebTransportLane } from './transports/webtransport';
import { WaveyVideoPlayer, type EncodedVideoUnit } from './video/video-player';
import type {
  AudioMeterFrame,
  CodecKind,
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
  edgeSwitch?: (info: { from?: string; to: string; transport: TransportKind; reason: string }) => void;
  abrSwitch?: (info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }) => void;
}

const DEFAULT_BUFFER_MS: Record<TransportKind, number> = {
  webtransport: 16,
  'webrtc-udp': 22,
  'll-hls': 65,
  loopback: 36,
};

export class WaveyPlayerEngine {
  private listeners: EngineListeners = {};
  private ctx: AudioContext | undefined;
  private worklet: AudioWorkletNode | undefined;
  private decoder: WaveyAudioDecoder | undefined;
  private videoPlayer: WaveyVideoPlayer | undefined;
  private videoCanvas: HTMLCanvasElement | null = null;
  private lastAudioPtsSamples: number | null = null;
  private activeTransport: MediaTransport | undefined;
  private loopbackTimer: ReturnType<typeof setInterval> | undefined;
  private session: ListenSession | undefined;
  private activeEdge: EdgeCandidate | undefined;
  private clockOffsetMs = 0;
  private state: PlayerState = 'idle';
  private volume = 1;
  private jitterMs = 0;
  private lastGapMs = 0;
  private lostUnits = 0;
  private raptorqRepairs = 0;
  private bytesWindow = 0;
  private bytesWindowAt = Date.now();
  private kbpsIn = 0;
  private targetMs = 16;
  private currentCodec: CodecKind = 'pcm';
  private currentSampleRate = 48_000;
  private currentChannels: 1 | 2 = 2;
  private currentFrameUs = 10_000;
  private currentBitrateKbps = 0;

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

  /** Attaches the <canvas> element where decoded WebCodecs video frames are painted. */
  setVideoCanvas(canvas: HTMLCanvasElement | null): void {
    this.videoCanvas = canvas;
    this.videoPlayer?.setCanvas(canvas);
  }

  resync(): void {
    this.activeTransport?.resync?.();
    this.videoPlayer?.requestKeyframeSync();
    const keepFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
    this.worklet?.port.postMessage({ t: 'trim', keep: keepFrames });
  }

  /** Direct connection to a custom LL-HLS playlist URL (video + audio fMP4 or SoundKit), bypassing /v1/listen. */
  async connectDirectLlHls(
    playlistUrl: string,
    opts: {
      codec?: CodecKind;
      sampleRate?: number;
      channels?: 1 | 2;
      frameUs?: number;
      mode?: 'auto' | 'parts' | 'tail';
      tailParts?: number;
      abr?: AbrConfig;
      opusWasm?: OpusWasmModule;
      fetchImpl?: typeof fetch;
      canvas?: HTMLCanvasElement | null;
      edgeNode?: string;
      edgeRegion?: string;
      edgeSite?: string;
    } = {},
  ): Promise<void> {
    this.stop();
    if (opts.canvas !== undefined) this.videoCanvas = opts.canvas;
    this.setState('connecting');
    this.currentCodec = opts.codec ?? 'pcm';
    this.currentSampleRate = opts.sampleRate ?? 48_000;
    this.currentChannels = opts.channels ?? 2;
    this.currentFrameUs = opts.frameUs ?? 20_000;
    this.targetMs = DEFAULT_BUFFER_MS['ll-hls'];
    this.activeEdge = {
      node: opts.edgeNode ?? new URL(playlistUrl).host,
      region: opts.edgeRegion ?? 'direct',
      site: opts.edgeSite ?? 'LL-HLS Direct',
      distance_km: 0,
      load: 0,
      lanes: { hls: { url: playlistUrl } },
    };

    await this.setupAudioPipeline(opts.opusWasm);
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
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      sink: this.makeDirectSink(),
    });
    this.activeTransport = lane;
    await lane.start();
    this.setState('playing');
  }

  /** Direct connection to a WHEP Unreliable WebRTC UDP DataChannel endpoint carrying AEP1 + VEP1 + WSK2 datagrams. */
  async connectDirectWebRtcUdp(
    whepUrl: string,
    opts: {
      edgeTicket?: string;
      aep1SessionId?: string;
      codec?: CodecKind;
      sampleRate?: number;
      channels?: 1 | 2;
      frameUs?: number;
      opusWasm?: OpusWasmModule;
      fetchImpl?: typeof fetch;
      RTCPeerConnectionCtor?: typeof RTCPeerConnection;
      canvas?: HTMLCanvasElement | null;
      edgeNode?: string;
      edgeRegion?: string;
      edgeSite?: string;
    } = {},
  ): Promise<void> {
    this.stop();
    if (opts.canvas !== undefined) this.videoCanvas = opts.canvas;
    this.setState('connecting');
    this.currentCodec = opts.codec ?? 'pcm';
    this.currentSampleRate = opts.sampleRate ?? 48_000;
    this.currentChannels = opts.channels ?? 2;
    this.currentFrameUs = opts.frameUs ?? (this.currentCodec === 'opus-custom' ? 1_000 : 10_000);
    this.targetMs = DEFAULT_BUFFER_MS['webrtc-udp'];
    this.activeEdge = {
      node: opts.edgeNode ?? new URL(whepUrl).host,
      region: opts.edgeRegion ?? 'direct',
      site: opts.edgeSite ?? 'WebRTC UDP Direct',
      distance_km: 0,
      load: 0,
      lanes: { rtc: { url: whepUrl } },
    };

    await this.setupAudioPipeline(opts.opusWasm);
    this.ensureVideoPlayer();
    const lane = new WebRtcUdpLane({
      url: whepUrl,
      ...(opts.edgeTicket ? { edgeTicket: opts.edgeTicket } : {}),
      ...(opts.aep1SessionId ? { aep1SessionId: opts.aep1SessionId } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.RTCPeerConnectionCtor ? { RTCPeerConnectionCtor: opts.RTCPeerConnectionCtor } : {}),
      sink: this.makeDirectSink(),
    });
    this.activeTransport = lane;
    await lane.start();
    this.setState('playing');
  }

  /** Connects to a live Wavey Cloud stream via POST /v1/listen and starts the lowest-latency transport available. */
  async connect(cfg: ConnectConfig): Promise<ListenSession> {
    this.stop();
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

    await this.setupAudioPipeline(cfg.opusWasm);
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
    this.targetMs = DEFAULT_BUFFER_MS.loopback;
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
    if (this.loopbackTimer) {
      clearInterval(this.loopbackTimer);
      this.loopbackTimer = undefined;
    }
    this.activeTransport?.stop();
    this.activeTransport = undefined;
    this.videoPlayer?.stop();
    this.videoPlayer = undefined;
    this.lastAudioPtsSamples = null;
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
    if (this.state !== 'idle') this.setState('stopped');
  }

  private async setupAudioPipeline(opusWasm?: OpusWasmModule): Promise<void> {
    const frameSamples = Math.max(48, Math.round((this.currentFrameUs * this.currentSampleRate) / 1_000_000));
    this.decoder = new WaveyAudioDecoder({
      codec: this.currentCodec,
      sampleRate: this.currentSampleRate,
      channels: this.currentChannels,
      frameSamples,
      ...(opusWasm ? { opusWasm } : {}),
      onDecoded: (f) => {
        this.worklet?.port.postMessage({
          t: 'push',
          ch: f.channels,
          ...(f.publishedMs !== undefined ? { pub: f.publishedMs } : {}),
          ...(f.ptsSamples !== undefined ? { pts: f.ptsSamples } : {}),
        });
      },
    });
    await this.decoder.init();

    const AudioCtx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx({ sampleRate: this.currentSampleRate, latencyHint: 'interactive' });
    this.ctx = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => undefined);
    }

    const blob = new Blob([buildWorkletSource()], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }

    const targetFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
    const node = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [this.currentChannels],
      processorOptions: {
        channels: this.currentChannels,
        capacityFrames: this.currentSampleRate * 2,
        targetFrames,
        slackFrames: Math.max(targetFrames, Math.round((30 * this.currentSampleRate) / 1000)),
        volume: this.volume,
      },
    });
    node.connect(ctx.destination);
    node.port.onmessage = (ev: MessageEvent<WorkletStatsMessage>) => this.handleWorkletStats(ev.data);
    this.worklet = node;
  }

  private async connectBestEdge(edges: EdgeCandidate[], cfg: ConnectConfig): Promise<void> {
    const order = transportOrder(cfg.transport ?? 'auto');
    let lastErr: Error | undefined;

    for (const edge of edges) {
      for (const kind of order) {
        const lane = this.buildTransport(kind, edge, cfg);
        if (!lane) continue;
        try {
          this.targetMs = cfg.targetMs ?? DEFAULT_BUFFER_MS[kind];
          const targetFrames = Math.round((this.targetMs * this.currentSampleRate) / 1000);
          this.worklet?.port.postMessage({ t: 'target', target: targetFrames, slack: targetFrames * 2 });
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

  private ensureVideoPlayer(): WaveyVideoPlayer {
    if (!this.videoPlayer) {
      this.videoPlayer = new WaveyVideoPlayer({
        canvas: this.videoCanvas,
        getAudioClockUs: () =>
          this.lastAudioPtsSamples !== null ? Math.round((this.lastAudioPtsSamples * 1_000_000) / this.currentSampleRate) : null,
        onError: (err) => this.listeners.error?.(err),
      });
    }
    return this.videoPlayer;
  }

  private makeDirectSink() {
    return {
      onUnits: (units: EncodedAudioUnit[], meta: { bytes: number; behindMs?: number; raptorqRepairs?: number }) =>
        this.handleUnits(units, meta),
      onVideoUnits: (units: EncodedVideoUnit[], meta: { bytes: number; needsKeyframe?: boolean }) =>
        this.handleVideoUnits(units, meta),
      onLoss: (lost: number) => {
        this.lostUnits += lost;
      },
      onArrivalGap: (gapMs: number) => {
        const diff = Math.abs(gapMs - this.lastGapMs);
        this.lastGapMs = gapMs;
        this.jitterMs = this.jitterMs * 0.85 + diff * 0.15;
      },
      onAbrSwitch: (info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }) => {
        this.currentBitrateKbps = Math.round(info.toBandwidth / 1000);
        this.listeners.abrSwitch?.(info);
      },
      onFailure: (f: TransportFailure) => {
        this.listeners.error?.(new Error(`${f.kind}: ${f.message}`));
        if (!f.recoverable) this.setState('failed');
      },
    };
  }

  private handleVideoUnits(units: EncodedVideoUnit[], meta: { bytes: number; needsKeyframe?: boolean }): void {
    this.bytesWindow += meta.bytes;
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
          const concealed = this.decoder.conceal(Math.round((this.currentFrameUs * this.currentSampleRate) / 1_000_000));
          this.worklet?.port.postMessage({ t: 'push', ch: concealed.channels });
        }
      },
      onArrivalGap: (gapMs: number) => {
        const diff = Math.abs(gapMs - this.lastGapMs);
        this.lastGapMs = gapMs;
        this.jitterMs = this.jitterMs * 0.85 + diff * 0.15;
      },
      onAbrSwitch: (info: { fromBandwidth: number; toBandwidth: number; estimatedBps: number; reason: string }) => {
        this.currentBitrateKbps = Math.round(info.toBandwidth / 1000);
        this.listeners.abrSwitch?.(info);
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
        ...(cfg.fetchImpl ? { fetchImpl: cfg.fetchImpl } : {}),
        sink,
      });
    }
    return null;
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
    if (!this.decoder) return;

    for (const unit of units) {
      void this.decoder.decode(unit).then((frames) => {
        for (const f of frames) {
          this.worklet?.port.postMessage({
            t: 'push',
            ch: f.channels,
            ...(f.publishedMs !== undefined ? { pub: f.publishedMs } : {}),
            ...(f.ptsSamples !== undefined ? { pts: f.ptsSamples } : {}),
          });
        }
      });
    }
  }

  private handleWorkletStats(m: WorkletStatsMessage): void {
    if (m.t !== 'stats') return;
    if (m.state === 'playing' && this.state !== 'playing') this.setState('playing');
    if (m.playingPts !== undefined) this.lastAudioPtsSamples = m.playingPts;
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
      jitterMs: Math.round(this.jitterMs * 10) / 10,
      underruns: m.underruns,
      raptorqRepairs: this.raptorqRepairs,
      lostUnits: this.lostUnits,
      playedFrames: m.played,
      playingPtsSamples: m.playingPts ?? 0,
      kbpsIn: this.kbpsIn,
      isUnreliableUdp: this.activeTransport?.isUnreliableUdp ?? false,
      ...(vStats && vStats.decodedFrames > 0 ? { video: vStats } : {}),
    });
  }

  private setState(next: PlayerState): void {
    if (this.state === next) return;
    this.state = next;
    this.listeners.state?.(next);
  }
}

export function transportOrder(pref: TransportPreference): TransportKind[] {
  if (pref === 'webtransport') return ['webtransport'];
  if (pref === 'webrtc-udp') return ['webrtc-udp'];
  if (pref === 'll-hls') return ['ll-hls'];
  // Lowest-latency ladder: QUIC UDP -> WebRTC Unreliable DataChannel UDP -> Custom LL-HLS
  return ['webtransport', 'webrtc-udp', 'll-hls'];
}
