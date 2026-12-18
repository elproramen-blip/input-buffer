// Host control panel: captures the screen, streams it over WebRTC to the
// approved client, applies quality settings, and forwards input events from
// the client's data channels to the local server (which injects them).
import {
  $, toast, fmtBitrate, timeAgo, DEFAULT_QUALITY, RESOLUTIONS, FPS_OPTIONS, buildLadder, targetHeight, validScreen,
  preferCodecs, codecPlan, CODEC_CHOICES, probeCodecs, describeHardware, createChannels, wsUrl, adaptStep, withStartBitrate,
  codeBoxes, spotlight, busy, countdown,
} from '/js/common.js';

const params = new URLSearchParams(location.search);
const state = {
  ws: null,
  server: null,          // last host-state
  stream: null,
  pc: null,
  pcId: 0,
  channels: null,
  videoSender: null,
  sessionId: null,
  sessionName: '',
  quality: { ...DEFAULT_QUALITY },
  ladder: [],
  tier: 0,
  goodTicks: 0,
  badTicks: 0,
  lastOut: null,
  statsTimer: null,
  pendingQueue: [],
  currentRequest: null,
  requestTimer: null,
  armTimer: null, // Approve stays disabled for a second after a request appears
  restartTimer: null,
  connectedAt: 0,
  // Video codec: 'auto' is H.264, or VP8 once software H.264 can't keep up (see codecPlan).
  codecChoice: CODEC_CHOICES.includes(params.get('codec')) ? params.get('codec')
    : CODEC_CHOICES.includes(localStorage.getItem('cr.hostCodec')) ? localStorage.getItem('cr.hostCodec') : 'auto',
  hw: {},                // hardware encoders found by probeCodecs('host') (shown in the panel)
  softwareH264: false,   // software H.264 couldn't keep up here: use VP8 instead
  slowTicks: 0,
  videoTransceiver: null,
  answers: 0,            // answers applied on the current peer connection
  prefsSeen: false,      // the Chromebook's quality settings arrived for this session
  prefsWaiters: [],
};
window.__host = state; // exposed for debugging and automated tests
// Which encoders are hardware-accelerated (shown in the panel).
probeCodecs('host').then((r) => {
  state.hw = r;
  const el = document.querySelector('#hw-enc');
  if (el) el.textContent = describeHardware(r);
}).catch(() => {});
state.chromebookLink = () => chromebookLink(state.server || {});

// ------------------------------------------------------------------ activity
const LEVEL_ICON = { good: '✓', warn: '!', bad: '✕', info: 'i' };
const seenActivity = new Set();
state.localActivity = [];

function log(text, level = 'info') {
  state.localActivity.push({ t: Date.now(), level, text });
  if (state.localActivity.length > 60) state.localActivity.shift();
  renderActivity();
}

function renderActivity() {
  const items = [...(state.server?.activity || []), ...state.localActivity].sort((a, b) => b.t - a.t).slice(0, 60);
  const ul = $('#activity');
  const key = items.map((it) => `${it.t}|${it.text}`).join('\n');
  if (ul.dataset.key === key) return;
  ul.dataset.key = key;
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'info';
    li.innerHTML = '<span class="ic">i</span><span class="muted">Nothing yet. Sign-ins, codes and connections show up here.</span><time></time>';
    return ul.replaceChildren(li);
  }
  ul.replaceChildren(...items.map((it) => {
    const id = `${it.t}|${it.text}`;
    const li = document.createElement('li');
    li.className = `${it.level}${seenActivity.has(id) ? ' seen' : ''}`;
    seenActivity.add(id);
    const ic = document.createElement('span');
    ic.className = 'ic';
    ic.textContent = LEVEL_ICON[it.level] || 'i';
    const text = document.createElement('span');
    text.textContent = it.text;
    const time = document.createElement('time');
    time.textContent = new Date(it.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    li.append(ic, text, time);
    return li;
  }));
}

function alertBox(text, kind = 'error') {
  const div = document.createElement('div');
  div.className = `alert ${kind}`;
  div.textContent = text;
  $('#alerts').prepend(div);
  setTimeout(() => div.remove(), 15000);
}

// ---------------------------------------------------------------- signaling
function connect() {
  const ws = new WebSocket(wsUrl('/host-ws'));
  state.ws = ws;
  ws.onopen = () => {
    setPill('#server-pill', 'good', 'Server online');
    ws.send(JSON.stringify({ type: 'host-hello' }));
  };
  ws.onclose = () => {
    if (state.ws !== ws) return;
    setPill('#server-pill', 'bad', 'Server offline, retrying…');
    releaseAll();
    teardownSession('server-offline');
    setTimeout(connect, 2000);
  };
  ws.onmessage = (e) => onServer(JSON.parse(e.data));
}

function send(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
  else toast('Not connected to the Chicken Remote server.');
}

const REQUEST_CLOSED = {
  timeout: 'A connection request timed out',
  cancelled: 'A device cancelled its connection request',
  'host-offline': 'A connection request was dropped (panel offline)',
  'room-code-changed': 'A connection request was dropped (room code changed)',
  'room-closed': 'A connection request was dropped (room closed)',
};

function onServer(msg) {
  switch (msg.type) {
    case 'host-state': return renderState(msg);
    case 'account-result': return onAccountResult(msg);
    case 'error': return alertBox(msg.message);
    case 'security-alert': return alertBox(msg.message, 'warn');
    case 'replaced': return alertBox(msg.message, 'warn');
    case 'join-request':
      state.pendingQueue.push(msg);
      return showNextRequest();
    case 'join-resolved':
      state.pendingQueue = state.pendingQueue.filter((r) => r.requestId !== msg.requestId);
      if (state.currentRequest?.requestId === msg.requestId) closeRequest();
      if (!msg.approved && REQUEST_CLOSED[msg.reason]) log(REQUEST_CLOSED[msg.reason], 'warn');
      return showNextRequest();
    case 'session-start':
      state.sessionId = msg.sessionId;
      state.sessionName = msg.name;
      state.prefsSeen = false;
      return startPeer();
    case 'signal':
      if (msg.sessionId === state.sessionId) onSignal(msg.data);
      return;
    case 'peer-disconnected':
      log(`${state.sessionName} lost its connection; keeping the session for ${msg.graceSeconds}s`, 'warn');
      return;
    case 'peer-resumed':
      log(`${state.sessionName} reconnected`, 'good');
      return;
    case 'session-ended':
      return teardownSession(msg.reason);
    default:
  }
}

function setPill(sel, kind, text) {
  const el = $(sel);
  el.querySelector('.dot').className = `dot ${kind}`;
  el.querySelector('span:last-child').textContent = text;
}

// ---------------------------------------------------------------- UI state
const ui = {
  busy: new Map(),        // account operation -> release()
  celebrating: false,
  roomClosedByUser: false,
  roomRequested: false,
  challengeKey: '',
  challengeClock: null,
  closedRequests: new Set(),
  code: null,
  celebrateTimer: null,
};

