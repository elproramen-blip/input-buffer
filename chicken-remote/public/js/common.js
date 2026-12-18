// Shared helpers for the client and host pages.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let toastTimer = null;
export function toast(text, ms = 3500) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

export function fmtBitrate(bps) {
  if (!Number.isFinite(bps)) return '-';
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1e3)} kbps`;
}

export function timeAgo(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

// ------------------------------------------------------------- quality model

export const RESOLUTIONS = {
  auto: { label: 'Match this screen', height: 0 },
  native: { label: 'Native', height: 0 },
  '1440p': { label: '1440p', height: 1440 },
  '1080p': { label: '1080p', height: 1080 },
  '900p': { label: '900p', height: 900 },
  '720p': { label: '720p', height: 720 },
  '540p': { label: '540p', height: 540 },
};
export const FPS_OPTIONS = [30, 60, 90, 120];
export const BITRATE_OPTIONS = [
  { kbps: 0, label: 'Auto' }, { kbps: 3000, label: '3 Mbps' }, { kbps: 6000, label: '6 Mbps' },
  { kbps: 10000, label: '10 Mbps' }, { kbps: 15000, label: '15 Mbps' }, { kbps: 25000, label: '25 Mbps' },
  { kbps: 40000, label: '40 Mbps' },
];
export const DEFAULT_QUALITY = { resolution: 'auto', fps: 60, bitrate: 0, adaptive: true, content: 'motion', codec: 'auto' };
// What DEFAULT_QUALITY was before "Match this screen": saved settings equal to
// it were never chosen by hand, so they move to the new default.
export const OLD_DEFAULT_QUALITY = { resolution: '1080p', fps: 60, bitrate: 0, adaptive: true, content: 'motion' };

// Bitrate cap that keeps game footage sharp: 20 Mbps for 1080p60. It shrinks
// slower than the pixel count, because a smaller picture needs more bits per
// pixel to stay sharp (768p60: 13 Mbps, 720p60: 12 Mbps). It is a ceiling:
// WebRTC's bandwidth estimate keeps the real bitrate within what the network carries.
export function suggestedKbps(height, fps) {
  const pixels = Math.round(height * 16 / 9) * height;
  const kbps = 20000 * (pixels / (1920 * 1080)) ** 0.6 * (fps / 60) ** 0.7;
  return Math.max(1500, Math.min(50000, Math.round(kbps)));
}

// The screen of the device watching, in real pixels, as the client reports it.
export function validScreen(s) {
  if (!s || typeof s !== 'object') return null;
  const w = Math.round(Number(s.w)); const h = Math.round(Number(s.h));
  return w >= 320 && h >= 240 && w <= 8192 && h <= 8192 ? { w, h } : null;
}

// The height to stream at. "Match this screen" picks the height the picture
// really fills on the Chromebook (the laptop's shape fitted into its screen):
// pixels beyond that are thrown away by the Chromebook, yet cost bitrate and
// encoding time on the laptop.
export function targetHeight(sourceHeight, quality, sourceWidth = Math.round(sourceHeight * 16 / 9)) {
  if (quality.resolution === 'auto') {
    const s = validScreen(quality.screen);
    if (!s) return sourceHeight;
    const fit = Math.min(s.h, Math.round((s.w * sourceHeight) / sourceWidth));
    return Math.min(sourceHeight, Math.max(360, fit - (fit % 2)));
  }
  return Math.min(sourceHeight, RESOLUTIONS[quality.resolution]?.height || sourceHeight);
}

// Build the adaptive ladder: tier 0 = what the user asked for, then
// progressively cheaper tiers. Frame rate is protected longest because
// smoothness matters more than sharpness for games.
export function buildLadder(sourceHeight, quality, sourceWidth) {
  const capH = targetHeight(sourceHeight, quality, sourceWidth);
  const capFps = quality.fps;
  const capKbps = quality.bitrate || suggestedKbps(capH, capFps);
  // Each step is a clearly smaller picture (768p -> 720p would only cost a keyframe).
  const heights = [capH];
  for (const h of [900, 720, 540, 360]) if (h <= heights.at(-1) * 0.85) heights.push(h);
  const steps = heights.map((height) => ({ height, fps: capFps }));
  // Last resorts: drop to 30 fps at the two lowest resolutions.
  if (capFps > 30) for (const height of heights.slice(-2)) steps.push({ height, fps: 30 });
  // An explicit bitrate choice is honored as-is at the top tier; with "Auto" the
  // next tier keeps the picture and trims the bitrate. Every step down lowers
  // the bitrate cap by at least a quarter (a smaller picture must never get more).
  const tiers = [{ ...steps[0], kbps: capKbps }];
  if (!quality.bitrate) tiers.push({ ...steps[0], kbps: Math.round(capKbps * 0.65) });
  for (const step of steps.slice(1)) {
    tiers.push({ ...step, kbps: Math.round(Math.min(suggestedKbps(step.height, step.fps), tiers.at(-1).kbps * 0.75)) });
  }
  return tiers;
}

// One step of the adaptive quality controller (pure, unit-tested), run every 2 s.
// It handles the network; WebRTC itself already lowers the resolution when the
// laptop's CPU can't keep up, so CPU pressure never steps down here (doing both
// overshoots), it only stops a step up.
// sample: { loss 0..1, availBps, sendBps, limit, elapsedMs (since connect) }
// ctl:    { tier, tiers, good, bad } -> returns the new ctl and a decision.
//
// WebRTC's bandwidth estimate only climbs to about 1.5x what the encoder really
// sends, and one congestion blip drops it to about what is being sent; so in a
// calm scene (a menu, a pause) it sits far below the target even on a fast
// network. A low estimate only means "the network is short" while the encoder
// sends close to it AND WebRTC reports the picture as limited by bandwidth
// (it has lowered the resolution or frame rate because the bits aren't
// enough). A calm scene never is: the encoder has bits to spare.
export const ADAPT_WARMUP_MS = 10000;
export function adaptStep(ctl, tierKbps, sample) {
  const next = { ...ctl, decision: 'hold' };
  // WebRTC starts at a low bitrate and ramps up; don't mistake that for congestion.
  if (sample.elapsedMs < ADAPT_WARMUP_MS) return next;
  const target = tierKbps * 1000;
  const loss = sample.loss || 0;
  const avail = sample.availBps || 0;
  const atEstimate = sample.sendBps ? sample.sendBps >= avail * 0.75 : sample.limit === 'bandwidth';
  const netShort = avail > 0 && avail < target * 0.6 && atEstimate && sample.limit === 'bandwidth';
  const bad = loss > 0.04 || netShort;
  const good = loss < 0.01 && sample.limit !== 'cpu' && !(avail > 0 && avail < target * 0.9 && atEstimate);
  if (bad) { next.bad = (next.bad || 0) + 1; next.good = 0; }
  else if (good) { next.good = (next.good || 0) + 1; next.bad = 0; }
  else { next.good = 0; next.bad = 0; }
  if (next.bad >= 2 && next.tier < next.tiers - 1) { next.tier++; next.bad = 0; next.decision = 'down'; }
  else if (next.good >= 5 && next.tier > 0) { next.tier--; next.good = 0; next.decision = 'up'; }
  return next;
}

// Tell the encoder to start near the target bitrate instead of WebRTC's
// default ~300 kbps (which takes 10-20 s to ramp up to HD). Applied to the
// remote answer on the host; congestion control still backs off if the
// network can't keep up.
export function withStartBitrate(sdp, kbps) {
  const lines = sdp.split('\r\n');
  const out = [];
  let inVideo = false;
  const videoPts = new Set();
  const fmtpSeen = new Set();
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    const rtpmap = inVideo && line.match(/^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//i);
    if (rtpmap) videoPts.add(rtpmap[1]);
  }
  inVideo = false;
  for (const line of lines) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    const fmtp = inVideo && line.match(/^a=fmtp:(\d+) (.*)$/);
    if (fmtp && videoPts.has(fmtp[1])) {
      fmtpSeen.add(fmtp[1]);
      const params = fmtp[2].split(';').filter((p) => !p.trim().startsWith('x-google-start-bitrate'));
      params.push(`x-google-start-bitrate=${kbps}`);
      out.push(`a=fmtp:${fmtp[1]} ${params.join(';')}`);
      continue;
    }
    out.push(line);
    const rtpmap = inVideo && line.match(/^a=rtpmap:(\d+) /);
    if (rtpmap && videoPts.has(rtpmap[1]) && !lines.some((l) => l.startsWith(`a=fmtp:${rtpmap[1]} `))) {
      out.push(`a=fmtp:${rtpmap[1]} x-google-start-bitrate=${kbps}`);
    }
  }
  return out.join('\r\n');
}

// ------------------------------------------------------------------- codecs

export const CODEC_CHOICES = ['auto', 'h264', 'vp8', 'vp9', 'av1'];
const CODEC_KEYS = { h264: 'video/H264', vp8: 'video/VP8', vp9: 'video/VP9', av1: 'video/AV1' };

// The codecs the host offers, best first. "Auto" puts H.264 first: with a
// hardware encoder (NVIDIA NVENC, Intel Quick Sync, AMD: almost every Windows
// laptop) it costs the CPU almost nothing, and even the browser's software
// H.264 encoder is the cheapest per frame up to about 768p (measured). The host
// switches to VP8 when WebRTC reports that a software H.264 encoder can't keep
// up (it runs on one CPU core; VP8 can use several).
export function codecPlan(choice) {
  switch (choice) {
    case 'vp8': return ['video/VP8'];
    case 'vp9': return ['video/VP9', 'video/VP8'];
    case 'av1': return ['video/AV1', 'video/VP8'];
    default: return ['video/H264', 'video/VP8']; // 'auto' and 'h264'
  }
}

// Offers exactly the codecs in `order` (in that order), plus the helpers that
// go with them (retransmission, redundancy, error correction).
export function preferCodecs(transceiver, order = codecPlan('auto')) {
  if (!transceiver.setCodecPreferences || !order.length) return false;
  const kind = order[0].split('/')[0];
  const helpers = new Set([`${kind}/rtx`, `${kind}/red`, `${kind}/ulpfec`, `${kind}/flexfec-03`]);
  const rank = (c) => {
    const i = order.indexOf(c.mimeType);
    if (i === -1) return helpers.has(c.mimeType) ? 1000 : null; // null: not offered
    let r = i * 10 + 2;
    if (c.mimeType === 'video/H264') {
      const f = c.sdpFmtpLine || '';
      if (!f.includes('packetization-mode=1')) r += 5;
      if (f.includes('profile-level-id=42e01f')) r -= 1; // constrained baseline: widest HW support
    }
    return r;
  };
  for (const source of [globalThis.RTCRtpSender, globalThis.RTCRtpReceiver]) {
    const caps = source?.getCapabilities?.(kind);
    if (!caps) continue;
    const codecs = caps.codecs.filter((c) => rank(c) !== null).sort((a, b) => rank(a) - rank(b));
    if (!codecs.some((c) => order.includes(c.mimeType))) continue;
    try {
      transceiver.setCodecPreferences(codecs);
      return true;
    } catch { /* try the other capability list */ }
  }
  return false;
}

// Which video codecs this browser can encode (host) or decode (Chromebook) in
// *hardware*. The WebRTC-specific capability query is the reliable answer;
// WebCodecs is the fallback. The codec strings allow 1080p60: H.264 level 3.1
// (avc1.42E01F) only allows 720p, so asking it about 1080p made every
// encoder look like software.
const PROBE = { width: 1920, height: 1080, bitrate: 15e6, framerate: 60 };
const WEBCODECS = { h264: 'avc1.42E033', vp8: 'vp8', vp9: 'vp09.00.41.08', av1: 'av01.0.08M.08' };
export async function probeCodecs(role) {
  const out = { method: 'none', h264: null, vp8: null, vp9: null, av1: null };
  const mc = navigator.mediaCapabilities;
  try {
    const ask = role === 'host' ? mc.encodingInfo.bind(mc) : mc.decodingInfo.bind(mc);
    for (const [k, contentType] of Object.entries(CODEC_KEYS)) {
      const r = await ask({ type: 'webrtc', video: { contentType, ...PROBE } });
      out[k] = Boolean(r.supported && r.powerEfficient);
    }
    out.method = 'webrtc';
    return out;
  } catch { /* this browser can't answer for WebRTC */ }
  try {
    for (const [k, codec] of Object.entries(WEBCODECS)) {
      const cfg = { codec, hardwareAcceleration: 'prefer-hardware' };
      const r = role === 'host'
        ? await VideoEncoder.isConfigSupported({ ...cfg, ...PROBE, latencyMode: 'realtime' })
        : await VideoDecoder.isConfigSupported({ ...cfg, codedWidth: PROBE.width, codedHeight: PROBE.height });
      out[k] = Boolean(r.supported);
    }
    out.method = 'webcodecs';
  } catch { /* unknown */ }
  return out;
}

// "H.264, VP9" / "none found" for the panels.
export function describeHardware(r) {
  if (!r || r.method === 'none') return 'Unknown';
  const names = { h264: 'H.264', vp8: 'VP8', vp9: 'VP9', av1: 'AV1' };
  const hw = Object.keys(names).filter((k) => r[k]).map((k) => names[k]);
  return hw.length ? hw.join(', ') : 'None found (software)';
}

// Input channels are created on both sides with fixed ids (negotiated) so
// neither side has to wait for the other to announce them.
export function createChannels(pc) {
  const reliable = pc.createDataChannel('input', { negotiated: true, id: 0, ordered: true });
  // Mouse motion: unordered + no retransmits = never wait for a lost packet.
  const motion = pc.createDataChannel('motion', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 });
  return { reliable, motion };
}

// Turns what the user typed as "computer address" into a signaling URL.
// Accepts the tunnel words ("seasonal-deck-organisms-sf"), a host name or a
// full https:// link. Used when the client is hosted on GitHub Pages.
export function normalizeServer(input, pageProtocol = 'https:') {
  let s = String(input || '').trim().replace(/\/+$/, '');
  if (!s) return { error: 'Enter your computer address. It is shown in the host panel on your laptop.' };
  if (/^[a-z0-9]+(-[a-z0-9]+)+$/i.test(s)) s = `${s}.trycloudflare.com`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { return { error: 'That computer address does not look right. Copy it from the host panel.' }; }
  const proto = { 'https:': 'wss:', 'wss:': 'wss:', 'http:': 'ws:', 'ws:': 'ws:' }[u.protocol];
  if (!proto || !u.hostname) return { error: 'That computer address does not look right. Copy it from the host panel.' };
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (pageProtocol === 'https:' && proto === 'ws:' && !loopback) {
    return { error: 'This page can only reach your laptop through its secure https address (start the laptop with start-host-anywhere.bat). On the same Wi-Fi you can instead open the http:// link from the host panel directly.' };
  }
  const name = u.hostname.endsWith('.trycloudflare.com') && !u.port ? u.hostname.slice(0, -'.trycloudflare.com'.length) : u.host;
  return { url: `${proto}//${u.host}/ws`, name };
}

