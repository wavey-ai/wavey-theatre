// Dedicated Ultra-Low-Latency Opus & 1 ms Opus Custom Player (+ Lossless PCM & FLAC).
// Automatically selects SoundKit Opus WASM (supporting 1 ms 48-sample Opus Custom frames)
// or WebCodecs AudioDecoder, with built-in Packet Loss Concealment (PLC) fade smoothing.

import { AudioSampleFormat } from '../aep1';
import { buildFlacStreamInfo } from '../soundkit-v2';
import type { CodecKind, DecodedPcmFrame } from '../types';
import type { EncodedAudioUnit } from '../transports/transport';

export interface OpusWasmDecodeResult {
  readonly output: Int16Array;
  readonly decodedSize: number;
  free?(): void;
}

export interface OpusWasmDecoderInstance {
  dec_frame(packet: Uint8Array): OpusWasmDecodeResult;
  /** Optional SoundKit full 32-bit float interleaved decode (avoids Int16 quantization). */
  dec_frame_f32?(packet: Uint8Array): Float32Array;
  /** Optional SoundKit/libopus native Packet Loss Concealment (PLC). */
  dec_lost?(): OpusWasmDecodeResult;
  free?(): void;
}

export interface OpusWasmModule {
  Decoder: {
    new (channels: number, sampleRate: number, frameSize: number): OpusWasmDecoderInstance;
    /** Present in SoundKit opus-custom-1ms WASM builds for 48/64/72-sample frames at 48 kHz. */
    newCustom?(channels: number, frameSize: number): OpusWasmDecoderInstance;
  };
}

export interface FlacWasmDecoderInstance {
  decodeInterleavedI32(packet: Uint8Array): Int32Array;
  free?(): void;
}

export interface FlacWasmModule {
  WasmFlacFrameDecoder: {
    new (sampleRate: number, channels: number, bitsPerSample: number, frameSize: number): FlacWasmDecoderInstance;
  };
}

export interface OpusPlayerOptions {
  codec: CodecKind;
  sampleRate: number;
  channels: 1 | 2;
  frameSamples: number;
  opusWasm?: OpusWasmModule;
  flacWasm?: FlacWasmModule;
  /** Optional streaming callback invoked directly from WebCodecs AudioDecoder output (avoids per-frame flush stalls). */
  onDecoded?: (frame: DecodedPcmFrame) => void;
}

function buildAacAudioSpecificConfig(sampleRate: number, channels: 1 | 2): Uint8Array {
  // ISO 14496-3 AudioSpecificConfig: audioObjectType (5 bits = 2 AAC-LC),
  // samplingFrequencyIndex (4 bits), channelConfiguration (4 bits), frameLength/core/ext (3 bits = 0)
  const FREQ_TABLE = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  let freqIdx = FREQ_TABLE.indexOf(sampleRate);
  if (freqIdx < 0) freqIdx = 3; // default 48000 Hz
  const aot = 2; // AAC-LC
  const ch = channels === 1 ? 1 : 2;
  const b0 = ((aot & 0x1f) << 3) | ((freqIdx >> 1) & 0x07);
  const b1 = ((freqIdx & 0x01) << 7) | ((ch & 0x0f) << 3);
  return new Uint8Array([b0, b1]);
}

function stripAdtsIfPresent(data: Uint8Array): Uint8Array {
  if (data.byteLength > 7 && data[0] === 0xff && (data[1]! & 0xf0) === 0xf0) {
    const hasCrc = (data[1]! & 0x01) === 0;
    const hdrLen = hasCrc ? 9 : 7;
    if (data.byteLength > hdrLen) return data.subarray(hdrLen);
  }
  return data;
}

export class WaveyAudioDecoder {
  private readonly opts: OpusPlayerOptions;
  private wasmDec: OpusWasmDecoderInstance | undefined;
  private flacWasmDec: FlacWasmDecoderInstance | undefined;
  private webCodecsDec: AudioDecoder | undefined;
  private webCodecsCtor: typeof AudioDecoder | undefined;
  private webCodecsConfig: AudioDecoderConfig | undefined;
  private webCodecsConfigKey = '';
  private activeSampleRate: number;
  private activeChannels: 1 | 2;
  private pendingFrames: DecodedPcmFrame[] = [];
  private metaByTimestamp = new Map<number, { publishedMs?: number; ptsSamples?: number }>();
  private lastTail: Float32Array[];
  private timestampUs = 0;
  private closed = false;

