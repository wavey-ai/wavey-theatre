import { useEffect, useMemo, useRef, useState } from 'react';
import waveyMarkUrl from './assets/wavey-mark.png';
import {
  applyPaperOverlayCanvas,
  BitneedleGpuGrader,
  CinemaGrainEngine,
  FILM_PRESETS,
  GRAIN_STOCK_IDS,
  GRAIN_STOCK_PRESETS,
  isGpuLook,
  LENS_PRESET_IDS,
  LENS_PRESETS,
  normalizeFilterSpec,
  PRINT_PRESET_IDS,
  PRINT_PRESETS,
  STUDIO_PRESET_IDS,
  type FilterSpec,
} from './theatre-filters';
import type Hls from 'hls.js';
import {
  WaveyPlayerEngine,
  type AudioMeterFrame,
  type BufferProfile,
  type CodecKind,
  type FlacWasmModule,
  type OpusWasmModule,
  type PlayerState,
  type RaptorQWasmModule,
  type SignalPathTelemetry,
  type TransportPreference,
} from '@wavey/player-engine';

interface MeshEdgeInfo {
  id: string;
  region: string;
  site?: string;
  host?: string;
  origin?: string;
  healthy: boolean;
  rttMs?: number | null;
  distanceKm?: number | null;
}

interface ProgrammeBootstrap {
  requestedId: string;
  id: string;
  name: string;
  title?: string;
  category?: string;
  visibility?: string;
  meshStreamId: string;
  codec: string;
  frameUs: number;
  bitrate: number;
  channels: number;
  status: string;
  foundInDb: boolean;
  distributionRegions?: string[];
}

interface ProbedEdgeBootstrap {
  region: string;
  site: string;
  host: string;
  origin: string;
  healthy: boolean;
  rtt_ms: number | null;
  distance_km: number | null;
}

interface WaveyPlayBootstrap {
  pop: string;
  programme: ProgrammeBootstrap | null;
  nearest: ProbedEdgeBootstrap | null;
  edges: ProbedEdgeBootstrap[];
  ticket: string | null;
  token: string | null;
  edgeRouterUrl?: string;
}

type TheatreView = 'stage' | 'signal';
type ReferenceCodec = 'opus-custom' | 'flac';
type HlsDeliveryMode = 'parts' | 'tail-stream' | 'tail' | 'webtransport' | 'webrtc-raptorq';

const TRANSPORTS: { id: TransportPreference; label: string }[] = [
  { id: 'auto', label: 'Auto' },
  { id: 'webrtc-udp', label: 'WebRTC UDP' },
  { id: 'll-hls', label: 'LL-HLS' },
];

const BUFFER_PROFILES: { id: BufferProfile; label: string; shortLabel: string; tip: string }[] = [
  { id: 'ultra-low', label: 'Ultra-Low', shortLabel: 'Ultra', tip: 'Lowest latency (±1.2% catch-up glide for live monitoring)' },
  { id: 'adaptive', label: 'Adaptive', shortLabel: 'Adapt', tip: 'Edge-seeking adaptive buffer: fights for lowest live latency, self-heals on jitter' },
  { id: 'stable', label: 'Stable', shortLabel: 'Stable', tip: 'Zero-warp bit-exact 1.000x clock with generous jitter cushion' },
];

const DEFAULT_GLOBAL_EDGES: MeshEdgeInfo[] = [
  { id: 'gb-lon-1', region: 'gb-lon', site: 'London', host: 'gb-lon-1.edge.wavey.io', origin: 'https://gb-lon-1.edge.wavey.io:19444', healthy: true },
  { id: 'nl-ams-1', region: 'nl-ams', site: 'Amsterdam', host: 'nl-ams-1.edge.wavey.io', origin: 'https://nl-ams-1.edge.wavey.io:19444', healthy: true },
  { id: 'us-east-1', region: 'us-east', site: 'Newark', host: 'us-east-1.edge.wavey.io', origin: 'https://us-east-1.edge.wavey.io:19444', healthy: true },
  { id: 'us-ord-1', region: 'us-ord', site: 'Chicago', host: 'us-ord-1.edge.wavey.io', origin: 'https://us-ord-1.edge.wavey.io:19444', healthy: true },
  { id: 'us-mia-1', region: 'us-mia', site: 'Miami', host: 'us-mia-1.edge.wavey.io', origin: 'https://us-mia-1.edge.wavey.io:19444', healthy: true },
  { id: 'us-lax-1', region: 'us-lax', site: 'Los Angeles', host: 'us-lax-1.edge.wavey.io', origin: 'https://us-lax-1.edge.wavey.io:19444', healthy: true },
  { id: 'br-gru-1', region: 'br-gru', site: 'São Paulo', host: 'br-gru-1.edge.wavey.io', origin: 'https://br-gru-1.edge.wavey.io:19444', healthy: true },
  { id: 'ap-northeast-1', region: 'ap-northeast', site: 'Tokyo', host: 'ap-northeast-1.edge.wavey.io', origin: 'https://ap-northeast-1.edge.wavey.io:19444', healthy: true },
  { id: 'ap-south-1', region: 'ap-south', site: 'Singapore', host: 'ap-south-1.edge.wavey.io', origin: 'https://ap-south-1.edge.wavey.io:19444', healthy: true },
  { id: 'ap-west-1', region: 'ap-west', site: 'Mumbai', host: 'ap-west-1.edge.wavey.io', origin: 'https://ap-west-1.edge.wavey.io:19444', healthy: true },
  { id: 'ap-southeast-1', region: 'ap-southeast', site: 'Sydney', host: 'ap-southeast-1.edge.wavey.io', origin: 'https://ap-southeast-1.edge.wavey.io:19444', healthy: true },
];

let opusWasmPromise: Promise<OpusWasmModule> | null = null;
let flacWasmPromise: Promise<FlacWasmModule> | null = null;
let raptorqWasmPromise: Promise<RaptorQWasmModule> | null = null;

async function loadRaptorQWasm(): Promise<RaptorQWasmModule> {
  if (raptorqWasmPromise) return raptorqWasmPromise;
  raptorqWasmPromise = (async () => {
    const base = window.location.pathname.startsWith('/play') ? '/play/raptorq-wasm' : '/raptorq-wasm';
    const mod = (await import(/* @vite-ignore */ `${base}/raptorq_wasm.js`)) as {
      default: (input?: string | URL) => Promise<unknown>;
      WasmRaptorQObjectDecoder: RaptorQWasmModule['WasmRaptorQObjectDecoder'];
      decodeObject?: RaptorQWasmModule['decodeObject'];
    };
    await mod.default(`${base}/raptorq_wasm_bg.wasm`);
    return {
      WasmRaptorQObjectDecoder: mod.WasmRaptorQObjectDecoder,
      ...(typeof mod.decodeObject === 'function' ? { decodeObject: mod.decodeObject } : {}),
    };
  })();
  try {
    return await raptorqWasmPromise;
  } catch (err) {
    raptorqWasmPromise = null;
    throw err;
  }
}

async function loadSoundKitOpusWasm(): Promise<OpusWasmModule> {
  if (opusWasmPromise) return opusWasmPromise;
  opusWasmPromise = (async () => {
    const base = window.location.pathname.startsWith('/play') ? '/play/soundkit-opus' : '/soundkit-opus';
    const mod = (await import(/* @vite-ignore */ `${base}/soundkit_opus.js`)) as {
      default: (input?: string | URL) => Promise<unknown>;
      Decoder: OpusWasmModule['Decoder'];
    };
    await mod.default(`${base}/soundkit_opus_bg.wasm`);
    return { Decoder: mod.Decoder };
  })();
  try {
    return await opusWasmPromise;
  } catch (err) {
    opusWasmPromise = null;
    throw err;
  }
}

async function loadSoundKitFlacWasm(): Promise<FlacWasmModule> {
  if (flacWasmPromise) return flacWasmPromise;
  flacWasmPromise = (async () => {
    const base = window.location.pathname.startsWith('/play') ? '/play/soundkit-flac' : '/soundkit-flac';
    const mod = (await import(/* @vite-ignore */ `${base}/soundkit_flac.js`)) as {
      default: (input?: string | URL) => Promise<unknown>;
      WasmFlacFrameDecoder: FlacWasmModule['WasmFlacFrameDecoder'];
    };
    await mod.default(`${base}/soundkit_flac_bg.wasm`);
    return { WasmFlacFrameDecoder: mod.WasmFlacFrameDecoder };
  })();
  try {
    return await flacWasmPromise;
  } catch (err) {
    flacWasmPromise = null;
    throw err;
  }
}

function getPlayBootstrap(): WaveyPlayBootstrap | null {
  if (typeof window === 'undefined') return null;
  const raw = (window as unknown as { __WAVEY_PLAY__?: WaveyPlayBootstrap }).__WAVEY_PLAY__;
  return raw && typeof raw === 'object' ? raw : null;
}

function toMeshEdgeInfo(e: ProbedEdgeBootstrap): MeshEdgeInfo {
  const id = e.host ? e.host.split('.')[0] ?? `${e.region}-1` : `${e.region}-1`;
  return {
    id,
    region: e.region,
    site: e.site,
    host: e.host,
    origin: e.origin,
    healthy: e.healthy,
    rttMs: e.rtt_ms,
    distanceKm: e.distance_km,
  };
}