// Buttons show a spinner until the server answers (or 30 s pass).
function hold(op, btn) {
  release(op);
  const done = busy(btn);
  const timer = setTimeout(() => release(op), 30000);
  ui.busy.set(op, () => { clearTimeout(timer); done(); });
}
function release(op) {
  ui.busy.get(op)?.();
  ui.busy.delete(op);
}
function releaseAll() { for (const op of [...ui.busy.keys()]) release(op); }

function formError(form, message, input) {
  form.querySelector('.form-error').textContent = message || '';
  for (const el of form.querySelectorAll('.invalid')) el.classList.remove('invalid');
  if (input) {
    void input.offsetWidth;
    input.classList.add('invalid');
    input.focus();
  }
}

function show(view) {
  for (const v of ['loading', 'setup', 'main']) $(`#view-${v}`).hidden = v !== view;
}

// --------------------------------------------------------------- rendering
function renderState(s) {
  state.server = s;
  const view = ui.celebrating || !s.account || s.accountChallenge?.purpose === 'reset' ? 'setup' : 'main';
  show(view);
  if (view === 'setup') renderSetup(s);
  else { ui.challengeClock = null; ui.challengeKey = ''; }
  renderAccount(s);
  renderRoom(s);
  renderSession(s);
  renderActivity();
  queuePending(s);
  if (s.account && !s.room && !ui.roomClosedByUser && !ui.celebrating && !ui.roomRequested) {
    ui.roomRequested = true;
    send({ type: 'create-room' });
  }
  if (s.room || !s.account) ui.roomRequested = false;
}

function setSteps(active) {
  for (const st of document.querySelectorAll('#setup-steps .st')) {
    const n = Number(st.dataset.step);
    st.classList.toggle('done', n < active);
    st.classList.toggle('active', n === active);
  }
}

function renderSetup(s) {
  const ch = s.accountChallenge;
  const min = s.minPassword || 8;
  $('#setup-steps').hidden = Boolean(s.account) && !ui.celebrating;
  $('#setup-done').hidden = !ui.celebrating;
  $('#setup-form').hidden = ui.celebrating || Boolean(ch);
  $('#verify-form').hidden = ui.celebrating || !ch;
  if (ui.celebrating) return setSteps(3);
  if (!ch) {
    setSteps(1);
    ui.challengeClock = null;
    ui.challengeKey = '';
    if (!$('#host-name').value) $('#host-name').value = s.defaultHostName || '';
    $('.min-pw').textContent = `(at least ${min} characters)`;
    return;
  }
  setSteps(2);
  const reset = ch.purpose === 'reset';
  $('#verify-title').textContent = reset ? 'Reset your password' : 'Check your email';
  $('#verify-email').textContent = ch.emailHint;
  $('#reset-fields').hidden = !reset;
  $('#verify-submit').textContent = reset ? 'Change password' : 'Verify email';
  $('#verify-cancel').textContent = reset ? 'Cancel' : 'Use a different email';
  ui.challengeClock = { resendAt: Date.now() + ch.resendIn * 1000, expiresAt: Date.now() + ch.expiresIn * 1000 };
  tickChallenge();
  const key = `${ch.purpose}|${ch.emailHint}`;
  if (ui.challengeKey !== key) {
    // Just switched to the code step.
    ui.challengeKey = key;
    formError($('#verify-form'), '');
    $('#reset-password').value = $('#reset-password2').value = '';
    ui.code.clear();
    setTimeout(() => ui.code.focus(), 60);
  }
}

function tickChallenge() {
  const c = ui.challengeClock;
  if (!c) return;
  const now = Date.now();
  const wait = Math.ceil((c.resendAt - now) / 1000);
  const btn = $('#verify-resend');
  if (!ui.busy.has('resend')) {
    btn.disabled = wait > 0;
    btn.textContent = wait > 0 ? `Send a new code in ${wait}s` : 'Send a new code';
  }
  const left = (c.expiresAt - now) / 1000;
  $('#verify-expires').textContent = left > 0 ? `The code expires in ${countdown(left)}.` : 'The code expired. Send a new one.';
}
setInterval(tickChallenge, 500);

function celebrate(title, text) {
  ui.celebrating = true;
  $('#done-title').textContent = title;
  $('#done-text').textContent = text;
  renderState(state.server);
  clearTimeout(ui.celebrateTimer);
  ui.celebrateTimer = setTimeout(() => {
    ui.celebrating = false;
    renderState(state.server);
  }, 2400);
}

function renderAccount(s) {
  const a = s.account;
  $('#account-pill').hidden = !a;
  $('#upgrade-form').hidden = !a?.needsUpgrade;
  if (!a) return;
  $('#account-pill-text').textContent = a.emailHint;
  $('#acct-shown-email').textContent = a.email;
  $('#acct-shown-name').textContent = a.computerName;
  $('#acct-mail-desc').textContent = !a.mail ? 'Not set'
    : a.mail.provider === 'gmail' ? `Gmail · ${a.mail.user}` : `${a.mail.host}:${a.mail.port} (${a.mail.security})`;
  const list = $('#device-list');
  const key = JSON.stringify(a.devices);
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.replaceChildren(...a.devices.map((d) => {
      const row = document.createElement('div');
      row.className = 'device-row';
      row.innerHTML = '<div class="avatar-sm"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/></svg></div>';
      const grow = document.createElement('div');
      grow.className = 'grow';
      const name = document.createElement('div');
      name.textContent = d.name;
      const meta = document.createElement('div');
      meta.className = 'meta';
      const days = Math.max(0, Math.ceil((d.expiresAt - Date.now()) / 86400000));
      meta.textContent = `Last used ${timeAgo(d.lastUsedAt || d.createdAt)} · trusted for ${days} more ${days === 1 ? 'day' : 'days'}`;
      grow.append(name, meta);
      const btn = document.createElement('button');
      btn.className = 'btn ghost small';
      btn.dataset.remove = d.id;
      btn.textContent = 'Remove';
      row.append(grow, btn);
      return row;
    }));
  }
  $('#devices-empty').hidden = a.devices.length > 0;
  $('#devices-clear').hidden = a.devices.length < 2;
}

function renderRoomCode(code) {
  const el = $('#room-code');
  if (el.dataset.code === code) return;
  el.dataset.code = code;
  el.setAttribute('aria-label', `Room code ${code}`);
  let i = 0;
  el.replaceChildren(...[...code].map((ch) => {
    const span = document.createElement('span');
    if (ch === '-') {
      span.className = 'dash';
    } else {
      span.className = 'ch';
      span.style.setProperty('--i', i++);
    }
    span.textContent = ch;
    return span;
  }));
}

function renderRoom(s) {
  $('#room-view').hidden = !s.room;
  $('#room-closed').hidden = Boolean(s.room) || !ui.roomClosedByUser;
  if (!s.room) return;
  renderRoomCode(s.room.code);
  $('#room-host-name').textContent = s.room.hostName;
  renderConnectInfo(s);
}

