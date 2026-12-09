# Wavey Theatre & Engine — Engineering Decision Log

Chronological record of architectural decisions, root-cause findings, and live hardware-verified tuning across `@wavey/player-engine` and `apps/theatre`.

---

## 2026-12-09 — iPhone 18 Pro Max (iOS Safari) Optimization & WebGPU Presentation

### 1. Disable Broken HTTP/3 (`--edge-http3`) on Live Needletail Edges
- **Context:** iPhone Safari could connect once to an edge, then failed on every subsequent load/stream for 24 hours.
- **Root Cause (verified via live Web Inspector on iPhone 18 Pro Max):** `lon-edge-1` advertised `alt-svc: h3=":19444"; ma=86400`. After Safari upgraded to HTTP/3, `av-mesh`'s HTTP/3 handler returned `HTTP 200` with `0` bytes for gzip-compressed `stream.m3u8` (while uncompressed `init.mp4` returned 1,116 bytes and HTTP/2 edges returned 11–14 KB playlists).
- **Decision:** Disabled `--edge-http3` and `--edge-webtransport` on all active edges (`lon-edge-1`, `new-edge-1`, `fre-edge-1`), serving clean TLS 1.3 HTTP/2 LL-HLS.
- **Result:** `lon-edge-1` immediately returned full `11,083`-byte `#EXTM3U` playlists on iPhone Safari.

### 2. Zero-Copy WebGPU `importExternalTexture` + Custom 5-Tap CAS Sharpening Kernel
- **Context:** 2D Canvas `drawImage(VideoFrame)` at `3840×2160` on iPhone Safari rasterized 8.3 MP/frame, producing `158–209 ms` paint/decode latency, `2–10 fps`, and 63% dropped frames.
- **Decision:** Implemented a zero-copy WebGPU renderer (`navigator.gpu` + `device.importExternalTexture({ source: frame })`) directly in `WaveyVideoPlayer` (`packages/engine/src/video/video-player.ts`), with:
  - A custom 5-tap FidelityFX-style Contrast-Adaptive Sharpening (CAS) WGSL fragment kernel (`sharpness = 0.14` when downscaling to mobile Retina, `0.06` at 1:1).
  - Canvas backing store capped to CSS viewport × `min(devicePixelRatio, 2)` (so mobile renders crisp Retina pixels without 8.3 MP GPU waste; desktop 4K monitors keep full `3840×2160`).
  - Automatic fallback to Canvas 2D when WebGPU is unavailable (never locks canvas to 2D while async WebGPU init is in flight).
- **Result (measured on iPhone 18 Pro Max):** `paintMs` p50 `0 ms`, p95 `1 ms`, max `1 ms`; `0` rAF main-thread stalls > 25 ms.

### 3. Phase-Locked VSync Video Pacer & 15 FPS Cap Removal
- **Context:** Live iPhone profiling exposed two presentation bugs:
  1. `queuePressureBreak` (`>= 65 ms`) and eviction paint (`>= 80 ms`) hard-capped 4K playback to `15 fps` whenever audio buffer exceeded `120 ms` (dropping 100 of every 250 decoded frames).
  2. NETINT Quadra fMP4 streams carry a steady `+340..+436 ms` container PTS offset between video and audio, causing `Math.abs(driftMs) > 250` (`skewBreak`) to fire on 100% of frames—disabling pacing and painting raw Wi-Fi bursts directly to screen.
- **Decision:**
  - Kept 4K/1080p decoded GPU surface queue strictly capped at `<= 3` frames (prevents Apple VideoToolbox surface starvation), while lowering queue-pressure paint cadence to `28 ms` (`~35 fps` ceiling).
  - Added automatic steady-state container PTS-offset calibration (`steadySkewUs`) with gentle `0.04` PLL centering (`|residual| > 25 ms`), late-drop threshold raised to `-85 ms`, and a `22 ms` anti-burst VSync guard.
- **Result:** Locked `24–25 fps` with smooth VSync cadence and eliminated `83–84 ms` double-frame drops.

