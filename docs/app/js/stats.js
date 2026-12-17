// Collects receive-side WebRTC statistics once per second.

export class StatsMonitor {
  constructor(pc) {
    this.pc = pc;
    this.prev = null;
    this.prevAudio = null;
  }

  async sample() {
    const report = await this.pc.getStats();
    const byId = new Map();
    let video = null; let pair = null; let audio = null;
    report.forEach((s) => {
      byId.set(s.id, s);
      if (s.type === 'inbound-rtp' && s.kind === 'video') video = s;
      if (s.type === 'inbound-rtp' && s.kind === 'audio') audio = s;
    });
    report.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId);
    });
    if (!pair) report.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    if (!video) return null;

    const out = {
      fps: video.framesPerSecond ?? 0,
      width: video.frameWidth || 0,
      height: video.frameHeight || 0,
      bitrate: NaN,
      loss: 0,
      jitterMs: Math.round((video.jitter || 0) * 1000),
      decodeMs: null,
      jitterBufferMs: null,
      rttMs: pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
      route: '-',
      codec: '-',
      decoder: video.decoderImplementation || '-',
      hwDecode: video.powerEfficientDecoder,
      framesDropped: video.framesDropped || 0,
      freezeCount: video.freezeCount || 0,
    };

    const prev = this.prev;
    if (prev) {
      const dt = (video.timestamp - prev.timestamp) / 1000;
      if (dt > 0) out.bitrate = ((video.bytesReceived - prev.bytesReceived) * 8) / dt;
      if (audio && this.prevAudio) out.bitrate += ((audio.bytesReceived - this.prevAudio.bytesReceived) * 8) / dt;
      const lost = (video.packetsLost || 0) - (prev.packetsLost || 0);
      const recv = (video.packetsReceived || 0) - (prev.packetsReceived || 0);
      out.loss = lost + recv > 0 ? Math.max(0, lost) / (lost + recv) : 0;
      const frames = (video.framesDecoded || 0) - (prev.framesDecoded || 0);
      if (frames > 0) out.decodeMs = (((video.totalDecodeTime || 0) - (prev.totalDecodeTime || 0)) / frames) * 1000;
      const emitted = (video.jitterBufferEmittedCount || 0) - (prev.jitterBufferEmittedCount || 0);
      if (emitted > 0) out.jitterBufferMs = (((video.jitterBufferDelay || 0) - (prev.jitterBufferDelay || 0)) / emitted) * 1000;
    }
    this.prev = video;
    this.prevAudio = audio;

    const codec = video.codecId && byId.get(video.codecId);
    if (codec) out.codec = codec.mimeType.replace('video/', '');
    if (pair) {
      const l = byId.get(pair.localCandidateId); const r = byId.get(pair.remoteCandidateId);
      if (l?.candidateType === 'relay' || r?.candidateType === 'relay') out.route = 'TURN relay';
      else if (l?.candidateType === 'host' && r?.candidateType === 'host') out.route = 'Direct (LAN)';
      else out.route = 'Direct (P2P)';
    }
    return out;
  }
}

export function rateQuality({ pingMs, loss, fps, targetFps }) {
  const p = pingMs ?? 999;
  const fpsOk = targetFps ? fps / targetFps : 1;
  if (p < 40 && loss < 0.01 && fpsOk > 0.85) return { label: 'Excellent', cls: 'good' };
  if (p < 80 && loss < 0.03 && fpsOk > 0.7) return { label: 'Good', cls: 'good' };
  if (p < 150 && loss < 0.08) return { label: 'Fair', cls: 'warn' };
  return { label: 'Poor', cls: 'bad' };
}
