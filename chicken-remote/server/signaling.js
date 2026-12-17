'use strict';
// Signaling hub: one host (your laptop), one room, at most one controlling
// client at a time. Every client must (1) know the room code, (2) know the
// password and (3) be approved by a click on the host before any WebRTC
// signaling is forwarded.

const {
  generateRoomCode, normalizeRoomCode, randomToken, hashPassword,
  verifyPasswordAsync, tokensEqual, FailureLimiter,
} = require('./auth');

const OPEN = 1; // WebSocket.OPEN
const MAX_PENDING = 3;
const MIN_PASSWORD = 6;

function send(ws, msg) {
  if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(msg));
}

function cleanName(name) {
  if (typeof name !== 'string') return 'Unnamed device';
  const s = name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
  return s || 'Unnamed device';
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function clientIp(req, trustProxyHeaders) {
  const remote = req.socket.remoteAddress || 'unknown';
  if (trustProxyHeaders && isLoopback(remote)) {
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf) return cf.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff) return xff.split(',')[0].trim();
  }
  return remote.replace(/^::ffff:/, '');
}

class SignalingHub {
  constructor({ config, ice, input = null, log = console.log, now = () => Date.now() }) {
    this.config = config;
    this.ice = ice;
    this.input = input; // { handle(msg), releaseAll(), setActive(bool) }
    this.log = log;
    this.now = now;
    this.hostWs = null;
    this.room = null; // { code, password, hostName, roomFails }
    this.pending = new Map();
    this.session = null;
    this.allowResume = true;
    this.inputEnabled = true;
    this.ipLimiter = new FailureLimiter({
      max: config.maxFailsPerIp,
      windowMs: config.failWindowMinutes * 60_000,
      now,
    });
    if (config.hostPassword) this.presetPassword = hashPassword(config.hostPassword);
  }

  // ---------------------------------------------------------------- host side

  attachHost(ws) {
    if (this.hostWs && this.hostWs.readyState === OPEN) {
      // Only one host control panel; a newer tab takes over.
      send(this.hostWs, { type: 'replaced', message: 'The host panel was opened in another tab.' });
      this.hostWs.close(4000, 'replaced');
    }
    this.hostWs = ws;
    ws.on('message', (data) => this._safe(() => this._onHostMessage(ws, data)));
    ws.on('close', () => {
      if (this.hostWs !== ws) return;
      this.hostWs = null;
      this.log('[host] control panel disconnected');
      this._endSession('host-offline');
      for (const id of [...this.pending.keys()]) this._resolvePending(id, false, 'host-offline');
    });
    this.log('[host] control panel connected');
  }

  async _onHostMessage(ws, data) {
    if (ws !== this.hostWs) return;
    const msg = this._parse(data);
    if (!msg) return;
    switch (msg.type) {
      case 'host-hello':
        return this._sendHostState();
      case 'create-room': {
        const password = typeof msg.password === 'string' ? msg.password : '';
        if (password) {
          if (password.length < MIN_PASSWORD || password.length > 128) {
            return send(ws, { type: 'error', message: `Password must be ${MIN_PASSWORD}-128 characters.` });
          }
        } else if (!this.room?.password && !this.presetPassword) {
          return send(ws, { type: 'error', message: 'Set a password before creating a room.' });
        }
        const record = password ? hashPassword(password) : (this.room?.password || this.presetPassword);
        const hostName = cleanName(msg.hostName || this.room?.hostName || this.config.hostName);
        this.room = {
          code: this.room?.code || generateRoomCode(),
          password: record,
          hostName,
          roomFails: 0,
        };
        this.log(`[host] room ready: ${this.room.code}`);
        return this._sendHostState();
      }
      case 'new-code':
        if (!this.room) return;
        this._rotateCode();
        return this._sendHostState();
      case 'close-room':
        this._endSession('room-closed');
        for (const id of [...this.pending.keys()]) this._resolvePending(id, false, 'room-closed');
        this.room = null;
        return this._sendHostState();
      case 'approve':
        return this._resolvePending(msg.requestId, true);
      case 'deny':
        return this._resolvePending(msg.requestId, false, 'denied');
      case 'end-session':
        return this._endSession(typeof msg.reason === 'string' ? msg.reason.slice(0, 60) : 'ended-by-host');
      case 'set-input-enabled':
        this.inputEnabled = Boolean(msg.enabled);
        if (!this.inputEnabled) this.input?.releaseAll();
        this.input?.setActive(Boolean(this.session) && this.inputEnabled);
        if (this.session) send(this.session.ws, { type: 'input-enabled', enabled: this.inputEnabled });
        return this._sendHostState();
      case 'set-allow-resume':
        this.allowResume = Boolean(msg.enabled);
        return this._sendHostState();
      case 'signal':
        if (this.session && msg.sessionId === this.session.id) {
          send(this.session.ws, { type: 'signal', data: msg.data });
        }
        return;
      case 'input':
        return this._onInput(msg);
      default:
        return;
    }
  }

