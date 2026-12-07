// Unreliable WebRTC DataChannel UDP transport (`ordered: false, maxRetransmits: 0`).
// Delivers raw Needletail AEP1/RQD2 datagrams over DTLS/SCTP/ICE UDP with zero
// head-of-line blocking — works in Safari, Firefox, and Chromium when WebTransport is unavailable.

import { Aep1Reassembler, AudioSampleFormat, subscriptionMessage, type FecDecoder } from '../aep1';
import { demuxFmp4Fragments, parseInitSegment, ptsToSamples, ptsToUs, type ParsedInitSegment } from '../fmp4';
import {
  isFrameHeaderV2,
  isRawFlacFrame,
  parseFrameHeaderV2Stream,
  parseWsk2Datagram,
  splitRawFlacFrames,
} from '../soundkit-v2';
import { isVep1Datagram, Vep1Reassembler } from '../vep1';
import { isWrq1Datagram, Wrq1Receiver, type RaptorQWasmModule, type Wrq1CompletedObject } from '../wrq1';
import { payloadKindToCodec, type EncodedAudioUnit, type MediaTransport, type TransportSink } from './transport';
import type { EncodedVideoUnit } from '../video/video-player';

export interface WebRtcUdpConfig {
  /** WHEP-compatible SDP signaling URL (`POST` offer SDP -> `201`/`200` answer SDP). */
  url: string;
  iceServers?: RTCIceServer[];
  channelLabel?: string;
  aep1SessionId?: string;
  edgeTicket?: string;
  fec?: FecDecoder;
  raptorqWasm?: RaptorQWasmModule;
  wrqDeadlineMs?: number;
  wrqSyntheticLossPct?: number;
  sink: TransportSink;
  RTCPeerConnectionCtor?: typeof RTCPeerConnection;
  fetchImpl?: typeof fetch;
  connectTimeoutMs?: number;
  idleFailMs?: number;
  now?: () => number;
}

