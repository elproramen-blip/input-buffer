// Chromebook / browser client.
import {
  $, toast, fmtBitrate, timeAgo, RESOLUTIONS, FPS_OPTIONS, BITRATE_OPTIONS, DEFAULT_QUALITY,
  preferCodecs, probeHardware, createChannels, wsUrl, normalizeServer, codeBoxes, spotlight, busy, countdown,
} from './common.js';
import { InputCapture } from './input.js';
import { StatsMonitor, rateQuality } from './stats.js';

const LS = { recent: 'cr.recent', prefs: 'cr.prefs', name: 'cr.deviceName', server: 'cr.server', email: 'cr.email', trust: 'cr.trust' };
const SS = { session: 'cr.session' };
// "site" = this page is hosted on GitHub Pages and talks to the laptop by its
// computer address; otherwise it is served by the laptop itself (same origin).
const SITE_MODE = document.querySelector('meta[name="cr-mode"]')?.content === 'site';

const prefs = Object.assign({
  quality: { ...DEFAULT_QUALITY }, mode: 'game', sensitivity: 1, rawMouse: true, volume: 1, showStats: true, rememberDevice: false,
}, safeJson(localStorage.getItem(LS.prefs)) || {});
prefs.quality = { ...DEFAULT_QUALITY, ...prefs.quality };

const app = {
  ws: null,
  wsBackoff: 500,
  wsTimer: null,
  wsFails: 0,
  server: null,         // site mode: wss://…/ws of the laptop
  serverName: '',       // site mode: what the user typed, e.g. the tunnel words
  pendingJoin: false,   // site mode: send the join as soon as the socket opens
  creds: null,          // { code, email, password, name, deviceToken } kept in memory only
  codeClock: null,      // { resendAt, expiresAt } of the emailed sign-in code
  codeBusy: { verify: null, resend: null },
  session: safeJson(sessionStorage.getItem(SS.session)), // { code, sessionId, resumeToken, hostName, server, serverName }
  iceServers: [],
  view: 'dashboard',
  pc: null,
  pcId: 0,
  pendingCandidates: [],
  channels: null,
  stats: null,
  statsTimer: null,
  pings: new Map(),
  pingMs: null,
  hostStats: null,
  lastStats: null,
  recoveryTimer: null,
  rejoinTimer: null,
  viewTimer: null,
  inputEnabled: true,
  hudTimer: null,
};
window.__client = app; // exposed for debugging and automated tests

function safeJson(s) { try { return JSON.parse(s); } catch { return null; } }
function savePrefs() { localStorage.setItem(LS.prefs, JSON.stringify(prefs)); }

// ================================================================== views
function show(view) {
  clearTimeout(app.viewTimer); // a pending view change belongs to the old view
  app.view = view;
  $('#view-dashboard').hidden = view !== 'dashboard';
  $('#view-connecting').hidden = view !== 'connecting';
  $('#view-code').hidden = view !== 'code';
  $('#view-stream').hidden = view !== 'stream';
  document.body.classList.toggle('streaming', view === 'stream');
  input.setActive(view === 'stream');
  if (view !== 'stream') { $('#reconnect').hidden = true; $('#panel').hidden = true; }
}
function connecting(title, sub = '', steps = null) {
  show('connecting');
  $('#connecting-title').textContent = title;
  $('#connecting-sub').textContent = sub;
  const ul = $('#connecting-steps');
  ul.hidden = !steps;
  if (steps) {
    ul.replaceChildren(...steps.map(([status, text], i) => {
      const li = document.createElement('li');
      li.className = status;
      li.style.animationDelay = `${i * 140}ms`;
      li.textContent = text;
      return li;
    }));
  }
}
function dashAlert(text, kind = 'error') {
  const div = document.createElement('div');
  div.className = `alert ${kind}`;
  div.textContent = text;
  $('#dash-alerts').replaceChildren(div);
}
function setStatus(kind, text) {
  $('#status-pill .dot').className = `dot ${kind}${kind === 'warn' ? ' pulse' : ''}`;
  $('#status-pill span:last-child').textContent = text;
}

// ============================================================== signaling
function signalingUrl() { return SITE_MODE ? app.server : wsUrl('/ws'); }