function renderSession(s) {
  const backend = s.inputBackend;
  setPill('#input-pill', backend === 'windows' ? 'good' : 'warn',
    backend === 'windows' ? 'Input: Windows' : `Input: ${backend} (not injecting)`);
  $('#allow-input').checked = s.inputEnabled;
  $('#allow-resume').checked = s.allowResume;
  $('#grace').textContent = `(${s.resumeGraceSeconds}s)`;
  $('#turn-state').textContent = s.hasTurn ? 'Yes' : 'No (STUN only)';
  $('#toggle-input').textContent = s.inputEnabled ? 'Pause input' : 'Resume input';

  const sess = s.session;
  $('#control-banner').hidden = !sess;
  document.body.classList.toggle('live', Boolean(sess));
  if (sess) {
    $('#banner-title').textContent = s.inputEnabled ? 'REMOTE CONTROL ACTIVE' : 'REMOTE VIEWING (input paused)';
    const how = sess.verifiedBy === 'trusted-device' ? 'trusted device' : 'email code verified';
    $('#banner-meta').textContent = `${sess.name} · ${sess.ip} · ${how}${sess.suspended ? ' · reconnecting…' : ''}`;
    $('#s-device').textContent = sess.name;
  } else {
    $('#s-device').textContent = '-';
  }
  document.title = sess ? `🔴 ${s.inputEnabled ? 'REMOTE CONTROL ACTIVE' : 'VIEWING'} · Chicken Remote` : 'Chicken Remote · Host';
}

// The tunnel's random words are the "computer address" typed on the Chromebook.
function computerAddress(tunnelUrl) {
  if (!tunnelUrl) return '';
  const host = new URL(tunnelUrl).hostname;
  return host.endsWith('.trycloudflare.com') ? host.slice(0, -'.trycloudflare.com'.length) : host;
}

function chromebookLink(s) {
  const address = computerAddress(s.urls?.tunnel);
  if (!s.urls?.site || !address || !s.room) return '';
  return `${s.urls.site}app/#server=${encodeURIComponent(address)}&code=${encodeURIComponent(s.room.code)}`;
}

function renderConnectInfo(s) {
  const address = computerAddress(s.urls?.tunnel);
  $('#address-block').hidden = !address || !s.urls?.site;
  if (address && s.urls?.site) {
    $('#computer-address').textContent = address;
    const site = `${s.urls.site}app/`;
    $('#site-link').href = site;
    $('#site-link').textContent = site.replace(/^https?:\/\//, '');
  }
  const rows = [];
  const row = (label, value) => {
    const div = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = `${label} `;
    div.append(b, document.createTextNode(value));
    rows.push(div);
  };
  if (s.urls?.tunnel) row('Direct link:', s.urls.tunnel);
  for (const u of s.urls?.lan || []) row('Same Wi-Fi:', u);
  if (!rows.length) row('', 'No network address found.');
  $('#urls').replaceChildren(...rows);
  $('#tunnel-hint').textContent = address
    ? 'Works from school or any other network. The address changes every time you start Chicken Remote.'
    : 'To connect from school or another network, start Chicken Remote with start-host-anywhere.bat. You will get a computer address to type on the Chromebook website.';
}

async function copyText(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); } catch { toast('Copy failed'); }
}
$('#copy-address').onclick = () => copyText(computerAddress(state.server?.urls?.tunnel), 'Computer address');
$('#copy-link').onclick = () => copyText(chromebookLink(state.server || {}), 'Chromebook link');
$('#copy-code').onclick = () => copyText(state.server?.room?.code || '', 'Room code');

// ----------------------------------------------------------------- modals
function openModal(sel, focusSel) {
  const m = $(sel);
  formError(m, '');
  m.hidden = false;
  setTimeout(() => $(focusSel, m)?.focus(), 50);
}
function closeModal(sel) { $(sel).hidden = true; }
for (const m of document.querySelectorAll('.modal-backdrop')) {
  if (m.id === 'request-modal') continue;
  m.addEventListener('click', (e) => {
    if (e.target === m || e.target.closest('[data-close]')) m.hidden = true;
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const m of document.querySelectorAll('.modal-backdrop:not([hidden])')) if (m.id !== 'request-modal') m.hidden = true;
});

// ------------------------------------------------------- mail settings form
function mountMailFields(container) {
  container.replaceChildren($('#tpl-mail').content.cloneNode(true));
  const f = (name) => container.querySelector(`[data-f="${name}"]`);
  const custom = f('custom');
  const sync = () => {
    container.querySelector('[data-part="gmail"]').hidden = custom.checked;
    container.querySelector('[data-part="smtp"]').hidden = !custom.checked;
  };
  custom.addEventListener('change', sync);
  f('security').addEventListener('change', () => {
    const port = { tls: '465', starttls: '587' }[f('security').value];
    if (port && ['', '465', '587'].includes(f('port').value)) f('port').value = port;
  });
  sync();
  return {
    read() {
      if (!custom.checked) return { provider: 'gmail', user: f('user').value.trim(), pass: f('pass').value };
      return {
        provider: 'smtp', host: f('host').value.trim(), port: f('port').value, security: f('security').value,
        user: f('suser').value.trim(), pass: f('spass').value, from: f('from').value.trim(),
      };
    },
    fill(m) {
      custom.checked = m?.provider === 'smtp';
      container.querySelector('details').open = custom.checked;
      if (m?.provider === 'smtp') {
        f('host').value = m.host || '';
        f('port').value = m.port || 465;
        f('security').value = m.security || 'tls';
        f('suser').value = m.user || '';
        f('from').value = m.from || '';
      } else {
        f('user').value = m?.user || '';
      }
      f('pass').value = f('spass').value = '';
      sync();
    },
    // The input for a field name the server reports ("mail-pass" -> pass).
    field(name) {
      const map = custom.checked
        ? { user: 'suser', pass: 'spass', host: 'host', port: 'port', from: 'from', security: 'security' }
        : { user: 'user', pass: 'pass' };
      return map[name] ? f(map[name]) : null;
    },
  };
}
const setupMail = mountMailFields($('#setup-mail'));
const settingsMail = mountMailFields($('#mail-fields'));

function fieldInput(form, field, extra = {}) {
  if (!field) return null;
  if (field.startsWith('mail-')) return (form.id === 'setup-form' ? setupMail : settingsMail).field(field.slice(5));
  return extra[field] ? $(extra[field]) : null;
}