  constructor(opts: OpusPlayerOptions) {
    this.opts = opts;
    this.activeSampleRate = opts.sampleRate;
    this.activeChannels = opts.channels;
    this.lastTail = Array.from({ length: opts.channels }, () => new Float32Array(Math.min(64, Math.max(8, opts.frameSamples))));
  }

  /** Initializes the lowest-latency decoder backend available for this codec. */
  async init(): Promise<'pcm' | 'opus-wasm-custom' | 'opus-wasm' | 'flac-wasm' | 'webcodecs'> {
    if (this.opts.codec === 'pcm') return 'pcm';

    if (this.opts.codec === 'flac' && this.opts.flacWasm?.WasmFlacFrameDecoder) {
      this.flacWasmDec = new this.opts.flacWasm.WasmFlacFrameDecoder(
        this.opts.sampleRate,
        this.opts.channels,
        24,
        this.opts.frameSamples,
      );
      return 'flac-wasm';
    }

    if (this.opts.codec === 'opus-custom') {
      if (!this.opts.opusWasm?.Decoder.newCustom) {
        throw new Error('1 ms opus-custom requires SoundKit opusWasm module (Decoder.newCustom)');
      }
      this.wasmDec = this.opts.opusWasm.Decoder.newCustom(this.opts.channels, this.opts.frameSamples);
      return 'opus-wasm-custom';
    }

    if (this.opts.codec === 'opus' && this.opts.opusWasm) {
      this.wasmDec = new this.opts.opusWasm.Decoder(this.opts.channels, this.opts.sampleRate, this.opts.frameSamples);
      return 'opus-wasm';
    }

    const AD = (globalThis as { AudioDecoder?: typeof AudioDecoder }).AudioDecoder;
    if (!AD) {
      throw new Error(`No decoder available for ${this.opts.codec} (provide opusWasm or a browser with WebCodecs AudioDecoder)`);
    }

    const config = this.buildWebCodecsConfig(this.opts.sampleRate, this.opts.channels);
    const support = await AD.isConfigSupported(config);
    if (!support.supported) {
      throw new Error(`WebCodecs AudioDecoder does not support ${config.codec}`);
    }

    this.webCodecsCtor = AD;
    this.configureWebCodecs(AD, this.opts.sampleRate, this.opts.channels);
    return 'webcodecs';
  }

  private buildWebCodecsConfig(sampleRate: number, channels: 1 | 2, audioConfig?: Uint8Array): AudioDecoderConfig {
    const codecStr = this.opts.codec === 'flac' ? 'flac' : this.opts.codec === 'aac' ? 'mp4a.40.2' : 'opus';
    const description =
      audioConfig && audioConfig.byteLength > 0
        ? audioConfig
        : this.opts.codec === 'flac'
          ? buildFlacStreamInfo(sampleRate, channels, 24, this.opts.frameSamples)
          : this.opts.codec === 'aac'
            ? buildAacAudioSpecificConfig(sampleRate, channels)
            : undefined;
    return {
      codec: codecStr,
      sampleRate,
      numberOfChannels: channels,
      ...(description ? { description } : {}),
    };
  }

  private webCodecsKey(sampleRate: number, channels: 1 | 2, audioConfig?: Uint8Array): string {
    if (!audioConfig || audioConfig.byteLength === 0) return `${sampleRate}:${channels}:default`;
    let hash = 2166136261;
    for (let i = 0; i < audioConfig.byteLength; i++) {
      hash ^= audioConfig[i]!;
      hash = Math.imul(hash, 16777619);
    }
    return `${sampleRate}:${channels}:${audioConfig.byteLength}:${hash >>> 0}`;
  }