function openWs() {
  clearTimeout(app.wsTimer);
  const url = signalingUrl();
  if (!url) {
    setStatus('warn', 'Enter your computer address');
    $('#st-server').textContent = 'Not connected';
    return;
  }
  let ws;
  try { ws = new WebSocket(url); } catch {
    setStatus('bad', 'Invalid computer address');
    return;
  }
  app.ws = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    app.wsBackoff = 500;
    app.wsFails = 0;
    $('#st-server').textContent = 'Online';
    // Resume an approved session after a signaling drop or page reload.
    if (app.session) {
      send({ type: 'resume', code: app.session.code, sessionId: app.session.sessionId, resumeToken: app.session.resumeToken });
    } else if (app.pendingJoin && app.creds) {
      app.pendingJoin = false;
      send({ type: 'join', ...app.creds });
    }
  };
  ws.onmessage = (e) => onServer(JSON.parse(e.data));
  ws.onclose = () => {
    if (app.ws !== ws) return;
    app.wsFails++;
    const where = SITE_MODE ? `"${app.serverName}"` : 'the server';
    setStatus('bad', opened ? `Lost connection to ${where}, retrying…` : `Can't reach ${where}`);
    $('#st-server').textContent = 'Offline';
    $('#st-host').textContent = '-';
    if (app.view === 'stream' && !peerConnected()) reconnectOverlay('Connection lost', 'Reconnecting to the host…');
    else if (app.view === 'stream') toast('Signaling reconnecting… (stream still running)');
    if (app.view === 'code') {
      // The emailed code belongs to this connection; start over.
      releaseCodeBusy();
      app.creds = null;
      show('dashboard');
      dashAlert('Lost the connection to your computer. Sign in again.');
    }
    if (app.view === 'connecting' && !app.session && !app.rejoinTimer) {
      app.pendingJoin = false;
      app.creds = null;
      show('dashboard');
      dashAlert(SITE_MODE && !opened
        ? `Couldn't reach your computer at "${app.serverName}". Make sure start-host-anywhere.bat is running on your laptop and that the address matches its host panel (it changes every time the laptop starts).`
        : 'Lost connection to the server.');
    }
    // Site mode: stop retrying an address that never answered (most likely an old tunnel).
    if (SITE_MODE && !opened && !app.session && !app.rejoinTimer && app.wsFails >= 3) return;
    app.wsTimer = setTimeout(openWs, app.wsBackoff);
    app.wsBackoff = Math.min(8000, app.wsBackoff * 2);
  };
}

// Site mode: switch to (or reconnect to) a computer address.
function useServer(parsed) {
  const same = parsed.url === app.server;
  app.server = parsed.url;
  app.serverName = parsed.name;
  localStorage.setItem(LS.server, parsed.name);
  $('#st-address').textContent = parsed.name;
  if (same && app.ws && app.ws.readyState <= WebSocket.OPEN) {
    if (app.ws.readyState === WebSocket.OPEN && app.pendingJoin && app.creds) {
      app.pendingJoin = false;
      send({ type: 'join', ...app.creds });
    }
    return; // still connecting: onopen sends the pending join
  }
  if (app.ws) { const old = app.ws; app.ws = null; old.close(); }
  app.wsFails = 0;
  app.wsBackoff = 500;
  setStatus('warn', `Connecting to "${parsed.name}"…`);
  openWs();
}

function send(msg) {
  if (app.ws?.readyState === WebSocket.OPEN) { app.ws.send(JSON.stringify(msg)); return true; }
  return false;
}

function onServer(msg) {
  switch (msg.type) {
    case 'hello':
      setStatus(msg.hostOnline ? 'good' : 'warn', msg.hostOnline ? 'Host online' : 'Host offline');
      $('#st-host').textContent = !msg.hostOnline ? 'Offline'
        : msg.accountReady === false ? 'Online, account not set up yet' : msg.hasRoom ? 'Online, room open' : 'Online, no room yet';
      return;
    case 'auth-failed':
      stopRejoin();
      releaseCodeBusy();
      app.creds = null;
      app.codeClock = null;
      show('dashboard');
      openJoin(null, msg.message, app.serverName);
      return;
    case 'code-sending':
      return showCodeStep(msg, true);
    case 'code-required':
      return showCodeStep(msg, false);
    case 'code-invalid':
      releaseCodeBusy('verify');
      codeUi.error();
      $('#code-error').textContent = msg.message;
      return;
    case 'code-wait':
      releaseCodeBusy('resend');
      if (app.codeClock) app.codeClock.resendAt = Date.now() + msg.resendIn * 1000;
      $('#code-error').textContent = `Wait ${msg.resendIn} s before asking for another code.`;
      return;
    case 'waiting-approval':
      releaseCodeBusy();
      return waitingApproval(msg);
    case 'host-offline':
      if (app.creds && app.rejoinTimer) return; // keep retrying quietly
      show('dashboard');
      dashAlert(msg.message);
      return;
    case 'denied':
      if (app.rejoinTimer && msg.reason === 'busy') return;
      stopRejoin();
      app.creds = null;
      show('dashboard');
      dashAlert(msg.message);
      return;
    case 'approved':
    case 'resumed':
      return onApproved(msg);
    case 'resume-failed':
      clearSession();
      if (app.creds) { startRejoin('Session expired', 'Asking the host to approve again…'); return; }
      closePeer();
      show('dashboard');
      dashAlert('Your session expired. Join the room again.', 'info');
      return;
    case 'signal':
      return onSignal(msg.data);
    case 'input-enabled':
      app.inputEnabled = msg.enabled;
      toast(msg.enabled ? 'The host enabled remote control' : 'The host paused remote control (view only)');
      return;
    case 'session-ended':
      return onSessionEnded(msg.reason);
    default:
  }
}