// ---------------------------------------------------------- account actions
$('#setup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const min = state.server?.minPassword || 8;
  const email = $('#acct-email').value.trim();
  const p1 = $('#acct-password').value;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return formError(form, 'Enter a valid email address.', $('#acct-email'));
  if (p1.length < min) return formError(form, `Use at least ${min} characters for the password.`, $('#acct-password'));
  if (p1 !== $('#acct-password2').value) return formError(form, 'The two passwords are different.', $('#acct-password2'));
  const mail = setupMail.read();
  if (mail.provider === 'gmail' && !mail.pass.trim()) {
    return formError(form, 'Paste your Gmail app password (the steps are above).', setupMail.field('pass'));
  }
  formError(form, '');
  hold('create', $('#setup-submit'));
  send({ type: 'account-create', email, password: p1, computerName: $('#host-name').value, mail });
});

ui.code = codeBoxes($('#verify-code'), {
  onComplete: () => {
    if (state.server?.accountChallenge?.purpose === 'verify') submitCode();
    else if (!$('#reset-password').value) $('#reset-password').focus();
  },
});

function submitCode() {
  const form = $('#verify-form');
  const ch = state.server?.accountChallenge;
  if (!ch || ui.busy.has('code')) return;
  const code = ui.code.value();
  if (code.length !== 6) return formError(form, 'Enter all 6 digits from the email.');
  const msg = { type: 'account-code', code };
  if (ch.purpose === 'reset') {
    const min = state.server.minPassword || 8;
    const a = $('#reset-password').value;
    if (a.length < min) return formError(form, `Use at least ${min} characters for the new password.`, $('#reset-password'));
    if (a !== $('#reset-password2').value) return formError(form, 'The two passwords are different.', $('#reset-password2'));
    msg.newPassword = a;
  }
  formError(form, '');
  hold('code', $('#verify-submit'));
  send(msg);
}
$('#verify-form').addEventListener('submit', (e) => { e.preventDefault(); submitCode(); });
$('#verify-resend').onclick = () => {
  hold('resend', $('#verify-resend'));
  send({ type: 'account-resend' });
};
$('#verify-cancel').onclick = () => send({ type: 'account-cancel' });

function onAccountResult(msg) {
  const code = ['verify', 'reset', 'code'].includes(msg.op);
  release(code ? 'code' : msg.op);
  switch (msg.op) {
    case 'create': {
      if (msg.ok) return;
      const form = $('#setup-form');
      return formError(form, msg.message, fieldInput(form, msg.field, { email: '#acct-email', password: '#acct-password' }));
    }
    case 'verify':
    case 'reset':
    case 'code': {
      if (msg.ok) {
        ui.code.ok();
        $('#reset-password').value = $('#reset-password2').value = '';
        if (msg.op === 'verify') return celebrate("You're all set", 'Your email is verified. Opening your private room…');
        return celebrate('Password changed', 'Sign in on the Chromebook with your new password. Trusted devices were signed out.');
      }
      if (!state.server?.accountChallenge) {
        // The code expired or was locked: we're back at the start.
        if (!state.server?.account) return formError($('#setup-form'), msg.message);
        return alertBox(msg.message);
      }
      const form = $('#verify-form');
      if (msg.field === 'code') ui.code.error();
      return formError(form, msg.message, msg.field === 'newPassword' ? $('#reset-password') : null);
    }
    case 'resend':
      if (msg.ok) { ui.code.clear(); ui.code.focus(); toast(msg.message); formError($('#verify-form'), ''); }
      else formError($('#verify-form'), msg.message);
      return;
    case 'forgot':
      if (msg.ok) { closeModal('#password-modal'); toast(msg.message); }
      else formError($('#password-form'), msg.message);
      return;
    case 'password': {
      if (msg.ok) { closeModal('#password-modal'); return toast(msg.message, 5000); }
      const form = $('#password-form');
      return formError(form, msg.message, fieldInput(form, msg.field, { password: '#cp-current', newPassword: '#cp-new' }));
    }
    case 'mail': {
      if (msg.ok) { closeModal('#mail-modal'); return toast(msg.message, 5000); }
      const form = $('#mail-form');
      return formError(form, msg.message, fieldInput(form, msg.field, { password: '#mail-current' }));
    }
    case 'rename':
      if (msg.ok) { closeModal('#rename-modal'); return toast(msg.message); }
      return formError($('#rename-form'), msg.message, $('#rename-input'));
    case 'upgrade':
      if (msg.ok) { $('#upgrade-password').value = ''; return toast(msg.message, 5000); }
      return formError($('#upgrade-form'), msg.message, $('#upgrade-password'));
    case 'delete':
      if (msg.ok) {
        closeModal('#delete-modal');
        ui.roomClosedByUser = false;
        for (const id of ['#acct-password', '#acct-password2']) $(id).value = '';
        return toast(msg.message);
      }
      return formError($('#delete-form'), msg.message, $('#delete-password'));
    default:
  }
}

$('#upgrade-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  if (!$('#upgrade-password').value) return formError(form, 'Enter your password.', $('#upgrade-password'));
  formError(form, '');
  hold('upgrade', $('#upgrade-submit'));
  send({ type: 'account-upgrade', password: $('#upgrade-password').value });
});

$('#btn-change-password').onclick = () => {
  for (const id of ['#cp-current', '#cp-new', '#cp-new2']) $(id).value = '';
  openModal('#password-modal', '#cp-current');
};
$('#password-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  const min = state.server?.minPassword || 8;
  const next = $('#cp-new').value;
  if (!$('#cp-current').value) return formError(form, 'Enter your current password.', $('#cp-current'));
  if (next.length < min) return formError(form, `Use at least ${min} characters for the new password.`, $('#cp-new'));
  if (next !== $('#cp-new2').value) return formError(form, 'The two new passwords are different.', $('#cp-new2'));
  hold('password', $('#cp-submit'));
  send({ type: 'account-password', password: $('#cp-current').value, newPassword: next });
});
$('#cp-forgot').onclick = () => {
  hold('forgot', $('#cp-forgot'));
  send({ type: 'account-forgot' });
};

$('#btn-mail-settings').onclick = () => {
  settingsMail.fill(state.server?.account?.mail);
  $('#mail-current').value = '';
  openModal('#mail-modal', '[data-f="pass"]');
};
$('#mail-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  if (!$('#mail-current').value) return formError(form, 'Enter your Chicken Remote password.', $('#mail-current'));
  formError(form, '');
  hold('mail', $('#mail-submit'));
  send({ type: 'account-mail', password: $('#mail-current').value, mail: settingsMail.read() });
});

$('#btn-rename').onclick = () => {
  $('#rename-input').value = state.server?.account?.computerName || '';
  openModal('#rename-modal', '#rename-input');
};
$('#rename-form').addEventListener('submit', (e) => {
  e.preventDefault();
  hold('rename', $('#rename-submit'));
  send({ type: 'account-rename', computerName: $('#rename-input').value });
});

$('#btn-delete-account').onclick = () => {
  $('#delete-password').value = '';
  openModal('#delete-modal', '#delete-password');
};
$('#delete-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!$('#delete-password').value) return formError(e.currentTarget, 'Enter your password.', $('#delete-password'));
  hold('delete', $('#delete-submit'));
  send({ type: 'account-delete', password: $('#delete-password').value });
});