  _onInput(msg) {
    // Defense in depth: the server itself refuses input unless an approved
    // session exists and the host has input enabled.
    if (!this.session || !this.inputEnabled || msg.sessionId !== this.session.id) return;
    if (!Array.isArray(msg.events)) return;
    for (const ev of msg.events.slice(0, 256)) this.input?.handle(ev);
  }

  async _sendHostState() {
    const iceServers = await this.ice.getIceServers('host');
    send(this.hostWs, {
      type: 'host-state',
      room: this.room ? { code: this.room.code, hostName: this.room.hostName } : null,
      hasPresetPassword: Boolean(this.presetPassword),
      defaultHostName: this.config.hostName,
      session: this._sessionInfo(),
      pending: [...this.pending.values()].map((p) => ({ requestId: p.id, name: p.name, ip: p.ip })),
      allowResume: this.allowResume,
      inputEnabled: this.inputEnabled,
      resumeGraceSeconds: this.config.resumeGraceSeconds,
      iceServers,
      hasTurn: this.ice.hasTurn(),
      inputBackend: this.input?.backendName || 'none',
      urls: this.urls ? this.urls() : null,
    });
  }

  _sessionInfo() {
    const s = this.session;
    return s ? { sessionId: s.id, name: s.name, ip: s.ip, since: s.approvedAt, suspended: Boolean(s.suspendTimer) } : null;
  }

  _rotateCode() {
    for (const id of [...this.pending.keys()]) this._resolvePending(id, false, 'room-code-changed');
    this.room.code = generateRoomCode();
    this.room.roomFails = 0;
    this.log(`[host] room code rotated: ${this.room.code}`);
  }

  // -------------------------------------------------------------- client side

  attachClient(ws, req) {
    const ip = clientIp(req, this.config.trustProxyHeaders);
    const client = { ws, ip, role: 'none', requestId: null };
    ws.on('message', (data) => this._safe(() => this._onClientMessage(client, data)));
    ws.on('close', () => this._onClientClose(client));
    send(ws, { type: 'hello', hostOnline: Boolean(this.hostWs), hasRoom: Boolean(this.room) });
  }

  async _onClientMessage(client, data) {
    const msg = this._parse(data);
    if (!msg) return;
    switch (msg.type) {
      case 'join':
        return this._onJoin(client, msg);
      case 'resume':
        return this._onResume(client, msg);
      case 'cancel':
        if (client.requestId) this._resolvePending(client.requestId, false, 'cancelled');
        return;
      case 'signal':
        if (client.role === 'session' && this.session && this.session.ws === client.ws) {
          send(this.hostWs, { type: 'signal', sessionId: this.session.id, data: msg.data });
        }
        return;
      case 'leave':
        if (client.role === 'session' && this.session?.ws === client.ws) this._endSession('client-left');
        return;
      default:
        return;
    }
  }