function onApproved(msg) {
  stopRejoin();
  if (msg.deviceToken && app.creds?.email) {
    saveTrust(app.creds.email, msg.deviceToken, msg.deviceDays || 30);
    app.creds.deviceToken = msg.deviceToken;
    toast(`This Chromebook is remembered for ${msg.deviceDays || 30} days.`);
  }
  const code = app.session?.code || app.creds?.code;
  app.session = {
    code, sessionId: msg.sessionId, resumeToken: msg.resumeToken, hostName: msg.hostName,
    server: app.server, serverName: app.serverName,
  };
  sessionStorage.setItem(SS.session, JSON.stringify(app.session));
  app.iceServers = msg.iceServers || [];
  app.inputEnabled = msg.inputEnabled !== false;
  addRecent(code, msg.hostName, SITE_MODE ? app.serverName : '');
  $('#hud-host').textContent = msg.hostName;
  document.title = `${msg.hostName} · Chicken Remote`;
  if (app.view !== 'stream') {
    show('stream');
    $('#click-hint').hidden = prefs.mode !== 'game';
  }
  if (!peerConnected()) {
    reconnectOverlay(msg.type === 'resumed' ? 'Reconnecting…' : 'Starting stream…', 'Setting up a direct connection.');
    if (msg.type === 'resumed') requestFreshConnection();
  }
}

function onSessionEnded(reason) {
  const messages = {
    'ended-by-host': 'The host ended the session.',
    replaced: 'Another device connected to the host.',
    'host-panic-hotkey': 'The host used the emergency disconnect hotkey.',
    'host-stopped-sharing': 'The host stopped sharing the screen.',
    'reconnect-timeout': 'The connection was lost for too long.',
    'room-closed': 'The host closed the room.',
    'client-left': 'Disconnected.',
  };
  closePeer();
  clearSession();
  if ((reason === 'host-offline') && app.creds) {
    startRejoin('Host went offline', 'Waiting for it to come back. You will need to be approved again.');
    return;
  }
  show('dashboard');
  dashAlert(messages[reason] || `Session ended (${reason}).`, reason === 'client-left' ? 'info' : 'error');
}

function clearSession() {
  app.session = null;
  sessionStorage.removeItem(SS.session);
}

// Automatic re-join (needs host approval again) while we still hold the password in memory.
function startRejoin(title, sub) {
  if (app.view === 'stream') reconnectOverlay(title, sub); else connecting(title, sub);
  stopRejoin();
  const attempt = () => {
    if (!app.creds) return stopRejoin();
    send({ type: 'join', ...app.creds });
  };
  attempt();
  app.rejoinTimer = setInterval(attempt, 6000);
}
function stopRejoin() { clearInterval(app.rejoinTimer); app.rejoinTimer = null; }

// ======================================================== email code step
const codeUi = codeBoxes($('#code-boxes'), { onComplete: () => submitCode() });
$('#code-remember').checked = Boolean(prefs.rememberDevice);

function showCodeStep(msg, sending) {
  stopRejoin();
  // We sent a trusted-device token but the laptop asked for a code: the token is no longer valid.
  if (app.creds?.deviceToken) {
    forgetTrust(app.creds.email);
    app.creds.deviceToken = undefined;
  }
  if (app.view !== 'code') {
    codeUi.clear();
    $('#code-error').textContent = '';
  }
  show('code');
  $('#code-email').textContent = msg.emailHint;
  $('#code-sending').hidden = !sending;
  codeUi.disable(sending);
  if (sending) return;
  releaseCodeBusy('resend');
  app.codeClock = { resendAt: Date.now() + msg.resendIn * 1000, expiresAt: Date.now() + msg.expiresIn * 1000 };
  tickCode();
  codeUi.focus();
}

function tickCode() {
  const c = app.codeClock;
  if (!c || app.view !== 'code') return;
  const wait = Math.ceil((c.resendAt - Date.now()) / 1000);
  const btn = $('#code-resend');
  if (!app.codeBusy.resend) {
    btn.disabled = wait > 0;
    btn.textContent = wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code';
  }
  const left = (c.expiresAt - Date.now()) / 1000;
  $('#code-expires').textContent = left > 0 ? `The code expires in ${countdown(left)}.` : 'The code expired. Press Cancel and sign in again.';
}
setInterval(tickCode, 500);