  private configureWebCodecs(AD: typeof AudioDecoder, sampleRate: number, channels: 1 | 2, audioConfig?: Uint8Array): void {
    try {
      this.webCodecsDec?.close();
    } catch {
      // ignore
    }
    this.metaByTimestamp.clear();
    const config = this.buildWebCodecsConfig(sampleRate, channels, audioConfig);
    this.webCodecsConfig = config;
    this.webCodecsConfigKey = this.webCodecsKey(sampleRate, channels, audioConfig);
    this.activeSampleRate = sampleRate;
    this.activeChannels = channels;

    const dec = new AD({
      output: (audioData: AudioData) => {
        const chCount = Math.min(2, audioData.numberOfChannels);
        const frames = audioData.numberOfFrames;
        const sr = audioData.sampleRate || this.activeSampleRate || this.opts.sampleRate;
        const ts = audioData.timestamp;
        const channelsOut: Float32Array[] = [];
        for (let c = 0; c < chCount; c++) {
          const buf = new Float32Array(frames);
          audioData.copyTo(buf, { planeIndex: c, format: 'f32-planar' });
          channelsOut.push(buf);
        }
        audioData.close();
        this.rememberTail(channelsOut);
        const meta = this.metaByTimestamp.get(ts);
        if (meta !== undefined) {
          this.metaByTimestamp.delete(ts);
        }
        const decoded: DecodedPcmFrame = {
          channels: channelsOut,
          sampleRate: sr,
          frames,
          ...(meta?.publishedMs !== undefined ? { publishedMs: meta.publishedMs } : {}),
          ...(meta?.ptsSamples !== undefined ? { ptsSamples: meta.ptsSamples } : {}),
        };
        if (this.opts.onDecoded) {
          this.opts.onDecoded(decoded);
        } else {
          this.pendingFrames.push(decoded);
        }
      },
      error: () => {
        // Automatically recover from corrupt/truncated AAC/Opus packets instead of leaving AudioDecoder dead forever.
        if (this.closed || !this.webCodecsCtor || !this.webCodecsConfig) return;
        const prevCfg = this.webCodecsConfig;
        const prevDesc = prevCfg.description instanceof Uint8Array ? prevCfg.description : undefined;
        try {
          this.configureWebCodecs(this.webCodecsCtor, this.activeSampleRate, this.activeChannels, prevDesc);
        } catch {
          // Will retry on next decode() call
        }
      },
    });
    dec.configure(config);
    this.webCodecsDec = dec;
  }

  /** Fast synchronous decode path for WASM (FLAC / Opus 1ms) & PCM — zero per-frame Promise overhead. Returns null for async WebCodecs. */
  decodeSync(unit: EncodedAudioUnit): DecodedPcmFrame[] | null {
    if (unit.codec === 'pcm') {
      const pcm = decodeInterleavedPcm(unit.data, unit.channels, unit.pcmFormat ?? AudioSampleFormat.S24Le);
      this.rememberTail(pcm);
      return [
        {
          channels: pcm,
          sampleRate: unit.sampleRate,
          frames: pcm[0]?.length ?? 0,
          ...(unit.publishedMs !== undefined ? { publishedMs: unit.publishedMs } : {}),
          ...(unit.ptsSamples !== undefined ? { ptsSamples: unit.ptsSamples } : {}),
        },
      ];
    }

    if (this.flacWasmDec) {
      try {
        const i32 = this.flacWasmDec.decodeInterleavedI32(unit.data);
        const samplesPerCh = Math.floor(i32.length / unit.channels);
        if (samplesPerCh > 0) {
          const planar = deinterleaveInt24InI32(i32, unit.channels, samplesPerCh);
          this.rememberTail(planar);
          return [
            {
              channels: planar,
              sampleRate: unit.sampleRate,
              frames: samplesPerCh,
              ...(unit.publishedMs !== undefined ? { publishedMs: unit.publishedMs } : {}),
              ...(unit.ptsSamples !== undefined ? { ptsSamples: unit.ptsSamples } : {}),
            },
          ];
        }
      } catch {
        // Malformed/truncated frame over unreliable UDP: smoothly conceal without poisoning decoder state
      }
      return [this.conceal(unit.frames)];
    }

    if (this.wasmDec) {
      let planar: Float32Array[];
      let samplesPerCh: number;
      if (typeof this.wasmDec.dec_frame_f32 === 'function') {
        const interleaved = this.wasmDec.dec_frame_f32(unit.data);
        samplesPerCh = Math.floor(interleaved.length / unit.channels);
        planar = deinterleaveFloat32(interleaved, unit.channels, samplesPerCh);
      } else {
        const res = this.wasmDec.dec_frame(unit.data);
        samplesPerCh = res.decodedSize;
        planar = deinterleaveInt16(res.output, unit.channels, samplesPerCh);
        res.free?.();
      }
      this.rememberTail(planar);
      return [
        {
          channels: planar,
          sampleRate: unit.sampleRate,
          frames: samplesPerCh,
          ...(unit.publishedMs !== undefined ? { publishedMs: unit.publishedMs } : {}),
          ...(unit.ptsSamples !== undefined ? { ptsSamples: unit.ptsSamples } : {}),
        },
      ];
    }

    if (this.webCodecsDec && typeof EncodedAudioChunk !== 'undefined') {
      return null;
    }

    return [this.conceal(unit.frames)];
  }

