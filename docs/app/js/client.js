// Chromebook / browser client.
import {
  $, toast, fmtBitrate, timeAgo, RESOLUTIONS, FPS_OPTIONS, BITRATE_OPTIONS, DEFAULT_QUALITY, OLD_DEFAULT_QUALITY,
  probeCodecs, describeHardware, CODEC_CHOICES as CODECS, createChannels, wsUrl, normalizeServer, codeBoxes, spotlight, busy, countdown,
} from './common.js';
import { InputCapture, videoBox } from './input.js';
import { StatsMonitor, rateQuality } from './stats.js';
import * as srp from './srp.js';
import * as keystore from './keystore.js';

// Never run inside another site's page: it could lay its own buttons over this one and trick
// you into clicking (clickjacking). GitHub Pages can't send the header that forbids framing,
// so the app checks for itself.
if (window.top !== window.self) {
  const p = document.createElement('p');
  p.style.cssText = 'font: 16px system-ui, sans-serif; color: #fff; padding: 24px; max-width: 520px';
  const a = document.createElement('a');
  a.href = location.href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.style.color = '#8be9ff';
  a.textContent = 'Open Chicken Remote in its own tab';
  p.append("For your safety, Chicken Remote doesn't run inside other pages. ", a);
  document.body.replaceChildren(p);
  throw new Error('Chicken Remote refuses to run inside a frame');
}

const PROTOCOL = 2; // the laptop's sign-in version this app speaks (see server/signaling.js)
const LS = { recent: 'cr.recent', prefs: 'cr.prefs', name: 'cr.deviceName', server: 'cr.server', email: 'cr.email' };
const SS = { session: 'cr.session' };
localStorage.removeItem('cr.trust'); // trusted-device tokens from before the secure sign-in
// "site" = this page is hosted on GitHub Pages and talks to the laptop by its
// computer address; otherwise it is served by the laptop itself (same origin).
const SITE_MODE = document.querySelector('meta[name="cr-mode"]')?.content === 'site';

const prefs = Object.assign({
  quality: { ...DEFAULT_QUALITY }, mode: 'game', sensitivity: 1, rawMouse: true, volume: 1, showStats: true, rememberDevice: false,
}, safeJson(localStorage.getItem(LS.prefs)) || {});
prefs.quality = { ...DEFAULT_QUALITY, ...prefs.quality };
// Settings saved before "Match this screen" existed, and never changed by hand,
// move to the new default.
if (prefs.qv !== 2) {
  if (Object.keys(OLD_DEFAULT_QUALITY).every((k) => prefs.quality[k] === OLD_DEFAULT_QUALITY[k])) prefs.quality.resolution = 'auto';
  prefs.qv = 2;
}

const app = {
  ws: null,
  wsBackoff: 500,
  wsTimer: null,
  wsFails: 0,
  server: null,         // site mode: wss://…/ws of the laptop
  serverName: '',       // site mode: what the user typed, e.g. the tunnel words
  conn: null,           // this connection's sign-in state (see openWs)
  pendingJoin: false,   // start the sign-in as soon as the laptop says hello
  // { code, email, name, password } in memory only; once the password has been turned into
  // the sign-in secret x (for this laptop's salt), the password itself is dropped.
  creds: null,
  pendingDeviceKey: null, // key pair for "Remember this Chromebook", until the laptop approves
  codeClock: null,      // { resendAt, expiresAt } of the emailed sign-in code
  codeBusy: { verify: null, resend: null },
  session: loadSession(), // { code, sessionId, resumeKey, host, hostName, server, serverName }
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
function loadSession() {
  const s = safeJson(sessionStorage.getItem(SS.session));
  if (s && typeof s.resumeKey === 'string' && typeof s.sessionId === 'string' && typeof s.host === 'string') return s;
  sessionStorage.removeItem(SS.session);
  return null;
}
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

// The address this app connects to. It is part of the sign-in proofs, so a fake page that
// passes your sign-in on to your real laptop gets refused by the laptop.
function serverHost() {
  try { return new URL(signalingUrl()).host.toLowerCase(); } catch { return ''; }
}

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
  // stage: idle -> auth (proofs being exchanged) -> signed-in (the laptop proved itself) -> session
  const conn = { ws, host: serverHost(), nonce: null, stage: 'idle', proven: false, auth: null, resumeKey: null, usedDevice: null, resuming: false, queue: Promise.resolve() };
  app.conn = conn;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    app.wsBackoff = 500;
    app.wsFails = 0;
    $('#st-server').textContent = 'Online';
    // The resume or sign-in starts when the laptop's hello (with this connection's nonce) arrives.
  };
  ws.onmessage = (e) => {
    const msg = safeJson(e.data);
    if (!msg || typeof msg.type !== 'string') return;
    // One message at a time, in order: some steps wait for WebCrypto.
    conn.queue = conn.queue.then(() => (app.conn === conn ? onServer(msg, conn) : null)).catch((err) => console.error(err));
  };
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
    if (app.pendingJoin && app.creds) beginJoin();
    return; // still connecting: the laptop's hello starts the pending sign-in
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

