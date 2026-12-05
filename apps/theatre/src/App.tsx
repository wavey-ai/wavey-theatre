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
  healthy: boolean;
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
  { id: 'new-edge-1', region: 'us-east', healthy: true },
  { id: 'chi-edge-1', region: 'us-ord', healthy: true },
  { id: 'mia-edge-1', region: 'us-mia', healthy: true },
  { id: 'los-edge-1', region: 'us-lax', healthy: true },
  { id: 'sao-edge-1', region: 'br-gru', healthy: true },
  { id: 'lon-edge-1', region: 'gb-lon', healthy: true },
  { id: 'ams-edge-1', region: 'nl-ams', healthy: true },
  { id: 'tok-edge-1', region: 'ap-northeast', healthy: true },
  { id: 'sin-edge-1', region: 'ap-south', healthy: true },
  { id: 'mum-edge-1', region: 'ap-west', healthy: true },
  { id: 'syd-edge-1', region: 'ap-southeast', healthy: true },
];

export function App() {
  const engineRef = useRef<WaveyPlayerEngine | null>(null);
  const videoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [transport, setTransport] = useState<TransportPreference>('auto');
  const [state, setState] = useState<PlayerState>('idle');
  const [telemetry, setTelemetry] = useState<SignalPathTelemetry | null>(null);
  const [meter, setMeter] = useState<AudioMeterFrame | null>(null);
  const [apiUrl, setApiUrl] = useState('https://api.wavey.io');
  const [token, setToken] = useState('');
  const [directUrl, setDirectUrl] = useState('');
  const [meshEdges, setMeshEdges] = useState<MeshEdgeInfo[]>(DEFAULT_GLOBAL_EDGES);
  const [selectedEdges, setSelectedEdges] = useState<string[]>([]);
  const [volume, setVolume] = useState(0.9);
  const [error, setError] = useState('');
  const [pulses, setPulses] = useState<BeatPulse[]>([
    { id: 'init-1', icon: '🎛️', label: '48 kHz master clock locked', pts: 0, region: 'us-east' },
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

  // Load real live edges from Wavey's public read-only mesh status page
  useEffect(() => {
    fetch('https://status.wavey.io/api/mesh')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { nodes?: { id?: string; node_id?: string; role?: string; region?: string; healthy?: boolean }[] } | null) => {
        if (!d?.nodes) return;
        const edges = d.nodes
          .filter((n) => (n.role ?? '').includes('edge') || (n.id ?? n.node_id ?? '').includes('edge'))
          .map((n) => ({
            id: n.id ?? n.node_id ?? '',
            region: n.region ?? 'unknown',
            healthy: n.healthy !== false,
          }))
          .filter((e) => e.id)
          .sort((a, b) => a.region.localeCompare(b.region) || a.id.localeCompare(b.id));
        setMeshEdges(edges);
      })
      .catch(() => undefined);
  }, []);

  const isActive = state === 'playing' || state === 'buffering' || state === 'connecting';

  async function handleStartLive() {
    setError('');
    if (!engineRef.current) return;
    if (videoCanvasRef.current) engineRef.current.setVideoCanvas(videoCanvasRef.current);
    if (directUrl.trim()) {
      try {
        if (transport === 'webrtc-udp') {
          await engineRef.current.connectDirectWebRtcUdp(directUrl.trim(), { canvas: videoCanvasRef.current });
        } else {
          await engineRef.current.connectDirectLlHls(directUrl.trim(), { canvas: videoCanvasRef.current });
        }
        return;
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    if (!token.trim()) {
      setError('Paste a listener access token (or direct LL-HLS / WHEP URL), or click "Studio AEP1 Loopback" to audition locally.');
      return;
    }
    try {
      await engineRef.current.connect({
        apiUrl: apiUrl.trim() || 'https://api.wavey.io',
        token: token.trim(),
        transport,
        ...(selectedEdges.length > 0 ? { edges: selectedEdges } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleStartLoopback() {
    setError('');
    if (!engineRef.current) return;
    const picked = selectedEdges[0];
    const edgeInfo = meshEdges.find((e) => e.id === picked);
    await engineRef.current.startLoopback({
      transportLabel: transport === 'auto' ? 'webtransport' : transport,
      edgeNode: edgeInfo?.id ?? 'lon-edge-1',
      edgeRegion: edgeInfo?.region ?? 'gb-lon',
    });
  }

  function handleStop() {
    engineRef.current?.stop();
  }

  function toggleEdge(id: string) {
    setSelectedEdges((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  function emitBeatPulse(icon: string, label: string) {
    const pts = telemetry?.playingPtsSamples ?? 0;
    const region = telemetry?.edgeRegion ?? 'local';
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
                    Connect Live Stream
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
              <strong>{telemetry ? `${telemetry.edgeNode} (${telemetry.edgeRegion})` : 'standby'}</strong>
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

        {/* Right Rail: Edge Pinning + Live Connect + Same-Beat Room */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="card">
            <h2 className="section-title">Live Stream &amp; Edge Targeting</h2>
            <div className="field">
              <label>Wavey API</label>
              <input value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} />
            </div>
            <div className="field">
              <label>Listener Token (HS256 JWT)</label>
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
                placeholder="https://.../live/2001/index.m3u8?t=..."
                value={directUrl}
                onChange={(e) => setDirectUrl(e.target.value)}
              />
            </div>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 8 }}>
              Pin distribution edges ({selectedEdges.length === 0 ? 'auto nearest' : `${selectedEdges.length} pinned`}):
            </div>
            <div className="edge-pills">
              {meshEdges.length === 0 ? (
                <span style={{ fontSize: 11, color: 'var(--muted)' }}>Loading live 11-region edges...</span>
              ) : (
                meshEdges.map((e) => (
                  <button
                    key={e.id}
                    className={`edge-pill ${selectedEdges.includes(e.id) ? 'selected' : ''}`}
                    onClick={() => toggleEdge(e.id)}
                  >
                    {e.id} ({e.region})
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
