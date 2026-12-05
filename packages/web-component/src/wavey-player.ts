// <wavey-player> — Drop-in zero-framework Shadow DOM Web Component for Wavey ultra-low-latency streams.
// Usage:
//   <script src="wavey-player.iife.js"></script>
//   <wavey-player api="https://api.wavey.io" token="..." transport="auto" edges="lon-edge-1,tok-edge-1" title="Studio A — Live"></wavey-player>

import {
  WaveyPlayerEngine,
  type AudioMeterFrame,
  type SignalPathTelemetry,
  type TransportPreference,
} from '@wavey/player-engine';

const STYLES = `
:host {
  display: block;
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  color: #e5e7eb;
  --bg: #080c18;
  --panel: #0f1629;
  --border: rgba(148, 163, 184, 0.16);
  --accent: #38bdf8;
  --emerald: #10b981;
  --amber: #f59e0b;
  --muted: #94a3b8;
}
.shell {
  background: radial-gradient(120% 100% at 0% 0%, rgba(56, 189, 248, 0.08), transparent 50%), var(--bg);
  border: 1px solid var(--border);
  border-radius: 16px;
  padding: 16px 18px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
}
.top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.title-wrap { min-width: 0; }
.title { font-size: 14px; font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sub { font-size: 11px; color: var(--muted); display: flex; align-items: center; gap: 8px; margin-top: 2px; }
.pill {
  font-size: 10px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase;
  padding: 2px 7px; border-radius: 999px; border: 1px solid rgba(56, 189, 248, 0.35);
  color: var(--accent); background: rgba(56, 189, 248, 0.1);
}
.pill.live { border-color: rgba(16, 185, 129, 0.45); color: var(--emerald); background: rgba(16, 185, 129, 0.12); }
.pill.udp { border-color: rgba(245, 158, 11, 0.45); color: var(--amber); background: rgba(245, 158, 11, 0.12); }
.controls { display: flex; align-items: center; gap: 8px; }
button.play {
  width: 40px; height: 40px; border-radius: 999px; border: 0; cursor: pointer;
  background: linear-gradient(135deg, #38bdf8, #0ea5e9); color: #04101d; font-weight: 700; font-size: 14px;
  display: grid; place-items: center; transition: transform 0.12s ease;
}
button.play:hover { transform: scale(1.04); }
button.ghost {
  background: rgba(255, 255, 255, 0.04); border: 1px solid var(--border); color: var(--muted);
  border-radius: 8px; padding: 6px 10px; font-size: 11px; cursor: pointer;
}
button.ghost:hover { color: #fff; border-color: rgba(56, 189, 248, 0.4); }
canvas {
  width: 100%; height: 62px; display: block; margin-top: 12px; border-radius: 10px;
  background: rgba(4, 8, 18, 0.85); border: 1px solid rgba(148, 163, 184, 0.1);
}
.hud {
  margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border);
  display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px;
  font-size: 11px;
}
.metric { background: rgba(255, 255, 255, 0.025); border-radius: 8px; padding: 6px 8px; }
.metric .k { color: var(--muted); font-size: 10px; text-transform: uppercase; letter-spacing: 0.04em; }
.metric .v { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; color: #f8fafc; margin-top: 2px; }
.err { color: #f87171; font-size: 11px; margin-top: 8px; display: none; }
`;

export class WaveyPlayerElement extends HTMLElement {
  static observedAttributes = ['api', 'token', 'stream', 'transport', 'region', 'edges', 'title', 'loopback', 'hls-url', 'rtc-url'];

