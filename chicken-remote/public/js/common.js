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
export const DEFAULT_QUALITY = { resolution: '1080p', fps: 60, bitrate: 0, adaptive: true, content: 'motion' };

// Bitrate that looks good for a given resolution / frame rate (H.264, game content).
export function suggestedKbps(height, fps) {
  const width = Math.round(height * 16 / 9);
  const bitsPerPixel = 0.12;
  return Math.max(1500, Math.min(50000, Math.round(width * height * fps * bitsPerPixel / 1000)));
}

// Build the adaptive ladder: tier 0 = what the user asked for, then
// progressively cheaper tiers. Frame rate is protected longest because
// smoothness matters more than sharpness for games.
export function buildLadder(sourceHeight, quality) {
  const capH = Math.min(sourceHeight, RESOLUTIONS[quality.resolution]?.height || sourceHeight);
  const capFps = quality.fps;
  const capKbps = quality.bitrate || suggestedKbps(capH, capFps);
  const heights = [...new Set([capH, 900, 720, 540, 360].filter((h) => h <= capH))];
  const tiers = [];
  for (const h of heights) {
    // An explicit bitrate choice is honored as-is at the top tier.
    const kbps = h === capH && quality.bitrate ? quality.bitrate : Math.min(capKbps, suggestedKbps(h, capFps));
    tiers.push({ height: h, fps: capFps, kbps });
  }
  // Last resorts: drop to 30 fps at the two lowest resolutions.
  if (capFps > 30) {
    for (const h of heights.slice(-2)) tiers.push({ height: h, fps: 30, kbps: Math.min(capKbps, suggestedKbps(h, 30)) });
  }
  // A middle tier at reduced bitrate for the requested resolution.
  if (tiers.length && quality.bitrate === 0) tiers.splice(1, 0, { ...tiers[0], kbps: Math.round(tiers[0].kbps * 0.65) });
  return tiers;
}

// One step of the adaptive quality controller (pure, unit-tested).
// sample: { loss 0..1, availBps, limit, elapsedMs (since connect) }
// ctl:    { tier, tiers, good, bad }  -> returns the new ctl and a decision.
export const ADAPT_WARMUP_MS = 10000;
export function adaptStep(ctl, tierKbps, sample) {
  const next = { ...ctl, decision: 'hold' };
  // WebRTC starts at a low bitrate and ramps up; don't mistake that for congestion.
  if (sample.elapsedMs < ADAPT_WARMUP_MS) return next;
  const target = tierKbps * 1000;
  const loss = sample.loss || 0;
  const bad = loss > 0.04 || (sample.availBps && sample.availBps < target * 0.6) || sample.limit === 'cpu';
  const good = loss < 0.01 && (!sample.availBps || sample.availBps > target * 0.9) && sample.limit === 'none';
  if (bad) { next.bad++; next.good = 0; } else if (good) { next.good++; next.bad = 0; } else { next.good = next.bad = 0; }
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

// Prefer H.264: it is hardware-encoded on most Windows GPUs (NVIDIA NVENC,
// Intel QuickSync, AMD) and hardware-decoded on Chromebooks.
export function preferCodecs(transceiver, kind = 'video') {
  if (!transceiver.setCodecPreferences) return false;
  const order = ['video/H264', 'video/VP9', 'video/VP8', 'video/AV1'];
  const rank = (c) => {
    const i = order.indexOf(c.mimeType);
    if (i === -1) return 100; // rtx/red/ulpfec keep their place after primaries
    let r = i * 10;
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
    const codecs = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
    try {
      transceiver.setCodecPreferences(codecs);
      return true;
    } catch { /* try the other capability list */ }
  }
  return false;
}

// WebCodecs probe: asks the browser whether a *hardware* H.264 encoder or
// decoder is available. WebRTC does the real encoding; this tells you
// whether it can be hardware-accelerated on this machine.
export async function probeHardware(role) {
  const out = { webcodecs: false, h264: null, av1: null };
  try {
    if (role === 'host' && 'VideoEncoder' in window) {
      out.webcodecs = true;
      const base = { width: 1920, height: 1080, bitrate: 15e6, framerate: 60, hardwareAcceleration: 'prefer-hardware', latencyMode: 'realtime' };
      out.h264 = (await VideoEncoder.isConfigSupported({ ...base, codec: 'avc1.42E01F' })).supported;
      out.av1 = (await VideoEncoder.isConfigSupported({ ...base, codec: 'av01.0.08M.08' })).supported;
    } else if (role === 'client' && 'VideoDecoder' in window) {
      out.webcodecs = true;
      out.h264 = (await VideoDecoder.isConfigSupported({ codec: 'avc1.42E01F', codedWidth: 1920, codedHeight: 1080, hardwareAcceleration: 'prefer-hardware' })).supported;
      out.av1 = (await VideoDecoder.isConfigSupported({ codec: 'av01.0.08M.08', codedWidth: 1920, codedHeight: 1080, hardwareAcceleration: 'prefer-hardware' })).supported;
    }
  } catch { /* probe is informational only */ }
  return out;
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