// Messages a laptop may only send once it has proved, on this connection, that it knows your
// password (or the session's key, on resume). A fake laptop can't, so it can't ask for codes,
// show a stream or receive your keys and clicks.
const NEEDS_PROOF = new Set(['code-sending', 'code-required', 'code-invalid', 'code-wait', 'waiting-approval',
  'approved', 'denied', 'host-offline', 'signal', 'input-enabled', 'session-ended']);

async function onServer(msg, conn) {
  if (NEEDS_PROOF.has(msg.type) && !conn.proven) return;
  switch (msg.type) {
    case 'hello':
      return onHello(msg, conn);
    case 'auth-challenge':
      return onChallenge(msg, conn);
    case 'auth-ok':
      return onAuthOk(msg, conn);
    case 'auth-failed':
      conn.stage = 'idle';
      conn.auth = null;
      if (app.rejoinTimer && msg.reason === 'busy') return; // the next attempt follows shortly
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
      conn.stage = 'idle';
      if (app.creds && app.rejoinTimer) return; // keep retrying quietly
      show('dashboard');
      dashAlert(msg.message);
      return;
    case 'denied':
      conn.stage = 'idle';
      if (app.rejoinTimer && msg.reason === 'busy') return;
      stopRejoin();
      app.creds = null;
      app.pendingDeviceKey = null;
      show('dashboard');
      dashAlert(msg.message);
      return;
    case 'approved':
      return onApproved(msg, conn);
    case 'resumed':
      return onResumed(msg, conn);
    case 'resume-failed':
      conn.stage = 'idle';
      conn.resuming = false;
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
      conn.stage = 'idle';
      return onSessionEnded(msg.reason);
    default:
  }
}

const OUTDATED_LAPTOP = 'Your laptop runs an older version of Chicken Remote. Update it on the laptop (download the new version from the website), then sign in. Nothing was sent to it.';

function onHello(msg, conn) {
  try { conn.nonce = srp.fromB64(msg.nonce, 32); } catch { conn.nonce = null; }
  if (msg.proto !== PROTOCOL || !conn.nonce) {
    // An old laptop would want the password itself; this app never sends it.
    conn.outdated = true;
    setStatus('bad', 'Your laptop needs an update');
    $('#st-host').textContent = 'Running an older Chicken Remote';
    if (app.session || app.pendingJoin || app.rejoinTimer || app.view === 'connecting') {
      stopRejoin();
      app.pendingJoin = false;
      app.creds = null;
      clearSession();
      closePeer();
      show('dashboard');
      dashAlert(OUTDATED_LAPTOP);
    }
    return;
  }
  setStatus(msg.hostOnline ? 'good' : 'warn', msg.hostOnline ? 'Host online' : 'Host offline');
  $('#st-host').textContent = !msg.hostOnline ? 'Offline'
    : msg.accountUpgrade ? 'Online, needs a one-time update in its host panel'
      : msg.accountReady === false ? 'Online, account not set up yet' : msg.hasRoom ? 'Online, room open' : 'Online, no room yet';
  // Resume an approved session after a signaling drop or page reload.
  if (app.session) return sendResume(conn);
  if (app.pendingJoin && app.creds) beginJoin();
}

