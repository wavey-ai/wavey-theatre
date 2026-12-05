// Shared types for @wavey/player-engine: transports, codecs, metering, and Signal Path HUD.

export type TransportKind = 'webtransport' | 'webrtc-udp' | 'll-hls' | 'loopback';

export type TransportPreference = 'auto' | 'webtransport' | 'webrtc-udp' | 'll-hls';

export type BufferProfile = 'ultra-low' | 'adaptive' | 'stable';

export type CodecKind = 'opus-custom' | 'opus' | 'flac' | 'pcm' | 'aac';

export type PlayerState = 'idle' | 'connecting' | 'buffering' | 'playing' | 'moving' | 'stopped' | 'failed';

export interface WebTransportLaneInfo {
  url: string;
  cert_hashes?: string[];
  aep1_session_id?: string;
}

export interface WebRtcUdpLaneInfo {
  /** WHEP-compatible SDP offer/answer endpoint for an unreliable/unordered RTCDataChannel carrying AEP1 datagrams. */
  url: string;
  ice_servers?: RTCIceServer[];
  aep1_session_id?: string;
  channel_label?: string;
}

export interface HlsLaneInfo {
  url: string;
}

export interface EdgeCandidate {
  node: string;
  region: string;
  site: string;
  distance_km: number | null;
  load: number;
  lanes: {
    wt?: WebTransportLaneInfo;
    rtc?: WebRtcUdpLaneInfo;
    hls?: HlsLaneInfo;
  };
}

export interface StreamFormat {
  id: string;
  name: string;
  codec: CodecKind;
  frame_us: number;
  bitrate: number;
  channels: 1 | 2;
  sample_rate: number;
}

export interface ListenSession {
  session_id: string;
  stream: StreamFormat;
  edges: EdgeCandidate[];
  stats_url: string;
  stats_key: string;
  stats_interval_s: number;
  ttl_s: number;
  server_time_ms?: number;
  edge_ticket?: string;
}

export interface AudioMeterFrame {
  /** Left & right peak in dBFS (-96..0). */
  peakL: number;
  peakR: number;
  /** Left & right RMS in dBFS (-96..0). */
  rmsL: number;
  rmsR: number;
  /** Short-term approximate loudness (LUFS). */
  lufs: number;
  /** Stereo phase correlation (-1..+1). */
  correlation: number;
  /** 32 normalized energy bands (0..1) for audio-reactive Theatre visuals. */
  bands: number[];
}

export interface AbrVariantInfo {
  index: number;
  label: string;
  width?: number;
  height?: number;
  bandwidth: number;
  frameRate?: number;
  uri: string;
}

export interface AbrTelemetry {
  mode: 'auto' | 'manual';
  selectedIndex: number | null;
  activeIndex: number;
  estimatedBps: number;
  variants: AbrVariantInfo[];
}

export interface DvrTelemetry {
  /** Maximum supported back-cache / timeshift window in seconds (default 30). */
  maxWindowSec: number;
  /** Currently seekable back-cache depth behind live in seconds (0..maxWindowSec). */
  availableSec: number;
  /** Current playback position behind live edge in seconds (0 = live edge). */
  behindLiveSec: number;
  /** True while playing back behind the live edge. */
  timeshifted: boolean;
  /** True when the engine dynamically switched from live UDP into LL-HLS mode for timeshift. */
  dynamicHlsActive: boolean;
}

export interface SignalPathTelemetry {
  state: PlayerState;
  transport: TransportKind | null;
  edgeNode: string;
  edgeRegion: string;
  edgeSite: string;
  codec: CodecKind;
  sampleRate: number;
  channels: 1 | 2;
  frameUs: number;
  bitrateKbps: number;
  /** Estimated glass-to-ear latency in ms (API clock-corrected when available). */
  latencyMs: number | null;
  /** Current playout ring buffer depth in ms. */
  bufferMs: number;
  /** Adaptive target buffer in ms. */
  targetMs: number;
  /** Active buffering recipe ('ultra-low' | 'adaptive' | 'stable'). */
  bufferProfile?: BufferProfile;
  /** Inter-packet arrival jitter estimate in ms. */
  jitterMs: number;
  /** Cumulative underruns since play started. */
  underruns: number;
  /** Cumulative packets recovered via RaptorQ FEC. */
  raptorqRepairs: number;
  /** Cumulative lost source packets/parts. */
  lostUnits: number;
  /** Cumulative decoded audio frames played. */
  playedFrames: number;
  /** Current 48 kHz sample PTS of audio reaching the speakers (for Same-Beat sync). */
  playingPtsSamples: number;
  /** Live bytes per second arriving from the active transport. */
  kbpsIn: number;
  /** Whether the active transport is using unreliable UDP datagrams (WebTransport or WebRTC UDP). */
  isUnreliableUdp: boolean;
  /** 30-second rolling back-cache / DVR scrub telemetry. */
  dvr?: DvrTelemetry;
  /** Multivariant ABR ladder & active rendition telemetry (when master.m3u8 has multiple renditions). */
  abr?: AbrTelemetry;
  /** Live video decode/render stats when a video track is active. */
  video?: {
    codec: string;
    width: number;
    height: number;
    decodedFrames: number;
    renderedFrames: number;
    droppedFrames: number;
    waitingForKeyframe: boolean;
    avDriftMs: number;
    fps: number;
    decodeLatencyMs: number;
  };
}

export interface DecodedPcmFrame {
  /** Planar Float32 channels (length = channels, each array length = frames). */
  channels: Float32Array[];
  sampleRate: number;
  frames: number;
  /** Publisher wall-clock Unix ms, when known. */
  publishedMs?: number;
  /** 48 kHz sample PTS for Same-Beat Theatre synchronization. */
  ptsSamples?: number;
}