function releaseCodeBusy(which) {
  for (const k of which ? [which] : ['verify', 'resend']) {
    app.codeBusy[k]?.();
    app.codeBusy[k] = null;
  }
}

function submitCode() {
  if (app.codeBusy.verify || !$('#code-sending').hidden) return;
  const code = codeUi.value();
  if (code.length !== 6) { $('#code-error').textContent = 'Enter all 6 digits from the email.'; return; }
  $('#code-error').textContent = '';
  prefs.rememberDevice = $('#code-remember').checked;
  savePrefs();
  app.codeBusy.verify = busy($('#code-submit'));
  if (!send({ type: 'verify-code', code, remember: prefs.rememberDevice })) {
    releaseCodeBusy('verify');
    $('#code-error').textContent = 'Not connected to your computer right now. Try again in a moment.';
  }
}
$('#code-form').addEventListener('submit', (e) => { e.preventDefault(); submitCode(); });
$('#code-resend').onclick = () => {
  codeUi.clear();
  $('#code-error').textContent = '';
  app.codeBusy.resend = busy($('#code-resend'));
  if (!send({ type: 'resend-code' })) releaseCodeBusy('resend');
};
$('#code-cancel').onclick = () => {
  send({ type: 'cancel' });
  releaseCodeBusy();
  app.creds = null;
  app.codeClock = null;
  show('dashboard');
};

function waitingApproval(msg) {
  const trusted = msg.verifiedBy === 'trusted-device';
  const go = () => connecting(`Waiting for ${msg.hostName} to approve…`, 'Click "Approve" on the laptop to start playing.', [
    ['done', 'Room code, email and password'],
    ['done', trusted ? 'Trusted Chromebook: no email code needed' : 'Email code verified'],
    ['wait', `Approval on ${msg.hostName}`],
  ]);
  if (app.view !== 'code') return go();
  codeUi.ok();
  // Let the green boxes show for a moment. Any other view change cancels this.
  app.viewTimer = setTimeout(go, 500);
}

// Trusted-device tokens ("Remember this Chromebook"), stored per account email.
const trustKey = (email) => String(email || '').trim().toLowerCase();
function loadTrust() { return safeJson(localStorage.getItem(LS.trust)) || {}; }
function deviceTokenFor(email) {
  const t = loadTrust()[trustKey(email)];
  return t && t.expiresAt > Date.now() ? t.token : undefined;
}
function saveTrust(email, token, days) {
  const all = loadTrust();
  for (const [k, v] of Object.entries(all)) if (!v || v.expiresAt <= Date.now()) delete all[k];
  all[trustKey(email)] = { token, expiresAt: Date.now() + days * 86400000 };
  localStorage.setItem(LS.trust, JSON.stringify(all));
}
function forgetTrust(email) {
  const all = loadTrust();
  delete all[trustKey(email)];
  localStorage.setItem(LS.trust, JSON.stringify(all));
}

// ================================================================= WebRTC
function signal(data) { send({ type: 'signal', data }); }

function peerConnected() { return app.pc?.connectionState === 'connected'; }

function createPeer(pcId) {
  closePeer();
  app.pcId = pcId;
  const pc = new RTCPeerConnection({ iceServers: app.iceServers, bundlePolicy: 'max-bundle' });
  app.pc = pc;
  app.channels = createChannels(pc);
  app.channels.reliable.onopen = () => {
    sendQuality();
    app.channels.reliable.send(JSON.stringify({ type: 'hello', ua: navigator.userAgent }));
  };
  app.channels.reliable.onmessage = (e) => onHostMessage(e.data);

  pc.ontrack = (e) => {
    // Ask the receiver to play frames as soon as they are decoded.
    try { e.receiver.jitterBufferTarget = 0; } catch { /* older Chrome */ }
    try { e.receiver.playoutDelayHint = 0; } catch { /* newer Chrome */ }
    const video = $('#video');
    const stream = video.srcObject instanceof MediaStream ? video.srcObject : new MediaStream();
    stream.addTrack(e.track);
    if (video.srcObject !== stream) video.srcObject = stream;
    video.volume = prefs.volume;
    video.play().catch(() => {
      video.muted = true;
      video.play().catch(() => {});
      toast('Click the stream to enable sound');
      video.addEventListener('click', () => { video.muted = false; }, { once: true });
    });
  };
  pc.onicecandidate = (e) => { if (e.candidate) signal({ kind: 'candidate', candidate: e.candidate.toJSON(), pcId }); };
  pc.onconnectionstatechange = () => {
    if (app.pc !== pc) return;
    const st = pc.connectionState;
    if (st === 'connected') {
      clearTimeout(app.recoveryTimer);
      app.recoveryTimer = null;
      $('#reconnect').hidden = true;
      startStats();
    } else if (st === 'disconnected' || st === 'failed') {
      reconnectOverlay('Connection interrupted', 'Trying to restore the stream…');
      scheduleRecovery(st === 'failed' ? 0 : 3000);
    }
  };
}

