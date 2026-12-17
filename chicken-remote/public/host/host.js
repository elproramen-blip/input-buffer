// Host control panel: captures the screen, streams it over WebRTC to the
// approved client, applies quality settings, and forwards input events from
// the client's data channels to the local server (which injects them).
import {
  $, toast, fmtBitrate, DEFAULT_QUALITY, RESOLUTIONS, FPS_OPTIONS, buildLadder,
  preferCodecs, probeHardware, createChannels, wsUrl, adaptStep, withStartBitrate,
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
  restartTimer: null,
  connectedAt: 0,
};
window.__host = state; // exposed for debugging and automated tests
state.chromebookLink = () => chromebookLink(state.server || {});

// ------------------------------------------------------------------ logging
function log(text) {
  const el = $('#log');
  const line = `${new Date().toLocaleTimeString()}  ${text}\n`;
  el.textContent = (line + el.textContent).slice(0, 8000);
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
    teardownSession('server-offline');
    setTimeout(connect, 2000);
  };
  ws.onmessage = (e) => onServer(JSON.parse(e.data));
}

function send(msg) {
  if (state.ws?.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function onServer(msg) {
  switch (msg.type) {
    case 'host-state': return renderState(msg);
    case 'error': return alertBox(msg.message);
    case 'security-alert': log(`SECURITY: ${msg.message}`); return alertBox(msg.message, 'warn');
    case 'replaced': return alertBox(msg.message, 'warn');
    case 'join-request':
      log(`Connection request from ${msg.name} (${msg.ip})`);
      state.pendingQueue.push(msg);
      return showNextRequest();
    case 'join-resolved':
      state.pendingQueue = state.pendingQueue.filter((r) => r.requestId !== msg.requestId);
      if (state.currentRequest?.requestId === msg.requestId) closeRequest();
      if (!msg.approved && msg.reason && msg.reason !== 'denied') log(`Request closed (${msg.reason})`);
      return showNextRequest();
    case 'session-start':
      state.sessionId = msg.sessionId;
      state.sessionName = msg.name;
      log(`${msg.name} connected, remote control active`);
      return startPeer();
    case 'signal':
      if (msg.sessionId === state.sessionId) onSignal(msg.data);
      return;
    case 'peer-disconnected':
      log(`${state.sessionName}: signaling dropped, holding session for ${msg.graceSeconds}s`);
      return;
    case 'peer-resumed':
      log(`${state.sessionName} reconnected`);
      return;
    case 'session-ended':
      log(`Session ended (${msg.reason})`);
      return teardownSession(msg.reason);
    default:
  }
}

function setPill(sel, kind, text) {
  const el = $(sel);
  el.querySelector('.dot').className = `dot ${kind}`;
  el.querySelector('span:last-child').textContent = text;
}

// --------------------------------------------------------------- rendering
function renderState(s) {
  state.server = s;
  const hasRoom = Boolean(s.room);
  $('#setup-form').hidden = hasRoom;
  $('#room-view').hidden = !hasRoom;
  $('#preset-note').hidden = !s.hasPresetPassword;
  if (!$('#host-name').value) $('#host-name').value = s.defaultHostName || '';
  if (hasRoom) {
    $('#room-code').textContent = s.room.code;
    $('#room-host-name').textContent = s.room.hostName;
  }
  renderConnectInfo(s);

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
  if (sess) {
    $('#banner-title').textContent = s.inputEnabled ? 'REMOTE CONTROL ACTIVE' : 'REMOTE VIEWING (input paused)';
    $('#banner-meta').textContent = `${sess.name} · ${sess.ip}${sess.suspended ? ' · reconnecting…' : ''}`;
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

// ------------------------------------------------------------ room actions
$('#setup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const p1 = $('#password').value;
  const p2 = $('#password2').value;
  if (p1 || !state.server?.hasPresetPassword) {
    if (p1.length < 6) return alertBox('Password must be at least 6 characters.');
    if (p1 !== p2) return alertBox('Passwords do not match.');
  }
  send({ type: 'create-room', password: p1, hostName: $('#host-name').value });
  $('#password').value = $('#password2').value = '';
});
$('#copy-code').onclick = async () => {
  try { await navigator.clipboard.writeText(state.server.room.code); toast('Room code copied'); } catch { toast('Copy failed'); }
};
$('#new-code').onclick = () => send({ type: 'new-code' });
$('#close-room').onclick = () => { if (confirm('Close the room? Connected devices will be disconnected.')) send({ type: 'close-room' }); };
$('#change-password').onclick = () => { $('#password-modal').hidden = false; $('#np1').focus(); };
$('#np-cancel').onclick = () => { $('#password-modal').hidden = true; };
$('#password-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const a = $('#np1').value; const b = $('#np2').value;
  if (a.length < 6) return toast('Password must be at least 6 characters.');
  if (a !== b) return toast('Passwords do not match.');
  send({ type: 'create-room', password: a });
  $('#np1').value = $('#np2').value = '';
  $('#password-modal').hidden = true;
  toast('Password changed');
});
$('#end-session').onclick = () => send({ type: 'end-session', reason: 'ended-by-host' });
$('#toggle-input').onclick = () => send({ type: 'set-input-enabled', enabled: !state.server?.inputEnabled });
$('#allow-input').onchange = (e) => send({ type: 'set-input-enabled', enabled: e.target.checked });
$('#allow-resume').onchange = (e) => send({ type: 'set-allow-resume', enabled: e.target.checked });

// --------------------------------------------------------- join requests
function showNextRequest() {
  if (state.currentRequest || !state.pendingQueue.length) return;
  const req = state.pendingQueue.shift();
  state.currentRequest = req;
  $('#req-name').textContent = req.name;
  $('#req-ip').textContent = req.ip;
  $('#req-replace').hidden = !req.replacing;
  let left = 60;
  $('#req-countdown').textContent = left;
  state.requestTimer = setInterval(() => {
    left--;
    $('#req-countdown').textContent = Math.max(0, left);
    if (left <= 0) closeRequest();
  }, 1000);
  $('#request-modal').hidden = false;
  $('#req-approve').focus();
  try { new Notification('Chicken Remote', { body: `${req.name} wants to control this computer` }); } catch { /* optional */ }
}
function closeRequest() {
  clearInterval(state.requestTimer);
  state.currentRequest = null;
  $('#request-modal').hidden = true;
  showNextRequest();
}
$('#req-deny').onclick = () => {
  const req = state.currentRequest;
  if (req) { send({ type: 'deny', requestId: req.requestId }); log(`Denied ${req.name}`); }
  closeRequest();
};
$('#req-approve').onclick = async () => {
  const req = state.currentRequest;
  if (!req) return;
  // The click counts as the user gesture that screen capture requires.
  if (!state.stream && !(await startCapture())) {
    send({ type: 'deny', requestId: req.requestId });
    alertBox('Screen capture was cancelled, so the request was declined.');
    return closeRequest();
  }
  send({ type: 'approve', requestId: req.requestId });
  log(`Approved ${req.name}`);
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
      const video = { frameRate: { ideal: 60, max: 120 }, width: { max: 3840 }, height: { max: 2160 }, cursor: 'always' };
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
    log(`Screen capture failed: ${err.name || err.message}`);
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
function startPeer() {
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
  state.ladder = buildLadder(vTrack.getSettings().height || 1080, state.quality);
  state.tier = 0;
  const tier = state.ladder[0];
  const vtx = pc.addTransceiver(vTrack, {
    direction: 'sendonly',
    streams: [state.stream],
    sendEncodings: [{
      maxBitrate: tier.kbps * 1000,
      maxFramerate: tier.fps,
      scaleResolutionDownBy: Math.max(1, (vTrack.getSettings().height || tier.height) / tier.height),
      priority: 'high',
      networkPriority: 'high',
    }],
  });
  preferCodecs(vtx);
  state.videoSender = vtx.sender;
  const aTrack = state.stream.getAudioTracks()[0];
  if (aTrack) pc.addTransceiver(aTrack, { direction: 'sendonly', streams: [state.stream] });

  state.channels = createChannels(pc);
  for (const ch of Object.values(state.channels)) ch.onmessage = (e) => onChannelMessage(e.data);
  state.channels.reliable.onopen = () => {
    log('Input channel open');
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
    log(`Peer connection: ${pc.connectionState}`);
    if (pc.connectionState === 'connected') {
      clearTimeout(state.restartTimer);
      state.connectedAt = Date.now();
      applyTier();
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
  if (state.pc) { state.pc.onconnectionstatechange = null; state.pc.close(); }
  state.pc = null;
  state.channels = null;
  state.videoSender = null;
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
  const pc = state.pc;
  if (!pc || data.pcId !== state.pcId) return;
  try {
    if (data.kind === 'description') {
      const d = data.description;
      const startKbps = Math.min(10000, Math.round((state.ladder[state.tier]?.kbps || 4000) * 0.8));
      await pc.setRemoteDescription(d.type === 'answer' ? { type: d.type, sdp: withStartBitrate(d.sdp, startKbps) } : d);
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
  const fpsChanged = next.fps !== state.quality.fps;
  state.quality = next;
  const vTrack = state.stream?.getVideoTracks()[0];
  if (!vTrack) return;
  vTrack.contentHint = next.content;
  if (fpsChanged) vTrack.applyConstraints({ frameRate: { ideal: next.fps, max: next.fps } }).catch(() => {});
  state.ladder = buildLadder(vTrack.getSettings().height || 1080, next);
  state.tier = 0;
  state.goodTicks = state.badTicks = 0;
  log(`Quality: ${next.resolution} ${next.fps}fps ${next.bitrate ? `${next.bitrate / 1000} Mbps` : 'auto bitrate'}${next.adaptive ? ', adaptive' : ''}`);
  applyTier();
}

async function applyTier() {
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
  // Under pressure, keep the frame rate and drop resolution (best for games).
  p.degradationPreference = state.quality.content === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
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

  let kbps = NaN;
  if (state.lastOut) kbps = ((out.bytesSent - state.lastOut.bytesSent) * 8) / ((out.timestamp - state.lastOut.timestamp) / 1000);
  state.lastOut = out;
  const rtt = pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;
  const local = pair && byId.get(pair.localCandidateId);
  const remote = pair && byId.get(pair.remoteCandidateId);
  const relayed = local?.candidateType === 'relay' || remote?.candidateType === 'relay';
  const route = pair ? (relayed ? 'TURN relay' : (local?.candidateType === 'host' && remote?.candidateType === 'host' ? 'Direct (LAN)' : 'Direct (P2P)')) : '-';
  const encoder = out.encoderImplementation || '-';
  const hw = out.powerEfficientEncoder === true ? ' (hardware)' : out.powerEfficientEncoder === false ? ' (software)' : '';

  $('#s-res').textContent = out.frameWidth ? `${out.frameWidth}×${out.frameHeight}` : '-';
  $('#s-fps').textContent = out.framesPerSecond != null ? `${Math.round(out.framesPerSecond)} fps` : '-';
  $('#s-bitrate').textContent = fmtBitrate(kbps);
  $('#s-rtt').textContent = rtt != null ? `${rtt} ms` : '-';
  $('#s-route').textContent = route;
  $('#s-limit').textContent = out.qualityLimitationReason || 'none';
  $('#enc-impl').textContent = encoder + hw;

  sendCtrl({
    type: 'host-stats', encoder: encoder + hw, limit: out.qualityLimitationReason || 'none',
    sendFps: out.framesPerSecond, width: out.frameWidth, height: out.frameHeight,
    availKbps: pair?.availableOutgoingBitrate ? Math.round(pair.availableOutgoingBitrate / 1000) : null,
    tier: state.ladder[state.tier], tierIndex: state.tier, tiers: state.ladder.length, adaptive: state.quality.adaptive,
  });

  // Adaptive quality: evaluate every 2 s.
  if (++tickCount % 2 || !state.quality.adaptive || !state.ladder.length) return;
  const ctl = adaptStep(
    { tier: state.tier, tiers: state.ladder.length, good: state.goodTicks, bad: state.badTicks },
    state.ladder[state.tier].kbps,
    { loss: remoteIn?.fractionLost ?? 0, availBps: pair?.availableOutgoingBitrate, limit: out.qualityLimitationReason || 'none',
      elapsedMs: Date.now() - state.connectedAt },
  );
  state.tier = ctl.tier; state.goodTicks = ctl.good; state.badTicks = ctl.bad;
  if (ctl.decision === 'down') {
    log(`Network/CPU pressure (loss ${((remoteIn?.fractionLost ?? 0) * 100).toFixed(1)}%, limited by ${out.qualityLimitationReason}): lowering quality`);
    applyTier();
  } else if (ctl.decision === 'up') {
    log('Network looks healthy: raising quality');
    applyTier();
  }
}

// --------------------------------------------------------------------- boot
probeHardware('host').then((r) => {
  $('#hw-enc').textContent = !r.webcodecs ? 'WebCodecs unavailable' : r.h264 ? 'Available' : 'Not detected (software)';
});
connect();