  private readonly engine = new WaveyPlayerEngine();
  private readonly root: ShadowRoot;
  private videoCanvas: HTMLCanvasElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private playing = false;
  private lastMeter: AudioMeterFrame | null = null;
  private hudOpen = true;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: 'open' });
    this.render();
    this.bindEngine();
  }

  disconnectedCallback(): void {
    this.engine.stop();
  }

  attributeChangedCallback(): void {
    const titleEl = this.root.querySelector('.title');
    if (titleEl) titleEl.textContent = this.getAttribute('title') || 'Wavey Live';
  }

  async play(): Promise<void> {
    this.setError('');
    const token = this.getAttribute('token')?.trim();
    const hlsUrl = this.getAttribute('hls-url')?.trim();
    const rtcUrl = this.getAttribute('rtc-url')?.trim();
    const isLoopback = this.hasAttribute('loopback') || (!token && !hlsUrl && !rtcUrl);
    const pref = (this.getAttribute('transport') as TransportPreference) || 'auto';
    const edgesAttr = this.getAttribute('edges');
    const edges = edgesAttr ? edgesAttr.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

    if (this.videoCanvas) this.engine.setVideoCanvas(this.videoCanvas);

    try {
      if (hlsUrl) {
        if (this.videoCanvas) this.videoCanvas.style.display = 'block';
        await this.engine.connectDirectLlHls(hlsUrl, { canvas: this.videoCanvas });
      } else if (rtcUrl) {
        if (this.videoCanvas) this.videoCanvas.style.display = 'block';
        await this.engine.connectDirectWebRtcUdp(rtcUrl, { canvas: this.videoCanvas });
      } else if (isLoopback) {
        await this.engine.startLoopback({
          transportLabel: pref === 'auto' ? 'webtransport' : pref,
          edgeNode: edges?.[0] ?? 'lon-edge-1',
          edgeRegion: this.getAttribute('region') ?? 'gb-lon',
        });
      } else if (token) {
        await this.engine.connect({
          apiUrl: this.getAttribute('api') || 'https://api.wavey.io',
          token,
          transport: pref,
          ...(this.getAttribute('stream') ? { stream: this.getAttribute('stream')! } : {}),
          ...(this.getAttribute('region') ? { region: this.getAttribute('region')! } : {}),
          ...(edges?.length ? { edges } : {}),
        });
      }
      this.playing = true;
      this.updateButton();
    } catch (err) {
      this.setError(err instanceof Error ? err.message : String(err));
    }
  }

  stop(): void {
    this.engine.stop();
    this.playing = false;
    this.updateButton();
  }

  private render(): void {
    const title = this.getAttribute('title') || 'Wavey Live';
    this.root.innerHTML = `
      <style>${STYLES}</style>
      <div class="shell">
        <div class="top">
          <div class="title-wrap">
            <div class="title">${title}</div>
            <div class="sub">
              <span class="pill" id="badge-state">READY</span>
              <span class="pill udp" id="badge-transport">AUTO UDP</span>
              <span id="badge-edge">48 kHz</span>
            </div>
          </div>
          <div class="controls">
            <button class="ghost" id="btn-resync" title="Jump to live edge">Live</button>
            <button class="ghost" id="btn-hud" title="Toggle Signal Path HUD">Signal</button>
            <button class="play" id="btn-play" aria-label="Play">&#9654;</button>
          </div>
        </div>
        <canvas id="video-stage" width="640" height="360" style="display:none;height:auto;aspect-ratio:16/9;margin-top:12px;"></canvas>
        <canvas id="audio-meter" width="640" height="124"></canvas>
        <div class="hud" id="hud">
          <div class="metric"><div class="k">Glass-to-Ear</div><div class="v" id="m-lat">—</div></div>
          <div class="metric"><div class="k">Buffer</div><div class="v" id="m-buf">—</div></div>
          <div class="metric"><div class="k">Edge Node</div><div class="v" id="m-edge">—</div></div>
          <div class="metric"><div class="k">Codec</div><div class="v" id="m-codec">—</div></div>
          <div class="metric"><div class="k">Loudness</div><div class="v" id="m-lufs">—</div></div>
          <div class="metric"><div class="k">Underruns / FEC</div><div class="v" id="m-qoe">0 / 0</div></div>
        </div>
        <div class="err" id="err"></div>
      </div>
    `;
    this.videoCanvas = this.root.getElementById('video-stage') as HTMLCanvasElement | null;
    this.canvas = this.root.getElementById('audio-meter') as HTMLCanvasElement | null;
    this.root.getElementById('btn-play')?.addEventListener('click', () => {
      if (this.playing) this.stop();
      else void this.play();
    });
    this.root.getElementById('btn-resync')?.addEventListener('click', () => this.engine.resync());
    this.root.getElementById('btn-hud')?.addEventListener('click', () => {
      this.hudOpen = !this.hudOpen;
      const hud = this.root.getElementById('hud');
      if (hud) hud.style.display = this.hudOpen ? 'grid' : 'none';
    });
  }

  private bindEngine(): void {
    this.engine.on({
      state: (s) => {
        const el = this.root.getElementById('badge-state');
        if (el) {
          el.textContent = s.toUpperCase();
          el.classList.toggle('live', s === 'playing');
        }
        this.dispatchEvent(new CustomEvent('wavey-state', { detail: { state: s } }));
      },
      telemetry: (t) => this.updateTelemetry(t),
      meter: (m) => {
        this.lastMeter = m;
        this.drawSpectrum(m);
      },
      error: (e) => this.setError(e.message),
    });
  }

  private updateTelemetry(t: SignalPathTelemetry): void {
    const set = (id: string, v: string) => {
      const el = this.root.getElementById(id);
      if (el) el.textContent = v;
    };
    set('badge-transport', (t.transport ?? 'auto').toUpperCase());
    set('badge-edge', `${t.edgeNode} · ${(t.sampleRate / 1000).toFixed(0)} kHz`);
    set('m-lat', t.latencyMs !== null ? `${t.latencyMs} ms` : `${t.bufferMs} ms buf`);
    set('m-buf', `${t.bufferMs} / ${t.targetMs} ms`);
    set('m-edge', `${t.edgeNode} (${t.edgeRegion})`);
    set('m-codec', t.video ? `${t.video.codec} ${t.video.width}x${t.video.height}@${t.video.fps}fps` : `${t.codec.toUpperCase()} · ${t.bitrateKbps} kbps`);
    if (t.video && t.video.decodedFrames > 0 && this.videoCanvas) {
      this.videoCanvas.style.display = 'block';
    }
    set('m-lufs', this.lastMeter ? `${this.lastMeter.lufs.toFixed(1)} LUFS` : '—');
    set('m-qoe', `${t.underruns} / ${t.raptorqRepairs}`);
    this.dispatchEvent(new CustomEvent('wavey-telemetry', { detail: t }));
  }

  private drawSpectrum(m: AudioMeterFrame): void {
    const c = this.canvas;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;
    const w = c.width;
    const h = c.height;
    ctx.clearRect(0, 0, w, h);

    const n = m.bands.length;
    const gap = 4;
    const barW = (w - gap * (n + 1)) / n;
    for (let i = 0; i < n; i++) {
      const val = m.bands[i] ?? 0;
      const barH = Math.max(4, val * (h - 24));
      const x = gap + i * (barW + gap);
      const y = h - 14 - barH;
      const grad = ctx.createLinearGradient(0, y, 0, h - 14);
      grad.addColorStop(0, '#38bdf8');
      grad.addColorStop(1, '#10b981');
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, barW, barH);
    }

    // Stereo peak bars along bottom
    const normL = Math.max(0, Math.min(1, (m.peakL + 60) / 60));
    const normR = Math.max(0, Math.min(1, (m.peakR + 60) / 60));
    ctx.fillStyle = 'rgba(148,163,184,0.2)';
    ctx.fillRect(8, h - 9, w / 2 - 12, 3);
    ctx.fillRect(w / 2 + 4, h - 9, w / 2 - 12, 3);
    ctx.fillStyle = normL > 0.92 ? '#f59e0b' : '#10b981';
    ctx.fillRect(8, h - 9, (w / 2 - 12) * normL, 3);
    ctx.fillStyle = normR > 0.92 ? '#f59e0b' : '#38bdf8';
    ctx.fillRect(w / 2 + 4, h - 9, (w / 2 - 12) * normR, 3);
  }

  private updateButton(): void {
    const btn = this.root.getElementById('btn-play');
    if (btn) btn.innerHTML = this.playing ? '&#9632;' : '&#9654;';
  }

  private setError(msg: string): void {
    const el = this.root.getElementById('err');
    if (!el) return;
    el.textContent = msg;
    el.style.display = msg ? 'block' : 'none';
  }
}

export function registerWaveyPlayer(tagName = 'wavey-player'): void {
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, WaveyPlayerElement);
  }
}