// If the peer connection does not recover by itself (ICE restart from the
// host), ask the host for a brand-new connection, and keep asking.
function scheduleRecovery(delay) {
  if (app.recoveryTimer) return;
  app.recoveryTimer = setTimeout(function retry() {
    if (peerConnected() || !app.session) { app.recoveryTimer = null; return; }
    requestFreshConnection();
    app.recoveryTimer = setTimeout(retry, 8000);
  }, delay);
}

function requestFreshConnection() { signal({ kind: 'need-offer' }); }

function closePeer() {
  clearInterval(app.statsTimer);
  clearTimeout(app.recoveryTimer);
  app.recoveryTimer = null;
  if (app.pc) { app.pc.onconnectionstatechange = null; app.pc.close(); }
  app.pc = null;
  app.channels = null;
  app.stats = null;
  app.hostStats = null;
  const v = $('#video');
  if (v.srcObject) { v.srcObject.getTracks().forEach((t) => t.stop()); v.srcObject = null; }
}

async function onSignal(data) {
  if (!data || typeof data.pcId !== 'number') return;
  if (data.kind === 'description' && data.description?.type === 'offer') {
    if (data.pcId !== app.pcId || !app.pc) createPeer(data.pcId);
    const pc = app.pc;
    try {
      await pc.setRemoteDescription(data.description);
      for (const t of pc.getTransceivers()) if (t.receiver.track?.kind === 'video') preferCodecs(t);
      await pc.setLocalDescription();
      signal({ kind: 'description', description: pc.localDescription.toJSON(), pcId: data.pcId });
      const queued = app.pendingCandidates.filter((c) => c.pcId === data.pcId);
      app.pendingCandidates = [];
      for (const c of queued) await pc.addIceCandidate(c.candidate).catch(() => {});
    } catch (err) {
      console.error('negotiation failed', err);
    }
  } else if (data.kind === 'candidate') {
    if (data.pcId === app.pcId && app.pc?.remoteDescription) app.pc.addIceCandidate(data.candidate).catch(() => {});
    else if (data.pcId > app.pcId || !app.pc?.remoteDescription) app.pendingCandidates.push(data);
  }
}

function sendChannel(name, obj) {
  const ch = app.channels?.[name];
  if (ch?.readyState === 'open') { ch.send(JSON.stringify(obj)); return true; }
  return false;
}

function onHostMessage(raw) {
  const msg = safeJson(raw);
  if (!msg) return;
  if (msg.type === 'pong') {
    const t = app.pings.get(msg.id);
    if (t != null) { app.pingMs = performance.now() - t; app.pings.delete(msg.id); }
  } else if (msg.type === 'host-stats') {
    app.hostStats = msg;
  } else if (msg.type === 'quality-applied') {
    const t = msg.tier;
    $('#i-tier').textContent = t ? `${t.height}p · ${t.fps} fps · ${fmtBitrate(t.kbps * 1000)}` : '-';
  }
}

// ================================================================== input
const input = new InputCapture({
  stage: $('#stage'),
  video: $('#video'),
  sendReliable: (e) => { if (app.inputEnabled) sendChannel('reliable', { type: 'in', e }); },
  sendMotion: (e) => { if (app.inputEnabled) sendChannel('motion', { type: 'in', e }); },
  onHotkey: () => { showHud(true); togglePanel(true); },
  onLockChange: (locked) => {
    $('#click-hint').hidden = locked || input.mode !== 'game' || !$('#panel').hidden;
    if (locked) { showHud(false); togglePanel(false); }
  },
});
app.input = input;
input.setMode(prefs.mode);
input.sensitivity = prefs.sensitivity;
input.rawMouse = prefs.rawMouse;

// ================================================================== stats
function startStats() {
  clearInterval(app.statsTimer);
  app.stats = new StatsMonitor(app.pc);
  app.statsTimer = setInterval(statsTick, 1000);
}