$('#device-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-remove]');
  if (btn) send({ type: 'device-remove', id: btn.dataset.remove });
});
$('#devices-clear').onclick = () => {
  if (confirm('Sign out every trusted Chromebook? They will need an email code next time.')) send({ type: 'devices-clear' });
};

// ------------------------------------------------------------ room actions
$('#new-code').onclick = () => send({ type: 'new-code' });
$('#close-room').onclick = () => {
  if (state.server?.session && !confirm('Close the room? The connected device will be disconnected.')) return;
  ui.roomClosedByUser = true;
  send({ type: 'close-room' });
};
$('#open-room').onclick = () => {
  ui.roomClosedByUser = false;
  send({ type: 'create-room' });
};
$('#end-session').onclick = () => send({ type: 'end-session', reason: 'ended-by-host' });
$('#toggle-input').onclick = () => send({ type: 'set-input-enabled', enabled: !state.server?.inputEnabled });
$('#allow-input').onchange = (e) => send({ type: 'set-input-enabled', enabled: e.target.checked });
$('#allow-resume').onchange = (e) => send({ type: 'set-allow-resume', enabled: e.target.checked });

// --------------------------------------------------------- join requests
// Requests that were already waiting when this panel (re)connected.
function queuePending(s) {
  for (const p of s.pending || []) {
    const known = state.currentRequest?.requestId === p.requestId || state.pendingQueue.some((r) => r.requestId === p.requestId);
    if (!known && !ui.closedRequests.has(p.requestId)) state.pendingQueue.push(p);
  }
  showNextRequest();
}

function showNextRequest() {
  if (state.currentRequest || !state.pendingQueue.length) return;
  const req = state.pendingQueue.shift();
  state.currentRequest = req;
  const trusted = req.verifiedBy === 'trusted-device';
  $('#req-name').textContent = req.name;
  $('#req-ip').textContent = req.ip;
  $('#req-verified').className = `badge ${trusted ? 'info' : 'good'}`;
  $('#req-verified').textContent = trusted ? 'Trusted device' : '✓ Email code verified';
  $('#req-how').textContent = trusted
    ? 'signed in with your password on a trusted Chromebook'
    : 'signed in with your password and the code from your email';
  $('#req-replace').hidden = !req.replacing;
  const total = req.timeoutSeconds || 60;
  let left = total;
  $('#req-countdown').textContent = left;
  const bar = $('#req-bar');
  bar.style.transition = 'none';
  bar.style.transform = 'scaleX(1)';
  void bar.offsetWidth;
  bar.style.transition = `transform ${total}s linear`;
  bar.style.transform = 'scaleX(0)';
  state.requestTimer = setInterval(() => {
    left--;
    $('#req-countdown').textContent = Math.max(0, left);
    if (left <= 0) closeRequest();
  }, 1000);
  $('#request-modal').hidden = false;
  // No button starts focused and Approve wakes up after a second, so a key you were already
  // pressing (Space or Enter in a game, say) can't approve a stranger by accident.
  const approve = $('#req-approve');
  approve.disabled = true;
  clearTimeout(state.armTimer);
  state.armTimer = setTimeout(() => { if (state.currentRequest === req) approve.disabled = false; }, 1000);
  $('#req-dialog').focus();
  try { new Notification('Chicken Remote', { body: `${req.name} wants to control this laptop` }); } catch { /* optional */ }
}
function closeRequest() {
  clearInterval(state.requestTimer);
  clearTimeout(state.armTimer);
  if (state.currentRequest) ui.closedRequests.add(state.currentRequest.requestId);
  state.currentRequest = null;
  $('#request-modal').hidden = true;
  showNextRequest();
}
$('#req-deny').onclick = () => {
  const req = state.currentRequest;
  if (req) send({ type: 'deny', requestId: req.requestId });
  closeRequest();
};
$('#req-approve').onclick = async () => {
  const req = state.currentRequest;
  if (!req || $('#req-approve').disabled) return;
  // The click counts as the user gesture that screen capture requires.
  if (!state.stream && !(await startCapture())) {
    send({ type: 'deny', requestId: req.requestId });
    alertBox('Screen capture was cancelled, so the request was declined.');
    return closeRequest();
  }
  send({ type: 'approve', requestId: req.requestId });
  closeRequest();
};
if ('Notification' in window && Notification.permission === 'default') {
  document.addEventListener('click', () => Notification.requestPermission().catch(() => {}), { once: true });
}

// ----------------------------------------------------------- screen capture
async function startCapture() {
  try {
    let stream;
    if (params.has('testpattern')) {
      stream = testPattern();
    } else {
      // Capture at the frame rate that will be sent: capturing a 144 Hz screen at 120 fps
      // only to throw frames away costs the laptop time and makes motion uneven.
      const fps = state.quality.fps || 60;
      const video = { frameRate: { ideal: fps, max: fps }, width: { max: 3840 }, height: { max: 2160 }, cursor: 'always' };
      const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
      const opts = { video, audio, systemAudio: 'include', selfBrowserSurface: 'exclude', surfaceSwitching: 'include', monitorTypeSurfaces: 'include' };
      // If system audio (or a constraint) can't be satisfied, fall back to
      // video only rather than failing. Cancelling the picker is respected.
      const attempts = [opts, { ...opts, audio: false, systemAudio: 'exclude' }, { video: true }];
      for (let i = 0; i < attempts.length && !stream; i++) {
        try {
          stream = await navigator.mediaDevices.getDisplayMedia(attempts[i]);
        } catch (err) {
          if (err.name === 'NotAllowedError' || err.name === 'AbortError' || i === attempts.length - 1) throw err;
          log(`Capture attempt failed (${err.name}: ${err.message}), retrying${i === 0 ? ' without audio' : ''}…`);
        }
      }
    }
    const vt = stream.getVideoTracks()[0];
    vt.contentHint = 'motion';
    vt.addEventListener('ended', () => {
      log('Screen capture stopped');
      stopCapture();
      if (state.sessionId) send({ type: 'end-session', reason: 'host-stopped-sharing' });
    });
    state.stream = stream;
    $('#preview').srcObject = stream;
    $('#start-capture').hidden = true;
    $('#stop-capture').hidden = false;
    const s = vt.getSettings();
    $('#capture-info').textContent = `${s.width}×${s.height} · ${Math.round(s.frameRate || 0)} fps · ${stream.getAudioTracks().length ? 'audio' : 'no audio'}`;
    log(`Capturing ${s.displaySurface || 'screen'} ${s.width}×${s.height}${stream.getAudioTracks().length ? ' with audio' : ' (no audio)'}`);
    if (state.sessionId) startPeer();
    return true;
  } catch (err) {
    log(`Screen capture failed: ${err.name || err.message}`, 'bad');
    return false;
  }
}

function stopCapture() {
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  $('#preview').srcObject = null;
  $('#start-capture').hidden = false;
  $('#stop-capture').hidden = true;
  $('#capture-info').textContent = 'Not capturing';
}