  /** Decodes one encoded unit into planar Float32 audio frames. */
  async decode(unit: EncodedAudioUnit): Promise<DecodedPcmFrame[]> {
    const sync = this.decodeSync(unit);
    if (sync !== null) return sync;

    if (this.webCodecsDec && typeof EncodedAudioChunk !== 'undefined') {
      const wantKey = this.webCodecsKey(unit.sampleRate, unit.channels, unit.audioConfig);
      if (this.webCodecsCtor && (this.webCodecsDec.state !== 'configured' || wantKey !== this.webCodecsConfigKey)) {
        try {
          this.configureWebCodecs(this.webCodecsCtor, unit.sampleRate, unit.channels, unit.audioConfig);
        } catch {
          return [this.conceal(unit.frames)];
        }
      }
      if (!this.webCodecsDec || this.webCodecsDec.state !== 'configured') return [this.conceal(unit.frames)];
      const durationUs = Math.max(1, Math.round((unit.frames * 1_000_000) / unit.sampleRate));
      const ts = this.timestampUs;
      this.timestampUs += durationUs;
      this.metaByTimestamp.set(ts, {
        ...(unit.publishedMs !== undefined ? { publishedMs: unit.publishedMs } : {}),
        ...(unit.ptsSamples !== undefined ? { ptsSamples: unit.ptsSamples } : {}),
      });
      if (this.metaByTimestamp.size > 512) {
        const oldestKey = this.metaByTimestamp.keys().next().value;
        if (oldestKey !== undefined) this.metaByTimestamp.delete(oldestKey);
      }
      const payload = unit.codec === 'aac' ? stripAdtsIfPresent(unit.data) : unit.data;
      try {
        this.webCodecsDec.decode(
          new EncodedAudioChunk({
            type: 'key',
            timestamp: ts,
            duration: durationUs,
            data: payload,
          }),
        );
      } catch {
        this.metaByTimestamp.delete(ts);
        if (this.webCodecsCtor && !this.closed) {
          try {
            this.configureWebCodecs(this.webCodecsCtor, unit.sampleRate, unit.channels, unit.audioConfig);
          } catch {
            // ignore
          }
        }
        return [this.conceal(unit.frames)];
      }
      if (this.opts.onDecoded) {
        return [];
      }
      try {
        await this.webCodecsDec.flush();
      } catch {
        if (this.webCodecsCtor && !this.closed) {
          try {
            this.configureWebCodecs(this.webCodecsCtor, unit.sampleRate, unit.channels, unit.audioConfig);
          } catch {
            // ignore
          }
        }
        return [this.conceal(unit.frames)];
      }
      return this.pendingFrames.splice(0, this.pendingFrames.length);
    }

    return [this.conceal(unit.frames)];
  }