let pingId = 0;
async function statsTick() {
  const id = ++pingId;
  app.pings.set(id, performance.now());
  if (app.pings.size > 10) app.pings.delete(app.pings.keys().next().value);
  sendChannel('reliable', { type: 'ping', id });

  if (!app.stats) return;
  const s = await app.stats.sample().catch(() => null);
  if (!s) return;
  app.lastStats = s;
  const hs = app.hostStats;
  const ping = app.pingMs != null ? Math.round(app.pingMs) : s.rttMs;
  const q = rateQuality({ pingMs: ping, loss: s.loss, fps: s.fps, targetFps: hs?.tier?.fps || prefs.quality.fps });
  const lines = [
    ['Quality', `<span class="q-${q.cls}">● ${q.label}</span>`],
    ['FPS', `${Math.round(s.fps)}${hs?.tier ? ` / ${hs.tier.fps}` : ''}`],
    ['Ping', ping != null ? `${ping} ms` : '-'],
    ['Bitrate', fmtBitrate(s.bitrate)],
    ['Resolution', s.width ? `${s.width}×${s.height}` : '-'],
    ['Packet loss', `${(s.loss * 100).toFixed(1)}%`],
    ['Jitter', `${s.jitterMs} ms`],
    ['Decode', s.decodeMs != null ? `${s.decodeMs.toFixed(1)} ms` : '-'],
    ['Buffer', s.jitterBufferMs != null ? `${Math.round(s.jitterBufferMs)} ms` : '-'],
    ['Route', s.route],
  ];
  $('#stats-overlay').innerHTML = lines.map(([k, v]) => `<div><span class="k">${k}</span>${v}</div>`).join('');
  $('#i-codec').textContent = s.codec;
  $('#i-decoder').textContent = `${s.decoder}${s.hwDecode === true ? ' (hardware)' : s.hwDecode === false ? ' (software)' : ''}`;
  $('#i-encoder').textContent = hs?.encoder || '-';
  $('#i-route').textContent = s.route;
}

// ======================================================= settings panel
function fillSelect(sel, options, value) {
  sel.innerHTML = options.map(([v, label]) => `<option value="${v}">${label}</option>`).join('');
  sel.value = String(value);
}
fillSelect($('#q-res'), Object.entries(RESOLUTIONS).map(([k, r]) => [k, r.label]), prefs.quality.resolution);
fillSelect($('#q-fps'), FPS_OPTIONS.map((f) => [f, `${f} fps`]), prefs.quality.fps);
fillSelect($('#q-bitrate'), BITRATE_OPTIONS.map((b) => [b.kbps, b.label]), prefs.quality.bitrate);
$('#q-content').value = prefs.quality.content;
$('#q-adaptive').checked = prefs.quality.adaptive;
$('#c-mode').value = prefs.mode;
$('#c-sens').value = prefs.sensitivity;
$('#c-sens-val').textContent = `${Number(prefs.sensitivity).toFixed(2)}×`;
$('#c-raw').checked = prefs.rawMouse;
$('#c-volume').value = prefs.volume;
$('#c-stats').checked = prefs.showStats;
$('#stats-overlay').hidden = !prefs.showStats;
updateModeButton();

function readQuality() {
  prefs.quality = {
    resolution: $('#q-res').value,
    fps: Number($('#q-fps').value),
    bitrate: Number($('#q-bitrate').value),
    adaptive: $('#q-adaptive').checked,
    content: $('#q-content').value,
  };
  savePrefs();
  sendQuality();
}
function sendQuality() { sendChannel('reliable', { type: 'quality', quality: prefs.quality }); }
for (const id of ['#q-res', '#q-fps', '#q-bitrate', '#q-content', '#q-adaptive']) $(id).addEventListener('change', readQuality);

$('#c-mode').onchange = (e) => setMode(e.target.value);
$('#c-sens').oninput = (e) => {
  prefs.sensitivity = Number(e.target.value);
  input.sensitivity = prefs.sensitivity;
  $('#c-sens-val').textContent = `${prefs.sensitivity.toFixed(2)}×`;
  savePrefs();
};
$('#c-raw').onchange = (e) => { prefs.rawMouse = e.target.checked; input.rawMouse = prefs.rawMouse; savePrefs(); };
$('#c-volume').oninput = (e) => { prefs.volume = Number(e.target.value); $('#video').volume = prefs.volume; $('#video').muted = false; savePrefs(); };
$('#c-stats').onchange = (e) => { prefs.showStats = e.target.checked; $('#stats-overlay').hidden = !prefs.showStats; savePrefs(); };

function setMode(mode) {
  prefs.mode = mode;
  savePrefs();
  input.setMode(mode);
  $('#c-mode').value = mode;
  $('#click-hint').hidden = mode !== 'game' || input.locked;
  updateModeButton();
}
function updateModeButton() { $('#hud-mode').textContent = `Mouse: ${prefs.mode === 'game' ? 'Game' : 'Desktop'}`; }

function togglePanel(force) {
  const open = force ?? $('#panel').hidden;
  $('#panel').hidden = !open;
  $('#hud-settings').classList.toggle('on', open);
  if (open) $('#click-hint').hidden = true;
  else $('#click-hint').hidden = input.mode !== 'game' || input.locked;
}