  async _checkLocked(client) {
    if (this.ipLimiter.isLocked(client.ip)) {
      const retryAfter = Math.ceil(this.ipLimiter.retryAfterMs(client.ip) / 1000);
      send(client.ws, { type: 'auth-failed', reason: 'locked', retryAfter,
        message: `Too many failed attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).` });
      return true;
    }
    return false;
  }

  async _authFailed(client, why) {
    const count = this.ipLimiter.fail(client.ip);
    this.log(`[auth] failed attempt from ${client.ip} (${why}), ${count}/${this.config.maxFailsPerIp}`);
    if (this.room && why === 'password') {
      this.room.roomFails++;
      if (this.room.roomFails >= this.config.maxFailsPerRoom) {
        this._rotateCode();
        send(this.hostWs, { type: 'security-alert',
          message: 'Too many wrong passwords for your room. The room code was changed automatically.' });
        this._sendHostState();
      }
    }
    // Same message for wrong code and wrong password so codes can't be probed.
    send(client.ws, { type: 'auth-failed', reason: 'invalid', message: 'Room code or password is incorrect.' });
  }

  async _onJoin(client, msg) {
    if (client.role !== 'none') return;
    if (await this._checkLocked(client)) return;
    const code = normalizeRoomCode(msg.code);
    if (!this.room || !code || code !== this.room.code) return this._authFailed(client, 'code');
    client.role = 'authenticating';
    const ok = await verifyPasswordAsync(msg.password, this.room.password);
    if (client.ws.readyState !== OPEN) return;
    if (!ok || !this.room || this.room.code !== code) {
      client.role = 'none';
      return this._authFailed(client, 'password');
    }
    this.ipLimiter.reset(client.ip);
    if (!this.hostWs) {
      client.role = 'none';
      return send(client.ws, { type: 'host-offline', message: 'The host computer is offline.' });
    }
    if (this.pending.size >= MAX_PENDING) {
      client.role = 'none';
      return send(client.ws, { type: 'denied', reason: 'busy', message: 'The host is busy. Try again shortly.' });
    }
    const id = randomToken(12);
    const timer = setTimeout(() => this._resolvePending(id, false, 'timeout'), this.config.approvalTimeoutSeconds * 1000);
    const entry = { id, client, name: cleanName(msg.name), ip: client.ip, timer };
    this.pending.set(id, entry);
    client.role = 'pending';
    client.requestId = id;
    this.log(`[auth] ${entry.name} (${entry.ip}) authenticated, waiting for host approval`);
    send(client.ws, { type: 'waiting-approval', hostName: this.room.hostName, timeoutSeconds: this.config.approvalTimeoutSeconds });
    send(this.hostWs, { type: 'join-request', requestId: id, name: entry.name, ip: entry.ip, replacing: Boolean(this.session) });
  }

  async _resolvePending(requestId, approve, reason) {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    const { client } = entry;
    client.requestId = null;
    send(this.hostWs, { type: 'join-resolved', requestId, approved: approve, reason });
    if (!approve || client.ws.readyState !== OPEN || !this.hostWs) {
      client.role = 'none';
      const messages = {
        denied: 'The host declined the connection.',
        timeout: 'The host did not respond in time.',
        'host-offline': 'The host computer went offline.',
        'room-code-changed': 'The room code was changed by the host.',
        'room-closed': 'The host closed the room.',
        cancelled: 'Request cancelled.',
      };
      send(client.ws, { type: 'denied', reason: reason || 'denied', message: messages[reason] || 'Connection refused.' });
      return;
    }
    if (this.session) this._endSession('replaced');
    const session = {
      id: randomToken(12),
      ws: client.ws,
      client,
      name: entry.name,
      ip: entry.ip,
      resumeToken: randomToken(32),
      approvedAt: this.now(),
      suspendTimer: null,
    };
    this.session = session;
    client.role = 'session';
    this.log(`[session] ${session.name} (${session.ip}) approved`);
    const iceServers = await this.ice.getIceServers(`client-${session.id}`);
    send(client.ws, {
      type: 'approved', sessionId: session.id, resumeToken: session.resumeToken,
      iceServers, hostName: this.room.hostName, inputEnabled: this.inputEnabled,
      resumeGraceSeconds: this.allowResume ? this.config.resumeGraceSeconds : 0,
    });
    send(this.hostWs, { type: 'session-start', sessionId: session.id, name: session.name, ip: session.ip });
    this.input?.setActive(this.inputEnabled);
    this._sendHostState();
  }