  /** Smooth Packet Loss Concealment (PLC): uses native SoundKit Opus CELT PLC when available, else tail-fade. */
  conceal(frames: number): DecodedPcmFrame {
    if (this.wasmDec && typeof this.wasmDec.dec_lost === 'function') {
      try {
        const res = this.wasmDec.dec_lost();
        const samplesPerCh = res.decodedSize;
        const planar = deinterleaveInt16(res.output, this.opts.channels, samplesPerCh);
        res.free?.();
        this.rememberTail(planar);
        return { channels: planar, sampleRate: this.opts.sampleRate, frames: samplesPerCh };
      } catch {
        // Fall through to waveform tail decay
      }
    }
    const out: Float32Array[] = [];
    for (let c = 0; c < this.opts.channels; c++) {
      const ch = new Float32Array(frames);
      const tail = this.lastTail[c]!;
      const tLen = tail.length;
      for (let i = 0; i < frames; i++) {
        const decay = Math.exp((-4.5 * i) / Math.max(1, frames));
        ch[i] = (tail[i % tLen] ?? 0) * decay;
      }
      out.push(ch);
    }
    this.rememberTail(out);
    return { channels: out, sampleRate: this.opts.sampleRate, frames };
  }

  close(): void {
    this.closed = true;
    this.metaByTimestamp.clear();
    this.wasmDec?.free?.();
    this.wasmDec = undefined;
    this.flacWasmDec?.free?.();
    this.flacWasmDec = undefined;
    try {
      this.webCodecsDec?.close();
    } catch {
      // ignore
    }
    this.webCodecsDec = undefined;
  }

  private rememberTail(channels: Float32Array[]): void {
    for (let c = 0; c < this.lastTail.length; c++) {
      const src = channels[c];
      const dst = this.lastTail[c]!;
      if (!src || src.length === 0) continue;
      if (src.length >= dst.length) {
        dst.set(src.subarray(src.length - dst.length));
      } else {
        dst.copyWithin(0, src.length);
        dst.set(src, dst.length - src.length);
      }
    }
  }
}

export function decodeInterleavedPcm(bytes: Uint8Array, channels: 1 | 2, format: AudioSampleFormat): Float32Array[] {
  const bytesPerSample = format === AudioSampleFormat.S16Le ? 2 : format === AudioSampleFormat.S24Le ? 3 : 4;
  const frameBytes = bytesPerSample * channels;
  const frames = Math.floor(bytes.byteLength / frameBytes);
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const off = i * frameBytes + c * bytesPerSample;
      let v = 0;
      if (format === AudioSampleFormat.S16Le) {
        v = dv.getInt16(off, true) / 32768;
      } else if (format === AudioSampleFormat.S24Le) {
        let s = (bytes[off] ?? 0) | ((bytes[off + 1] ?? 0) << 8) | ((bytes[off + 2] ?? 0) << 16);
        if (s & 0x800000) s |= ~0xffffff;
        v = s / 8388608;
      } else if (format === AudioSampleFormat.S32Le) {
        v = dv.getInt32(off, true) / 2147483648;
      } else {
        v = dv.getFloat32(off, true);
      }
      out[c]![i] = v;
    }
  }
  return out;
}

export function encodeInterleavedS24Le(channels: Float32Array[]): Uint8Array {
  const chCount = channels.length;
  const frames = channels[0]?.length ?? 0;
  const out = new Uint8Array(frames * chCount * 3);
  let p = 0;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < chCount; c++) {
      const clamped = Math.max(-1, Math.min(0.99999988, channels[c]![i] ?? 0));
      const s = Math.round(clamped * 8388607);
      out[p++] = s & 0xff;
      out[p++] = (s >>> 8) & 0xff;
      out[p++] = (s >>> 16) & 0xff;
    }
  }
  return out;
}

function deinterleaveInt16(interleaved: Int16Array, channels: 1 | 2, frames: number): Float32Array[] {
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      out[c]![i] = (interleaved[i * channels + c] ?? 0) / 32768;
    }
  }
  return out;
}

function deinterleaveFloat32(interleaved: Float32Array, channels: 1 | 2, frames: number): Float32Array[] {
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      out[c]![i] = interleaved[i * channels + c] ?? 0;
    }
  }
  return out;
}

function deinterleaveInt24InI32(interleaved: Int32Array, channels: 1 | 2, frames: number): Float32Array[] {
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  const scale = 1 / 8_388_608;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      out[c]![i] = (interleaved[i * channels + c] ?? 0) * scale;
    }
  }
  return out;
}