// =================================================================== HUD
function showHud(visible) {
  $('#hud').classList.toggle('hide', !visible);
  clearTimeout(app.hudTimer);
  if (visible) app.hudTimer = setTimeout(() => { if ($('#panel').hidden) $('#hud').classList.add('hide'); }, 3500);
}
$('#hud-handle').addEventListener('mouseenter', () => showHud(true));
$('#hud').addEventListener('mouseenter', () => clearTimeout(app.hudTimer));
$('#hud').addEventListener('mouseleave', () => showHud(true));
document.addEventListener('mousemove', (e) => { if (app.view === 'stream' && !input.locked && e.clientY < 40) showHud(true); });

$('#hud-stats').onclick = () => { $('#c-stats').checked = !prefs.showStats; $('#c-stats').dispatchEvent(new Event('change')); };
$('#hud-settings').onclick = () => togglePanel();
$('#hud-mode').onclick = () => setMode(prefs.mode === 'game' ? 'desktop' : 'game');
$('#hud-kb').onclick = () => {
  input.keyboardEnabled = !input.keyboardEnabled;
  if (!input.keyboardEnabled) input.releaseAll();
  $('#hud-kb').textContent = `Keyboard: ${input.keyboardEnabled ? 'On' : 'Off'}`;
};
$('#hud-fullscreen').onclick = toggleFullscreen;
$('#hud-disconnect').onclick = leave;
$('#btn-reconnect-cancel').onclick = leave;

async function toggleFullscreen() {
  if (document.fullscreenElement) return document.exitFullscreen();
  try {
    await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    // Keyboard Lock lets Esc, Tab, Alt and friends reach the game.
    await navigator.keyboard?.lock?.().catch(() => {});
  } catch { toast('Fullscreen was blocked by the browser'); }
}
document.addEventListener('fullscreenchange', () => {
  $('#hud-fullscreen').classList.toggle('on', Boolean(document.fullscreenElement));
  if (!document.fullscreenElement) navigator.keyboard?.unlock?.();
});

function reconnectOverlay(title, sub) {
  if (app.view !== 'stream') return connecting(title, sub);
  $('#reconnect-title').textContent = title;
  $('#reconnect-sub').textContent = sub;
  $('#reconnect').hidden = false;
}

function leave() {
  send({ type: 'leave' });
  stopRejoin();
  app.creds = null;
  closePeer();
  clearSession();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  show('dashboard');
  dashAlert('Disconnected.', 'info');
}

// ============================================================ dashboard
function recent() { return safeJson(localStorage.getItem(LS.recent)) || []; }
function addRecent(code, hostName, server = '') {
  if (!code) return;
  const list = recent().filter((r) => r.code !== code && !(hostName && r.hostName === hostName));
  list.unshift({ code, hostName, server, last: Date.now() });
  localStorage.setItem(LS.recent, JSON.stringify(list.slice(0, 6)));
  renderRecent();
}
function renderRecent() {
  const list = recent();
  $('#recent-empty').hidden = list.length > 0;
  $('#connect-sub').textContent = list.length ? `Reconnect to ${list[0].hostName}.` : 'Connect with a room code.';
  const ul = $('#recent-list');
  ul.replaceChildren(...list.map((r) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="dot good"></span><div class="grow"><strong></strong><span class="meta"></span></div><button class="btn ghost small" title="Remove">✕</button>';
    li.querySelector('strong').textContent = r.hostName || 'Computer';
    li.querySelector('.meta').textContent = `${r.code}${r.server ? ` · ${r.server}` : ''} · ${timeAgo(r.last)}`;
    li.onclick = () => openJoin(r.code, null, r.server);
    li.querySelector('button').onclick = (e) => {
      e.stopPropagation();
      localStorage.setItem(LS.recent, JSON.stringify(recent().filter((x) => x.code !== r.code)));
      renderRecent();
    };
    return li;
  }));
}

function joinError(text) {
  const box = $('#join-error');
  box.replaceChildren();
  if (!text) return;
  const div = document.createElement('div');
  div.className = 'alert error';
  div.textContent = text;
  box.append(div);
}

function openJoin(code, error, server) {
  $('#join-modal').hidden = false;
  joinError(error);
  if (code) $('#j-code').value = code;
  if (SITE_MODE) $('#j-server').value = server || $('#j-server').value || app.serverName || localStorage.getItem(LS.server) || '';
  if (!$('#j-email').value) $('#j-email').value = localStorage.getItem(LS.email) || '';
  $('#j-name').value = localStorage.getItem(LS.name) || 'Chromebook';
  $('#j-password').value = '';
  const empty = ['#j-server', '#j-code', '#j-email'].find((sel) => (sel !== '#j-server' || SITE_MODE) && !$(sel).value);
  $(empty || '#j-password').focus();
}

