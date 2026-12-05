# Wavey Theatre & Ultra-Low-Latency Player (`wavey-theatre`)

Wavey's custom lowest-latency media player engine, drop-in `<wavey-player>` Web Component, and **Wavey Theatre** live venue app — built specifically for **Wavey** & **Needletail** media delivery.

## Lowest-Latency Transport Stack

Zero `hls.js`, zero MSE multi-second buffers. `@wavey/player-engine` automatically negotiates the lowest-latency transport available for the listener's browser and network:

| Priority | Transport | Wire Protocol | Typical Glass-to-Ear | Browser Support |
| :---: | :--- | :--- | :---: | :--- |
| **1** | **WebTransport (`webtransport`)** | HTTP/3 QUIC unreliable datagrams (`AEP1`/`RQD2` + RaptorQ FEC + `NTL1` ticket) | **10–25 ms** | Chrome, Edge, Firefox |
| **2** | **WebRTC Unreliable UDP (`webrtc-udp`)** | Unordered, zero-retransmit `RTCDataChannel` (`ordered: false, maxRetransmits: 0`, WHEP SDP) carrying raw `AEP1`/`RQD2` datagrams | **15–35 ms** | Safari, Firefox, Chrome, iOS |
| **3** | **Custom Needletail LL-HLS (`ll-hls`)** | RFC 8216bis blocking reload (`_HLS_msn`/`_HLS_part`), SoundKit `SKT2` / fMP4 / PCM demux, instant live-edge `resync()`, HTTP 410 drain failover | **60–150 ms** | Every browser & proxy |

## Dedicated Opus & Lossless Audio Engine

- **1 ms Opus Custom** (48 / 64 / 72 samples @ 48 kHz via SoundKit Opus WASM `Decoder.newCustom`)
- **Standard Opus** (2.5–20 ms via Opus WASM or WebCodecs `AudioDecoder`)
- **Lossless 24-bit / 48 kHz PCM & FLAC**
- **Packet Loss Concealment (PLC):** Smooth exponential tail decay on dropped UDP datagrams so packet loss never clicks
- **Real-Time AudioWorklet Metering:** True-Peak dBFS, RMS, momentary LUFS, stereo phase correlation, 32-band harmonic spectrum, and 48 kHz sample-accurate PTS clock marks emitted directly from the audio thread

## Packages & App

| Path | Package | Description |
| :--- | :--- | :--- |
| [`packages/engine`](packages/engine) | `@wavey/player-engine` | Core AEP1/RQD2 parser, WebTransport, WebRTC Unreliable UDP, Custom LL-HLS, Opus/1 ms player, AudioWorklet metering |
| [`packages/web-component`](packages/web-component) | `@wavey/player` | Zero-framework `<wavey-player>` Custom Element (ESM + minified single-file IIFE) with live Signal Path HUD |
| [`apps/theatre`](apps/theatre) | `@wavey/theatre` | Full-screen Wavey Theatre web app: 60 fps audio-reactive stage, Signal Path Lens, live 11-region edge pinning, Same-Beat 48 kHz PTS room, and one-click Studio AEP1 Loopback |

## Quickstart

### Drop-in `<wavey-player>` embed

```html
<script src="wavey-player.iife.js"></script>
<wavey-player
  api="https://api.wavey.io"
  token="YOUR_LISTENER_JWT"
  transport="auto"
  edges="lon-edge-1,tok-edge-1"
  title="Studio A — Live"
></wavey-player>
```

### Run Wavey Theatre locally

```sh
npm install
npm test
npm run build
npm run dev:theatre
```

## License

MIT — Copyright (c) 2026 Wavey AI.