// Test card for checking the stream without sharing the screen (?testpattern):
// colour bars, a moving block (smoothness), a frame counter and a clock.
function testPattern() {
  const W = 1280; const H = 720;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const bars = ['#c8c8c8', '#c8c800', '#00c8c8', '#00c800', '#c800c8', '#c80000', '#0000c8'];
  let frame = 0;
  const draw = () => {
    frame++;
    ctx.fillStyle = '#0a0c12';
    ctx.fillRect(0, 0, W, H);
    const bw = W / bars.length;
    bars.forEach((c, i) => { ctx.fillStyle = c; ctx.fillRect(Math.round(i * bw), 0, Math.ceil(bw), H * 0.58); });
    const ramp = ctx.createLinearGradient(0, 0, W, 0);
    ramp.addColorStop(0, '#000'); ramp.addColorStop(1, '#fff');
    ctx.fillStyle = ramp;
    ctx.fillRect(0, H * 0.58, W, H * 0.08);
    // Motion track
    ctx.fillStyle = '#151925';
    ctx.fillRect(0, H * 0.66, W, H * 0.34);
    const x = ((frame * 9) % (W + 160)) - 160;
    ctx.fillStyle = '#ff8a1f';
    ctx.fillRect(x, H * 0.70, 160, 90);
    ctx.fillStyle = '#ffc23d';
    ctx.fillRect(x + 20, H * 0.70 + 20, 120, 50);
    // Label
    ctx.fillStyle = 'rgba(10, 12, 18, 0.86)';
    ctx.fillRect(W / 2 - 330, H * 0.17, 660, 170);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffc23d';
    ctx.font = 'bold 44px system-ui, sans-serif';
    ctx.fillText('CHICKEN REMOTE', W / 2, H * 0.17 + 62);
    ctx.fillStyle = '#e8ebf4';
    ctx.font = '26px ui-monospace, monospace';
    const t = new Date();
    const clock = `${t.toLocaleTimeString([], { hour12: false })}.${String(t.getMilliseconds()).padStart(3, '0')}`;
    ctx.fillText(`TEST PATTERN · frame ${frame} · ${clock}`, W / 2, H * 0.17 + 120);
  };
  setInterval(draw, 1000 / 60);
  draw();
  return canvas.captureStream(60);
}

$('#start-capture').onclick = () => startCapture();
$('#stop-capture').onclick = () => {
  stopCapture();
  if (state.sessionId) send({ type: 'end-session', reason: 'host-stopped-sharing' });
};

// ------------------------------------------------------------------- WebRTC
async function startPeer() {
  // The Chromebook sends its settings (screen size, codec, frame rate) through
  // signaling as soon as it is approved. Starting with them avoids switching
  // resolution a second later, and that switch's large keyframe would make the
  // Chromebook buffer more video for minutes. Older Chromebook pages don't
  // send them: then go ahead after a moment.
  if (!state.prefsSeen) {
    await new Promise((resolve) => {
      const done = () => { clearTimeout(timer); state.prefsWaiters = state.prefsWaiters.filter((r) => r !== done); resolve(); };
      const timer = setTimeout(done, 1000);
      state.prefsWaiters.push(done);
    });
    state.prefsSeen = true; // waited once: reconnects of this session don't wait again
  }
  if (!state.stream || !state.sessionId) return;
  closePeer();
  const pcId = ++state.pcId;
  const pc = new RTCPeerConnection({
    iceServers: state.server?.iceServers || [],
    bundlePolicy: 'max-bundle',
    iceTransportPolicy: $('#force-relay').checked ? 'relay' : 'all',
  });
  state.pc = pc;

  const vTrack = state.stream.getVideoTracks()[0];
  const src = vTrack.getSettings();
  state.ladder = buildLadder(src.height || 1080, state.quality, src.width);
  state.tier = 0;
  state.answers = 0;
  state.slowTicks = 0;
  const tier = state.ladder[0];
  // Video and audio travel in separate streams on purpose: tracks of one stream
  // are lip-synced, and the Chromebook would hold video frames back to line
  // them up with its (bigger) audio buffer. For games, picture first.
  const vtx = pc.addTransceiver(vTrack, {
    direction: 'sendonly',
    streams: [new MediaStream([vTrack])],
    sendEncodings: [{
      maxBitrate: tier.kbps * 1000,
      maxFramerate: tier.fps,
      scaleResolutionDownBy: Math.max(1, (vTrack.getSettings().height || tier.height) / tier.height),
      priority: 'high',
      networkPriority: 'high',
    }],
  });
  preferCodecs(vtx, currentCodecPlan());
  state.videoTransceiver = vtx;
  state.videoSender = vtx.sender;
  const aTrack = state.stream.getAudioTracks()[0];
  if (aTrack) pc.addTransceiver(aTrack, { direction: 'sendonly', streams: [new MediaStream([aTrack])] });

  state.channels = createChannels(pc);
  for (const ch of Object.values(state.channels)) ch.onmessage = (e) => onChannelMessage(e.data);
  state.channels.reliable.onopen = () => {
    log('Keyboard & mouse channel open');
    sendCtrl({ type: 'host-info', hostName: state.server?.room?.hostName, capture: vTrack.getSettings() });
  };

  pc.onicecandidate = (e) => { if (e.candidate) signal({ kind: 'candidate', candidate: e.candidate.toJSON(), pcId }); };
  pc.onnegotiationneeded = async () => {
    try {
      await pc.setLocalDescription();
      signal({ kind: 'description', description: pc.localDescription.toJSON(), pcId });
    } catch (err) { log(`Negotiation failed: ${err.message}`); }
  };
  pc.onconnectionstatechange = () => {
    if (state.pc !== pc) return;
    const level = { connected: 'good', failed: 'bad', disconnected: 'warn' }[pc.connectionState];
    if (level) log(`Stream connection ${pc.connectionState}`, level);
    if (pc.connectionState === 'connected') {
      clearTimeout(state.restartTimer);
      state.connectedAt = Date.now();
      applyTier();
      clearTimeout(state.settleTimer);
      state.settleTimer = setTimeout(() => { if (state.pc === pc) applyTier(); }, SETTLE_MS + 100);
      startStats();
    } else if (pc.connectionState === 'failed') {
      log('Connection failed, restarting ICE…');
      pc.restartIce();
    } else if (pc.connectionState === 'disconnected') {
      clearTimeout(state.restartTimer);
      state.restartTimer = setTimeout(() => {
        if (state.pc === pc && pc.connectionState !== 'connected') { log('Still disconnected, restarting ICE…'); pc.restartIce(); }
      }, 4000);
    }
  };
}

function closePeer() {
  clearInterval(state.statsTimer);
  clearTimeout(state.restartTimer);
  clearTimeout(state.settleTimer);
  if (state.pc) { state.pc.onconnectionstatechange = null; state.pc.close(); }
  state.pc = null;
  state.channels = null;
  state.videoSender = null;
  state.videoTransceiver = null;
  state.lastOut = null;
}