  async _onResume(client, msg) {
    if (client.role !== 'none') return;
    if (await this._checkLocked(client)) return;
    const s = this.session;
    const valid = s && this.allowResume && this.room && normalizeRoomCode(msg.code) === this.room.code &&
      msg.sessionId === s.id && tokensEqual(msg.resumeToken, s.resumeToken);
    if (!valid) {
      this.ipLimiter.fail(client.ip);
      return send(client.ws, { type: 'resume-failed', message: 'Session expired. Please join again.' });
    }
    if (s.suspendTimer) { clearTimeout(s.suspendTimer); s.suspendTimer = null; }
    const old = s.client;
    if (old && old.ws !== client.ws) {
      old.role = 'none';
      try { old.ws.close(4001, 'resumed elsewhere'); } catch { /* ignore */ }
    }
    s.ws = client.ws;
    s.client = client;
    s.ip = client.ip;
    s.resumeToken = randomToken(32); // rotate on every use
    client.role = 'session';
    this.log(`[session] ${s.name} resumed from ${client.ip}`);
    const iceServers = await this.ice.getIceServers(`client-${s.id}`);
    send(client.ws, { type: 'resumed', sessionId: s.id, resumeToken: s.resumeToken, iceServers,
      hostName: this.room.hostName, inputEnabled: this.inputEnabled,
      resumeGraceSeconds: this.config.resumeGraceSeconds });
    send(this.hostWs, { type: 'peer-resumed', sessionId: s.id });
    this._sendHostState();
  }

  _onClientClose(client) {
    if (client.requestId) this._resolvePending(client.requestId, false, 'cancelled');
    const s = this.session;
    if (client.role !== 'session' || !s || s.ws !== client.ws) return;
    if (!this.allowResume) return this._endSession('client-disconnected');
    // The WebRTC connection may still be alive (only signaling dropped), so
    // keep the session for a grace period and let the device resume.
    this.log(`[session] ${s.name} signaling dropped, holding session for ${this.config.resumeGraceSeconds}s`);
    s.suspendTimer = setTimeout(() => {
      if (this.session === s) this._endSession('reconnect-timeout');
    }, this.config.resumeGraceSeconds * 1000);
    send(this.hostWs, { type: 'peer-disconnected', sessionId: s.id, graceSeconds: this.config.resumeGraceSeconds });
    this._sendHostState();
  }

  _endSession(reason) {
    const s = this.session;
    if (!s) return;
    this.session = null;
    if (s.suspendTimer) clearTimeout(s.suspendTimer);
    s.client.role = 'none';
    this.input?.releaseAll();
    this.input?.setActive(false);
    send(s.ws, { type: 'session-ended', reason });
    send(this.hostWs, { type: 'session-ended', sessionId: s.id, reason });
    this.log(`[session] ${s.name} ended (${reason})`);
    this._sendHostState();
  }

  // ------------------------------------------------------------------ helpers

  _parse(data) {
    try {
      const msg = JSON.parse(data);
      return msg && typeof msg.type === 'string' ? msg : null;
    } catch {
      return null;
    }
  }

  _safe(fn) {
    Promise.resolve().then(fn).catch((err) => this.log(`[signaling] error: ${err.stack || err}`));
  }
}

module.exports = { SignalingHub, clientIp, isLoopback, cleanName, MIN_PASSWORD };