### 4. Mobile Auto-ABR Cap (`1080p`), Seamless Pre-Fetched ABR Switch, & Wi-Fi DTIM Shield
- **Context:**
  - Desktop locks manual `4K` (`defaultManual: 'highest'`), but forcing 12–25 Mbps 4K on mobile choked cellular and triggered `209 ms` B-frame pyramid decode lag (`16 fps`) when Auto-ABR upgraded from 1080p (`4.4 ms` zero-B-frame NETINT Quadra decode) to 4K on a 440px phone screen.
  - Mid-stream ABR switches previously aborted the active rendition and hard-reset the audio worklet before fetching the next playlist, causing audio dropouts and falsely inflating `targetMs` to `575 ms`.
  - iPhone Wi-Fi DTIM sleep intervals produced periodic `83–122 ms` part arrival gaps that drained a `75 ms` audio buffer.
- **Decision:**
  - Added `maxAutoHeight` to `AbrController` (`packages/engine/src/abr.ts`); mobile (`<= 900px`) starts directly on `1080p` (`initialBps: 8_500_000`, `maxAutoHeight: 1080`, `4.3–4.8 ms` decode) while manual `4K` remains one tap away in Versions.
  - Pre-fetch target rendition playlist in `CustomLlHlsLane` (`packages/engine/src/transports/ll-hls.ts`) before aborting old rendition; use gentle audio `trim` + 2 s ABR switch grace window in `WaveyPlayerEngine` (`packages/engine/src/engine.ts`).
  - Added a `105 ms` Adaptive LL-HLS floor on coarse-pointer mobile devices (keeping desktop at `75 ms`) + tightened Adaptive buffer recipes (`75 ms` HLS / `32 ms` UDP floor, `5–8 s` calm relaxation, 3-gear catch-up `1.006x` / `1.015x` / `1.035x`).
- **Result (measured on iPhone 18 Pro Max):** `underruns: 0`, `targetMs: 105 ms` steady, `decodeLatencyMs: 4.3–4.8 ms`, `latText: 333 ms` flat.

### 5. iOS Safari Audio Unlock, Bitneedle Floating Pill Mobile UI, Portrait Fullscreen, & Viewer Telemetry
- **Decision:**
  - Switched global audio-unlock listener from `pointerdown` (ignored by iOS Safari `AudioContext.resume()`) to `touchend` / `click` with synchronous 1-sample silent buffer unlock and `navigator.audioSession.type = 'playback'` (plays even with hardware mute switch on).
  - Redesigned mobile Theatre (`<= 900px`) with Bitneedle-style frosted glass floating pills (`WAVEY` nav pill, format/4K/FPS/edge telemetry pill, LL-HLS/Native + Ultra/Adapt/Stable pill, floating bottom transport + full-width 30s DVR dock) with 4.5 s tap-to-reveal auto-hide and eye pin toggle.
  - Fullscreen button on tall portrait viewports (`height/width >= 1.3`) toggles centered 90°-rotated full-bleed landscape cinema mode and immediately hides all menus (auto-exits on physical landscape rotation).
  - Added one-click **Send metrics** button posting live playback telemetry to `POST https://api.wavey.io/v1/telemetry/report` (stored in D1, viewable at `GET /v1/admin/viewer-reports?format=html`).

### 6. Automatic NTL1 Ticket Refresh on HTTP 401/403 (30-Minute Soak Fix)
- **Context:** After 30 continuous minutes on iPhone 18 Pro Max (`45,138` decoded frames, `99.0%` rendered, `24.0 MiB` flat back-cache, `0` rAF stalls), the signed NTL1 edge ticket (`ttlS: 1800`) expired. `directBlockingPartsLoop` fell into `if (!res.ok || !bytes)` and spun at `~330 req/s`, flooding `onLoss(1)` and freezing video while `state` stayed `"playing"`.
- **Decision:**
  - Added `AbrController.updateVariantUris()` (`packages/engine/src/abr.ts`) and `refreshAuthFromMaster()` in `CustomLlHlsLane` (`packages/engine/src/transports/ll-hls.ts`): on HTTP `401`/`403`, re-fetch `master.m3u8` to mint fresh signed tickets, swap active variant/part suffixes in-place, and resume seamlessly at the live edge with zero freeze and zero spin-loop.
  - Added retry backoff guard to `if (!res.ok || !bytes)` so unexpected HTTP errors can never spin-loop `onLoss`.
  - Added unit test verifying transparent `401` recovery (`37/37` tests passing).