function teardownSession() {
  closePeer();
  state.sessionId = null;
  state.sessionName = '';
  for (const id of ['#s-res', '#s-fps', '#s-bitrate', '#s-rtt', '#s-route', '#s-limit', '#s-tier']) $(id).textContent = '-';
}

function signal(data) {
  send({ type: 'signal', sessionId: state.sessionId, data });
}

async function onSignal(data) {
  if (!data) return;
  if (data.kind === 'need-offer') {
    log('Client asked for a fresh connection');
    return startPeer();
  }
  if (data.kind === 'prefs') {
    setQuality(data.quality);
    state.prefsSeen = true;
    for (const done of state.prefsWaiters.slice()) done();
    return;
  }
  const pc = state.pc;
  if (!pc || data.pcId !== state.pcId) return;
  try {
    if (data.kind === 'description') {
      const d = data.description;
      const startKbps = Math.min(10000, Math.round((state.ladder[state.tier]?.kbps || 4000) * 0.8));
      // Only the first answer gets the start-bitrate hint: on a later one (codec
      // switch) it could reset the bandwidth estimate the connection has learned.
      const first = d.type === 'answer' && state.answers++ === 0;
      await pc.setRemoteDescription(first ? { type: d.type, sdp: withStartBitrate(d.sdp, startKbps) } : d);
    }
    else if (data.kind === 'candidate') await pc.addIceCandidate(data.candidate);
  } catch (err) { log(`Signal error: ${err.message}`); }
}

function sendCtrl(msg) {
  const ch = state.channels?.reliable;
  if (ch?.readyState === 'open') ch.send(JSON.stringify(msg));
}

function onChannelMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  switch (msg.type) {
    case 'in':
      if (Array.isArray(msg.e)) send({ type: 'input', sessionId: state.sessionId, events: msg.e });
      return;
    case 'ping':
      return sendCtrl({ type: 'pong', id: msg.id });
    case 'quality':
      return setQuality(msg.quality);
    default:
  }
}

// ------------------------------------------------------------------ quality
function setQuality(q) {
  if (!q || typeof q !== 'object') return;
  const next = { ...state.quality };
  if (RESOLUTIONS[q.resolution]) next.resolution = q.resolution;
  if (FPS_OPTIONS.includes(Number(q.fps))) next.fps = Number(q.fps);
  if (Number.isFinite(Number(q.bitrate)) && q.bitrate >= 0 && q.bitrate <= 100000) next.bitrate = Number(q.bitrate);
  next.adaptive = q.adaptive !== false;
  next.content = q.content === 'detail' ? 'detail' : 'motion';
  const screen = validScreen(q.screen);
  if (screen) next.screen = screen;
  if (CODEC_CHOICES.includes(q.codec)) next.codec = q.codec;
  if (JSON.stringify(next) === JSON.stringify(state.quality)) return; // nothing changed
  const fpsChanged = next.fps !== state.quality.fps;
  const codecChanged = (next.codec || 'auto') !== (state.quality.codec || 'auto');
  state.quality = next;
  const vTrack = state.stream?.getVideoTracks()[0];
  if (!vTrack) return;
  vTrack.contentHint = next.content;
  if (fpsChanged) vTrack.applyConstraints({ frameRate: { ideal: next.fps, max: next.fps } }).catch(() => {});
  const src = vTrack.getSettings();
  state.ladder = buildLadder(src.height || 1080, next, src.width);
  state.tier = 0;
  state.goodTicks = state.badTicks = 0;
  const res = next.resolution === 'auto' ? `${targetHeight(src.height || 1080, next, src.width)}p (matches the Chromebook)` : next.resolution;
  log(`Quality: ${res} ${next.fps}fps ${next.bitrate ? `${next.bitrate / 1000} Mbps` : 'auto bitrate'}${next.adaptive ? ', adaptive' : ''}`);
  applyTier();
  if (codecChanged) { state.softwareH264 = false; state.slowTicks = 0; renegotiate(); }
}

// Quality changes can arrive in quick bursts (one message per setting). Only one
// setParameters() may run at a time, or an older call can fail, fall back and
// overwrite newer settings; so queue them and always apply the latest tier.
let tierApplying = null;
let tierAgain = false;
const SETTLE_MS = 8000;
function applyTier() {
  if (tierApplying) { tierAgain = true; return tierApplying; }
  tierApplying = (async () => {
    do { tierAgain = false; await applyTierNow(); } while (tierAgain);
  })().finally(() => { tierApplying = null; });
  return tierApplying;
}

async function applyTierNow() {
  const sender = state.videoSender;
  const vTrack = state.stream?.getVideoTracks()[0];
  const tier = state.ladder[state.tier];
  if (!sender || !vTrack || !tier) return;
  const srcH = vTrack.getSettings().height || tier.height;
  const p = sender.getParameters();
  if (!p.encodings?.length) return;
  const enc = p.encodings[0];
  enc.maxBitrate = tier.kbps * 1000;
  enc.maxFramerate = tier.fps;
  enc.scaleResolutionDownBy = Math.max(1, srcH / tier.height);
  enc.priority = 'high';
  enc.networkPriority = 'high';
  // Under pressure, keep the frame rate and drop resolution (best for games). For
  // the first seconds the resolution is held: start-up frames are rough while
  // the bitrate settles, and a resolution cut WebRTC takes then tends to stick
  // for the whole session.
  const settling = Date.now() - state.connectedAt < SETTLE_MS;
  p.degradationPreference = state.quality.content === 'detail' || settling ? 'maintain-resolution' : 'maintain-framerate';
  try {
    await sender.setParameters(p);
  } catch {
    try {
      const p2 = sender.getParameters();
      Object.assign(p2.encodings[0], { maxBitrate: enc.maxBitrate, maxFramerate: enc.maxFramerate, scaleResolutionDownBy: enc.scaleResolutionDownBy });
      await sender.setParameters(p2);
    } catch (err) { log(`Could not apply quality: ${err.message}`); return; }
  }
  $('#s-tier').textContent = `${tier.height}p${tier.fps} · ${fmtBitrate(tier.kbps * 1000)}${state.quality.adaptive ? ` (${state.tier + 1}/${state.ladder.length})` : ''}`;
  sendCtrl({ type: 'quality-applied', quality: state.quality, tier, tierIndex: state.tier, tiers: state.ladder.length });
}

// -------------------------------------------------------------------- codecs
// The Chromebook's codec setting wins; "Auto" there means this panel's setting.
function codecChoice() {
  const c = state.quality.codec;
  return c && c !== 'auto' && CODEC_CHOICES.includes(c) ? c : state.codecChoice;
}

function currentCodecPlan() {
  const choice = codecChoice();
  return codecPlan(state.softwareH264 && choice === 'auto' ? 'vp8' : choice);
}

