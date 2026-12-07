// WebTransport HTTP/3 Unreliable Datagram transport for lowest-latency AEP1 delivery (~10-25 ms glass-to-ear).

import { Aep1Reassembler, AudioSampleFormat, subscriptionMessage, type FecDecoder } from '../aep1';
import { demuxFmp4Fragments, parseInitSegment, ptsToSamples, ptsToUs, type ParsedInitSegment } from '../fmp4';
import { isVep1Datagram, Vep1Reassembler } from '../vep1';
import { isWrq1Datagram, Wrq1Receiver, type RaptorQWasmModule, type Wrq1CompletedObject } from '../wrq1';
import { payloadKindToCodec, type EncodedAudioUnit, type MediaTransport, type TransportSink } from './transport';
import type { EncodedVideoUnit } from '../video/video-player';

export interface WebTransportConfig {
  url: string;
  certHashes?: string[];
  aep1SessionId?: string;
  edgeTicket?: string;
  fec?: FecDecoder;
  raptorqWasm?: RaptorQWasmModule;
  wrqDeadlineMs?: number;
  wrqSyntheticLossPct?: number;
  sink: TransportSink;
  WebTransportCtor?: typeof WebTransport;
  connectTimeoutMs?: number;
  idleFailMs?: number;
  now?: () => number;
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class WebTransportLane implements MediaTransport {
  readonly kind = 'webtransport' as const;
  readonly isUnreliableUdp = true;
  private readonly cfg: WebTransportConfig;
  private readonly reassembler: Aep1Reassembler;
  private readonly videoReassembler = new Vep1Reassembler();
  private readonly wrqReceiver: Wrq1Receiver;
  private wrqInitSegment: ParsedInitSegment | undefined;
  private readonly now: () => number;
  private wt: WebTransport | undefined;
  private stopped = false;
  private gotMedia = false;
  private lastArrival: number | undefined;
  private lastDatagramAt = 0;
  private lastEpochId: bigint | null = null;
  private caughtUpAudio = false;
  private highestMediaSeq: bigint | null = null;
  private subRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(cfg: WebTransportConfig) {
    this.cfg = cfg;
    this.now = cfg.now ?? (() => performance.now());
    this.reassembler = new Aep1Reassembler({
      ...(cfg.aep1SessionId ? { sessionId: cfg.aep1SessionId } : {}),
      ...(cfg.fec ? { fec: cfg.fec } : {}),
    });
    this.wrqReceiver = new Wrq1Receiver({
      ...(cfg.raptorqWasm ? { raptorqWasm: cfg.raptorqWasm } : {}),
      ...(cfg.wrqDeadlineMs !== undefined ? { deadlineMs: cfg.wrqDeadlineMs } : {}),
      ...(cfg.wrqSyntheticLossPct !== undefined ? { syntheticLossPct: cfg.wrqSyntheticLossPct } : {}),
      now: this.now,
    });
  }

  async start(): Promise<void> {
    const Ctor = this.cfg.WebTransportCtor ?? (globalThis as { WebTransport?: typeof WebTransport }).WebTransport;
    if (!Ctor) throw new Error('WebTransport is not supported in this browser');

    const opts: WebTransportOptions = {};
    if (this.cfg.certHashes?.length) {
      opts.serverCertificateHashes = this.cfg.certHashes.map((h) => ({
        algorithm: 'sha-256',
        value: decodeBase64(h),
      }));
    }

    const wt = new Ctor(this.cfg.url, opts);
    this.wt = wt;
    wt.closed.catch(() => undefined);

    const timeoutMs = this.cfg.connectTimeoutMs ?? 4500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        wt.ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`WebTransport handshake timed out after ${timeoutMs} ms`)), timeoutMs);
        }),
      ]);
    } catch (err) {
      this.stop();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (this.stopped) return;
    void wt.closed
      .then(() => this.fail('WebTransport session closed by edge'))
      .catch((e: unknown) => this.fail(`WebTransport closed: ${e instanceof Error ? e.message : String(e)}`));

    this.lastDatagramAt = this.now();
    // Start reading datagrams BEFORE sending subscribe so zero early packets are missed.
    void this.readLoop(wt);
    await this.sendSubscribe();

    // Aggressive exponential backoff for unreliable subscribe retry until first media datagram arrives.
    const subBackoffMs = [25, 60, 120, 250, 400];
    let subAttempt = 0;
    const scheduleSubRetry = () => {
      if (this.stopped || this.gotMedia) return;
      const delay = subBackoffMs[Math.min(subAttempt, subBackoffMs.length - 1)]!;
      subAttempt += 1;
      this.subRetryTimer = setTimeout(() => {
        this.subRetryTimer = undefined;
        if (this.stopped || this.gotMedia) return;
        void this.sendSubscribe();
        scheduleSubRetry();
      }, delay);
    };
    scheduleSubRetry();

    this.timers.push(
      setInterval(() => {
        this.flushWrqObjects(this.wrqReceiver.drain());
      }, 6),
      setInterval(() => {
        const idle = this.now() - this.lastDatagramAt;
        if (idle > (this.cfg.idleFailMs ?? 3000)) {
          this.fail(`WebTransport idle for ${Math.round(idle)} ms`);
        }
      }, 500),
    );
  }

  private async sendSubscribe(): Promise<void> {
    if (!this.wt || this.stopped) return;
    const writer = this.wt.datagrams.writable.getWriter();
    try {
      await writer.write(subscriptionMessage(this.cfg.aep1SessionId, this.cfg.edgeTicket));
    } catch {
      // retried by interval until first datagram arrives
    } finally {
      writer.releaseLock();
    }
  }

  private async readLoop(wt: WebTransport): Promise<void> {
    const reader = wt.datagrams.readable.getReader();
    try {
      while (!this.stopped) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        this.lastDatagramAt = this.now();
        const bytes = value as Uint8Array;
        if (isWrq1Datagram(bytes)) {
          this.gotMedia = true;
          this.flushWrqObjects(this.wrqReceiver.push(bytes));
          continue;
        }
        if (isVep1Datagram(bytes)) {
          const prevDrops = this.videoReassembler.stats.droppedIncompleteFrames;
          const vFrame = this.videoReassembler.push(bytes);
          if (vFrame) {
            this.gotMedia = true;
            const t = this.now();
            if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
            this.lastArrival = t;
            this.cfg.sink.onVideoUnits?.(
              [
                {
                  codec: vFrame.codec,
                  isKeyframe: vFrame.isKeyframe,
                  ptsUs: vFrame.ptsUs,
                  ...(vFrame.widthHint ? { width: vFrame.widthHint } : {}),
                  ...(vFrame.heightHint ? { height: vFrame.heightHint } : {}),
                  ...(vFrame.description ? { description: vFrame.description } : {}),
                  data: vFrame.data,
                },
              ],
              {
                bytes: bytes.byteLength,
                droppedVideoFrames: this.videoReassembler.stats.droppedIncompleteFrames - prevDrops,
                needsKeyframe: this.videoReassembler.stats.needsKeyframe,
              },
            );
          }
          continue;
        }
        const epochs = this.reassembler.push(bytes);
        if (epochs.length === 0) continue;
        this.gotMedia = true;
        for (const ep of epochs) {
          if (this.lastEpochId !== null && ep.epochId > this.lastEpochId + 1n) {
            const gap = Math.min(8, Number(ep.epochId - this.lastEpochId - 1n));
            if (gap > 0) this.cfg.sink.onLoss(gap);
          }
          if (this.lastEpochId === null || ep.epochId > this.lastEpochId) {
            this.lastEpochId = ep.epochId;
          }
        }
        const units: EncodedAudioUnit[] = epochs.map((ep) => ({
          codec: payloadKindToCodec(ep.payloadKind, ep.frameCount, ep.sampleRate),
          data: ep.payload,
          sampleRate: ep.sampleRate,
          channels: ep.channels === 1 ? 1 : 2,
          frames: ep.frameCount,
          pcmFormat: ep.sampleFormat,
          ...(ep.publishedMs !== undefined ? { publishedMs: ep.publishedMs } : {}),
          ptsSamples: Number(ep.ptsSamples),
          repaired: ep.repaired,
        }));
        const t = this.now();
        if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
        this.lastArrival = t;
        this.cfg.sink.onUnits(units, {
          bytes: bytes.byteLength,
          raptorqRepairs: this.reassembler.stats.raptorqRepairs,
        });
      }
    } catch (e) {
      this.fail(`WebTransport read error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      reader.releaseLock();
    }
  }

  private flushWrqObjects(drained: { objects: Wrq1CompletedObject[]; expired: number }): void {
    if (this.stopped) return;
    if (drained.expired > 0) {
      this.cfg.sink.onLoss(drained.expired);
    }
    const rxHigh = this.wrqReceiver.highestMediaSeq;
    if (rxHigh !== null && (this.highestMediaSeq === null || rxHigh > this.highestMediaSeq)) {
      this.highestMediaSeq = rxHigh;
    }
    for (const obj of drained.objects) {
      if (obj.kind === 2 && (this.highestMediaSeq === null || obj.seq > this.highestMediaSeq)) {
        this.highestMediaSeq = obj.seq;
      }
    }
    for (const obj of drained.objects) {
      if (obj.kind === 1) {
        try {
          this.wrqInitSegment = parseInitSegment(obj.payload);
        } catch {
          // ignore malformed init
        }
        continue;
      }
      if (!this.wrqInitSegment) continue;
      const t = this.now();
      if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
      this.lastArrival = t;

      const samples = demuxFmp4Fragments(obj.payload, this.wrqInitSegment);
      const vTrack = this.wrqInitSegment.video;
      const aTrack = this.wrqInitSegment.audio;
      const videoUnits: EncodedVideoUnit[] = [];
      const audioUnits: EncodedAudioUnit[] = [];

      const isBehindSeq = this.highestMediaSeq !== null && obj.seq + 2n < this.highestMediaSeq;
      const ageMs = Date.now() - obj.pubMs;
      const isStaleAge = ageMs > 260 && ageMs < 60_000;
      if (!this.caughtUpAudio && (!vTrack || (!isBehindSeq && !isStaleAge))) {
        this.caughtUpAudio = true;
      }
      const suppressAudio = Boolean(vTrack) && (!this.caughtUpAudio || isBehindSeq);

      for (const s of samples) {
        if (vTrack && s.trackId === vTrack.trackId) {
          videoUnits.push({
            codec: vTrack.codec,
            isKeyframe: s.isKeyframe,
            ptsUs: ptsToUs(s.ptsBig, vTrack.timescale),
            durationUs: Math.round((s.duration * 1_000_000) / vTrack.timescale),
            width: vTrack.width,
            height: vTrack.height,
            ...(vTrack.description ? { description: vTrack.description } : {}),
            data: s.data,
          });
        } else if (aTrack && s.trackId === aTrack.trackId && !suppressAudio) {
          const frames =
            aTrack.codec === 'pcm'
              ? Math.floor(
                  s.data.byteLength /
                    (aTrack.channels *
                      (aTrack.pcmFormat === AudioSampleFormat.S16Le
                        ? 2
                        : aTrack.pcmFormat === AudioSampleFormat.S32Le
                          ? 4
                          : 3)),
                )
              : Math.max(1, Math.round((s.duration * aTrack.sampleRate) / aTrack.timescale));
          audioUnits.push({
            codec: aTrack.codec,
            data: s.data,
            sampleRate: aTrack.sampleRate,
            channels: aTrack.channels,
            frames,
            ...(aTrack.pcmFormat !== undefined ? { pcmFormat: aTrack.pcmFormat } : {}),
            ...(aTrack.audioConfig ? { audioConfig: aTrack.audioConfig } : {}),
            ptsSamples: ptsToSamples(s.ptsBig, aTrack.sampleRate, aTrack.timescale),
            publishedMs: obj.pubMs,
            repaired: obj.repaired,
          });
        }
      }

      if (videoUnits.length > 0) {
        this.cfg.sink.onVideoUnits?.(videoUnits, { bytes: obj.wireBytes });
      }
      if (audioUnits.length > 0 && !suppressAudio) {
        this.cfg.sink.onUnits(audioUnits, {
          bytes: obj.wireBytes,
          raptorqRepairs: this.wrqReceiver.stats.repairedObjects,
        });
      }
    }
  }

  private fail(message: string): void {
    if (this.stopped) return;
    this.stop();
    this.cfg.sink.onFailure({ kind: 'unavailable', message, recoverable: false });
  }

  resync(): void {
    if (this.stopped) return;
    this.wrqReceiver.resync();
    this.caughtUpAudio = false;
    this.highestMediaSeq = null;
    this.lastArrival = undefined;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.subRetryTimer !== undefined) {
      clearTimeout(this.subRetryTimer);
      this.subRetryTimer = undefined;
    }
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.caughtUpAudio = false;
    this.highestMediaSeq = null;
    this.wrqReceiver.dispose();
    try {
      this.wt?.close();
    } catch {
      // ignore
    }
  }
}