$('#j-code').addEventListener('input', (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  e.target.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
});
$('#join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('#j-code').value.trim();
  const email = $('#j-email').value.trim();
  const password = $('#j-password').value;
  const name = $('#j-name').value.trim() || 'Chromebook';
  let server = null;
  if (SITE_MODE) {
    server = normalizeServer($('#j-server').value, location.protocol);
    if (server.error) { joinError(server.error); return $('#j-server').focus(); }
  }
  if (code.replace(/-/g, '').length !== 8) { joinError('The room code has 8 characters, like ABCD-EFGH.'); return $('#j-code').focus(); }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { joinError('Enter the email of your Chicken Remote account.'); return $('#j-email').focus(); }
  if (!password) { joinError('Enter your password.'); return $('#j-password').focus(); }
  localStorage.setItem(LS.name, name);
  localStorage.setItem(LS.email, email);
  $('#join-modal').hidden = true;
  clearSession();
  app.creds = { code, email, password, name, deviceToken: deviceTokenFor(email) };
  if (SITE_MODE) {
    connecting(`Connecting to ${server.name}…`, 'Checking your room code, email and password.');
    app.pendingJoin = true;
    useServer(server);
    return;
  }
  connecting('Checking your room code, email and password…');
  if (!send({ type: 'join', ...app.creds })) {
    show('dashboard');
    dashAlert('Not connected to the server yet. Try again in a moment.');
  }
});
$('#j-cancel').onclick = () => { $('#join-modal').hidden = true; };
$('#btn-join').onclick = () => openJoin('');
$('#btn-connect').onclick = () => openJoin(recent()[0]?.code || '', null, recent()[0]?.server);
$('#btn-create').onclick = () => {
  if (!SITE_MODE && ['localhost', '127.0.0.1'].includes(location.hostname)) {
    location.href = `http://localhost:${Number(location.port || 80) + 1}/`;
    return;
  }
  $('#create-modal').hidden = false;
};
$('#create-ok').onclick = () => { $('#create-modal').hidden = true; };
$('#btn-cancel').onclick = () => {
  send({ type: 'cancel' });
  stopRejoin();
  app.creds = null;
  show('dashboard');
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && app.view !== 'stream') { $('#join-modal').hidden = true; $('#create-modal').hidden = true; }
});

// ============================================================ capability
function capabilities() {
  $('#st-https').textContent = window.isSecureContext ? 'Yes' : 'No (use the https link)';
  $('#st-webrtc').textContent = 'RTCPeerConnection' in window ? 'Supported' : 'Not supported';
  $('#st-lock').textContent = 'requestPointerLock' in Element.prototype ? 'Supported' : 'Not supported';
  $('#st-kblock').textContent = navigator.keyboard?.lock ? 'Supported (in fullscreen)' : 'Not supported';
  probeHardware('client').then((r) => {
    $('#st-hwdec').textContent = !r.webcodecs ? 'Unknown (no WebCodecs)' : r.h264 ? 'Available' : 'Not detected';
  });
}

// ================================================================== boot
renderRecent();
capabilities();
spotlight();
// A "Chromebook link" from the host panel: …/app/#server=<address>&code=<room code>.
// The room code is removed from the address bar once read.
function readLinkFragment() {
  const frag = new URLSearchParams(location.hash.slice(1));
  if (!frag.get('server') && !frag.get('code')) return null;
  history.replaceState(null, '', location.pathname + location.search);
  return { server: frag.get('server') || '', code: frag.get('code') || '' };
}
let linkPrefill = null;
if (SITE_MODE) {
  for (const sel of ['#j-server-field', '#st-address-row', '#create-download']) $(sel).hidden = false;
  linkPrefill = readLinkFragment();
  // Pasting a link into a tab that already has the app open only changes the
  // fragment (no reload), so handle that too.
  window.addEventListener('hashchange', () => {
    const link = readLinkFragment();
    if (!link || app.view !== 'dashboard') return;
    const parsed = normalizeServer(link.server, location.protocol);
    if (!parsed.error) useServer(parsed);
    openJoin(link.code, null, link.server);
  });
  const saved = app.session?.server
    ? { url: app.session.server, name: app.session.serverName }
    : normalizeServer(linkPrefill?.server || localStorage.getItem(LS.server) || '', location.protocol);
  if (!saved.error) { app.server = saved.url; app.serverName = saved.name; }
  $('#st-address').textContent = app.serverName || 'Not set';
}
if (app.session) connecting('Resuming your session…');
else show('dashboard');
openWs();
if (linkPrefill && !app.session) openJoin(linkPrefill.code, null, linkPrefill.server);