// Re-offers the stream with the current codec plan (same connection, no restart).
// While an offer/answer is still in flight, it runs as soon as that finishes.
async function renegotiate() {
  const pc = state.pc;
  const vtx = state.videoTransceiver;
  if (!pc || !vtx) return;
  if (pc.signalingState !== 'stable') {
    pc.addEventListener('signalingstatechange', function again() {
      if (pc.signalingState !== 'stable') return;
      pc.removeEventListener('signalingstatechange', again);
      if (state.pc === pc) renegotiate();
    });
    return;
  }
  preferCodecs(vtx, currentCodecPlan());
  try {
    await pc.setLocalDescription();
    signal({ kind: 'description', description: pc.localDescription.toJSON(), pcId: state.pcId });
  } catch (err) { log(`Could not change the video codec: ${err.message}`); }
}

// With "Auto", H.264 goes first. A hardware encoder is never the problem; the
// browser's software one runs on a single CPU core, and when it can't keep up
// WebRTC reports the CPU as the limit and lowers the resolution. After three
// seconds of that, switch to VP8, which can spread the work over several cores.
// (Encode time alone can't tell: a hardware encoder's pipeline can hold a frame
// for a while without being slow.)
function checkSlowH264(out, codecMime, encodeMs) {
  if (codecChoice() !== 'auto' || state.softwareH264 || codecMime !== 'video/H264') return;
  if (out.powerEfficientEncoder === true) { state.slowTicks = 0; return; } // hardware: a CPU limit comes from elsewhere
  state.slowTicks = out.qualityLimitationReason === 'cpu' ? state.slowTicks + 1 : 0;
  if (state.slowTicks < 3) return;
  state.softwareH264 = true;
  log(`Software H.264 can't keep up on this laptop${encodeMs != null ? ` (${encodeMs.toFixed(1)} ms a frame)` : ''}: switching to VP8, which can spread the work over several CPU cores`, 'warn');
  renegotiate();
}

const codecSelect = $('#codec-choice');
if (codecSelect) {
  codecSelect.value = state.codecChoice;
  codecSelect.onchange = () => {
    state.codecChoice = CODEC_CHOICES.includes(codecSelect.value) ? codecSelect.value : 'auto';
    localStorage.setItem('cr.hostCodec', state.codecChoice);
    state.softwareH264 = false;
    state.slowTicks = 0;
    log(`Video codec: ${codecSelect.selectedOptions[0]?.textContent || state.codecChoice}`);
    renegotiate();
  };
}

// -------------------------------------------------- stats + adaptive control
function startStats() {
  clearInterval(state.statsTimer);
  state.statsTimer = setInterval(statsTick, 1000);
}

let tickCount = 0;
async function statsTick() {
  const pc = state.pc;
  if (!pc || pc.connectionState !== 'connected') return;
  const report = await pc.getStats();
  let out = null; let remoteIn = null; let pair = null;
  const byId = new Map();
  report.forEach((s) => {
    byId.set(s.id, s);
    if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
    if (s.type === 'remote-inbound-rtp' && s.kind === 'video') remoteIn = s;
  });
  report.forEach((s) => {
    if (s.type === 'transport' && s.selectedCandidatePairId) pair = byId.get(s.selectedCandidatePairId);
  });
  if (!pair) report.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
  if (!out) return;

  const prev = state.lastOut;
  let sendBps = NaN;
  let encodeMs = null;
  if (prev) {
    sendBps = ((out.bytesSent - prev.bytesSent) * 8) / ((out.timestamp - prev.timestamp) / 1000);
    const frames = out.framesEncoded - prev.framesEncoded;
    if (frames > 0) encodeMs = ((out.totalEncodeTime - prev.totalEncodeTime) / frames) * 1000;
  }
  state.lastOut = out;
  const codecMime = (out.codecId && byId.get(out.codecId)?.mimeType) || '';
  const rtt = pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;
  const local = pair && byId.get(pair.localCandidateId);
  const remote = pair && byId.get(pair.remoteCandidateId);
  const relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  const route = pair ? (relayed ? 'TURN relay' : (local?.candidateType === 'host' && remote?.candidateType === 'host' ? 'Direct (LAN)' : 'Direct (P2P)')) : '-';
  const encoder = out.encoderImplementation || '-';
  const hw = out.powerEfficientEncoder === true ? ' (hardware)' : out.powerEfficientEncoder === false ? ' (software)' : '';

  $('#s-res').textContent = out.frameWidth ? `${out.frameWidth}×${out.frameHeight}` : '-';
  $('#s-fps').textContent = out.framesPerSecond != null ? `${Math.round(out.framesPerSecond)} fps` : '-';
  $('#s-bitrate').textContent = fmtBitrate(sendBps);
  $('#s-rtt').textContent = rtt != null ? `${rtt} ms` : '-';
  $('#s-route').textContent = route;
  $('#s-limit').textContent = out.qualityLimitationReason || 'none';
  const codecName = codecMime.replace('video/', '');
  $('#enc-impl').textContent = `${codecName ? `${codecName} · ` : ''}${encoder}${hw}${encodeMs != null ? ` · ${encodeMs.toFixed(1)} ms/frame` : ''}`;
  checkSlowH264(out, codecMime, encodeMs);

  sendCtrl({
    type: 'host-stats', encoder: encoder + hw, limit: out.qualityLimitationReason || 'none',
    encodeMs: encodeMs != null ? Math.round(encodeMs * 10) / 10 : null, codec: codecName,
    sendFps: out.framesPerSecond, width: out.frameWidth, height: out.frameHeight,
    availKbps: pair?.availableOutgoingBitrate ? Math.round(pair.availableOutgoingBitrate / 1000) : null,
    tier: state.ladder[state.tier], tierIndex: state.tier, tiers: state.ladder.length, adaptive: state.quality.adaptive,
  });

  // Adaptive quality: evaluate every 2 s.
  if (++tickCount % 2 || !state.quality.adaptive || !state.ladder.length) return;
  const ctl = adaptStep(
    { tier: state.tier, tiers: state.ladder.length, good: state.goodTicks, bad: state.badTicks },
    state.ladder[state.tier].kbps,
    { loss: remoteIn?.fractionLost ?? 0, availBps: pair?.availableOutgoingBitrate, sendBps, limit: out.qualityLimitationReason || 'none',
      elapsedMs: Date.now() - state.connectedAt },
  );
  state.tier = ctl.tier; state.goodTicks = ctl.good; state.badTicks = ctl.bad;
  if (ctl.decision === 'down') {
    log(`Network pressure (loss ${((remoteIn?.fractionLost ?? 0) * 100).toFixed(1)}%, estimate ${fmtBitrate(pair?.availableOutgoingBitrate)}): lowering quality`, 'warn');
    applyTier();
  } else if (ctl.decision === 'up') {
    log('Network looks healthy: raising quality');
    applyTier();
  }
}

// --------------------------------------------------------------------- boot
spotlight();
renderActivity();
connect();
