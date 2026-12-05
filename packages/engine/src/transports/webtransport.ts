// WebTransport HTTP/3 Unreliable Datagram transport for lowest-latency AEP1 delivery (~10-25 ms glass-to-ear).

import { Aep1Reassembler, subscriptionMessage, type FecDecoder } from '../aep1';
import { isVep1Datagram, Vep1Reassembler } from '../vep1';
import { payloadKindToCodec, type EncodedAudioUnit, type MediaTransport, type TransportSink } from './transport';

export interface WebTransportConfig {
  url: string;
  certHashes?: string[];
  aep1SessionId?: string;
  edgeTicket?: string;
  fec?: FecDecoder;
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
  private readonly now: () => number;
  private wt: WebTransport | undefined;
  private stopped = false;
  private gotMedia = false;
  private lastArrival: number | undefined;
  private lastDatagramAt = 0;
  private lastEpochId: bigint | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(cfg: WebTransportConfig) {
    this.cfg = cfg;
    this.now = cfg.now ?? (() => performance.now());
    this.reassembler = new Aep1Reassembler({
      ...(cfg.aep1SessionId ? { sessionId: cfg.aep1SessionId } : {}),
      ...(cfg.fec ? { fec: cfg.fec } : {}),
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

    await this.sendSubscribe();
    this.lastDatagramAt = this.now();
    this.timers.push(
      setInterval(() => {
        if (!this.gotMedia) void this.sendSubscribe();
      }, 400),
      setInterval(() => {
        const idle = this.now() - this.lastDatagramAt;
        if (idle > (this.cfg.idleFailMs ?? 3000)) {
          this.fail(`WebTransport idle for ${Math.round(idle)} ms`);
        }
      }, 500),
    );
    void this.readLoop(wt);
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

  private fail(message: string): void {
    if (this.stopped) return;
    this.stop();
    this.cfg.sink.onFailure({ kind: 'unavailable', message, recoverable: false });
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    try {
      this.wt?.close();
    } catch {
      // ignore
    }
  }
}