// Starts the sign-in now, or as soon as the laptop's hello arrives.
function beginJoin() {
  const conn = app.conn;
  if (!conn?.nonce || conn.ws.readyState !== WebSocket.OPEN) { app.pendingJoin = true; return; }
  app.pendingJoin = false;
  if (conn.outdated) {
    app.creds = null;
    show('dashboard');
    openJoin(null, OUTDATED_LAPTOP, app.serverName);
    return;
  }
  if (conn.stage !== 'idle') { send({ type: 'cancel' }); conn.stage = 'idle'; conn.auth = null; }
  startJoin(conn);
}

// Step 1: a fresh secret a; only the public A goes to the laptop, never the password.
function startJoin(conn) {
  if (!app.creds || !conn?.nonce || conn.outdated || conn.stage !== 'idle') return false;
  const start = srp.clientStart();
  conn.stage = 'auth';
  conn.auth = { a: start.a, A: start.A };
  const c = app.creds;
  return send({ type: 'join', code: c.code, email: c.email, name: c.name, host: conn.host, A: srp.toB64(start.Abytes) });
}

// x, the secret made from the password with PBKDF2 (slow on purpose), is kept for automatic
// re-joins to this laptop; the password itself is dropped once x is made.
async function passwordKey(salt, iterations) {
  const c = app.creds;
  const id = `${srp.toB64(salt)}|${iterations}`;
  if (c.x?.id === id) return c.x.value;
  if (typeof c.password !== 'string') return null;
  const value = await srp.deriveX(c.password, salt, iterations);
  if (app.creds === c) { c.x = { id, value }; delete c.password; }
  return value;
}

function signInFailed(text) {
  if (app.conn) { app.conn.stage = 'idle'; app.conn.auth = null; }
  send({ type: 'cancel' });
  stopRejoin();
  releaseCodeBusy();
  app.creds = null;
  show('dashboard');
  openJoin(null, text, app.serverName);
}

// Step 2: the laptop's salt, rounds and B -> our proof M1. We also work out the proof M2 that
// only the real laptop (which knows your password's verifier) can send back.
async function onChallenge(msg, conn) {
  const auth = conn.auth;
  if (!auth || auth.M2 || !app.creds) return;
  let salt;
  let B;
  try {
    salt = srp.fromB64(msg.salt);
    B = srp.fromB64(msg.B, srp.GROUP.len);
    if (salt.length < 8 || salt.length > 64) throw new Error('salt');
  } catch {
    return signInFailed("Your computer sent a sign-in reply this app doesn't understand.");
  }
  if (app.view === 'connecting') $('#connecting-sub').textContent = 'Checking your password…';
  let x;
  let proofs;
  try {
    x = await passwordKey(salt, msg.iterations);
    if (x !== null) proofs = await srp.clientProofs({ a: auth.a, A: auth.A, x, B, salt, email: app.creds.email, host: conn.host });
  } catch {
    return signInFailed("Your computer sent a sign-in reply this app doesn't understand.");
  }
  if (app.conn !== conn || conn.auth !== auth) return;
  if (x === null) return signInFailed('Sign in again: the password changed on your laptop.');
  auth.M2 = proofs.M2;
  auth.resumeKey = proofs.resumeKey;
  send({ type: 'auth-proof', M1: srp.toB64(proofs.M1) });
}