export class WebRtcUdpLane implements MediaTransport {
  readonly kind = 'webrtc-udp' as const;
  readonly isUnreliableUdp = true;
  private readonly cfg: WebRtcUdpConfig;
  private readonly reassembler: Aep1Reassembler;
  private readonly videoReassembler = new Vep1Reassembler();
  private readonly wrqReceiver: Wrq1Receiver;
  private wrqInitSegment: ParsedInitSegment | undefined;
  private readonly now: () => number;
  private pc: RTCPeerConnection | undefined;
  private dc: RTCDataChannel | undefined;
  private stopped = false;
  private gotMedia = false;
  private lastArrival: number | undefined;
  private lastDatagramAt = 0;
  private lastEpochId: bigint | null = null;
  private caughtUpAudio = false;
  private highestMediaSeq: bigint | null = null;
  private wsk2NextSeq: bigint | null = null;
  private wsk2Reorder = new Map<bigint, { units: EncodedAudioUnit[]; bytes: number; arrivedAt: number }>();
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(cfg: WebRtcUdpConfig) {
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
    const PC = this.cfg.RTCPeerConnectionCtor ?? (globalThis as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection;
    if (!PC) throw new Error('RTCPeerConnection is not supported in this browser');
    const fetchFn = this.cfg.fetchImpl ?? globalThis.fetch.bind(globalThis);

    const pc = new PC({
      iceServers: this.cfg.iceServers ?? [{ urls: 'stun:stun.cloudflare.com:3478' }],
    });
    this.pc = pc;

    // Crucial for lowest-latency UDP semantics: unordered + zero retransmits = zero head-of-line blocking.
    const dc = pc.createDataChannel(this.cfg.channelLabel ?? 'wavey-aep1', {
      ordered: false,
      maxRetransmits: 0,
    });
    dc.binaryType = 'arraybuffer';
    this.dc = dc;

    const timeoutMs = this.cfg.connectTimeoutMs ?? 5000;
    const channelOpen = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WebRTC UDP DataChannel did not open within ${timeoutMs} ms`)), timeoutMs);
      dc.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      dc.onerror = () => {
        clearTimeout(timer);
        reject(new Error('WebRTC UDP DataChannel error during open'));
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          clearTimeout(timer);
          reject(new Error(`WebRTC peer connection ${pc.connectionState}`));
        }
      };
    });

    dc.onmessage = (ev: MessageEvent) => this.handleMessage(ev.data);
    dc.onclose = () => this.fail('WebRTC UDP DataChannel closed');

    // Create SDP offer and gather ICE candidates (capped wait so signaling stays snappy)
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 750);

    const localSdp = pc.localDescription?.sdp ?? offer.sdp ?? '';
    const headers: Record<string, string> = {
      'Content-Type': 'application/sdp',
      Accept: 'application/sdp',
    };
    if (this.cfg.edgeTicket) {
      headers['Authorization'] = `Bearer ${this.cfg.edgeTicket}`;
    }

    const res = await fetchFn(this.cfg.url, {
      method: 'POST',
      headers,
      body: localSdp,
    });
    if (!res.ok) {
      this.stop();
      throw new Error(`WebRTC WHEP signaling refused with HTTP ${res.status}`);
    }
    const answerSdp = await res.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    await channelOpen;

    if (this.stopped) return;
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected' || pc.connectionState === 'closed') {
        this.fail(`WebRTC peer connection ${pc.connectionState}`);
      }
    };

    this.sendSubscribe();
    this.lastDatagramAt = this.now();
    this.timers.push(
      setInterval(() => {
        if (!this.gotMedia) this.sendSubscribe();
      }, 400),
      setInterval(() => {
        this.drainWsk2Reorder(true);
        this.flushWrqObjects(this.wrqReceiver.drain());
      }, 6),
      setInterval(() => {
        const idle = this.now() - this.lastDatagramAt;
        if (idle > (this.cfg.idleFailMs ?? 3500)) {
          this.fail(`WebRTC UDP idle for ${Math.round(idle)} ms`);
        }
      }, 500),
    );
  }

  private sendSubscribe(): void {
    if (!this.dc || this.dc.readyState !== 'open' || this.stopped) return;
    try {
      const msg = subscriptionMessage(this.cfg.aep1SessionId, this.cfg.edgeTicket);
      this.dc.send(msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.byteLength) as ArrayBuffer);
    } catch {
      // retried until media arrives
    }
  }

  private handleMessage(data: unknown): void {
    if (this.stopped) return;
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (ArrayBuffer.isView(data)) {
      bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else {
      return;
    }

    this.lastDatagramAt = this.now();

    // WRQ1 RaptorQ fountain-coded fMP4 video/audio datagrams over unreliable WebRTC DataChannel
    if (isWrq1Datagram(bytes)) {
      this.gotMedia = true;
      this.flushWrqObjects(this.wrqReceiver.push(bytes));
      return;
    }

    // Live Needletail RelaySession -> WebRTC UDP WSK2 datagrams (Opus 1 ms FrameHeaderV2 or raw FLAC)
    const wsk2 = parseWsk2Datagram(bytes);
    if (wsk2) {
      let units: EncodedAudioUnit[] = [];
      if (isFrameHeaderV2(wsk2.payload, 0)) {
        units = parseFrameHeaderV2Stream(wsk2.payload, {
          publishedMs: wsk2.publishedMs,
          fallbackPtsSamples: Number(wsk2.seq * 48n),
        });
      } else if (isRawFlacFrame(wsk2.payload, 0)) {
        units = splitRawFlacFrames(wsk2.payload, {
          sampleRate: 48_000,
          channels: 2,
          frameSamples: 48,
          publishedMs: wsk2.publishedMs,
          fallbackPtsSamples: Number(wsk2.seq * 48n),
        });
      } else if (wsk2.payload.byteLength >= 6 && wsk2.payload.byteLength % 6 === 0) {
        // Raw interleaved 24-bit S24LE stereo PCM (6 bytes per sample frame)
        const pcmFrames = wsk2.payload.byteLength / 6;
        units = [
          {
            codec: 'pcm',
            data: wsk2.payload,
            sampleRate: 48_000,
            channels: 2,
            frames: pcmFrames,
            pcmFormat: 2, // AudioSampleFormat.S24Le
            publishedMs: wsk2.publishedMs,
            ptsSamples: Number(wsk2.seq * BigInt(pcmFrames)),
          },
        ];
      }
      if (units.length > 0) {
        this.gotMedia = true;
        const t = this.now();
        if (this.lastArrival !== undefined) this.cfg.sink.onArrivalGap(t - this.lastArrival);
        this.lastArrival = t;

        if (this.wsk2NextSeq === null) {
          this.wsk2NextSeq = wsk2.seq;
        } else if (wsk2.seq < this.wsk2NextSeq) {
          // Late or duplicate packet behind playout sequence cursor: drop cleanly without glitching audio
          return;
        } else if (wsk2.seq > this.wsk2NextSeq + 100n) {
          // Large stream discontinuity / reconnect jump: snap cleanly to new sequence head
          this.wsk2Reorder.clear();
          this.wsk2NextSeq = wsk2.seq;
        }
        this.wsk2Reorder.set(wsk2.seq, { units, bytes: bytes.byteLength, arrivedAt: t });
        this.drainWsk2Reorder(false);
      }
      return;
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
      return;
    }

    const epochs = this.reassembler.push(bytes);
    if (epochs.length === 0) return;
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

  private drainWsk2Reorder(allowTimeoutSkip: boolean): void {
    if (this.stopped || this.wsk2NextSeq === null || this.wsk2Reorder.size === 0) return;

    const batchUnits: EncodedAudioUnit[] = [];
    let batchBytes = 0;
    const now = this.now();

    for (let guard = 0; guard < 128; guard++) {
      const next = this.wsk2Reorder.get(this.wsk2NextSeq);
      if (next) {
        this.wsk2Reorder.delete(this.wsk2NextSeq);
        for (const u of next.units) batchUnits.push(u);
        batchBytes += next.bytes;
        this.wsk2NextSeq += 1n;
        continue;
      }

      if (this.wsk2Reorder.size === 0) break;

      // Check if we have waited long enough (14 ms) or buffered >= 20 future packets for the missing seq
      let oldestArrived = Infinity;
      let minPresent: bigint | null = null;
      for (const [seq, item] of this.wsk2Reorder) {
        if (item.arrivedAt < oldestArrived) oldestArrived = item.arrivedAt;
        if (minPresent === null || seq < minPresent) minPresent = seq;
      }
      const overdue = allowTimeoutSkip && now - oldestArrived >= 14;
      const tooFarAhead = minPresent !== null && minPresent - this.wsk2NextSeq >= 20n;
      if (!overdue && !tooFarAhead) break;

      // Flush collected contiguous units before emitting PLC loss for the missing sequence
      if (batchUnits.length > 0) {
        this.cfg.sink.onUnits(batchUnits.splice(0, batchUnits.length), { bytes: batchBytes });
        batchBytes = 0;
      }
      this.cfg.sink.onLoss(1);
      this.wsk2NextSeq += 1n;
    }

    if (batchUnits.length > 0) {
      this.cfg.sink.onUnits(batchUnits, { bytes: batchBytes });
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
    this.wsk2Reorder.clear();
    this.wsk2NextSeq = null;
    this.lastArrival = undefined;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.caughtUpAudio = false;
    this.highestMediaSeq = null;
    this.wrqReceiver.dispose();
    try {
      this.dc?.close();
    } catch {
      // ignore
    }
    try {
      this.pc?.close();
    } catch {
      // ignore
    }
  }
}

function waitForIceGathering(pc: RTCPeerConnection, maxWaitMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, maxWaitMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}