function readInitialProgrammeId(boot: WaveyPlayBootstrap | null): string {
  if (boot?.programme?.requestedId) return boot.programme.requestedId;
  if (typeof window === 'undefined') return '';
  const url = new URL(window.location.href);
  const q = url.searchParams.get('id') ?? url.searchParams.get('stream');
  if (q && q.trim()) return q.trim();
  const match = url.pathname.match(/^\/play\/([^/?#]+)/);
  if (match && match[1]) {
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return match[1];
    }
  }
  return '';
}

function inferInitialRefCodec(programmeId: string, boot: WaveyPlayBootstrap | null): ReferenceCodec {
  if (programmeId === 'flac' || programmeId === '2001' || boot?.programme?.codec === 'flac') return 'flac';
  return 'opus-custom';
}

export function App() {
  const boot = getPlayBootstrap();
  const initialParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const initialVodUrl = (initialParams.get('vod') || '').trim();
  const initialVodTitle = (initialParams.get('title') || '').trim();
  const isVodTimeline = Boolean(initialVodUrl);
  const initialProgrammeId = readInitialProgrammeId(boot);
  const initialEdges = boot?.edges && boot.edges.length > 0 ? boot.edges.map(toMeshEdgeInfo) : DEFAULT_GLOBAL_EDGES;
  const initialRegion = initialParams.get('region');
  const initialPinned = initialRegion ? initialEdges.filter((e) => e.region === initialRegion).map((e) => e.id) : [];

  const engineRef = useRef<WaveyPlayerEngine | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const videoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const audioCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const nativeVideoRef = useRef<HTMLVideoElement | null>(null);
  const hlsInstanceRef = useRef<Hls | null>(null);
  const phaseRef = useRef(0);
  const latencyWindowRef = useRef<{ at: number; ms: number }[]>([]);
  const lastLatencyUiAtRef = useRef(0);
  const lastTelemetryUiAtRef = useRef(0);
  const lastMeterUiAtRef = useRef(0);
  const hasVideoRef = useRef(false);
  const viewRef = useRef<TheatreView>(initialParams.get('view') === 'signal' ? 'signal' : 'stage');

  const [view, setView] = useState<TheatreView>(initialParams.get('view') === 'signal' ? 'signal' : 'stage');
  viewRef.current = view;
  const initialHls = initialParams.get('hls');
  const [hlsMode, setHlsMode] = useState<HlsDeliveryMode>(
    initialHls === 'parts' ||
      initialHls === 'tail' ||
      initialHls === 'tail-stream' ||
      initialHls === 'webtransport' ||
      initialHls === 'webrtc-raptorq'
      ? initialHls
      : 'parts',
  );
  const initialLossPct = Number(initialParams.get('loss') ?? '0') || 0;
  const initialWrqDeadline = Number(initialParams.get('deadline') ?? '80') || 80;
  const [nativeHls, setNativeHls] = useState<boolean>(isVodTimeline || initialParams.get('player') === 'native' || initialHls === 'native');
  const [nativeHlsUrl, setNativeHlsUrl] = useState<string>(initialVodUrl);
  const [nativeEngineKind, setNativeEngineKind] = useState<'safari' | 'hlsjs' | null>(null);
  const [nativeLevels, setNativeLevels] = useState<{ index: number; width?: number; height?: number; bandwidth: number; label: string }[]>([]);
  const [nativeLevelMode, setNativeLevelMode] = useState<'auto' | 'manual'>('manual');
  const [nativeActiveLevel, setNativeActiveLevel] = useState<number>(0);
  const [nativeSelectedLevel, setNativeSelectedLevel] = useState<number | null>(null);
  const [nativeReloadSeq, setNativeReloadSeq] = useState<number>(0);
  const nativeHlsRef = useRef(nativeHls);
  nativeHlsRef.current = nativeHls;
  const [transport, setTransport] = useState<TransportPreference>('auto');
  const initialBuf = initialParams.get('buffer');
  const [bufferProfile, setBufferProfile] = useState<BufferProfile>(
    initialBuf === 'ultra-low' || initialBuf === 'stable' || initialBuf === 'adaptive' ? initialBuf : 'adaptive',
  );
  const [refCodec, setRefCodec] = useState<ReferenceCodec>(inferInitialRefCodec(initialProgrammeId, boot));
  const [state, setState] = useState<PlayerState>('idle');
  const [telemetry, setTelemetry] = useState<SignalPathTelemetry | null>(null);
  const [latency4s, setLatency4s] = useState<{ avg: number; min: number; max: number } | null>(null);
  const [meter, setMeter] = useState<AudioMeterFrame | null>(null);
  const [apiUrl, setApiUrl] = useState('https://api.wavey.io');
  const [edgeRouterUrl] = useState(boot?.edgeRouterUrl ?? 'https://edge.wavey.io');
  const [programmeId, setProgrammeId] = useState(initialProgrammeId);
  const [programmeInfo, setProgrammeInfo] = useState<ProgrammeBootstrap | null>(boot?.programme ?? null);
  const [ticket, setTicket] = useState(boot?.ticket ?? initialParams.get('t') ?? '');
  const [token, setToken] = useState(boot?.token ?? initialParams.get('token') ?? '');
  const [directUrl, setDirectUrl] = useState('');
  const [meshEdges, setMeshEdges] = useState<MeshEdgeInfo[]>(initialEdges);
  const [selectedEdges, setSelectedEdges] = useState<string[]>(initialPinned);
  const [volume, setVolume] = useState(0.9);
  const [muted, setMuted] = useState(false);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const autoStartedRef = useRef(false);
  const [scrubPreviewBehind, setScrubPreviewBehind] = useState<number | null>(null);
  const isCompactMobileInit = typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches;
  const [autoHideChrome, setAutoHideChrome] = useState<boolean>(isCompactMobileInit);
  const [chromeHover, setChromeHover] = useState(false);
  const [mastheadOpen, setMastheadOpen] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [portraitFullscreen, setPortraitFullscreen] = useState(false);
  const [reportState, setReportState] = useState<'idle' | 'sending' | 'sent' | 'error'>('idle');
  const [reportToast, setReportToast] = useState<{ id: string; summary: string; location: string } | null>(null);
  const [reportReporter, setReportReporter] = useState('');
  const [reportNote, setReportNote] = useState('');
  const [reportNoteSaved, setReportNoteSaved] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [fxOpen, setFxOpen] = useState(false);
  const [filterSpec, setFilterSpec] = useState<FilterSpec>(() => {
    try {
      return normalizeFilterSpec(JSON.parse(localStorage.getItem('wavey_theatre_filter') || 'null'));
    } catch {
      return {
        preset: 'off',
        lens: 'none',
        grainStock: 'none',
        print: 'none',
        intensity: 1.0,
        grain: 0,
        paper: 0,
        printAmount: 1.0,
      };
    }
  });
  const [fxTab, setFxTab] = useState<'studio' | 'print' | 'lens' | 'grain'>(() => {
    if (filterSpec.print && filterSpec.print !== 'none') return 'print';
    if (filterSpec.lens && filterSpec.lens !== 'none') return 'lens';
    if (filterSpec.grainStock && filterSpec.grainStock !== 'none') return 'grain';
    return 'studio';
  });
  const [vodPaused, setVodPaused] = useState<boolean>(initialParams.get('autoplay') === '0');
  const [vodTime, setVodTime] = useState<number>(0);
  const [vodDuration, setVodDuration] = useState<number>(0);
  const [vodLoop, setVodLoop] = useState<boolean>(initialParams.get('loop') !== '0');
  const [error, setError] = useState('');
  const scrubDraggingRef = useRef(false);
  const mastheadTimerRef = useRef<number | null>(null);
  const versionsWrapRef = useRef<HTMLDivElement | null>(null);
  const fxDrawerRef = useRef<HTMLDivElement | null>(null);
  const fxCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const grainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const paperCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const gpuGraderRef = useRef<BitneedleGpuGrader | null>(null);
  const grainEngineRef = useRef<CinemaGrainEngine | null>(null);
  const fxThumbMapRef = useRef<Map<string, HTMLCanvasElement>>(new Map());

  useEffect(() => {
    const engine = new WaveyPlayerEngine();
    engine.setBufferProfile(bufferProfile);
    engineRef.current = engine;
    if (videoCanvasRef.current) engine.setVideoCanvas(videoCanvasRef.current);
    (window as unknown as { __waveyEngine?: WaveyPlayerEngine }).__waveyEngine = engine;
    const unsub = engine.on({
      state: (s) => {
        if (nativeHlsRef.current) return;
        setState(s);
        if (s === 'idle' || s === 'stopped' || s === 'failed') {
          latencyWindowRef.current = [];
          setLatency4s(null);
          hasVideoRef.current = false;
          lastTelemetryUiAtRef.current = 0;
          lastMeterUiAtRef.current = 0;
        }
      },
      telemetry: (t) => {
        if (nativeHlsRef.current) return;
        const now = Date.now();
        const nextHasVideo = Boolean(t.video?.decodedFrames);
        const videoFlipped = nextHasVideo !== hasVideoRef.current;
        hasVideoRef.current = nextHasVideo;

        const minInterval = viewRef.current === 'signal' ? 100 : 150;
        if (videoFlipped || lastTelemetryUiAtRef.current === 0 || now - lastTelemetryUiAtRef.current >= minInterval) {
          lastTelemetryUiAtRef.current = now;
          setTelemetry(t);
        }
        if (t.latencyMs !== null && t.latencyMs !== undefined) {
          const win = latencyWindowRef.current;
          win.push({ at: now, ms: t.latencyMs });
          const cutoff = now - 4000;
          while (win.length > 0 && win[0]!.at < cutoff) win.shift();
          if (now - lastLatencyUiAtRef.current >= 500 || win.length === 1) {
            lastLatencyUiAtRef.current = now;
            let sum = 0;
            let min = Infinity;
            let max = -Infinity;
            for (const s of win) {
              sum += s.ms;
              if (s.ms < min) min = s.ms;
              if (s.ms > max) max = s.ms;
            }
            setLatency4s({
              avg: Math.round(sum / win.length),
              min: Math.round(min),
              max: Math.round(max),
            });
          }
        }
      },
      meter: (m) => {
        const now = Date.now();
        if (!hasVideoRef.current && viewRef.current === 'stage') {
          phaseRef.current += 0.045;
          drawMinimalScope(audioCanvasRef.current, m, phaseRef.current);
        }
        const minInterval = viewRef.current === 'signal' ? 100 : 150;
        if (lastMeterUiAtRef.current === 0 || now - lastMeterUiAtRef.current >= minInterval) {
          lastMeterUiAtRef.current = now;
          setMeter(m);
        }
      },
      error: (e) => {
        if (nativeHlsRef.current) return;
        setError(e.message);
      },
      audioBlocked: (blocked) => {
        if (nativeHlsRef.current) return;
        setAudioBlocked(blocked);
      },
    });
    drawIdleScope(audioCanvasRef.current);
    return () => {
      unsub();
      engine.stop();
    };
  }, []);

  // Gently pre-warm the active codec / RaptorQ WASM module while idle so clicking Play has 0 WASM RTTs.
  useEffect(() => {
    const prewarm = () => {
      if (programmeInfo?.category === 'video') {
        if (hlsMode === 'webtransport' || hlsMode === 'webrtc-raptorq') {
          void loadRaptorQWasm().catch(() => undefined);
        }
      } else if (refCodec === 'flac' || programmeInfo?.codec === 'flac') {
        void loadSoundKitFlacWasm().catch(() => undefined);
      } else {
        void loadSoundKitOpusWasm().catch(() => undefined);
      }
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void });
    if (typeof ric.requestIdleCallback === 'function') {
      const id = ric.requestIdleCallback(prewarm, { timeout: 600 });
      return () => ric.cancelIdleCallback?.(id);
    }
    const tid = window.setTimeout(prewarm, 200);
    return () => window.clearTimeout(tid);
  }, [programmeInfo?.category, programmeInfo?.codec, hlsMode, refCodec]);

  // Auto-start playback immediately when navigating directly to a stream (e.g. from Disco or Ops Observer)
  // so the viewer doesn't have to click Play a second time. Pass ?autoplay=0 to opt out.
  useEffect(() => {
    if (isVodTimeline) return; // Saved VOD has its own dedicated persistent <video> lifecycle below
    if (autoStartedRef.current) return;
    if (initialParams.get('autoplay') === '0') return;
    const hasStreamTarget = Boolean(programmeId.trim() || boot?.programme);
    if (!hasStreamTarget) return;
    if (meshEdges.length === 0) return;
    autoStartedRef.current = true;
    void handleConnectLive();
  }, [meshEdges.length, programmeId, isVodTimeline]);

  // Dedicated persistent lifecycle for Saved Timeline VODs (`/play/saved?vod=...`):
  // Loads `video.src` ONCE so pausing NEVER tears down the video or loses playback position/buffer!
  useEffect(() => {
    if (!isVodTimeline || !initialVodUrl) return;
    const video = nativeVideoRef.current;
    if (!video) return;
    let cancelled = false;
    setNativeEngineKind('safari');
    video.crossOrigin = 'anonymous';
    video.loop = vodLoop;
    video.preload = 'auto';
    video.controls = false;
    video.muted = muted;
    video.volume = muted ? 0 : volume;
    video.src = initialVodUrl;
    video.load();
    if (initialParams.get('autoplay') !== '0') {
      void video.play().catch(() => {
        if (cancelled) return;
        video.muted = true;
        setAudioBlocked(true);
        void video.play().catch(() => {
          if (!cancelled) setVodPaused(true);
        });
      });
    } else {
      setVodPaused(true);
    }
    return () => {
      cancelled = true;
      teardownNativeVideo();
    };
  }, [isVodTimeline, initialVodUrl]);

  useEffect(() => {
    if (!isVodTimeline || !nativeVideoRef.current) return;
    nativeVideoRef.current.loop = vodLoop;
  }, [isVodTimeline, vodLoop]);

  // Spacebar toggles pause/resume cleanly on Saved Timeline VODs
  useEffect(() => {
    if (!isVodTimeline) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.code !== 'Space') return;
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
      ev.preventDefault();
      handlePrimaryPlayToggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isVodTimeline, muted, volume]);

  // Unlock Web Audio / Native video on the first genuine user gesture (touchend/click/keydown — iOS Safari
  // ignores pointerdown for AudioContext.resume(), so keep listening until resumeAudio actually succeeds!).
  useEffect(() => {
    if (!audioBlocked) return;
    let active = true;
    const unlock = () => {
      void engineRef.current?.resumeAudio().then((ok) => {
        if (active && ok) setAudioBlocked(false);
      });
      const video = nativeVideoRef.current;
      if (video && nativeHls) {
        video.muted = muted;
        video.volume = muted ? 0 : volume;
        void video.play().then(() => {
          if (active) setAudioBlocked(false);
        }).catch(() => undefined);
      }
    };
    window.addEventListener('touchend', unlock, { capture: true });
    window.addEventListener('click', unlock, { capture: true });
    window.addEventListener('keydown', unlock, { capture: true });
    return () => {
      active = false;
      window.removeEventListener('touchend', unlock, true);
      window.removeEventListener('click', unlock, true);
      window.removeEventListener('keydown', unlock, true);
    };
  }, [audioBlocked, nativeHls, muted, volume]);

  // Sync browser fullscreen state (including Esc exit) and auto-hide chrome in fullscreen.
  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (fs) {
        setAutoHideChrome(true);
        setChromeHover(false);
        setMastheadOpen(false);
      } else {
        setAutoHideChrome(isCompactMobileInit);
        setChromeHover(false);
        setMastheadOpen(true);
        if (mastheadTimerRef.current !== null) {
          window.clearTimeout(mastheadTimerRef.current);
          mastheadTimerRef.current = null;
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange as EventListener);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange as EventListener);
    };
  }, [isCompactMobileInit]);

  // Auto-hide bars after inactivity when autoHideChrome (fullscreen or mobile) is active.
  useEffect(() => {
    const playingNow = state === 'playing' || state === 'buffering' || state === 'connecting';
    const fsNow = isFullscreen || portraitFullscreen;
    if (view !== 'stage' || (!playingNow && !fsNow) || !autoHideChrome || !mastheadOpen) return;
    if (mastheadTimerRef.current !== null) window.clearTimeout(mastheadTimerRef.current);
    mastheadTimerRef.current = window.setTimeout(() => {
      setMastheadOpen(false);
      mastheadTimerRef.current = null;
    }, fsNow ? 2200 : 4500);
  }, [view, state, autoHideChrome, mastheadOpen, isFullscreen, portraitFullscreen]);

  useEffect(() => {
    if (view === 'stage' && !meter) {
      drawIdleScope(audioCanvasRef.current);
    }
  }, [view, meter]);

  useEffect(() => {
    if (boot?.edges && boot.edges.length > 0) return;
    if (typeof window !== 'undefined' && (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost')) {
      return;
    }
    const qs = programmeId.trim() ? `?id=${encodeURIComponent(programmeId.trim())}` : '';
    fetch(`${edgeRouterUrl}/nearest${qs}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { programme?: ProgrammeBootstrap; edges?: ProbedEdgeBootstrap[] } | null) => {
        if (!d) return;
        if (d.programme) setProgrammeInfo(d.programme);
        if (Array.isArray(d.edges) && d.edges.length > 0) {
          setMeshEdges(d.edges.map(toMeshEdgeInfo));
        }
      })
      .catch(() => undefined);
  }, [boot, edgeRouterUrl, programmeId]);

  useEffect(() => {
    try {
      localStorage.setItem('wavey_theatre_filter', JSON.stringify(filterSpec));
    } catch {}
  }, [filterSpec]);

  useEffect(() => {
    if (!fxOpen) return;
    const onDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.fx-toggle-btn')) return;
      if (fxDrawerRef.current && !fxDrawerRef.current.contains(target)) {
        setFxOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setFxOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [fxOpen]);

  useEffect(() => {
    return () => {
      gpuGraderRef.current?.destroy();
      gpuGraderRef.current = null;
      grainEngineRef.current?.destroy();
      grainEngineRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!versionsOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (versionsWrapRef.current && !versionsWrapRef.current.contains(ev.target as Node)) {
        setVersionsOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setVersionsOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [versionsOpen]);

  useEffect(() => {
    return () => {
      if (mastheadTimerRef.current !== null) window.clearTimeout(mastheadTimerRef.current);
    };
  }, []);

  function revealMasthead(hold = false) {
    if (mastheadTimerRef.current !== null) {
      window.clearTimeout(mastheadTimerRef.current);
      mastheadTimerRef.current = null;
    }
    setMastheadOpen(true);
    if (!hold) {
      mastheadTimerRef.current = window.setTimeout(() => {
        setMastheadOpen(false);
        mastheadTimerRef.current = null;
      }, 2400);
    }
  }

  function scheduleHideMasthead() {
    if (mastheadTimerRef.current !== null) window.clearTimeout(mastheadTimerRef.current);
    mastheadTimerRef.current = window.setTimeout(() => {
      setMastheadOpen(false);
      mastheadTimerRef.current = null;
    }, 900);
  }

  const nearestEdge = meshEdges.find((e) => e.healthy) ?? meshEdges[0];
  const activeEdgeDisplay =
    (selectedEdges.length > 0 ? meshEdges.find((e) => e.id === selectedEdges[0]) : undefined) ?? nearestEdge;
  const isActive = isVodTimeline ? !vodPaused : state === 'playing' || state === 'buffering' || state === 'connecting';
  const hasVideo = Boolean(telemetry?.video?.decodedFrames);
  const isCustomProgramme =
    Boolean(programmeId.trim()) &&
    !['opus', 'flac', '2001', '3001'].includes(programmeId.trim().toLowerCase());
  const isVideoProgramme = isVodTimeline || (isCustomProgramme && programmeInfo?.category === 'video');
  const displayCodecLabel = isVodTimeline
    ? '4K H.264 · AAC · Buffered Loop'
    : telemetry
    ? telemetry.video
      ? `H.264 ${telemetry.video.width}×${telemetry.video.height} · ${formatCodecTag(telemetry.codec)}`
      : formatCodecTag(telemetry.codec)
    : isVideoProgramme
      ? 'H.264 · AAC'
      : isCustomProgramme && programmeInfo?.codec
        ? formatCodecTag(programmeInfo.codec)
        : formatCodecTag(refCodec);
  const displayTitle = isVodTimeline
    ? initialVodTitle || 'Saved Timeline'
    : isCustomProgramme
    ? programmeInfo && programmeInfo.requestedId === programmeId.trim() && programmeInfo.foundInDb
      ? programmeInfo.name
      : programmeId.trim()
    : '';
  const activeTransportTag = formatTransportTag(telemetry?.transport ?? transport);

  function resolveTargetEdge(overrideEdges?: string[]): MeshEdgeInfo | undefined {
    const activeEdges = overrideEdges ?? selectedEdges;
    return (activeEdges.length > 0 ? meshEdges.find((e) => e.id === activeEdges[0]) : undefined) ?? nearestEdge;
  }

  function buildVideoMasterUrl(targetStream: string, edgeOrigin: string, tQuery: string): string {
    // Route 4K Quadra programmes (3002 / 3004) through edge-router's 6-rung multivariant master.m3u8
    // pinned to the exact chosen edge origin so media still streams 100% directly from the nearest edge.
    if (targetStream === '3002' || targetStream === '3004') {
      return `${edgeRouterUrl}/live/${encodeURIComponent(targetStream)}/master.m3u8?edge=${encodeURIComponent(edgeOrigin)}`;
    }
    return `${edgeOrigin}/live/${encodeURIComponent(targetStream)}/master.m3u8${tQuery}`;
  }

  function buildNativeHlsUrl(overrideEdges?: string[]): string {
    if (isVodTimeline) return initialVodUrl;
    const targetEdge = resolveTargetEdge(overrideEdges);
    const edgeOrigin = targetEdge?.origin ?? edgeRouterUrl;
    const cleanId = programmeId.trim();
    const targetStream = isCustomProgramme
      ? programmeInfo && programmeInfo.requestedId === cleanId
        ? programmeInfo.meshStreamId
        : cleanId
      : '3002';
    const tQuery = ticket.trim() ? `?t=${encodeURIComponent(ticket.trim())}` : '';
    return buildVideoMasterUrl(targetStream, edgeOrigin, tQuery);
  }

  function teardownNativeVideo() {
    if (hlsInstanceRef.current) {
      try {
        hlsInstanceRef.current.destroy();
      } catch {
        // ignore
      }
      hlsInstanceRef.current = null;
    }
    const video = nativeVideoRef.current;
    if (video) {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
    }
    setNativeEngineKind(null);
    setNativeLevels([]);
  }

  function switchToNativeHls(overrideEdges?: string[]) {
    setError('');
    const url = buildNativeHlsUrl(overrideEdges);
    nativeHlsRef.current = true;
    setNativeHlsUrl(url);
    setNativeHls(true);
    setAudioBlocked(false);
    void engineRef.current?.stop();
    setState('playing');
    setNativeReloadSeq((n) => n + 1);
  }

  function switchToWebCodecs(overrideHlsMode?: HlsDeliveryMode, autoStart = false) {
    setError('');
    if (overrideHlsMode) setHlsMode(overrideHlsMode);
    nativeHlsRef.current = false;
    setNativeHls(false);
    teardownNativeVideo();
    if (isActive || autoStart) {
      void handleConnectLive(undefined, undefined, undefined, overrideHlsMode, false);
    }
  }

  useEffect(() => {
    if (isVodTimeline) return;
    const video = nativeVideoRef.current;
    if (!nativeHls || !isVideoProgramme || !nativeHlsUrl || !isActive || !video) {
      teardownNativeVideo();
      return;
    }

    let cancelled = false;
    let recoveryTimer: number | null = null;
    let mediaRecoverCount = 0;
    let safariRetryCount = 0;
    teardownNativeVideo();
    video.muted = muted;
    video.volume = muted ? 0 : volume;

    const tryPlay = () => {
      if (cancelled) return;
      void video.play().catch(() => {
        if (cancelled) return;
        video.muted = true;
        setAudioBlocked(true);
        void video.play().catch(() => undefined);
      });
    };

    const startHlsJs = () => {
      // Dynamically code-split hls.js (~624 KB) so it is NEVER downloaded unless Native MSE fallback is opened.
      void import('hls.js')
        .then(({ default: Hls }) => {
          if (cancelled) return;
          if (!Hls.isSupported()) {
            setError('This browser does not support Native HLS or MSE (hls.js).');
            return;
          }
          setNativeEngineKind('hlsjs');
          const pitchVid = video as HTMLVideoElement & {
            preservesPitch?: boolean;
            webkitPreservesPitch?: boolean;
          };
          pitchVid.preservesPitch = true;
          pitchVid.webkitPreservesPitch = true;
          const hls = new Hls({
            lowLatencyMode: true,
            liveSyncDuration: bufferProfile === 'ultra-low' ? 0.35 : bufferProfile === 'stable' ? 1.4 : 0.6,
            liveMaxLatencyDuration: bufferProfile === 'ultra-low' ? 1.2 : bufferProfile === 'stable' ? 3.5 : 2.2,
            maxLiveSyncPlaybackRate: bufferProfile === 'ultra-low' ? 1.04 : 1.0,
            liveDurationInfinity: true,
            backBufferLength: 20,
            manifestLoadingMaxRetry: 6,
            levelLoadingMaxRetry: 6,
            fragLoadingMaxRetry: 6,
            enableWorker: true,
          });
          hlsInstanceRef.current = hls;
          hls.loadSource(nativeHlsUrl);
          hls.attachMedia(video);
          hls.on(Hls.Events.MANIFEST_PARSED, (_ev, data) => {
            if (cancelled) return;
            setError('');
            if (data.levels && data.levels.length > 0) {
              const parsed = data.levels.map((lvl, idx) => {
                const h = lvl.height ?? 0;
                const label = h >= 2160 ? '4K' : h > 0 ? `${h}p` : `${Math.round((lvl.bitrate ?? 0) / 1000)}k`;
                return {
                  index: idx,
                  ...(lvl.width ? { width: lvl.width } : {}),
                  ...(lvl.height ? { height: lvl.height } : {}),
                  bandwidth: lvl.bitrate ?? 0,
                  label,
                };
              });
              setNativeLevels(parsed);
              // Default to locked highest resolution (4K)
              let bestIdx = 0;
              let bestH = -1;
              let bestBr = -1;
              for (let i = 0; i < data.levels.length; i++) {
                const lvl = data.levels[i]!;
                const h = lvl.height ?? 0;
                const br = lvl.bitrate ?? 0;
                if (h > bestH || (h === bestH && br > bestBr)) {
                  bestH = h;
                  bestBr = br;
                  bestIdx = i;
                }
              }
              if (isCompactMobileInit) {
                // On mobile/cellular, let ABR adapt cleanly across all 6 Quadra rungs instead of locking 4K!
                hls.currentLevel = -1;
                setNativeLevelMode('auto');
                setNativeSelectedLevel(null);
                setNativeActiveLevel(bestIdx);
              } else {
                // Desktop: lock highest resolution (4K) by default
                hls.loadLevel = bestIdx;
                hls.currentLevel = bestIdx;
                hls.nextLevel = bestIdx;
                setNativeLevelMode('manual');
                setNativeSelectedLevel(bestIdx);
                setNativeActiveLevel(bestIdx);
              }
            }
            tryPlay();
          });
          hls.on(Hls.Events.LEVEL_SWITCHED, (_ev, data) => {
            if (cancelled) return;
            setNativeActiveLevel(data.level);
          });
          hls.on(Hls.Events.ERROR, (_ev, data) => {
            if (cancelled || !data.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              hls.startLoad();
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoverCount < 3) {
              mediaRecoverCount += 1;
              hls.recoverMediaError();
              tryPlay();
              return;
            }
            // Full clean reload on persistent fatal error so the feed self-recovers
            setError('Recovering Native HLS stream...');
            recoveryTimer = window.setTimeout(() => {
              if (!cancelled) setNativeReloadSeq((n) => n + 1);
            }, 1200);
          });
        })
        .catch((err: unknown) => {
          if (!cancelled) {
            setError(`Failed to load hls.js: ${err instanceof Error ? err.message : String(err)}`);
          }
        });
    };

    const onSafariError = () => {
      if (cancelled) return;
      safariRetryCount += 1;
      if (safariRetryCount <= 3) {
        recoveryTimer = window.setTimeout(() => {
          if (cancelled) return;
          video.src = nativeHlsUrl;
          video.load();
          tryPlay();
        }, 1000 * safariRetryCount);
      } else {
        video.removeEventListener('error', onSafariError);
        video.removeEventListener('stalled', onSafariStalled);
        startHlsJs();
      }
    };

    const onSafariStalled = () => {
      if (cancelled) return;
      if (video.seekable && video.seekable.length > 0) {
        const end = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(end) && end - video.currentTime > 3) {
          video.currentTime = Math.max(0, end - 0.8);
        }
      }
      tryPlay();
    };

    // Saved Timeline VOD mode: YouTube-style HTTP Range buffered looping <video> with zero real-time LL-HLS constraints.
    if (isVodTimeline || /\.mp4($|\?)/i.test(nativeHlsUrl)) {
      setNativeEngineKind('safari');
      video.crossOrigin = 'anonymous';
      video.loop = initialParams.get('loop') !== '0';
      video.preload = 'auto';
      video.controls = true;
      video.src = nativeHlsUrl;
      video.load();
      tryPlay();
      return () => {
        cancelled = true;
        video.loop = false;
        video.controls = false;
        teardownNativeVideo();
      };
    }

    if (video.canPlayType('application/vnd.apple.mpegurl') !== '') {
      setNativeEngineKind('safari');
      // Load full 6-rung multivariant master.m3u8 so Safari AVFoundation gets native Quadra ABR & resilience
      video.addEventListener('error', onSafariError);
      video.addEventListener('stalled', onSafariStalled);
      video.src = nativeHlsUrl;
      video.load();
      tryPlay();
    } else {
      startHlsJs();
    }

    return () => {
      cancelled = true;
      if (recoveryTimer !== null) window.clearTimeout(recoveryTimer);
      video.removeEventListener('error', onSafariError);
      video.removeEventListener('stalled', onSafariStalled);
      teardownNativeVideo();
    };
  }, [nativeHls, isVideoProgramme, nativeHlsUrl, isActive, nativeReloadSeq]);

  useEffect(() => {
    const video = nativeVideoRef.current;
    if (!video) return;
    video.muted = muted;
    video.volume = muted ? 0 : volume;
  }, [muted, volume]);

  async function handleConnectLive(
    overrideTransport?: TransportPreference,
    overrideEdges?: string[],
    overrideRefCodec?: ReferenceCodec,
    overrideHlsMode?: HlsDeliveryMode,
    overrideNativeHls?: boolean,
  ) {
    setError('');
    latencyWindowRef.current = [];
    setLatency4s(null);
    if (!engineRef.current) return;
    if (videoCanvasRef.current) engineRef.current.setVideoCanvas(videoCanvasRef.current);
    const activeHlsMode = overrideHlsMode ?? hlsMode;
    const useNativeHls = overrideNativeHls ?? nativeHls;

    const activeTransport = overrideTransport ?? transport;
    const activeEdges = overrideEdges ?? selectedEdges;
    const chosenRefCodec = overrideRefCodec ?? refCodec;
    const targetEdge =
      (activeEdges.length > 0 ? meshEdges.find((e) => e.id === activeEdges[0]) : undefined) ?? nearestEdge;

    // 1. Direct URL override
    if (directUrl.trim()) {
      try {
        const [opusWasm, flacWasm] = await Promise.all([
          loadSoundKitOpusWasm().catch(() => undefined),
          loadSoundKitFlacWasm().catch(() => undefined),
        ]);
        if (activeTransport === 'll-hls') {
          await engineRef.current.connectDirectLlHls(directUrl.trim(), {
            codec: chosenRefCodec,
            sampleRate: 48_000,
            channels: 2,
            frameUs: 1_000,
            abr: { defaultManual: 'highest' },
            ...(opusWasm ? { opusWasm } : {}),
            ...(flacWasm ? { flacWasm } : {}),
            canvas: videoCanvasRef.current,
          });
        } else {
          await engineRef.current.connectDirectWebRtcUdp(directUrl.trim(), {
            ...(ticket.trim() ? { edgeTicket: ticket.trim() } : {}),
            codec: chosenRefCodec,
            sampleRate: 48_000,
            channels: 2,
            frameUs: 1_000,
            ...(opusWasm ? { opusWasm } : {}),
            ...(flacWasm ? { flacWasm } : {}),
            canvas: videoCanvasRef.current,
          });
        }
        return;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    // 2. Listener JWT via POST /v1/listen
    if (token.trim()) {
      try {
        const [opusWasm, flacWasm] = await Promise.all([
          loadSoundKitOpusWasm().catch(() => undefined),
          loadSoundKitFlacWasm().catch(() => undefined),
        ]);
        await engineRef.current.connect({
          apiUrl: apiUrl.trim() || 'https://api.wavey.io',
          token: token.trim(),
          ...(programmeId.trim() ? { stream: programmeId.trim() } : {}),
          transport: activeTransport,
          ...(opusWasm ? { opusWasm } : {}),
          ...(flacWasm ? { flacWasm } : {}),
          ...(activeEdges.length > 0 ? { edges: activeEdges } : {}),
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // 3. Offline localhost E2E test harness fallback (when no live mesh ticket is present on localhost)
    const isLocalhost =
      typeof window !== 'undefined' &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');
    if (isLocalhost && !ticket.trim() && !programmeId.trim()) {
      await engineRef.current.startLoopback({
        transportLabel: activeTransport === 'auto' ? 'webtransport' : activeTransport,
        edgeNode: targetEdge?.id ?? 'gb-lon-1',
        edgeRegion: targetEdge?.region ?? 'gb-lon',
      });
      return;
    }

    // 4. REAL LIVE 11-REGION NEEDLETAIL MESH STREAM (Opus 1ms 3001 or FLAC 2001 or Programme ULID)!
    const cleanId = programmeId.trim();
    const targetStream = isCustomProgramme
      ? programmeInfo && programmeInfo.requestedId === cleanId
        ? programmeInfo.meshStreamId
        : cleanId
      : chosenRefCodec === 'flac'
        ? '2001'
        : '3001';
    const isVideoStream = isCustomProgramme && programmeInfo?.category === 'video';
    const codec: CodecKind = isVideoStream
      ? 'aac'
      : isCustomProgramme
        ? ((programmeInfo?.codec as CodecKind | undefined) ?? chosenRefCodec)
        : chosenRefCodec;
    const frameUs = isVideoStream ? 21_333 : isCustomProgramme ? (programmeInfo?.frameUs ?? 1_000) : 1_000;
    const edgeOrigin = targetEdge?.origin ?? edgeRouterUrl;
    const tQuery = ticket.trim() ? `?t=${encodeURIComponent(ticket.trim())}` : '';

    try {
      const hlsPlaylistUrl = isVideoStream
        ? buildVideoMasterUrl(targetStream, edgeOrigin, tQuery)
        : `${edgeOrigin}/live/${encodeURIComponent(targetStream)}/stream.m3u8${tQuery}`;
      setNativeHlsUrl(hlsPlaylistUrl);
      if (useNativeHls && isVideoStream) {
        await engineRef.current.stop();
        setState('playing');
        return;
      }
      const needRaptorQ = isVideoStream && (activeHlsMode === 'webtransport' || activeHlsMode === 'webrtc-raptorq');
      const [opusWasm, flacWasm, raptorqWasm] = await Promise.all([
        codec === 'opus-custom' || codec === 'opus' ? loadSoundKitOpusWasm() : Promise.resolve(undefined),
        codec === 'flac' ? loadSoundKitFlacWasm() : Promise.resolve(undefined),
        needRaptorQ ? loadRaptorQWasm().catch(() => undefined) : Promise.resolve(undefined),
      ]);
      const edgeMeta = targetEdge
        ? {
            edgeNode: targetEdge.id,
            edgeRegion: targetEdge.region,
            edgeSite: targetEdge.site ?? targetEdge.region,
            ...(typeof targetEdge.rttMs === 'number' ? { edgeRttMs: targetEdge.rttMs } : {}),
          }
        : {};
      if (activeHlsMode === 'webtransport' && isVideoStream) {
        await engineRef.current.connectDirectWebTransport(
          `${edgeOrigin}/`,
          {
            fallbackRtcUrl: `${edgeOrigin}/rtc/${encodeURIComponent(targetStream)}${tQuery}`,
            fallbackHlsUrl: hlsPlaylistUrl,
            aep1SessionId: targetStream,
            ...(ticket.trim() ? { edgeTicket: ticket.trim() } : {}),
            codec,
            sampleRate: 48_000,
            channels: 2,
            frameUs,
            ...(raptorqWasm ? { raptorqWasm } : {}),
            wrqDeadlineMs: initialWrqDeadline,
            ...(initialLossPct > 0 ? { wrqSyntheticLossPct: initialLossPct } : {}),
            ...edgeMeta,
            canvas: videoCanvasRef.current,
          },
        );
      } else if (activeHlsMode === 'webrtc-raptorq' && isVideoStream) {
        await engineRef.current.connectDirectWebRtcUdp(
          `${edgeOrigin}/rtc/${encodeURIComponent(targetStream)}${tQuery}`,
          {
            fallbackHlsUrl: hlsPlaylistUrl,
            ...(ticket.trim() ? { edgeTicket: ticket.trim() } : {}),
            codec,
            sampleRate: 48_000,
            channels: 2,
            frameUs,
            ...(raptorqWasm ? { raptorqWasm } : {}),
            wrqDeadlineMs: initialWrqDeadline,
            ...(initialLossPct > 0 ? { wrqSyntheticLossPct: initialLossPct } : {}),
            ...edgeMeta,
            canvas: videoCanvasRef.current,
          },
        );
      } else if (activeTransport === 'll-hls' || activeTransport === 'auto') {
        const videoInitialParts = Math.max(4, Math.min(8, Math.ceil(((targetEdge?.rttMs ?? 45) * 1.4) / 33)));
        const llHlsMode = activeHlsMode === 'webrtc-raptorq' || activeHlsMode === 'webtransport' ? 'parts' : activeHlsMode;
        const mobileAbr = typeof window !== 'undefined' && window.matchMedia('(max-width: 900px)').matches;
        await engineRef.current.connectDirectLlHls(
          hlsPlaylistUrl,
          {
            codec,
            sampleRate: 48_000,
            channels: 2,
            frameUs,
            mode: isVideoStream ? llHlsMode : 'tail',
            tailParts: isVideoStream ? videoInitialParts : frameUs <= 2_500 ? 45 : Math.max(2, Math.round(50_000 / frameUs)),
            ...(isVideoStream
              ? {
                  abr: mobileAbr
                    // Mobile: open straight on crisp zero-B-frame 1080p (4.4ms decode) and cap Auto ABR at 1080p
                    // so phones never get hit by 209ms B-frame 4K decode shocks; manual 4K still works in Versions!
                    ? { initialBps: 8_500_000, maxAutoHeight: 1080 }
                    : { defaultManual: 'highest' as const },
                }
              : {}),
            ...(opusWasm ? { opusWasm } : {}),
            ...(flacWasm ? { flacWasm } : {}),
            ...edgeMeta,
            canvas: videoCanvasRef.current,
          },
        );
      } else {
        // Real WebRTC Unreliable UDP DataChannel (UDP 19445) straight to the chosen edge,
        // with dynamic LL-HLS fallback URL for 30-second timeshift scrubbing!
        try {
          await engineRef.current.connectDirectWebRtcUdp(
            `${edgeOrigin}/rtc/${encodeURIComponent(targetStream)}${tQuery}`,
            {
              fallbackHlsUrl: hlsPlaylistUrl,
              ...(ticket.trim() ? { edgeTicket: ticket.trim() } : {}),
              codec,
              sampleRate: 48_000,
              channels: 2,
              frameUs,
              ...(opusWasm ? { opusWasm } : {}),
              ...(flacWasm ? { flacWasm } : {}),
              ...edgeMeta,
              canvas: videoCanvasRef.current,
            },
          );
        } catch (rtcErr) {
          // On 'auto', fall back seamlessly to Needletail LL-HLS if UDP 19445 is blocked by a strict firewall
          if (activeTransport === 'auto') {
            await engineRef.current.connectDirectLlHls(
              hlsPlaylistUrl,
              {
                codec,
                sampleRate: 48_000,
                channels: 2,
                frameUs,
                mode: 'tail',
                tailParts: frameUs <= 2_500 ? 45 : Math.max(2, Math.round(50_000 / frameUs)),
                ...(opusWasm ? { opusWasm } : {}),
                ...(flacWasm ? { flacWasm } : {}),
                ...edgeMeta,
                canvas: videoCanvasRef.current,
              },
            );
          } else {
            throw rtcErr;
          }
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function handleCatchUpToLive() {
    setError('');
    latencyWindowRef.current = [];
    setLatency4s(null);
    if (nativeHls && isVideoProgramme) {
      const video = nativeVideoRef.current;
      if (!video) return;
      const hls = hlsInstanceRef.current;
      if (hls && typeof hls.liveSyncPosition === 'number' && Number.isFinite(hls.liveSyncPosition)) {
        video.currentTime = hls.liveSyncPosition;
      } else if (video.seekable && video.seekable.length > 0) {
        const end = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(end)) video.currentTime = Math.max(0, end - 0.4);
      }
      void video.play().catch(() => undefined);
      return;
    }
    void engineRef.current?.returnToLive();
  }

  function handleStop() {
    teardownNativeVideo();
    engineRef.current?.stop();
    setState('stopped');
    setMeter(null);
    latencyWindowRef.current = [];
    setLatency4s(null);
    drawIdleScope(audioCanvasRef.current);
  }

  function handleSelectBufferProfile(next: BufferProfile) {
    setBufferProfile(next);
    engineRef.current?.setBufferProfile(next);
    const hls = hlsInstanceRef.current;
    if (hls) {
      hls.config.liveSyncDuration = next === 'ultra-low' ? 0.35 : next === 'stable' ? 1.4 : 0.6;
      hls.config.liveMaxLatencyDuration = next === 'ultra-low' ? 1.2 : next === 'stable' ? 3.5 : 2.2;
      hls.config.maxLiveSyncPlaybackRate = next === 'ultra-low' ? 1.04 : 1.0;
    }
  }

  function handleSelectTransport(next: TransportPreference) {
    setTransport(next);
    if (isActive) {
      void handleConnectLive(next, selectedEdges, refCodec);
    }
  }

  function handleSelectRefCodec(next: ReferenceCodec) {
    setRefCodec(next);
    if (isActive) {
      void handleConnectLive(transport, selectedEdges, next);
    }
  }

  function toggleEdge(id: string) {
    const nextEdges = selectedEdges.includes(id) ? [] : [id];
    setSelectedEdges(nextEdges);
    if (isActive) {
      if (nativeHls && isVideoProgramme) {
        switchToNativeHls(nextEdges);
      } else {
        void handleConnectLive(transport, nextEdges, refCodec);
      }
    }
  }

  function handlePrimaryPlayToggle() {
    if (isVodTimeline) {
      const video = nativeVideoRef.current;
      if (!video) return;
      if (video.paused) {
        video.muted = muted;
        video.volume = muted ? 0 : volume;
        void video.play().catch(() => {
          video.muted = true;
          setAudioBlocked(true);
          void video.play().catch(() => undefined);
        });
      } else {
        video.pause();
      }
      return;
    }
    if (isActive) {
      handleStop();
    } else {
      void handleConnectLive();
    }
  }

  function handleVolumeChange(next: number) {
    setVolume(next);
    setMuted(next === 0);
    engineRef.current?.setVolume(next);
  }

  function handleToggleMute() {
    if (muted) {
      const restored = volume > 0 ? volume : 0.9;
      setMuted(false);
      setVolume(restored);
      engineRef.current?.setVolume(restored);
    } else {
      setMuted(true);
      engineRef.current?.setVolume(0);
    }
  }

  async function handleSendMetricsReport() {
    if (reportState === 'sending') return;
    setReportState('sending');
    setReportNoteSaved(false);
    try {
      const videoEl = nativeVideoRef.current;
      const isNat = nativeHls && isVideoProgramme;
      const vq = videoEl && typeof videoEl.getVideoPlaybackQuality === 'function' ? videoEl.getVideoPlaybackQuality() : null;
      const seekEnd = videoEl?.seekable?.length ? videoEl.seekable.end(videoEl.seekable.length - 1) : null;
      const nativeLagMs = isNat && videoEl && seekEnd !== null && Number.isFinite(seekEnd)
        ? Math.max(0, Math.round((seekEnd - videoEl.currentTime) * 1000))
        : null;
      const resStr = isNat && videoEl && videoEl.videoWidth > 0
        ? `${videoEl.videoWidth}x${videoEl.videoHeight}`
        : telemetry?.video && telemetry.video.width > 0
          ? `${telemetry.video.width}x${telemetry.video.height}`
          : isVideoProgramme
            ? 'video'
            : displayCodecLabel;
      const latVal = isNat ? nativeLagMs : (latency4s?.avg ?? telemetry?.latencyMs ?? null);
      const payload = {
        stream_id: programmeInfo?.meshStreamId ?? programmeId ?? 'ref',
        stream_name: displayTitle || programmeId || 'reference',
        programme_id: programmeId || null,
        edge_node: telemetry?.edgeNode && telemetry.edgeNode !== '—' ? telemetry.edgeNode : (activeEdgeDisplay?.id ?? null),
        edge_region: telemetry?.edgeRegion && telemetry.edgeRegion !== '—' ? telemetry.edgeRegion : (activeEdgeDisplay?.region ?? null),
        edge_rtt_ms: activeEdgeDisplay?.rttMs ?? null,
        transport: isNat ? `native-${nativeEngineKind ?? 'hls'}` : (telemetry?.transport ?? 'll-hls'),
        buffer_profile: bufferProfile,
        resolution: resStr,
        latency_ms: latVal,
        latency_4s: latency4s,
        jitter_ms: telemetry?.jitterMs ?? null,
        buffer_ms: telemetry?.bufferMs ?? null,
        fps: isNat ? null : (telemetry?.video?.fps ?? null),
        av_drift_ms: isNat ? null : (telemetry?.video?.avDriftMs ?? null),
        decode_latency_ms: isNat ? null : (telemetry?.video?.decodeLatencyMs ?? null),
        dropped_frames: isNat ? (vq?.droppedVideoFrames ?? 0) : (telemetry?.video?.droppedFrames ?? 0),
        decoded_frames: isNat ? (vq?.totalVideoFrames ?? 0) : (telemetry?.video?.decodedFrames ?? 0),
        underruns: telemetry?.underruns ?? 0,
        kbps_in: telemetry?.kbpsIn ?? null,
        codec: displayCodecLabel,
        page_url: typeof window !== 'undefined' ? window.location.href.split('?')[0] : null,
      };
      const res = await fetch(`${apiUrl}/v1/telemetry/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { ok?: boolean; id?: string; cf_pop?: string; cf_city?: string; cf_country?: string };
      if (!res.ok || !data.id) throw new Error('report_failed');
      const loc = [data.cf_city, data.cf_country, data.cf_pop].filter(Boolean).join(' · ');
      const summary = `${payload.stream_name} · ${payload.edge_region ?? '?'} · ${payload.transport} · ${resStr}${latVal !== null ? ` · ${latVal} ms` : ''}${payload.fps ? ` · ${payload.fps} fps` : ''}`;
      try {
        await navigator.clipboard?.writeText(`Wavey metrics (${data.id}): ${summary}${loc ? ` [${loc}]` : ''}`);
      } catch {
        // clipboard optional
      }
      setReportToast({ id: data.id, summary, location: loc });
      setReportState('sent');
    } catch {
      setReportState('error');
      window.setTimeout(() => setReportState('idle'), 3000);
    }
  }

  async function handleSaveReportNote(ev: React.FormEvent) {
    ev.preventDefault();
    if (!reportToast) return;
    try {
      await fetch(`${apiUrl}/v1/telemetry/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: reportToast.id,
          reporter: reportReporter.trim() || undefined,
          note: reportNote.trim() || undefined,
        }),
      });
      setReportNoteSaved(true);
      window.setTimeout(() => {
        setReportToast(null);
        setReportState('idle');
        setReportNote('');
      }, 1400);
    } catch {
      // ignore
    }
  }

  // Auto-exit CSS portrait-rotated fullscreen if the user physically rotates their phone into landscape.
  useEffect(() => {
    if (!portraitFullscreen) return;
    const onResize = () => {
      if (window.innerWidth > window.innerHeight) {
        setPortraitFullscreen(false);
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, [portraitFullscreen]);

  function handleToggleFullscreen() {
    const el = screenRef.current;
    if (!el) return;
    const aspect = typeof window !== 'undefined' ? window.innerHeight / Math.max(1, window.innerWidth) : 0;
    const isTallPortrait = aspect >= 1.3;
    if (portraitFullscreen || (isTallPortrait && !document.fullscreenElement)) {
      const entering = !portraitFullscreen;
      setPortraitFullscreen(entering);
      if (entering) {
        setAutoHideChrome(true);
        setMastheadOpen(false);
        setChromeHover(false);
      } else {
        setAutoHideChrome(isCompactMobileInit);
        setMastheadOpen(true);
        setChromeHover(false);
      }
      return;
    }
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      setMastheadOpen(true);
    } else {
      setAutoHideChrome(true);
      setMastheadOpen(false);
      setChromeHover(false);
      const nativeVid = nativeVideoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
      if (typeof el.requestFullscreen === 'function') {
        void el.requestFullscreen().catch(() => {
          if (nativeHls && nativeVid?.webkitEnterFullscreen) nativeVid.webkitEnterFullscreen();
        });
      } else if (nativeHls && nativeVid?.webkitEnterFullscreen) {
        nativeVid.webkitEnterFullscreen();
      }
    }
  }

  function handleProgrammeChange(nextId: string) {
    setProgrammeId(nextId);
    if (typeof window !== 'undefined' && window.location.pathname.startsWith('/play')) {
      const trimmed = nextId.trim();
      const targetPath = trimmed ? `/play/${encodeURIComponent(trimmed)}` : '/play';
      window.history.replaceState(null, '', `${targetPath}${window.location.search}`);
    }
  }

  const dvr = telemetry?.dvr;
  const dvrMax = dvr?.maxWindowSec ?? 30;
  const dvrAvailable = dvr?.availableSec ?? 0;
  const dvrBehind = scrubPreviewBehind ?? dvr?.behindLiveSec ?? 0;
  const isTimeshifted = Boolean(dvr?.timeshifted) || dvrBehind >= 0.5;
  const isBehindLive =
    isTimeshifted ||
    (isActive &&
      !nativeHls &&
      telemetry !== null &&
      telemetry.latencyMs !== null &&
      telemetry.latencyMs > Math.max(1200, telemetry.targetMs + 600));

  function commitScrub(sliderVal: number) {
    const rawBehind = Math.max(0, dvrMax - sliderVal);
    const clampedBehind = Math.min(rawBehind, Math.max(0, dvrAvailable));
    setScrubPreviewBehind(null);
    if (clampedBehind < 0.5) {
      void engineRef.current?.returnToLive();
    } else {
      void engineRef.current?.seekBehindLive(clampedBehind);
    }
  }

  function handleScrubInput(sliderVal: number) {
    const rawBehind = Math.max(0, dvrMax - sliderVal);
    const clampedBehind = Math.min(rawBehind, Math.max(0, dvrAvailable));
    setScrubPreviewBehind(clampedBehind);
    if (!scrubDraggingRef.current) {
      commitScrub(sliderVal);
    }
  }

  function handleSelectQuality(raw: string) {
    setVersionsOpen(false);
    setError('');
    if (nativeHls && isVideoProgramme) {
      const hls = hlsInstanceRef.current;
      if (!hls) return;
      if (raw === 'auto') {
        hls.currentLevel = -1;
        hls.nextLevel = -1;
        setNativeLevelMode('auto');
        setNativeSelectedLevel(null);
      } else {
        const idx = Number.parseInt(raw, 10);
        if (Number.isFinite(idx)) {
          hls.currentLevel = idx;
          hls.nextLevel = idx;
          setNativeLevelMode('manual');
          setNativeSelectedLevel(idx);
        }
      }
      return;
    }
    if (raw === 'auto') {
      void engineRef.current?.setAbrVariant(null);
    } else {
      const idx = Number.parseInt(raw, 10);
      if (Number.isFinite(idx)) void engineRef.current?.setAbrVariant(idx);
    }
  }

  const activeVariantList = nativeHls && isVideoProgramme ? nativeLevels : (telemetry?.abr?.variants ?? []);
  const abrVariantsDesc = [...activeVariantList].sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || b.bandwidth - a.bandwidth);
  const effectiveAbrMode = nativeHls && isVideoProgramme ? nativeLevelMode : (telemetry?.abr?.mode ?? 'auto');
  const effectiveAbrActiveIdx = nativeHls && isVideoProgramme ? nativeActiveLevel : (telemetry?.abr?.activeIndex ?? 0);
  const effectiveAbrSelectedIdx = nativeHls && isVideoProgramme ? nativeSelectedLevel : (telemetry?.abr?.selectedIndex ?? null);
  const activeAbrVariant = activeVariantList[effectiveAbrActiveIdx];
  const dvrAvailPct = dvrMax > 0 ? Math.min(100, Math.max(0, (dvrAvailable / dvrMax) * 100)) : 0;
  const dvrPosPct = dvrMax > 0 ? Math.min(100, Math.max(0, ((dvrMax - dvrBehind) / dvrMax) * 100)) : 100;
  const dvrCacheStartPct = Math.max(0, 100 - dvrAvailPct);
  const scrubTrackBg = `linear-gradient(to right, #e2e2df 0%, #e2e2df ${dvrCacheStartPct}%, #090909 ${dvrCacheStartPct}%, #090909 ${dvrPosPct}%, #8c8c88 ${dvrPosPct}%, #8c8c88 100%)`;
  const fsActive = isFullscreen || portraitFullscreen;
  const activePreset = FILM_PRESETS[filterSpec.preset] ?? FILM_PRESETS.off!;
  const activeLens = LENS_PRESETS[filterSpec.lens] ?? LENS_PRESETS.none!;
  const activeGrainStock = GRAIN_STOCK_PRESETS[filterSpec.grainStock] ?? GRAIN_STOCK_PRESETS.none!;
  const activePrint = PRINT_PRESETS[filterSpec.print || 'none'] ?? PRINT_PRESETS.none!;
  const hasLensFx = activeLens.code > 0;
  const hasPrintFx = activePrint.mode > 0 && (filterSpec.printAmount ?? 1) > 0.005;
  const hasAnyFx =
    filterSpec.preset !== 'off' || hasLensFx || hasPrintFx || filterSpec.grain > 0.005 || filterSpec.paper > 0.005;
  const gpuFxActive =
    isGpuLook(filterSpec.preset) || hasLensFx || hasPrintFx || filterSpec.grain > 0.005 || filterSpec.paper > 0.005;
  const cssVideoFilter =
    !gpuFxActive && activePreset.engine === 'grain' && activePreset.videoFilter && activePreset.videoFilter !== 'none'
      ? activePreset.videoFilter
      : undefined;

  const visibleFxThumbItems = useMemo(() => {
    if (fxTab === 'print') {
      return PRINT_PRESET_IDS.filter((id) => id !== 'none').map((id) => ({
        key: `print:${id}`,
        id,
        label: PRINT_PRESETS[id]!.label,
        shortDesc: PRINT_PRESETS[id]!.shortDesc,
        desc: PRINT_PRESETS[id]!.desc,
        kind: 'print' as const,
      }));
    }
    if (fxTab === 'lens') {
      return LENS_PRESET_IDS.filter((id) => id !== 'none').map((id) => ({
        key: `lens:${id}`,
        id,
        label: LENS_PRESETS[id]!.label,
        shortDesc: LENS_PRESETS[id]!.shortDesc,
        desc: LENS_PRESETS[id]!.desc,
        kind: 'lens' as const,
      }));
    }
    if (fxTab === 'grain') {
      return GRAIN_STOCK_IDS.filter((id) => id !== 'none').map((id) => ({
        key: `grain:${id}`,
        id,
        label: GRAIN_STOCK_PRESETS[id]!.label,
        shortDesc: GRAIN_STOCK_PRESETS[id]!.shortDesc,
        desc: GRAIN_STOCK_PRESETS[id]!.desc,
        kind: 'grain' as const,
      }));
    }
    return STUDIO_PRESET_IDS.map((id) => ({
      key: `look:${id}`,
      id,
      label: FILM_PRESETS[id]!.label,
      shortDesc: FILM_PRESETS[id]!.shortDesc,
      desc: FILM_PRESETS[id]!.desc,
      kind: 'look' as const,
    }));
  }, [fxTab]);

  // Render live square effect thumbnails from the current video frame (same as wavey.baby), refreshing every 2.5s while FX drawer is open
  useEffect(() => {
    if (!fxOpen || view !== 'stage') return;
    if (!gpuGraderRef.current) gpuGraderRef.current = new BitneedleGpuGrader();

    const paintThumbs = () => {
      if (document.hidden) return;
      const src: HTMLVideoElement | HTMLCanvasElement | null =
        nativeHls && isVideoProgramme ? nativeVideoRef.current : videoCanvasRef.current;
      const items: Array<{
        presetId?: string;
        lensId?: string;
        grainStockId?: string;
        printId?: string;
        canvas: HTMLCanvasElement;
      }> = [];
      for (const it of visibleFxThumbItems) {
        const c = fxThumbMapRef.current.get(it.key);
        if (!c) continue;
        if (it.kind === 'print') items.push({ printId: it.id, canvas: c });
        else if (it.kind === 'lens') items.push({ lensId: it.id, canvas: c });
        else if (it.kind === 'grain') items.push({ grainStockId: it.id, canvas: c });
        else items.push({ presetId: it.id, canvas: c });
      }
      if (items.length > 0 && gpuGraderRef.current) {
        gpuGraderRef.current.renderThumbnails(src, items, { size: 120, mirror: false });
      }
    };

    paintThumbs();
    const tid = window.setTimeout(paintThumbs, 350);
    const intervalId = window.setInterval(paintThumbs, 2500);
    return () => {
      window.clearTimeout(tid);
      window.clearInterval(intervalId);
    };
  }, [fxOpen, view, nativeHls, isVideoProgramme, visibleFxThumbItems]);

  // Drive real-time WebGL2 Bitneedle Look + Paper + 24fps Grain pass AND/OR lightweight 2D Grain & Paper overlays.
  useEffect(() => {
    const grainCanvas = grainCanvasRef.current;
    const paperCanvas = paperCanvasRef.current;
    const fxCanvas = fxCanvasRef.current;

    if (!grainEngineRef.current) {
      grainEngineRef.current = new CinemaGrainEngine();
    }

    const stageVideoVisible = view === 'stage' && ((nativeHls && isVideoProgramme) || hasVideo);

    if (!stageVideoVisible || !hasAnyFx) {
      grainEngineRef.current.removeTarget(grainCanvas);
      grainCanvas?.classList.add('hidden');
      paperCanvas?.classList.add('hidden');
      return;
    }

    if (!gpuFxActive) {
      grainEngineRef.current.setTarget(grainCanvas, filterSpec);
      applyPaperOverlayCanvas(paperCanvas, filterSpec);
      return;
    }

    // GPU look / paper preset fuses Look + Grain + Paper in one single WebGL2 draw call.
    grainEngineRef.current.removeTarget(grainCanvas);
    grainCanvas?.classList.add('hidden');
    paperCanvas?.classList.add('hidden');

    if (!fxCanvas) return;
    if (!gpuGraderRef.current) {
      gpuGraderRef.current = new BitneedleGpuGrader();
    }
    const grader = gpuGraderRef.current;
    let rafId = 0;
    let cancelled = false;

    const tick = () => {
      if (cancelled) return;
      if (!document.hidden) {
        const src: HTMLVideoElement | HTMLCanvasElement | null =
          nativeHls && isVideoProgramme ? nativeVideoRef.current : videoCanvasRef.current;
        if (src) {
          const ready =
            src instanceof HTMLVideoElement
              ? src.readyState >= 2 && src.videoWidth > 0
              : src.width > 0 && src.height > 0;
          if (ready) {
            grader.renderToCanvas(src, fxCanvas, filterSpec, 'theatre-stage', 1920);
          }
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [view, nativeHls, isVideoProgramme, hasVideo, filterSpec, gpuFxActive, hasAnyFx]);

  const barsVisible =
    view === 'signal' ||
    (!isActive && !fsActive) ||
    !autoHideChrome ||
    chromeHover ||
    mastheadOpen ||
    versionsOpen ||
    fxOpen ||
    Boolean(reportToast);
  const showMasthead = barsVisible;
  const compactFormatLabel = (() => {
    if (nativeHls && isVideoProgramme) {
      const res = activeAbrVariant?.label ?? (telemetry?.video?.height ? (telemetry.video.height >= 2160 ? '4K' : `${telemetry.video.height}p`) : '4K');
      return `${res} · ${nativeEngineKind === 'safari' ? 'Safari HLS' : 'HLS'} · AAC · 48k`;
    }
    if (telemetry?.video) {
      const res = telemetry.video.height >= 2160 ? '4K' : telemetry.video.height > 0 ? `${telemetry.video.height}p` : activeAbrVariant?.label ?? 'Video';
      const fpsTag = telemetry.video.fps > 0 ? ` · ${telemetry.video.fps}fps` : '';
      return `${res} · H.264${fpsTag} · ${formatCodecTag(telemetry.codec)} · ${telemetry.sampleRate / 1000}k`;
    }
    if (isVideoProgramme) {
      const res = activeAbrVariant?.label ?? '4K';
      return `${res} · H.264 · AAC · 48k`;
    }
    return `${displayCodecLabel} · ${(telemetry?.sampleRate ?? 48_000) / 1000}k`;
  })();
  const latencyLabel = isTimeshifted
    ? `-${Math.round(dvrBehind)}s`
    : latency4s
      ? `${latency4s.avg} ms`
      : telemetry?.latencyMs !== null && telemetry?.latencyMs !== undefined
        ? `${telemetry.latencyMs} ms`
        : '';

  return (
    <div className="theatre-root">
      {/* Invisible top-edge gesture zone to reveal the floating masthead on mouse entry */}
      {view === 'stage' && isActive && !showMasthead && (
        <>
          <div
            className="masthead-hotspot"
            onMouseEnter={() => revealMasthead(true)}
            aria-hidden="true"
          />
          <button
            className="masthead-peek"
            onClick={() => revealMasthead(false)}
            onMouseEnter={() => revealMasthead(true)}
            aria-label="Show Wavey menu"
            title="Show menu"
          >
            <MenuPeekIcon />
          </button>
        </>
      )}

      <header
        className={`theatre-header ${view === 'stage' ? 'floating' : 'docked'} ${showMasthead ? 'visible' : 'hidden'}`}
        onMouseEnter={() => {
          if (view === 'stage' && autoHideChrome) {
            setChromeHover(true);
            revealMasthead(true);
          }
        }}
        onMouseLeave={() => {
          if (view === 'stage' && autoHideChrome) {
            setChromeHover(false);
            scheduleHideMasthead();
          }
        }}
        onTouchStart={() => {
          if (view === 'stage' && autoHideChrome) {
            revealMasthead(false);
          }
        }}
      >
        <div className="theatre-top-row">
          <div className="theatre-brand">
            <a className="wavey-wordmark" href="/disco">
              <img className="wavey-mark-icon" src={waveyMarkUrl} alt="" width={22} height={22} />
              <span>WAVEY</span>
            </a>
            {displayTitle && (
              <div className="programme-crumb">
                <span className="sep">/</span>
                <span className="title">{displayTitle}</span>
              </div>
            )}
          </div>

          <div className="header-nav-pills">
            <button
              type="button"
              className={`icon-pill send-metrics-pill ${reportState === 'sent' ? 'active' : ''}`}
              onClick={() => void handleSendMetricsReport()}
              disabled={reportState === 'sending'}
              title="Send a snapshot of your live playback metrics (edge, latency, resolution, FPS, drops) back to Wavey"
            >
              <span className="label-desktop">
                {reportState === 'sending' ? 'Sending...' : reportState === 'sent' ? 'Sent ✓' : reportState === 'error' ? 'Retry' : 'Send metrics'}
              </span>
              <span className="label-mobile">
                {reportState === 'sending' ? '...' : reportState === 'sent' ? 'Sent ✓' : reportState === 'error' ? 'Retry' : 'Metrics'}
              </span>
            </button>
            <a className="icon-pill" href="/disco">
              Disco
            </a>
            <button
              className={`icon-pill ${view === 'signal' ? 'active' : ''}`}
              onClick={() => setView((v) => (v === 'stage' ? 'signal' : 'stage'))}
              aria-pressed={view === 'signal'}
            >
              {view === 'stage' ? 'Signal' : 'Stage'}
            </button>
          </div>
        </div>

        <div className="header-actions">
          <div className="header-meta-pill">
            <span className="format-whisper num">
              <span className="label-desktop">
                {nativeHls && isVideoProgramme
                  ? `${nativeEngineKind === 'safari' ? 'NATIVE HLS (Safari)' : 'NATIVE HLS (hls.js)'} · ${displayCodecLabel} · 48 kHz`
                  : telemetry
                    ? `${activeTransportTag} · ${displayCodecLabel} · ${telemetry.sampleRate / 1000} kHz`
                    : `${transport === 'auto' ? 'LL-HLS' : activeTransportTag} · ${displayCodecLabel} · 48 kHz`}
              </span>
              <span className="label-mobile">{compactFormatLabel}</span>
            </span>
            {activeEdgeDisplay && (
              <span className="edge-whisper num">
                {activeEdgeDisplay.region}
                {activeEdgeDisplay.rttMs !== null && activeEdgeDisplay.rttMs !== undefined ? ` · ${activeEdgeDisplay.rttMs}ms` : ''}
              </span>
            )}
          </div>

          <div className="header-controls-pill">
            {isVideoProgramme && (
              <div className="buffer-switch" role="group" aria-label="Video delivery transport">
                <button
                  type="button"
                  className={!nativeHls ? 'active' : ''}
                  aria-pressed={!nativeHls}
                  onClick={() => {
                    if (nativeHls || hlsMode !== 'parts') switchToWebCodecs('parts', isActive || nativeHls);
                  }}
                  title="Needletail Stateless Blocking Parts LL-HLS over WebCodecs (lowest latency, 0 playlist reloads)"
                >
                  LL-HLS
                </button>
                <button
                  type="button"
                  className={nativeHls ? 'active' : ''}
                  aria-pressed={nativeHls}
                  onClick={() => {
                    if (!nativeHls) switchToNativeHls();
                  }}
                  title="Browser native <video> HLS playback (AVFoundation on Safari, hls.js MSE on Chrome/Firefox)"
                >
                  Native
                </button>
              </div>
            )}
            <div className="buffer-switch" role="group" aria-label="Buffering recipe">
              {BUFFER_PROFILES.map((bp) => (
                <button
                  key={bp.id}
                  className={bufferProfile === bp.id ? 'active' : ''}
                  onClick={() => handleSelectBufferProfile(bp.id)}
                  title={bp.tip}
                >
                  <span className="label-desktop">{bp.label}</span>
                  <span className="label-mobile">{bp.shortLabel}</span>
                </button>
              ))}
            </div>
            {!isCustomProgramme && (
              <div className="codec-switch" role="group" aria-label="Live mesh stream codec">
                <button
                  className={refCodec === 'opus-custom' ? 'active' : ''}
                  onClick={() => handleSelectRefCodec('opus-custom')}
                >
                  Opus 1ms
                </button>
                <button
                  className={refCodec === 'flac' ? 'active' : ''}
                  onClick={() => handleSelectRefCodec('flac')}
                >
                  FLAC
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <main className="theatre-main">
        {/* Primary View: Minimal Widescreen Theatre Stage (video + audio-only) */}
        <div
          ref={screenRef}
          className={`screen-frame ${isActive ? 'live' : ''} ${autoHideChrome ? 'autohide' : ''} ${fsActive && !barsVisible ? 'fs-idle' : ''} ${portraitFullscreen ? 'portrait-fs' : ''}`}
          style={{ display: view === 'stage' ? 'block' : 'none' }}
          onClick={(e) => {
            const target = e.target as HTMLElement | null;
            if (target?.closest('button, a, input, .transport-bar, .report-toast, .versions-popover, .fx-drawer')) return;
            if (isVodTimeline && !autoHideChrome) {
              handlePrimaryPlayToggle();
              return;
            }
            if ((!isActive && !fsActive) || !autoHideChrome) return;
            if (mastheadOpen) {
              if (mastheadTimerRef.current !== null) {
                window.clearTimeout(mastheadTimerRef.current);
                mastheadTimerRef.current = null;
              }
              setMastheadOpen(false);
            } else {
              revealMasthead(false);
            }
          }}
          onMouseMove={() => {
            if (autoHideChrome) revealMasthead(false);
          }}
          onMouseLeave={() => {
            if (autoHideChrome) {
              setChromeHover(false);
              scheduleHideMasthead();
            }
          }}
        >
          <video
            ref={nativeVideoRef}
            className="stage-canvas"
            autoPlay={!isVodTimeline}
            playsInline
            muted={muted}
            onLoadedMetadata={(e) => {
              if (isVodTimeline) setVodDuration(e.currentTarget.duration || 0);
            }}
            onTimeUpdate={(e) => {
              if (isVodTimeline) setVodTime(e.currentTarget.currentTime || 0);
            }}
            onPlay={() => {
              if (isVodTimeline) {
                setVodPaused(false);
                setState('playing');
              }
            }}
            onPause={() => {
              if (isVodTimeline) {
                setVodPaused(true);
                setState('stopped');
              }
            }}
            onEnded={() => {
              if (isVodTimeline && !vodLoop) {
                setVodPaused(true);
                setState('stopped');
              }
            }}
            style={{
              display: nativeHls && isVideoProgramme ? 'block' : 'none',
              width: '100%',
              height: '100%',
              background: '#000',
              objectFit: 'contain',
              filter: cssVideoFilter,
            }}
          />
          <canvas
            ref={videoCanvasRef}
            className="stage-canvas"
            width={1280}
            height={720}
            style={{
              display: !(nativeHls && isVideoProgramme) && hasVideo ? 'block' : 'none',
              filter: cssVideoFilter,
            }}
          />
          <canvas
            ref={fxCanvasRef}
            className="stage-canvas stage-fx-canvas"
            style={{
              display:
                gpuFxActive && ((nativeHls && isVideoProgramme) || hasVideo) ? 'block' : 'none',
            }}
            aria-hidden="true"
          />
          <canvas
            ref={grainCanvasRef}
            className="stage-overlay-canvas hidden"
            aria-hidden="true"
          />
          <canvas
            ref={paperCanvasRef}
            className="stage-overlay-canvas hidden"
            aria-hidden="true"
          />
          <canvas
            ref={audioCanvasRef}
            className="stage-canvas"
            width={1280}
            height={720}
            style={{ display: !(nativeHls && isVideoProgramme) && !hasVideo ? 'block' : 'none' }}
          />

          {!isActive && (
            <button
              className="play-veil"
              onClick={handlePrimaryPlayToggle}
              aria-label="Play"
            >
              <span className="play-disc">
                <PlayIcon />
              </span>
              {displayTitle && <span className="play-veil-caption">{displayTitle}</span>}
            </button>
          )}

          {isActive && audioBlocked && (
            <button
              type="button"
              className="audio-unlock-pill"
              onClick={() => {
                void engineRef.current?.resumeAudio().then((ok) => {
                  if (ok) setAudioBlocked(false);
                });
                const video = nativeVideoRef.current;
                if (video && nativeHls) {
                  video.muted = muted;
                  video.volume = muted ? 0 : volume;
                  void video.play().then(() => setAudioBlocked(false)).catch(() => undefined);
                }
              }}
            >
              <VolumeIcon muted={true} />
              <span>Tap here to hear sound</span>
            </button>
          )}

          {reportToast && (
            <div className="report-toast" role="status">
              <div className="report-toast-head">
                <span>Metrics sent ({reportToast.id})</span>
                <button
                  type="button"
                  className="report-toast-close"
                  onClick={() => {
                    setReportToast(null);
                    setReportState('idle');
                  }}
                  aria-label="Close report confirmation"
                >
                  ×
                </button>
              </div>
              <div className="report-toast-summary num">
                {reportToast.summary}
                {reportToast.location ? ` · ${reportToast.location}` : ''}
              </div>
              {reportNoteSaved ? (
                <div className="report-toast-saved">Note attached — thank you!</div>
              ) : (
                <form className="report-toast-form" onSubmit={(e) => void handleSaveReportNote(e)}>
                  <input
                    type="text"
                    placeholder="Your name (optional)"
                    value={reportReporter}
                    onChange={(e) => setReportReporter(e.target.value)}
                  />
                  <input
                    type="text"
                    placeholder="Optional note (e.g. felt instant, Wi-Fi)"
                    value={reportNote}
                    onChange={(e) => setReportNote(e.target.value)}
                  />
                  <button type="submit">Attach</button>
                </form>
              )}
            </div>
          )}

          {error && <div className="stage-error">{error}</div>}

          {fxOpen && (
            <div
              ref={fxDrawerRef}
              className="fx-drawer"
              role="dialog"
              aria-label="Theatre FX, Film Grain and Paper"
              onMouseEnter={() => {
                if (autoHideChrome) setChromeHover(true);
              }}
              onMouseLeave={() => {
                if (autoHideChrome) {
                  setChromeHover(false);
                  scheduleHideMasthead();
                }
              }}
            >
              <div className="fx-drawer-head">
                <div className="fx-tabs" role="tablist">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={fxTab === 'studio'}
                    className={`fx-tab ${fxTab === 'studio' ? 'active' : ''}`}
                    onClick={() => setFxTab('studio')}
                  >
                    Looks <span className="fx-tab-count">{STUDIO_PRESET_IDS.length}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={fxTab === 'print'}
                    className={`fx-tab ${fxTab === 'print' ? 'active' : ''}`}
                    onClick={() => setFxTab('print')}
                  >
                    Print <span className="fx-tab-count">{PRINT_PRESET_IDS.length - 1}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={fxTab === 'lens'}
                    className={`fx-tab ${fxTab === 'lens' ? 'active' : ''}`}
                    onClick={() => setFxTab('lens')}
                  >
                    Glass <span className="fx-tab-count">{LENS_PRESET_IDS.length - 1}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={fxTab === 'grain'}
                    className={`fx-tab ${fxTab === 'grain' ? 'active' : ''}`}
                    onClick={() => setFxTab('grain')}
                  >
                    35mm grain <span className="fx-tab-count">{GRAIN_STOCK_IDS.length - 1}</span>
                  </button>
                </div>
                <span className="fx-desc">
                  Look: {activePreset.label} · Print: {hasPrintFx ? activePrint.label : 'Off'} · Glass:{' '}
                  {activeLens.label} · Grain:{' '}
                  {filterSpec.grain > 0.005
                    ? `${activeGrainStock.id !== 'none' ? activeGrainStock.label : 'Custom'} (${Math.round(filterSpec.grain * 100)}%)`
                    : 'Off'}
                </span>
                <div className="fx-head-actions">
                  {hasAnyFx && (
                    <button
                      type="button"
                      className="fx-reset-btn"
                      onClick={() =>
                        setFilterSpec({
                          preset: 'off',
                          lens: 'none',
                          grainStock: 'none',
                          print: 'none',
                          intensity: 1.0,
                          grain: 0,
                          paper: 0,
                          printAmount: 1.0,
                        })
                      }
                    >
                      Reset
                    </button>
                  )}
                  <button
                    type="button"
                    className="fx-close-btn"
                    onClick={() => setFxOpen(false)}
                    aria-label="Close FX panel"
                  >
                    ×
                  </button>
                </div>
              </div>

              <div className="fx-thumb-strip" role="list" aria-label="Visual effects">
                {visibleFxThumbItems.map((item) => {
                  const isItemActive =
                    item.kind === 'print'
                      ? (filterSpec.print || 'none') === item.id
                      : item.kind === 'lens'
                        ? filterSpec.lens === item.id
                        : item.kind === 'grain'
                          ? filterSpec.grainStock === item.id
                          : filterSpec.preset === item.id;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      role="listitem"
                      aria-pressed={isItemActive}
                      className={`fx-thumb-card ${isItemActive ? 'active' : ''}`}
                      onClick={() => {
                        if (item.kind === 'print') {
                          const pDef = PRINT_PRESETS[item.id]!;
                          setFilterSpec((cur) =>
                            (cur.print || 'none') === item.id
                              ? { ...cur, print: 'none' }
                              : { ...cur, print: item.id, printAmount: pDef.defaultAmount ?? 1.0 },
                          );
                        } else if (item.kind === 'lens') {
                          setFilterSpec((cur) => ({ ...cur, lens: cur.lens === item.id ? 'none' : item.id }));
                        } else if (item.kind === 'grain') {
                          const gDef = GRAIN_STOCK_PRESETS[item.id]!;
                          setFilterSpec((cur) =>
                            cur.grainStock === item.id
                              ? { ...cur, grainStock: 'none', grain: 0 }
                              : { ...cur, grainStock: item.id, grain: gDef.defaultGrain },
                          );
                        } else {
                          const p = FILM_PRESETS[item.id]!;
                          setFilterSpec((cur) =>
                            cur.preset === item.id
                              ? { ...cur, preset: 'off' }
                              : {
                                  ...cur,
                                  preset: item.id,
                                  intensity: p.defaultIntensity ?? 1.0,
                                  grain: cur.grainStock !== 'none' ? cur.grain : p.defaultGrain ?? 0,
                                },
                          );
                        }
                      }}
                      title={item.desc}
                    >
                      <div className="fx-thumb-media">
                        <canvas
                          ref={(el) => {
                            if (el) fxThumbMapRef.current.set(item.key, el);
                            else fxThumbMapRef.current.delete(item.key);
                          }}
                          width={120}
                          height={120}
                          className="fx-thumb-canvas"
                        />
                        {isItemActive && <span className="fx-thumb-badge">On</span>}
                      </div>
                      <div className="fx-thumb-meta">
                        <span className="fx-thumb-label">{item.label}</span>
                        <span className="fx-thumb-desc">{item.shortDesc}</span>
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="fx-sliders-row">
                <label className={`fx-slider ${filterSpec.preset === 'off' ? 'dim' : ''}`}>
                  <span>Look</span>
                  <input
                    type="range"
                    min={5}
                    max={100}
                    step={1}
                    disabled={filterSpec.preset === 'off'}
                    value={Math.round(filterSpec.intensity * 100)}
                    onChange={(e) =>
                      setFilterSpec((cur) => ({
                        ...cur,
                        intensity: Number(e.target.value) / 100,
                      }))
                    }
                  />
                  <span className="num">{Math.round(filterSpec.intensity * 100)}%</span>
                </label>

                <label className={`fx-slider ${!hasPrintFx ? 'dim' : ''}`}>
                  <span>Print</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    disabled={!filterSpec.print || filterSpec.print === 'none'}
                    value={Math.round((filterSpec.printAmount ?? 1) * 100)}
                    onChange={(e) =>
                      setFilterSpec((cur) => ({
                        ...cur,
                        printAmount: Number(e.target.value) / 100,
                      }))
                    }
                  />
                  <span className="num">{Math.round((filterSpec.printAmount ?? 1) * 100)}%</span>
                </label>

                <label className="fx-slider">
                  <span>35mm grain</span>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={Math.round(filterSpec.grain * 100)}
                    onChange={(e) => {
                      const next = Number(e.target.value) / 100;
                      setFilterSpec((cur) => ({
                        ...cur,
                        grain: next,
                        grainStock: next <= 0.005 ? 'none' : cur.grainStock === 'none' ? '250d' : cur.grainStock,
                      }));
                    }}
                  />
                  <span className="num">{Math.round(filterSpec.grain * 100)}%</span>
                </label>
              </div>
            </div>
          )}

          <div
            className={`transport-bar ${barsVisible ? 'visible' : 'hidden'}`}
            onMouseEnter={() => {
              if (autoHideChrome) setChromeHover(true);
            }}
            onMouseLeave={() => {
              if (autoHideChrome) {
                setChromeHover(false);
                scheduleHideMasthead();
              }
            }}
            onTouchStart={() => {
              if (view === 'stage' && autoHideChrome) revealMasthead(false);
            }}
          >
            <div className="transport-main-row">
              <div className="transport-group">
                <button
                  className="ctrl-btn"
                  onClick={handlePrimaryPlayToggle}
                  aria-label={isVodTimeline ? (isActive ? 'Pause' : 'Play') : isActive ? 'Stop' : 'Play'}
                  title={isVodTimeline ? (isActive ? 'Pause' : 'Play') : isActive ? 'Stop' : 'Play'}
                >
                  {isVodTimeline ? (isActive ? <PauseIcon /> : <PlayIcon size={14} />) : isActive ? <StopIcon /> : <PlayIcon size={14} />}
                </button>

                {isVodTimeline ? (
                  <button
                    type="button"
                    className={`ctrl-btn ${vodLoop ? 'active' : ''}`}
                    onClick={() => setVodLoop((l) => !l)}
                    title="Loop video"
                  >
                    Loop
                  </button>
                ) : (
                  <button
                    className={`live-dot-btn ${isActive && !isBehindLive ? 'on' : ''} ${isBehindLive ? 'behind' : ''}`}
                    onClick={() => (isActive ? handleCatchUpToLive() : handlePrimaryPlayToggle())}
                    title={isBehindLive ? 'Catch up to live edge' : isActive ? 'Snap to live edge' : 'Play'}
                  >
                    <span className="live-dot" />
                    <span>
                      {state === 'connecting' || state === 'buffering'
                        ? state
                        : isBehindLive
                          ? 'Catch up'
                          : 'LIVE'}
                    </span>
                  </button>
                )}

                <div className="vol-wrap">
                  <button
                    className="ctrl-btn"
                    onClick={handleToggleMute}
                    aria-label={muted ? 'Unmute' : 'Mute'}
                    title={muted ? 'Unmute' : 'Mute'}
                  >
                    <VolumeIcon muted={muted} />
                  </button>
                  <input
                    className="vol-slider"
                    type="range"
                    aria-label="Volume"
                    min={0}
                    max={1}
                    step={0.01}
                    value={muted ? 0 : volume}
                    onChange={(e) => handleVolumeChange(Number(e.target.value))}
                  />
                </div>
              </div>

              {isVodTimeline ? (
                <div className="dvr-wrap dvr-desktop">
                  <span className="dvr-offset num">{fmtVodTime(vodTime)}</span>
                  <input
                    className="dvr-slider"
                    type="range"
                    aria-label="Seek video timeline"
                    min={0}
                    max={vodDuration || 1}
                    step={0.1}
                    value={Math.min(vodDuration || 1, vodTime)}
                    onChange={(e) => {
                      const next = Number(e.target.value);
                      setVodTime(next);
                      if (nativeVideoRef.current) nativeVideoRef.current.currentTime = next;
                    }}
                  />
                  <span className="dvr-offset num">{fmtVodTime(vodDuration)}</span>
                </div>
              ) : (
                isActive && (
                  <div className="dvr-wrap dvr-desktop" title={`30s live back-cache (${Math.round(dvrAvailable)}s buffered)`}>
                    <input
                      className="dvr-slider"
                      type="range"
                      aria-label="30-second live back-cache scrub"
                      min={0}
                      max={dvrMax}
                      step={0.5}
                      value={Math.max(0, Math.min(dvrMax, dvrMax - dvrBehind))}
                      disabled={dvrAvailable < 1}
                      style={{ background: scrubTrackBg }}
                      onPointerDown={() => {
                        scrubDraggingRef.current = true;
                      }}
                      onPointerUp={(e) => {
                        scrubDraggingRef.current = false;
                        commitScrub(Number((e.target as HTMLInputElement).value));
                      }}
                      onKeyUp={(e) => {
                        commitScrub(Number((e.target as HTMLInputElement).value));
                      }}
                      onChange={(e) => handleScrubInput(Number(e.target.value))}
                    />
                    <span className={`dvr-offset num ${isTimeshifted ? 'behind' : ''}`}>
                      {isTimeshifted ? `-${Math.round(dvrBehind)}s` : `${Math.round(dvrAvailable)}s`}
                    </span>
                  </div>
                )
              )}

              <div className="transport-group transport-right">
                {latencyLabel && (
                  <span className={`latency-whisper num ${isTimeshifted ? 'behind' : ''}`}>
                    {latencyLabel}
                  </span>
                )}
                {abrVariantsDesc.length > 0 && (
                  <div className="versions-wrap" ref={versionsWrapRef}>
                    <button
                      className={`ctrl-btn versions-btn ${versionsOpen ? 'active' : ''}`}
                      onClick={() => setVersionsOpen((v) => !v)}
                      aria-label="Stream versions"
                      aria-expanded={versionsOpen}
                      title={activeAbrVariant ? `Versions (${activeAbrVariant.label})` : 'Versions'}
                    >
                      <VersionsIcon />
                      {activeAbrVariant && <span className="num" style={{ fontSize: 11 }}>{activeAbrVariant.label}</span>}
                    </button>
                    {versionsOpen && (
                      <div className="versions-popover" role="menu" aria-label="Video versions">
                        <div className="versions-head">Versions · NETINT Quadra</div>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={effectiveAbrMode !== 'manual'}
                          className={`versions-item ${effectiveAbrMode !== 'manual' ? 'active' : ''}`}
                          onClick={() => handleSelectQuality('auto')}
                        >
                          <span className="versions-name">
                            <span className="versions-dot" />
                            Auto
                          </span>
                          <span className="versions-meta num">
                            {activeAbrVariant ? activeAbrVariant.label : 'ABR'}
                          </span>
                        </button>
                        {abrVariantsDesc.map((v) => {
                          const isManualMatch = effectiveAbrMode === 'manual' && effectiveAbrSelectedIdx === v.index;
                          const isCurrentLive = effectiveAbrActiveIdx === v.index;
                          return (
                            <button
                              key={v.index}
                              type="button"
                              role="menuitemradio"
                              aria-checked={isManualMatch}
                              className={`versions-item ${isManualMatch ? 'active' : ''} ${isCurrentLive ? 'current' : ''}`}
                              onClick={() => handleSelectQuality(String(v.index))}
                            >
                              <span className="versions-name">
                                <span className="versions-dot" />
                                {v.label}
                              </span>
                              <span className="versions-meta num">
                                {formatBitrateLabel(v.bandwidth)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
                <button
                  type="button"
                  className={`ctrl-btn fx-toggle-btn ${fxOpen || hasAnyFx ? 'active' : ''}`}
                  onClick={() => {
                    setVersionsOpen(false);
                    setFxOpen((v) => !v);
                  }}
                  aria-expanded={fxOpen}
                  aria-label="Looks, print effects, glass, and 35mm grain"
                  title={
                    hasAnyFx
                      ? `FX active (${[
                          filterSpec.preset !== 'off' ? activePreset.label : '',
                          hasPrintFx ? activePrint.label : '',
                          hasLensFx ? activeLens.label : '',
                          filterSpec.grain > 0.005 ? `Grain ${Math.round(filterSpec.grain * 100)}%` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')})`
                      : 'Looks, print effects, glass, and 35mm grain'
                  }
                >
                  <span className="num" style={{ fontSize: 11, fontWeight: 600 }}>
                    {filterSpec.preset !== 'off'
                      ? `FX · ${activePreset.label}`
                      : hasPrintFx
                        ? `FX · ${activePrint.label}`
                        : hasAnyFx
                          ? 'FX · On'
                          : 'FX'}
                  </span>
                </button>
                <button
                  className={`ctrl-btn ${fsActive ? 'active' : ''}`}
                  onClick={handleToggleFullscreen}
                  aria-label={fsActive ? 'Exit fullscreen' : 'Fullscreen'}
                  aria-pressed={fsActive}
                  title={fsActive ? 'Exit fullscreen' : 'Fullscreen (auto-hides controls)'}
                >
                  <FullscreenIcon />
                </button>
              </div>
            </div>

            {isActive && (
              <div className="dvr-wrap dvr-mobile" title={`30s live back-cache (${Math.round(dvrAvailable)}s buffered)`}>
                <input
                  className="dvr-slider"
                  type="range"
                  aria-label="30-second live back-cache scrub"
                  min={0}
                  max={dvrMax}
                  step={0.5}
                  value={Math.max(0, Math.min(dvrMax, dvrMax - dvrBehind))}
                  disabled={dvrAvailable < 1}
                  style={{ background: scrubTrackBg }}
                  onPointerDown={() => {
                    scrubDraggingRef.current = true;
                  }}
                  onPointerUp={(e) => {
                    scrubDraggingRef.current = false;
                    commitScrub(Number((e.target as HTMLInputElement).value));
                  }}
                  onKeyUp={(e) => {
                    commitScrub(Number((e.target as HTMLInputElement).value));
                  }}
                  onChange={(e) => handleScrubInput(Number(e.target.value))}
                />
                <span className={`dvr-offset num ${isTimeshifted ? 'behind' : ''}`}>
                  {isTimeshifted ? `-${Math.round(dvrBehind)}s` : `${Math.round(dvrAvailable)}s`}
                </span>
              </div>
            )}
          </div>
        </div>

        {/* Secondary View: Signal & Engineering Controls (Wavey Ops style) */}
        {view === 'signal' && (
          <div className="signal-view">
            <section className="ops-panel">
              <div className="ops-panel-head">
                <h2>Signal Path &amp; Telemetry</h2>
                <span className="edge-whisper num">
                  {telemetry ? `${telemetry.edgeNode} (${telemetry.edgeRegion})` : 'standby'}
                </span>
              </div>
              <div className="ops-panel-body">
                <div className="ops-metrics">
                  <div className="ops-tile">
                    <div className="k">Glass-to-Ear (4s avg)</div>
                    <div className="v accent num">
                      {latency4s
                        ? `${latency4s.avg} ms`
                        : telemetry?.latencyMs !== null && telemetry?.latencyMs !== undefined
                          ? `${telemetry.latencyMs} ms`
                          : '—'}
                    </div>
                    {latency4s && (
                      <div className="sub num">
                        {latency4s.min}–{latency4s.max} ms
                      </div>
                    )}
                  </div>
                  <div className="ops-tile">
                    <div className="k">Buffer</div>
                    <div className="v num">{telemetry ? `${telemetry.bufferMs} / ${telemetry.targetMs} ms` : '—'}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="k">Loudness</div>
                    <div className="v num">{meter ? `${meter.lufs.toFixed(1)} LUFS` : '—'}</div>
                  </div>
                  {telemetry?.video ? (
                    <div className="ops-tile">
                      <div className="k">Video</div>
                      <div className="v num">
                        {telemetry.video.width}×{telemetry.video.height} · {telemetry.video.fps} fps
                      </div>
                      <div className="sub num">A/V drift {telemetry.video.avDriftMs} ms</div>
                    </div>
                  ) : (
                    <div className="ops-tile">
                      <div className="k">Phase</div>
                      <div className="v num">
                        {meter ? `${meter.correlation >= 0 ? '+' : ''}${meter.correlation.toFixed(2)}` : '—'}
                      </div>
                    </div>
                  )}
                  <div className="ops-tile">
                    <div className="k">Jitter</div>
                    <div className="v num">{telemetry ? `${telemetry.jitterMs.toFixed(1)} ms` : '—'}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="k">Underruns / FEC</div>
                    <div className="v num">{telemetry ? `${telemetry.underruns} / ${telemetry.raptorqRepairs}` : '0 / 0'}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="k">Wire Rate</div>
                    <div className="v num">{telemetry ? `${telemetry.kbpsIn} kbps` : '—'}</div>
                  </div>
                  <div className="ops-tile">
                    <div className="k">48 kHz PTS</div>
                    <div className="v num">{telemetry ? `PTS ${telemetry.playingPtsSamples}` : 'PTS 0'}</div>
                  </div>
                </div>

                <div className="ops-chain">
                  <span>contrib-new</span>
                  <span className="arrow">→</span>
                  <span>Needletail ({meshEdges.length})</span>
                  <span className="arrow">→</span>
                  <span>{telemetry ? telemetry.edgeNode : activeEdgeDisplay?.id ?? 'auto'}</span>
                  <span className="arrow">→</span>
                  <span>{(telemetry?.transport ?? (isVideoProgramme && transport === 'auto' ? 'll-hls' : transport)).toUpperCase()}</span>
                  <span className="arrow">→</span>
                  <span>{displayCodecLabel}</span>
                </div>

                <div style={{ marginTop: 16 }}>
                  <div style={{ fontSize: 11, color: 'var(--text-3)', marginBottom: 8 }}>
                    Global Edges ({selectedEdges.length === 0 ? 'auto nearest' : `${activeEdgeDisplay?.region ?? ''} pinned`})
                  </div>
                  <div className="edge-table">
                    {meshEdges.map((e, idx) => (
                      <button
                        key={e.id}
                        className={`edge-row ${selectedEdges.includes(e.id) ? 'selected' : ''} ${idx === 0 && e.healthy ? 'fastest' : ''}`}
                        onClick={() => toggleEdge(e.id)}
                      >
                        <span>{e.site ?? e.id}</span>
                        <span className="rtt num">
                          {e.rttMs !== null && e.rttMs !== undefined ? `${e.rttMs}ms` : e.region}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>

            <section className="ops-panel">
              <div className="ops-panel-head">
                <h2>Source &amp; Transport</h2>
                <span className="edge-whisper">live mesh · {state}</span>
              </div>
              <div className="ops-panel-body">
                <div className="ops-tabs">
                  {(isVideoProgramme
                    ? [
                        { id: 'auto' as TransportPreference, label: 'Auto (LL-HLS)' },
                        { id: 'll-hls' as TransportPreference, label: 'LL-HLS fMP4' },
                      ]
                    : TRANSPORTS
                  ).map((t) => (
                    <button
                      key={t.id}
                      className={`ops-tab ${transport === t.id ? 'active' : ''}`}
                      onClick={() => handleSelectTransport(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                {!isCustomProgramme && (
                  <div className="ops-tabs">
                    <button
                      className={`ops-tab ${refCodec === 'opus-custom' ? 'active' : ''}`}
                      onClick={() => handleSelectRefCodec('opus-custom')}
                    >
                      Opus 1 ms (3001)
                    </button>
                    <button
                      className={`ops-tab ${refCodec === 'flac' ? 'active' : ''}`}
                      onClick={() => handleSelectRefCodec('flac')}
                    >
                      FLAC 24-bit (2001)
                    </button>
                  </div>
                )}

                {isCustomProgramme && (
                  <div className="ops-chain" style={{ marginTop: 0, marginBottom: 12 }}>
                    <span>{isVideoProgramme ? 'Video Stream' : 'Audio Stream'}</span>
                    <span className="arrow">·</span>
                    <span>{displayCodecLabel}</span>
                    {programmeInfo?.meshStreamId && (
                      <>
                        <span className="arrow">·</span>
                        <span>mesh {programmeInfo.meshStreamId}</span>
                      </>
                    )}
                  </div>
                )}

                <div className="ops-field">
                  <label>Programme ULID / Stream ID</label>
                  <input
                    placeholder="3001 (Opus 1ms), 2001 (FLAC), or ULID"
                    value={programmeId}
                    onChange={(e) => handleProgrammeChange(e.target.value)}
                  />
                </div>
                <div className="ops-field">
                  <label>Edge Ticket (NTL1)</label>
                  <input
                    type="password"
                    placeholder="Auto-minted for live reference streams"
                    value={ticket}
                    onChange={(e) => setTicket(e.target.value)}
                  />
                </div>
                <div className="ops-field">
                  <label>Listener Token (JWT)</label>
                  <input
                    type="password"
                    placeholder="eyJhbGciOiJIUzI1NiIs..."
                    value={token}
                    onChange={(e) => setToken(e.target.value)}
                  />
                </div>
                <div className="ops-field">
                  <label>Direct WHEP / LL-HLS URL</label>
                  <input
                    placeholder="https://gb-lon-1.edge.wavey.io:19444/rtc/3001?t=..."
                    value={directUrl}
                    onChange={(e) => setDirectUrl(e.target.value)}
                  />
                </div>
                <div className="ops-field">
                  <label>Wavey API</label>
                  <input value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} />
                </div>

                {error && (
                  <div style={{ color: 'var(--bad)', fontSize: 12, marginTop: 6 }}>{error}</div>
                )}

                <div className="ops-btn-row">
                  <button
                    className="btn-pink"
                    onClick={() => void handleConnectLive()}
                  >
                    {isActive ? 'Reconnect' : 'Connect'}
                  </button>
                  {isActive && (
                    <>
                      <button className="btn-ghost" onClick={handleStop}>
                        Stop
                      </button>
                      <button className="btn-ghost" onClick={handleCatchUpToLive}>
                        Catch Up to Live
                      </button>
                    </>
                  )}
                </div>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

/* ---------- Helpers & Minimal SVG Icons ---------- */

function formatTransportTag(t: string): string {
  if (t === 'webtransport') return 'WT';
  if (t === 'webrtc-udp') return 'WEBRTC';
  if (t === 'll-hls') return 'LL-HLS';
  return 'AUTO';
}

function formatCodecTag(c: string): string {
  if (c === 'opus-custom') return 'OPUS 1ms';
  return c.toUpperCase();
}

function PlayIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14Z" />
    </svg>
  );
}

function fmtVodTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function PauseIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="3" y="2" width="3.5" height="12" />
      <rect x="9.5" y="2" width="3.5" height="12" />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2" />
    </svg>
  );
}

function VolumeIcon({ muted }: { muted: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5 6 9H2v6h4l5 4V5Z" />
      {muted ? (
        <path d="m22 9-6 6M16 9l6 6" />
      ) : (
        <>
          <path d="M15.5 8.5a5 5 0 0 1 0 7" />
          <path d="M19 5.5a9.5 9.5 0 0 1 0 13" />
        </>
      )}
    </svg>
  );
}

function FullscreenIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3" />
    </svg>
  );
}

/* ---------- Architectural Monochrome + Sparing-Colour Audio Scope ---------- */

function drawIdleScope(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const midY = Math.round(h / 2) + 0.5;
  ctx.clearRect(0, 0, w, h);

  // Subtle architectural baseline and calibrated tick marks on the carbon matte
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(w * 0.08, midY);
  ctx.lineTo(w * 0.92, midY);
  ctx.stroke();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
  const ticks = 16;
  for (let i = 0; i <= ticks; i++) {
    const x = Math.round(w * 0.08 + ((w * 0.84) * i) / ticks) + 0.5;
    const tickH = i % 4 === 0 ? 7 : 3;
    ctx.beginPath();
    ctx.moveTo(x, midY - tickH);
    ctx.lineTo(x, midY + tickH);
    ctx.stroke();
  }
}

function drawMinimalScope(canvas: HTMLCanvasElement | null, m: AudioMeterFrame, phase: number): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const midY = h * 0.5;
  ctx.clearRect(0, 0, w, h);

  // Fine calibration baseline
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, Math.round(midY) + 0.5);
  ctx.lineTo(w, Math.round(midY) + 0.5);
  ctx.stroke();

  const bands = m.bands;
  const n = Math.max(1, bands.length);
  const layers = [
    { amp: 0.25, stroke: 'rgba(14, 116, 144, 0.55)', width: 1.5, shift: -0.6 },
    { amp: 0.18, stroke: 'rgba(217, 22, 99, 0.45)', width: 1.2, shift: 0 },
    { amp: 0.13, stroke: 'rgba(255, 255, 255, 0.9)', width: 1.15, shift: 0.5 },
  ];

  for (const layer of layers) {
    ctx.beginPath();
    const steps = 160;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = t * w;
      const env = Math.sin(t * Math.PI);
      const bandPos = t * (n - 1);
      const idx = Math.floor(bandPos);
      const frac = bandPos - idx;
      const b0 = bands[idx] ?? 0;
      const b1 = bands[Math.min(n - 1, idx + 1)] ?? b0;
      const b = b0 + (b1 - b0) * frac;
      const wave =
        Math.sin(t * 14 + phase + layer.shift) * 0.65 +
        Math.sin(t * 29 - phase * 1.4 + layer.shift) * 0.35;
      const y = midY + wave * env * (6 + b * h * layer.amp);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = layer.stroke;
    ctx.lineWidth = layer.width;
    ctx.stroke();
  }
}

function formatBitrateLabel(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function VersionsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 2.2L14 5.4L8 8.6L2 5.4L8 2.2Z" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
      <path d="M2.5 8.6L8 11.5L13.5 8.6" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.5 11.4L8 14.2L13.5 11.4" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" opacity="0.6" />
    </svg>
  );
}

function MenuPeekIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 5H13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      <path d="M5.5 8.5H13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" opacity="0.72" />
      <circle cx="3.2" cy="8.5" r="1" fill="#090909" />
      <path d="M3 12H13" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" opacity="0.5" />
    </svg>
  );
}