export function wsUrl(path) {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
}

// --------------------------------------------------------------- UI helpers

// Six one-digit boxes for an emailed code. Typing moves to the next box,
// Backspace goes back, and pasting (or browser autofill) spreads the digits
// over the boxes. onComplete fires once every box has a digit.
export function codeBoxes(container, { length = 6, onComplete = () => {} } = {}) {
  container.classList.add('code-boxes');
  container.setAttribute('role', 'group');
  container.setAttribute('aria-label', `${length}-digit code`);
  const boxes = [];
  for (let i = 0; i < length; i++) {
    const input = document.createElement('input');
    input.type = 'text';
    input.inputMode = 'numeric';
    input.autocomplete = i === 0 ? 'one-time-code' : 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', `Digit ${i + 1}`);
    boxes.push(input);
  }
  container.replaceChildren(...boxes);
  const value = () => boxes.map((b) => b.value).join('');
  const mark = () => {
    container.classList.remove('error', 'ok');
    for (const b of boxes) b.classList.toggle('filled', Boolean(b.value));
    if (value().length === length) onComplete(value());
  };
  const fill = (from, digits) => {
    let i = from;
    for (const d of digits) {
      if (i >= length) break;
      boxes[i++].value = d;
    }
    boxes[Math.min(i, length - 1)].focus();
    mark();
  };
  boxes.forEach((box, i) => {
    box.addEventListener('input', () => {
      const digits = box.value.replace(/\D/g, '');
      box.value = '';
      if (digits) fill(i, digits);
      else mark();
    });
    box.addEventListener('paste', (e) => {
      const digits = (e.clipboardData?.getData('text') || '').replace(/\D/g, '');
      if (!digits) return;
      e.preventDefault();
      fill(digits.length >= length ? 0 : i, digits);
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !box.value && i > 0) {
        e.preventDefault();
        boxes[i - 1].value = '';
        boxes[i - 1].focus();
        mark();
      } else if (e.key === 'ArrowLeft' && i > 0) {
        e.preventDefault(); boxes[i - 1].focus();
      } else if (e.key === 'ArrowRight' && i < length - 1) {
        e.preventDefault(); boxes[i + 1].focus();
      }
    });
    box.addEventListener('focus', () => box.select());
  });
  return {
    el: container,
    value,
    focus: () => (boxes.find((b) => !b.value) || boxes[length - 1]).focus(),
    clear() { for (const b of boxes) b.value = ''; mark(); },
    disable(on) { for (const b of boxes) b.disabled = on; },
    error() {
      container.classList.remove('error');
      void container.offsetWidth; // restart the shake animation
      container.classList.add('error');
      for (const b of boxes) b.value = '';
      for (const b of boxes) b.classList.remove('filled');
      boxes[0].focus();
    },
    ok() { container.classList.add('ok'); },
  };
}

// Cards with the "spot" class get a glow that follows the mouse.
export function spotlight() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.addEventListener('pointermove', (e) => {
    const card = e.target.closest?.('.spot');
    if (!card) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - r.left}px`);
    card.style.setProperty('--my', `${e.clientY - r.top}px`);
  }, { passive: true });
}

// Put a button into its loading state until the returned function is called.
export function busy(btn) {
  if (!btn) return () => {};
  btn.classList.add('loading');
  btn.disabled = true;
  return () => { btn.classList.remove('loading'); btn.disabled = false; };
}

export function countdown(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s}s`;
}
