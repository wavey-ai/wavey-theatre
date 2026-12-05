import { useEffect, useRef, useState } from 'react';
import {
  WaveyPlayerEngine,
  type AudioMeterFrame,
  type PlayerState,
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

interface BeatPulse {
  id: string;
  icon: string;
  label: string;
  pts: number;
  region: string;
}

const TRANSPORTS: { id: TransportPreference; label: string; hint: string }[] = [
  { id: 'auto', label: 'Auto (Lowest Latency)', hint: 'WT → WebRTC UDP → LL-HLS' },
  { id: 'webtransport', label: 'WebTransport (QUIC UDP)', hint: '~10–25 ms' },
  { id: 'webrtc-udp', label: 'WebRTC Data (Unreliable UDP)', hint: '~15–35 ms' },
  { id: 'll-hls', label: 'Custom LL-HLS', hint: '~60–150 ms' },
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

export function App() {
  const boot = getPlayBootstrap();
  const initialUrlParams = typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : new URLSearchParams();
  const initialProgrammeId = readInitialProgrammeId(boot);
  const initialEdges = boot?.edges && boot.edges.length > 0 ? boot.edges.map(toMeshEdgeInfo) : DEFAULT_GLOBAL_EDGES;
  const initialRegion = initialUrlParams.get('region');
  const initialPinned = initialRegion
    ? initialEdges.filter((e) => e.region === initialRegion).map((e) => e.id)
    : [];

  const engineRef = useRef<WaveyPlayerEngine | null>(null);
  const videoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [transport, setTransport] = useState<TransportPreference>('auto');
  const [state, setState] = useState<PlayerState>('idle');
  const [telemetry, setTelemetry] = useState<SignalPathTelemetry | null>(null);
  const [meter, setMeter] = useState<AudioMeterFrame | null>(null);
  const [apiUrl, setApiUrl] = useState('https://api.wavey.io');
  const [edgeRouterUrl] = useState(boot?.edgeRouterUrl ?? 'https://edge.wavey.io');
  const [programmeId, setProgrammeId] = useState(initialProgrammeId);
  const [programmeInfo, setProgrammeInfo] = useState<ProgrammeBootstrap | null>(boot?.programme ?? null);
  const [cfPop, setCfPop] = useState<string>(boot?.pop ?? '');
  const [ticket, setTicket] = useState(boot?.ticket ?? initialUrlParams.get('t') ?? '');
  const [token, setToken] = useState(boot?.token ?? initialUrlParams.get('token') ?? '');
  const [directUrl, setDirectUrl] = useState('');
  const [meshEdges, setMeshEdges] = useState<MeshEdgeInfo[]>(initialEdges);
  const [selectedEdges, setSelectedEdges] = useState<string[]>(initialPinned);
  const [volume, setVolume] = useState(0.9);
  const [error, setError] = useState('');
  const [pulses, setPulses] = useState<BeatPulse[]>([
    {
      id: 'init-1',
      icon: '🎛️',
      label: '48 kHz master clock locked',
      pts: 0,
      region: boot?.nearest?.region ?? 'gb-lon',
    },
  ]);

  useEffect(() => {
    const engine = new WaveyPlayerEngine();
    engineRef.current = engine;
    if (videoCanvasRef.current) engine.setVideoCanvas(videoCanvasRef.current);
    (window as unknown as { __waveyEngine?: WaveyPlayerEngine }).__waveyEngine = engine;
    const unsub = engine.on({
      state: (s) => setState(s),
      telemetry: (t) => setTelemetry(t),
      meter: (m) => {
        setMeter(m);
        drawStage(canvasRef.current, m);
      },
      error: (e) => setError(e.message),
    });
    return () => {
      unsub();
      engine.stop();
    };
  }, []);

  // Refresh live 11-region RTTs from Cloudflare Anycast Edge Router (edge.wavey.io/nearest)
  useEffect(() => {
    if (boot?.edges && boot.edges.length > 0) return;
    if (typeof window !== 'undefined' && (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost')) {
      return;
    }
    const qs = programmeId.trim() ? `?id=${encodeURIComponent(programmeId.trim())}` : '';
    fetch(`${edgeRouterUrl}/nearest${qs}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { pop?: string; programme?: ProgrammeBootstrap; edges?: ProbedEdgeBootstrap[] } | null) => {
        if (!d) return;
        if (d.pop) setCfPop(d.pop);
        if (d.programme) setProgrammeInfo(d.programme);
        if (Array.isArray(d.edges) && d.edges.length > 0) {
          setMeshEdges(d.edges.map(toMeshEdgeInfo));
        }
      })
      .catch(() => undefined);
  }, [boot, edgeRouterUrl, programmeId]);

  const nearestEdge = meshEdges.find((e) => e.healthy) ?? meshEdges[0];
  const isActive = state === 'playing' || state === 'buffering' || state === 'connecting';

  async function handleStartLive() {
    setError('');
    if (!engineRef.current) return;
    if (videoCanvasRef.current) engineRef.current.setVideoCanvas(videoCanvasRef.current);
    if (directUrl.trim()) {
      try {
        if (transport === 'webrtc-udp') {
          await engineRef.current.connectDirectWebRtcUdp(directUrl.trim(), {
            ...(ticket.trim() ? { edgeTicket: ticket.trim() } : {}),
            canvas: videoCanvasRef.current,
          });
        } else {
          await engineRef.current.connectDirectLlHls(directUrl.trim(), { canvas: videoCanvasRef.current });
        }
        return;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    if (token.trim()) {
      try {
        await engineRef.current.connect({
          apiUrl: apiUrl.trim() || 'https://api.wavey.io',
          token: token.trim(),
          ...(programmeId.trim() ? { stream: programmeId.trim() } : {}),
          transport,
          ...(selectedEdges.length > 0 ? { edges: selectedEdges } : {}),
        });
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    const cleanId = programmeId.trim();
    if (cleanId) {
      const targetStream =
        programmeInfo && programmeInfo.requestedId === cleanId ? programmeInfo.meshStreamId : cleanId;
      const pinned = selectedEdges.length > 0 ? meshEdges.find((e) => e.id === selectedEdges[0]) : undefined;
      const baseOrigin = pinned?.origin ?? edgeRouterUrl;
      const tQuery = ticket.trim() ? `?t=${encodeURIComponent(ticket.trim())}` : '';
      try {
        if (transport === 'll-hls') {
          await engineRef.current.connectDirectLlHls(
            `${baseOrigin}/live/${encodeURIComponent(targetStream)}/master.m3u8${tQuery}`,
            { canvas: videoCanvasRef.current },
          );
        } else {
          await engineRef.current.connectDirectWebRtcUdp(
            `${baseOrigin}/rtc/${encodeURIComponent(targetStream)}${tQuery}`,
            {
              ...(ticket.trim() ? { edgeTicket: ticket.trim() } : {}),
              canvas: videoCanvasRef.current,
            },
          );
        }
        return;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    setError('Enter a Programme ULID / ID, paste a listener token or direct URL, or click "Studio AEP1 Loopback" to audition locally.');
  }

  async function handleStartLoopback() {
    setError('');
    if (!engineRef.current) return;
    const picked = selectedEdges[0];
    const edgeInfo = meshEdges.find((e) => e.id === picked) ?? nearestEdge;
    await engineRef.current.startLoopback({
      transportLabel: transport === 'auto' ? 'webtransport' : transport,
      edgeNode: edgeInfo?.id ?? 'gb-lon-1',
      edgeRegion: edgeInfo?.region ?? 'gb-lon',
    });
  }

  function handleStop() {
    engineRef.current?.stop();
  }

  function toggleEdge(id: string) {
    setSelectedEdges((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function handleProgrammeChange(nextId: string) {
    setProgrammeId(nextId);
    if (typeof window !== 'undefined' && window.location.pathname.startsWith('/play')) {
      const trimmed = nextId.trim();
      const targetPath = trimmed ? `/play/${encodeURIComponent(trimmed)}` : '/play';
      const qs = window.location.search;
      window.history.replaceState(null, '', `${targetPath}${qs}`);
    }
  }

  function emitBeatPulse(icon: string, label: string) {
    const pts = telemetry?.playingPtsSamples ?? 0;
    const region = telemetry?.edgeRegion ?? nearestEdge?.region ?? 'local';
    setPulses((prev) => [{ id: `${Date.now()}-${Math.random()}`, icon, label, pts, region }, ...prev.slice(0, 14)]);
  }

  return (
    <div className="theatre-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">W</div>
          <div>
            <h1>Wavey Theatre</h1>
          </div>
        </div>

        <div className="transport-tabs">
          {TRANSPORTS.map((t) => (
            <button
              key={t.id}
              className={`tab ${transport === t.id ? 'active' : ''}`}
              onClick={() => setTransport(t.id)}
              title={t.hint}
            >
              {t.label}
            </button>
          ))}
        </div>
      </header>

      {(programmeId.trim() || cfPop) && (
        <div className="programme-bar" aria-label="Programme and Anycast Edge Routing">
          <div className="programme-meta">
            {programmeId.trim() ? (
              <>
                <strong style={{ fontSize: 13 }}>
                  {programmeInfo && programmeInfo.requestedId === programmeId.trim()
                    ? programmeInfo.name
                    : `Programme ${programmeId.trim()}`}
                </strong>
                <span className="pill-badge">{programmeId.trim()}</span>
                {programmeInfo && programmeInfo.requestedId === programmeId.trim() && (
                  <span className="pill-badge muted">
                    {programmeInfo.codec.toUpperCase()} · {Math.round(programmeInfo.bitrate / 1000)} kbps · {programmeInfo.channels}ch
                    {programmeInfo.foundInDb ? ` · ${programmeInfo.status}` : ''}
                  </span>
                )}
              </>
            ) : (
              <span style={{ color: 'var(--muted)' }}>
                No programme selected — enter a Programme ULID/ID or visit <code>/play/&lt;ulid&gt;</code>
              </span>
            )}
          </div>
          {nearestEdge && (
            <span className="pill-badge live">
              {cfPop ? `PoP ${cfPop} → ` : ''}
              {nearestEdge.host ?? nearestEdge.id}
              {nearestEdge.rttMs !== null && nearestEdge.rttMs !== undefined ? ` · ${nearestEdge.rttMs} ms` : ` (${nearestEdge.region})`}
            </span>
          )}
        </div>
      )}

      <div className="grid">
        {/* Main Stage + Signal Path Lens */}
        <div className="card">
          <div style={{ position: 'relative' }}>
            <canvas
              ref={videoCanvasRef}
              className="stage-canvas"
              width={1100}
              height={420}
              style={{ display: telemetry?.video?.decodedFrames ? 'block' : 'none' }}
            />
            <canvas
              ref={canvasRef}
              className="stage-canvas"
              width={1100}
              height={420}
              style={{ display: telemetry?.video?.decodedFrames ? 'none' : 'block' }}
            />
          </div>

          <div className="stage-controls">
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {!isActive ? (
                <>
                  <button className="btn-primary" onClick={() => void handleStartLoopback()}>
                    &#9654; Studio AEP1 Loopback (24-bit / 48 kHz)
                  </button>
                  <button className="btn-secondary" onClick={() => void handleStartLive()}>
                    {programmeId.trim() ? `Connect ${programmeId.trim().slice(0, 14)}${programmeId.trim().length > 14 ? '…' : ''}` : 'Connect Live Stream'}
                  </button>
                </>
              ) : (
                <>
                  <button className="btn-primary" onClick={handleStop}>
                    &#9632; Stop
                  </button>
                  <button className="btn-secondary" onClick={() => engineRef.current?.resync()}>
                    Jump to Live Edge
                  </button>
                </>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--muted)' }}>
              <span>Gain</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={volume}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setVolume(v);
                  engineRef.current?.setVolume(v);
                }}
              />
              <span style={{ fontFamily: 'ui-monospace, monospace', minWidth: 36 }}>{Math.round(volume * 100)}%</span>
            </div>
          </div>

          {error && (
            <div style={{ marginTop: 12, color: '#fb7185', fontSize: 12, background: 'rgba(251,113,133,0.1)', padding: '8px 12px', borderRadius: 8 }}>
              {error}
            </div>
          )}

          {/* Live Signal Path Lens */}
          <div className="signal-chain" aria-label="Live Signal Path">
            <div className="hop ingest">
              <span>Ingest</span>
              <strong>AEP1 / 48 kHz</strong>
            </div>
            <span className="arrow">→</span>
            <div className="hop backbone">
              <span>Mesh Backbone</span>
              <strong>Needletail ({meshEdges.length || 11} edges)</strong>
            </div>
            <span className="arrow">→</span>
            <div className="hop edge">
              <span>Active Edge</span>
              <strong>
                {telemetry
                  ? `${telemetry.edgeNode} (${telemetry.edgeRegion})`
                  : nearestEdge
                    ? `${nearestEdge.id} (${nearestEdge.region})`
                    : 'standby'}
              </strong>
            </div>
            <span className="arrow">→</span>
            <div className="hop backbone">
              <span>Transport</span>
              <strong>{(telemetry?.transport ?? transport).toUpperCase()}</strong>
            </div>
            <span className="arrow">→</span>
            <div className="hop edge">
              <span>AudioWorklet</span>
              <strong>{telemetry ? `${telemetry.codec.toUpperCase()} · ${telemetry.bufferMs} ms` : 'idle'}</strong>
            </div>
          </div>

          <div className="metrics-grid">
            <div className="metric-box">
              <div className="label">Glass-to-Ear</div>
              <div className="val" style={{ color: 'var(--emerald)' }}>
                {telemetry?.latencyMs !== null && telemetry?.latencyMs !== undefined ? `${telemetry.latencyMs} ms` : '—'}
              </div>
            </div>
            <div className="metric-box">
              <div className="label">Playout Buffer</div>
              <div className="val">{telemetry ? `${telemetry.bufferMs} / ${telemetry.targetMs} ms` : '—'}</div>
            </div>
            <div className="metric-box">
              <div className="label">Loudness / Phase</div>
              <div className="val">
                {meter ? `${meter.lufs.toFixed(1)} LUFS · ${meter.correlation >= 0 ? '+' : ''}${meter.correlation.toFixed(2)}` : '—'}
              </div>
            </div>
            <div className="metric-box">
              <div className="label">Jitter</div>
              <div className="val">{telemetry ? `${telemetry.jitterMs.toFixed(1)} ms` : '—'}</div>
            </div>
            <div className="metric-box">
              <div className="label">Underruns / FEC</div>
              <div className="val">{telemetry ? `${telemetry.underruns} / ${telemetry.raptorqRepairs}` : '0 / 0'}</div>
            </div>
            <div className="metric-box">
              <div className="label">Wire Rate</div>
              <div className="val">{telemetry ? `${telemetry.kbpsIn} kbps` : '—'}</div>
            </div>
            <div className="metric-box">
              <div className="label">Video / A-V Drift</div>
              <div className="val">
                {telemetry?.video
                  ? `${telemetry.video.width}x${telemetry.video.height}@${telemetry.video.fps} · ${telemetry.video.avDriftMs}ms`
                  : 'Audio only'}
              </div>
            </div>
          </div>
        </div>

        {/* Right Rail: Programme + Edge Pinning + Live Connect + Same-Beat Room */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <h2 className="section-title">Programme &amp; Edge Targeting</h2>
            <div className="field">
              <label>Programme ULID / Stream ID</label>
              <input
                placeholder="01J9WAVEYLIVE0000000000001 or 2001"
                value={programmeId}
                onChange={(e) => handleProgrammeChange(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Edge Ticket (NTL1, optional ?t=)</label>
              <input
                type="password"
                placeholder="NTL1...."
                value={ticket}
                onChange={(e) => setTicket(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Listener Token (HS256 JWT, optional)</label>
              <input
                type="password"
                placeholder="eyJhbGciOiJIUzI1NiIs..."
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Direct LL-HLS (.m3u8) or WebRTC WHEP URL (optional)</label>
              <input
                placeholder="https://edge.wavey.io/rtc/2001?t=..."
                value={directUrl}
                onChange={(e) => setDirectUrl(e.target.value)}
              />
            </div>
            <div className="field">
              <label>Wavey API</label>
              <input value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} />
            </div>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 8 }}>
              Global mesh edges ({selectedEdges.length === 0 ? 'auto nearest via Cloudflare Anycast' : `${selectedEdges.length} pinned`}):
            </div>
            <div className="edge-pills">
              {meshEdges.length === 0 ? (
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>Loading live 11-region edges...</span>
              ) : (
                meshEdges.map((e, idx) => (
                  <button
                    key={e.id}
                    className={`edge-pill ${selectedEdges.includes(e.id) ? 'selected' : ''} ${idx === 0 && e.healthy ? 'fastest' : ''}`}
                    onClick={() => toggleEdge(e.id)}
                    title={e.host ?? e.id}
                  >
                    {e.site ? `${e.site} (${e.region})` : `${e.id} (${e.region})`}
                    {e.rttMs !== null && e.rttMs !== undefined ? ` · ${e.rttMs}ms` : ''}
                  </button>
                ))
              )}
            </div>
          </div>

          <div className="card">
            <h2 className="section-title">Same-Beat Room (48 kHz PTS)</h2>
            <div className="reaction-row">
              <button className="reaction-btn" onClick={() => emitBeatPulse('⚡', 'Drop hit')} title="Drop">⚡</button>
              <button className="reaction-btn" onClick={() => emitBeatPulse('🔥', 'Heat')} title="Fire">🔥</button>
              <button className="reaction-btn" onClick={() => emitBeatPulse('🌊', 'Wavey')} title="Wavey">🌊</button>
              <button className="reaction-btn" onClick={() => emitBeatPulse('🎛️', 'Mix crisp')} title="Crisp">🎛️</button>
            </div>
            <div className="pulse-list">
              {pulses.map((p) => (
                <div className="pulse-item" key={p.id}>
                  <span>
                    {p.icon} {p.label} <small style={{ color: 'var(--muted)' }}>· {p.region}</small>
                  </span>
                  <span className="pts-tag">PTS {p.pts}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function drawStage(canvas: HTMLCanvasElement | null, m: AudioMeterFrame): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Subtle horizontal reference lines
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
  ctx.lineWidth = 1;
  for (let y = 60; y < h; y += 70) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
  }

  // Mirrored harmonic spectrum bars
  const n = m.bands.length;
  const padX = 48;
  const barStep = (w - padX * 2) / n;
  const barW = Math.max(8, barStep * 0.62);
  const midY = h * 0.54;

  for (let i = 0; i < n; i++) {
    const energy = m.bands[i] ?? 0;
    const amp = Math.max(6, energy * (h * 0.42));
    const x = padX + i * barStep + (barStep - barW) / 2;
    const grad = ctx.createLinearGradient(0, midY - amp, 0, midY + amp * 0.55);
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(0.55, '#10b981');
    grad.addColorStop(1, 'rgba(16, 185, 129, 0.12)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.roundRect(x, midY - amp, barW, amp * 1.55, 5);
    ctx.fill();
  }

  // Stereo True-Peak rails at bottom
  const normL = Math.max(0, Math.min(1, (m.peakL + 60) / 60));
  const normR = Math.max(0, Math.min(1, (m.peakR + 60) / 60));
  const railW = (w - padX * 2 - 24) / 2;
  ctx.fillStyle = 'rgba(148, 163, 184, 0.14)';
  ctx.fillRect(padX, h - 28, railW, 6);
  ctx.fillRect(padX + railW + 24, h - 28, railW, 6);

  ctx.fillStyle = normL > 0.92 ? '#f59e0b' : '#10b981';
  ctx.fillRect(padX, h - 28, railW * normL, 6);
  ctx.fillStyle = normR > 0.92 ? '#f59e0b' : '#38bdf8';
  ctx.fillRect(padX + railW + 24, h - 28, railW * normR, 6);

  ctx.fillStyle = 'rgba(148, 163, 184, 0.75)';
  ctx.font = '12px ui-monospace, SFMono-Regular, monospace';
  ctx.fillText(`L ${m.peakL.toFixed(1)} dBFS`, padX, h - 36);
  ctx.fillText(`R ${m.peakR.toFixed(1)} dBFS`, padX + railW + 24, h - 36);
}