// Step 3: the laptop's proof. Only after it checks out does the app go on.
async function onAuthOk(msg, conn) {
  const auth = conn.auth;
  if (!auth?.M2) return;
  let M2 = null;
  try { M2 = srp.fromB64(msg.M2, srp.PROOF_BYTES); } catch { M2 = null; }
  if (!M2 || !srp.equalBytes(M2, auth.M2)) return notYourLaptop(conn);
  conn.proven = true;
  conn.stage = 'signed-in';
  conn.resumeKey = auth.resumeKey;
  conn.auth = null;
  // A remembered Chromebook signs this sign-in (and only this one) with its key.
  const email = app.creds?.email;
  const saved = email ? await keystore.load(email).catch(() => null) : null;
  let device = null;
  if (saved) {
    try {
      device = { id: saved.id, signature: await keystore.sign(saved, srp.deviceMessage(M2)) };
      conn.usedDevice = email;
    } catch { device = null; }
  }
  if (app.conn !== conn) return;
  send({ type: 'continue', device });
}

// The other end couldn't prove it knows your password, so it isn't your laptop: stop at once,
// and don't connect to that address again by ourselves.
function notYourLaptop(conn) {
  const where = SITE_MODE ? app.serverName : location.host;
  stopRejoin();
  releaseCodeBusy();
  app.creds = null;
  app.pendingJoin = false;
  app.pendingDeviceKey = null;
  clearSession();
  closePeer();
  clearTimeout(app.wsTimer);
  if (app.ws === conn.ws) { app.ws = null; app.conn = null; }
  try { conn.ws.close(); } catch { /* ignore */ }
  if (SITE_MODE) {
    if (localStorage.getItem(LS.server) === app.serverName) localStorage.removeItem(LS.server);
    app.server = null;
    app.serverName = '';
    $('#st-address').textContent = 'Not set';
  }
  setStatus('bad', 'Stopped: not your laptop');
  $('#st-server').textContent = 'Disconnected';
  $('#st-host').textContent = '-'; // whatever that computer claimed about itself means nothing
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  show('dashboard');
  dashAlert(`Stopped: the computer at "${where}" is not your laptop. It couldn't prove it knows your password, so Chicken Remote disconnected before sending anything else. Your password was never sent. Only use the computer address shown in your laptop's host panel.`);
}

// A dropped connection comes back by proving it holds this session's key (an HMAC over the
// laptop's fresh nonce); the laptop answers with its own proof.
async function sendResume(conn) {
  const s = app.session;
  if (!s || !conn.nonce || conn.stage !== 'idle') return;
  if (s.host !== conn.host) { clearSession(); return; }
  let proof;
  try {
    proof = await srp.hmac(srp.fromB64(s.resumeKey, 32), srp.resumeMessage('client', conn.nonce, s.sessionId, conn.host));
  } catch { clearSession(); return; }
  if (app.conn !== conn || app.session !== s) return;
  conn.stage = 'resume';
  conn.resuming = true;
  send({ type: 'resume', code: s.code, sessionId: s.sessionId, host: conn.host, proof: srp.toB64(proof) });
}

async function onResumed(msg, conn) {
  const s = app.session;
  if (!s || !conn.resuming || msg.sessionId !== s.sessionId) return;
  conn.resuming = false;
  let key = null;
  let ok = false;
  try {
    key = srp.fromB64(s.resumeKey, 32);
    const expected = await srp.hmac(key, srp.resumeMessage('laptop', conn.nonce, s.sessionId, conn.host));
    ok = srp.equalBytes(srp.fromB64(msg.proof, srp.PROOF_BYTES), expected);
  } catch { ok = false; }
  if (app.conn !== conn) return;
  if (!ok) return notYourLaptop(conn);
  conn.proven = true;
  conn.resumeKey = key;
  return onApproved(msg, conn);
}

function onApproved(msg, conn) {
  stopRejoin();
  conn.stage = 'session';
  const email = app.creds?.email;
  if (msg.type === 'approved' && msg.device?.id && app.pendingDeviceKey && email) {
    const days = Number(msg.device.days) || 30;
    keystore.save(email, { id: String(msg.device.id), pair: app.pendingDeviceKey, days })
      .then(() => toast(`This Chromebook is remembered for ${days} days.`))
      .catch(() => toast("Couldn't remember this Chromebook: the browser blocked its storage."));
  }
  app.pendingDeviceKey = null;
  const code = app.session?.code || app.creds?.code;
  app.session = {
    code, sessionId: msg.sessionId, resumeKey: srp.toB64(conn.resumeKey), host: conn.host, hostName: msg.hostName,
    server: app.server, serverName: app.serverName,
  };
  sessionStorage.setItem(SS.session, JSON.stringify(app.session));
  app.iceServers = msg.iceServers || [];
  app.inputEnabled = msg.inputEnabled !== false;
  // Settings go to the laptop right away (it is still asking to share the screen),
  // so the stream starts at the right size instead of switching a second later.
  signal({ kind: 'prefs', quality: { ...prefs.quality, screen: screenSize() } });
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
    if (!app.conn?.nonce) { app.pendingJoin = true; return; } // the hello starts it
    startJoin(app.conn); // does nothing while a sign-in is already under way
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
  // We signed with a remembered key but the laptop asked for a code: it no longer trusts the key.
  if (app.conn?.usedDevice) {
    keystore.forget(app.conn.usedDevice).catch(() => {});
    app.conn.usedDevice = null;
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

async function submitCode() {
  if (app.codeBusy.verify || !$('#code-sending').hidden) return;
  const code = codeUi.value();
  if (code.length !== 6) { $('#code-error').textContent = 'Enter all 6 digits from the email.'; return; }
  $('#code-error').textContent = '';
  prefs.rememberDevice = $('#code-remember').checked;
  savePrefs();
  app.codeBusy.verify = busy($('#code-submit'));
  // "Remember this Chromebook": a new key pair; only its public half goes to the laptop.
  let devicePublicKey;
  app.pendingDeviceKey = null;
  if (prefs.rememberDevice) {
    try {
      const key = await keystore.createKey();
      app.pendingDeviceKey = key.pair;
      devicePublicKey = key.publicKey;
    } catch { toast("This browser can't remember devices; you'll get an email code next time."); }
  }
  if (!send({ type: 'verify-code', code, remember: Boolean(devicePublicKey), devicePublicKey })) {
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
  if (app.conn) app.conn.stage = 'idle';
  releaseCodeBusy();
  app.creds = null;
  app.pendingDeviceKey = null;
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
      // The laptop picks the codec (it knows which encoder is fast there); the
      // answer keeps the order of its offer.
      await pc.setRemoteDescription(data.description);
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
// Keep the picture on whole device pixels (see videoBox).
const snapVideo = () => {
  const v = $('#video');
  const b = videoBox(v);
  v.style.objectPosition = b ? `${b.ox}px ${b.oy}px` : '';
};
$('#video').addEventListener('resize', snapVideo);
new ResizeObserver(snapVideo).observe($('#video'));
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
  const quality = document.createElement('span');
  quality.className = `q-${q.cls}`;
  quality.textContent = `● ${q.label}`;
  const hostFps = Number(hs?.tier?.fps);
  const encodeMs = Number(hs?.encodeMs);
  // Rough glass-to-glass estimate: half a frame waiting to be captured, encoding,
  // one way across the network, the receive buffer, decoding and one frame on screen.
  const frameMs = 1000 / Math.max(10, s.fps || hostFps || 60);
  const delayMs = ping != null && s.jitterBufferMs != null && s.decodeMs != null
    ? frameMs * 1.5 + (Number.isFinite(encodeMs) ? encodeMs : 0) + ping / 2 + s.jitterBufferMs + s.decodeMs : null;
  const lines = [
    ['Quality', quality],
    ['FPS', `${Math.round(s.fps)}${Number.isFinite(hostFps) ? ` / ${Math.round(hostFps)}` : ''}`],
    ['Ping', ping != null ? `${ping} ms` : '-'],
    ['Bitrate', fmtBitrate(s.bitrate)],
    ['Resolution', s.width ? `${s.width}×${s.height}` : '-'],
    ['Packet loss', `${(s.loss * 100).toFixed(1)}%`],
    ['Jitter', `${s.jitterMs} ms`],
    ['Encode', Number.isFinite(encodeMs) ? `${encodeMs.toFixed(1)} ms` : '-'],
    ['Decode', s.decodeMs != null ? `${s.decodeMs.toFixed(1)} ms` : '-'],
    ['Buffer', s.jitterBufferMs != null ? `${Math.round(s.jitterBufferMs)} ms` : '-'],
    ['Delay (est.)', delayMs != null ? `${Math.round(delayMs)} ms` : '-'],
    ['Route', s.route],
  ];
  $('#stats-overlay').replaceChildren(...lines.map(([k, v]) => {
    const row = document.createElement('div');
    const label = document.createElement('span');
    label.className = 'k';
    label.textContent = k;
    row.append(label, v);
    return row;
  }));
  $('#i-codec').textContent = s.codec;
  $('#i-decoder').textContent = `${s.decoder}${s.hwDecode === true ? ' (hardware)' : s.hwDecode === false ? ' (software)' : ''}`;
  $('#i-encoder').textContent = typeof hs?.encoder === 'string' ? hs.encoder.slice(0, 80) : '-';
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
$('#q-codec').value = CODECS.includes(prefs.quality.codec) ? prefs.quality.codec : 'auto';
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
    codec: $('#q-codec').value,
  };
  savePrefs();
  sendQuality();
}
// The screen in real pixels, so "Match this screen" can size the stream to it.
function screenSize() {
  const dpr = window.devicePixelRatio || 1;
  return { w: Math.round(screen.width * dpr), h: Math.round(screen.height * dpr) };
}
function sendQuality() { sendChannel('reliable', { type: 'quality', quality: { ...prefs.quality, screen: screenSize() } }); }
for (const id of ['#q-res', '#q-fps', '#q-bitrate', '#q-content', '#q-adaptive', '#q-codec']) $(id).addEventListener('change', readQuality);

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
  if (app.conn) app.conn.stage = 'idle';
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

// `fromLink`: opened from a "Chromebook link". Links only fill in the form: nothing connects
// until you press Sign in, and you're asked to check an address you haven't used before.
function openJoin(code, error, server, { fromLink = false } = {}) {
  $('#join-modal').hidden = false;
  joinError(error);
  if (code) $('#j-code').value = code;
  if (SITE_MODE) $('#j-server').value = server || $('#j-server').value || app.serverName || localStorage.getItem(LS.server) || '';
  const linked = fromLink && server ? normalizeServer(server, location.protocol) : null;
  const note = $('#join-link-note');
  note.hidden = !linked || Boolean(linked.error) || linked.name === app.serverName;
  if (!note.hidden) {
    note.replaceChildren('This link filled in the computer address ', Object.assign(document.createElement('b'), { textContent: linked.name }),
      '. Check that it matches the address in your laptop\'s host panel before you sign in.');
  }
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
  app.creds = { code, email, password, name };
  app.pendingDeviceKey = null;
  if (SITE_MODE) {
    connecting(`Connecting to ${server.name}…`, 'Checking your room code, email and password.');
    app.pendingJoin = true;
    useServer(server);
    return;
  }
  connecting('Checking your room code, email and password…');
  beginJoin();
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
  if (app.conn) { app.conn.stage = 'idle'; app.conn.auth = null; }
  app.pendingJoin = false;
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
  probeCodecs('client').then((r) => { $('#st-hwdec').textContent = describeHardware(r); });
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
    openJoin(link.code, null, link.server, { fromLink: true });
  });
  // Connect (just to show whether it's online) only to an address you used before, never to
  // one that arrived in a link.
  const saved = app.session?.server
    ? { url: app.session.server, name: app.session.serverName }
    : normalizeServer(localStorage.getItem(LS.server) || '', location.protocol);
  if (!saved.error) { app.server = saved.url; app.serverName = saved.name; }
  $('#st-address').textContent = app.serverName || 'Not set';
}
if (app.session) connecting('Resuming your session…');
else show('dashboard');
openWs();
if (linkPrefill && !app.session) openJoin(linkPrefill.code, null, linkPrefill.server, { fromLink: true });
