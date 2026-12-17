'use strict';
// Signaling hub: one host (your laptop), one room, at most one controlling
// client at a time. Before any WebRTC signaling is forwarded, a device must
//   1. know the room code,
//   2. prove it knows the account email and password, without sending the password (SRP,
//      see public/js/srp.js); the laptop proves it knows them too, and both proofs include
//      the computer address the device connected to,
//   3. enter the 6-digit code emailed to that account, or sign with the key of a
//      Chromebook remembered earlier,
//   4. be approved by a click on the laptop.

const crypto = require('crypto');
const net = require('net');
const os = require('os');
const {
  generateRoomCode, normalizeRoomCode, randomToken, FailureLimiter, TokenBucket,
} = require('./auth');
const { CodeChallenge, maskEmail, normalizeEmail, MIN_PASSWORD, DEVICE_DAYS } = require('./account');
const { srp: loadSrp, makeRecord, parseDeviceKey, verifyDeviceSignature, MAX_PASSWORD } = require('./srp');
const { normalizeMailSettings, friendlyMailError, isEmail } = require('./mailer');
const { codeEmail, testEmail } = require('./emails');

const OPEN = 1; // WebSocket.OPEN
const PROTOCOL = 2; // 1 = password sent in "join" (before the secure sign-in)
const MAX_PENDING = 3;
const MAX_ACTIVITY = 40;
const CHALLENGE_MS = 60_000;

function send(ws, msg) {
  if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(msg));
}

function cleanName(name, fallback = 'Unnamed device') {
  if (typeof name !== 'string') return fallback;
  const s = name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
  return s || fallback;
}

const normalizeHostName = (h) => (typeof h === 'string' ? h.trim().toLowerCase().slice(0, 300) : '');
const showHost = (h) => String(h || '').replace(/[^a-z0-9.:\-[\]]/gi, '').slice(0, 100) || '(none)';

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function header(req, name) {
  const v = req.headers[name];
  return typeof v === 'string' ? v.trim() : '';
}

// The device's address. Behind a tunnel every request comes from 127.0.0.1, so then (and only
// then) the tunnel's headers are used: Cloudflare's CF-Connecting-IP, or the last
// X-Forwarded-For entry (the one the proxy added; earlier ones are whatever the device sent).
function clientIp(req, trustProxyHeaders) {
  const remote = req.socket.remoteAddress || 'unknown';
  if (trustProxyHeaders && isLoopback(remote)) {
    const cf = header(req, 'cf-connecting-ip');
    if (net.isIP(cf)) return cf;
    const last = header(req, 'x-forwarded-for').split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last && net.isIP(last)) return last;
  }
  return remote.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
}

// Rate-limit key for an address. One home or phone usually gets a whole IPv6 /64, so all of
// its addresses count as one; IPv4 addresses count one by one.
function ipKey(ip) {
  const s = String(ip || '').trim().toLowerCase().split('%')[0];
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) return mapped[1];
  if (!s.includes(':')) return s;
  const halves = s.split('::');
  if (halves.length > 2) return s;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const zeros = halves.length === 2 ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
  const groups = [...left, ...zeros, ...right].slice(0, 4).map((g) => (parseInt(g, 16) || 0).toString(16));
  return `${groups.join(':')}::/64`;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

class SignalingHub {
  constructor({ config, ice, input = null, accounts, mailer, log = console.log, now = () => Date.now() }) {
    this.config = config;
    this.ice = ice;
    this.input = input; // { handle(msg), releaseAll(), setActive(bool) }
    this.accounts = accounts;
    this.mailer = mailer; // { send(settings, { to, subject, text, html }) }
    this.log = log;
    this.now = now;
    this.hostWs = null;
    this.room = null; // { code, hostName, roomFails }
    this.pending = new Map();
    this.session = null;
    this.allowResume = true;
    this.inputEnabled = true;
    this.hostChallenge = null; // code emailed for the host panel: { purpose, challenge, email, pending }
    this.activity = [];
    this.ipLimiter = new FailureLimiter({ max: config.maxFailsPerIp, windowMs: config.failWindowMinutes * 60_000, now });
    // At most this many code emails per 15 minutes (per kind), so a leaked password can't flood the inbox.
    this.mailLimiter = new FailureLimiter({ max: config.maxCodeEmails || 6, windowMs: 15 * 60_000, now });
    // Wrong sign-in codes from all devices together; pauses code sign-in when reached.
    this.codeLimiter = new FailureLimiter({ max: config.maxWrongCodes || 10, windowMs: 60 * 60_000, now });
    // Sign-in math for strangers (about 5 ms each) is capped for everyone together, so a flood
    // can't slow the laptop down; past the cap devices are told to try again in a moment.
    this.srpBucket = new TokenBucket({ ratePerSec: config.srpPerSecond || 10, burst: config.srpBurst || 20, now });
  }

  _newChallenge() {
    return new CodeChallenge({ now: this.now, resendMs: (this.config.codeResendSeconds ?? 30) * 1000 });
  }

  _activity(level, text) {
    this.activity.push({ t: this.now(), level, text });
    if (this.activity.length > MAX_ACTIVITY) this.activity.splice(0, this.activity.length - MAX_ACTIVITY);
  }

  // ---------------------------------------------------------------- host side

  attachHost(ws) {
    if (this.hostWs && this.hostWs.readyState === OPEN) {
      // Only one host control panel; a newer tab takes over.
      send(this.hostWs, { type: 'replaced', message: 'The host panel was opened in another tab.' });
      this.hostWs.close(4000, 'replaced');
    }
    this.hostWs = ws;
    ws.on('error', () => {});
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
        if (!this.accounts.exists) return send(ws, { type: 'error', message: 'Create your account first.' });
        this.room = {
          code: this.room?.code || generateRoomCode(),
          hostName: this.accounts.computerName,
          roomFails: 0,
        };
        this.log(`[host] room ready: ${this.room.code}`);
        return this._sendHostState();
      }
      case 'new-code':
        if (!this.room) return;
        this._rotateCode();
        this._activity('info', 'You changed the room code');
        return this._sendHostState();
      case 'close-room':
        this._closeRoom();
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
      // ---- account
      case 'account-create':
        return this._accountCreate(msg);
      case 'account-code':
        return this._accountCode(msg);
      case 'account-resend':
        return this._accountResend();
      case 'account-cancel':
        this.hostChallenge = null;
        return this._sendHostState();
      case 'account-forgot':
        return this._accountForgot();
      case 'account-password':
        return this._accountPassword(msg);
      case 'account-mail':
        return this._accountMail(msg);
      case 'account-rename':
        return this._accountRename(msg);
      case 'account-delete':
        return this._accountDelete(msg);
      case 'account-upgrade':
        return this._accountUpgrade(msg);
      case 'device-remove': {
        const d = this.accounts.removeDevice(msg.id);
        if (d) this._activity('info', `${d.name} is no longer trusted`);
        return this._sendHostState();
      }
      case 'devices-clear': {
        const n = this.accounts.clearDevices();
        if (n) this._activity('info', `Signed out ${plural(n, 'trusted device', 'trusted devices')}`);
        return this._sendHostState();
      }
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
    if (!this.hostWs) return;
    const iceServers = await this.ice.getIceServers('host');
    const hc = this.hostChallenge;
    send(this.hostWs, {
      type: 'host-state',
      account: this.accounts.publicInfo(),
      accountChallenge: hc ? {
        purpose: hc.purpose, emailHint: maskEmail(hc.email),
        resendIn: Math.ceil(hc.challenge.resendWaitMs() / 1000),
        expiresIn: Math.ceil(hc.challenge.expiresInMs() / 1000),
      } : null,
      minPassword: MIN_PASSWORD,
      room: this.room ? { code: this.room.code, hostName: this.room.hostName } : null,
      defaultHostName: this.config.hostName,
      session: this._sessionInfo(),
      pending: [...this.pending.values()].map((p) => ({ requestId: p.id, name: p.name, ip: p.ip, verifiedBy: p.verifiedBy })),
      activity: this.activity,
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
    return s ? { sessionId: s.id, name: s.name, ip: s.ip, since: s.approvedAt, suspended: Boolean(s.suspendTimer), verifiedBy: s.verifiedBy } : null;
  }

  _rotateCode() {
    for (const id of [...this.pending.keys()]) this._resolvePending(id, false, 'room-code-changed');
    this.room.code = generateRoomCode();
    this.room.roomFails = 0;
    this.log(`[host] room code rotated: ${this.room.code}`);
  }

  _closeRoom() {
    this._endSession('room-closed');
    for (const id of [...this.pending.keys()]) this._resolvePending(id, false, 'room-closed');
    this.room = null;
  }

  // ------------------------------------------------------------- account ops

  _accountReply(op, ok, message, extra = {}) {
    send(this.hostWs, { type: 'account-result', op, ok, message, ...extra });
  }

  async _accountCreate(msg) {
    const fail = (message, field) => this._accountReply('create', false, message, { field });
    if (this.accounts.exists) return fail('This laptop already has an account.');
    const email = typeof msg.email === 'string' ? msg.email.trim().toLowerCase() : '';
    if (!isEmail(email)) return fail('Enter a valid email address.', 'email');
    const password = typeof msg.password === 'string' ? msg.password : '';
    if (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) return fail(`Use at least ${MIN_PASSWORD} characters for the password.`, 'password');
    const mail = normalizeMailSettings(msg.mail, email);
    if (mail.error) return fail(mail.error, `mail-${mail.field}`);
    const computerName = cleanName(msg.computerName, cleanName(this.config.hostName, 'My PC'));
    const pending = { email, computerName, srp: await this._newRecord(password), mail: mail.settings };
    const sent = await this._emailHostCode('verify', pending);
    if (!sent.ok) return fail(sent.message, sent.field);
    this._accountReply('create', true, `We sent a 6-digit code to ${maskEmail(email)}.`);
  }

  async _emailHostCode(purpose, pending) {
    const email = pending ? pending.email : this.accounts.email;
    const mail = pending ? pending.mail : this.accounts.mail;
    const computerName = pending ? pending.computerName : this.accounts.computerName;
    if (this.mailLimiter.isLocked(`host-${purpose}`)) {
      return { ok: false, message: 'Too many codes were sent. Wait a few minutes and try again.' };
    }
    this.mailLimiter.fail(`host-${purpose}`);
    const challenge = this._newChallenge();
    const code = challenge.issue();
    try {
      await this.mailer.send(mail, { to: email, ...codeEmail({ purpose, code, computerName }) });
    } catch (err) {
      this.log(`[account] sending the ${purpose} code failed: ${err.message}`);
      return { ok: false, message: friendlyMailError(err, mail), field: err.kind === 'auth' ? 'mail-pass' : undefined };
    }
    this.log(`[account] ${purpose} code sent to ${maskEmail(email)}`);
    this.hostChallenge = { purpose, challenge, email, pending };
    this._activity('info', `${purpose === 'verify' ? 'Verification' : 'Password reset'} code sent to ${maskEmail(email)}`);
    await this._sendHostState();
    return { ok: true };
  }

  async _accountCode(msg) {
    const hc = this.hostChallenge;
    if (!hc) return this._accountReply('code', false, 'That code is no longer waiting. Send a new one.');
    const op = hc.purpose;
    let record = null;
    if (op === 'reset') {
      const next = typeof msg.newPassword === 'string' ? msg.newPassword : '';
      if (next.length < MIN_PASSWORD || next.length > MAX_PASSWORD) {
        return this._accountReply(op, false, `Use at least ${MIN_PASSWORD} characters for the new password.`, { field: 'newPassword' });
      }
      record = await this._newRecord(next);
    }
    const result = hc.challenge.check(msg.code);
    if (result === 'wrong') {
      return this._accountReply(op, false, `That code isn't right. ${plural(hc.challenge.attemptsLeft, 'try', 'tries')} left.`, { field: 'code' });
    }
    if (result !== 'ok') {
      this.hostChallenge = null;
      await this._sendHostState();
      return this._accountReply(op, false, result === 'expired' ? 'That code expired. Send a new one.' : 'Too many wrong codes. Send a new one.');
    }
    this.hostChallenge = null;
    if (op === 'verify') {
      if (this.accounts.exists) return this._accountReply(op, false, 'This laptop already has an account.');
      this.accounts.create(hc.pending);
      this.log(`[account] account created for ${maskEmail(hc.email)}`);
      this._activity('good', `Account created and email verified (${maskEmail(hc.email)})`);
      this._accountReply(op, true, 'Your email is verified. Your account is ready.');
    } else {
      this.accounts.setPassword(record);
      this._activity('good', 'Password reset with an email code; trusted devices were signed out');
      this._accountReply(op, true, 'Your password was changed.');
    }
    return this._sendHostState();
  }

  async _accountResend() {
    const hc = this.hostChallenge;
    if (!hc) return this._accountReply('resend', false, 'Nothing to resend.');
    const wait = hc.challenge.resendWaitMs();
    if (wait > 0) return this._accountReply('resend', false, `Wait ${Math.ceil(wait / 1000)} s before sending another code.`);
    const sent = await this._emailHostCode(hc.purpose, hc.pending);
    this._accountReply('resend', sent.ok, sent.ok ? `New code sent to ${maskEmail(hc.email)}.` : sent.message);
  }

  async _accountForgot() {
    if (!this.accounts.exists) return this._accountReply('forgot', false, 'There is no account yet.');
    const sent = await this._emailHostCode('reset', null);
    this._accountReply('forgot', sent.ok, sent.ok ? `We sent a reset code to ${maskEmail(this.accounts.email)}.` : sent.message);
  }

  async _checkHostPassword(op, password) {
    if (!this.accounts.exists) {
      this._accountReply(op, false, 'There is no account yet.');
      return false;
    }
    if (!(await this.accounts.checkPassword(password))) {
      this._accountReply(op, false, 'Your current password is not right.', { field: 'password' });
      return false;
    }
    return true;
  }

  async _accountPassword(msg) {
    if (!(await this._checkHostPassword('password', msg.password))) return;
    const next = typeof msg.newPassword === 'string' ? msg.newPassword : '';
    if (next.length < MIN_PASSWORD || next.length > MAX_PASSWORD) {
      return this._accountReply('password', false, `Use at least ${MIN_PASSWORD} characters for the new password.`, { field: 'newPassword' });
    }
    this.accounts.setPassword(await this._newRecord(next));
    this._activity('good', 'Password changed; trusted devices were signed out');
    this._accountReply('password', true, 'Password changed. Trusted devices were signed out.');
    return this._sendHostState();
  }

  async _accountMail(msg) {
    if (!(await this._checkHostPassword('mail', msg.password))) return;
    const mail = normalizeMailSettings(msg.mail, this.accounts.email);
    if (mail.error) return this._accountReply('mail', false, mail.error, { field: `mail-${mail.field}` });
    try {
      await this.mailer.send(mail.settings, { to: this.accounts.email, ...testEmail({ computerName: this.accounts.computerName }) });
    } catch (err) {
      return this._accountReply('mail', false, friendlyMailError(err, mail.settings), { field: err.kind === 'auth' ? 'mail-pass' : undefined });
    }
    this.accounts.setMail(mail.settings);
    this._activity('good', 'Email settings updated');
    this._accountReply('mail', true, `Saved. A test email was sent to ${maskEmail(this.accounts.email)}.`);
    return this._sendHostState();
  }

  async _accountRename(msg) {
    if (!this.accounts.exists) return;
    const name = cleanName(msg.computerName, '');
    if (!name) return this._accountReply('rename', false, 'Enter a name for this computer.', { field: 'computerName' });
    this.accounts.setComputerName(name);
    if (this.room) this.room.hostName = name;
    this._accountReply('rename', true, 'Name saved.');
    return this._sendHostState();
  }

  _newRecord(password) {
    return makeRecord(password, { iterations: this.accounts.iterations });
  }

  // Accounts made before the secure sign-in: the verifier can only be made from the password.
  async _accountUpgrade(msg) {
    if (!this.accounts.exists || !this.accounts.needsUpgrade) return this._accountReply('upgrade', false, 'Your account is already up to date.');
    if (!(await this._checkHostPassword('upgrade', msg.password))) return;
    this.accounts.upgrade(await this._newRecord(msg.password));
    this.log('[account] upgraded to the secure sign-in');
    this._activity('good', 'Secure sign-in turned on. Remembered Chromebooks need an email code once more.');
    this._accountReply('upgrade', true, 'Done. Your Chromebook can sign in again.');
    return this._sendHostState();
  }

  async _accountDelete(msg) {
    if (!(await this._checkHostPassword('delete', msg.password))) return;
    this._closeRoom();
    this.hostChallenge = null;
    this.accounts.delete();
    this.log('[account] account deleted');
    this._activity('warn', 'Account deleted from this laptop');
    this._accountReply('delete', true, 'Account deleted.');
    return this._sendHostState();
  }

  // -------------------------------------------------------------- client side

  attachClient(ws, req) {
    const ip = clientIp(req, this.config.trustProxyHeaders);
    const hostHeader = normalizeHostName(req.headers.host);
    const client = {
      ws, ip, key: ipKey(ip), role: 'none', requestId: null, signIn: null, auth: null, proven: null,
      // Fresh for every connection: a resume proof made for one connection is useless on another.
      nonce: crypto.randomBytes(32),
      // Through the quick tunnel, Cloudflare only delivers requests for this tunnel's own name.
      proxyHost: this.config.trustProxyHeaders && isLoopback(req.socket.remoteAddress) &&
        /^[a-z0-9-]+\.trycloudflare\.com$/.test(hostHeader) ? hostHeader : null,
    };
    ws.on('error', () => {}); // bad frames close the socket; they must not crash the server
    ws.on('message', (data) => this._safe(() => this._onClientMessage(client, data)));
    ws.on('close', () => this._onClientClose(client));
    send(ws, {
      type: 'hello', proto: PROTOCOL, nonce: client.nonce.toString('base64'),
      hostOnline: Boolean(this.hostWs), hasRoom: Boolean(this.room),
      accountReady: this.accounts.exists && !this.accounts.needsUpgrade, accountUpgrade: this.accounts.needsUpgrade,
    });
  }

  async _onClientMessage(client, data) {
    const msg = this._parse(data);
    if (!msg) return;
    switch (msg.type) {
      case 'join':
        return this._onJoin(client, msg);
      case 'auth-proof':
        return this._onAuthProof(client, msg);
      case 'continue':
        return this._onContinue(client, msg);
      case 'verify-code':
        return this._onVerifyCode(client, msg);
      case 'resend-code':
        return this._onResendCode(client);
      case 'resume':
        return this._onResume(client, msg);
      case 'cancel':
        if (client.requestId) this._resolvePending(client.requestId, false, 'cancelled');
        if (['code', 'challenge', 'proven'].includes(client.role)) {
          client.role = 'none';
          client.signIn = null;
          client.auth = null;
          client.proven = null;
        }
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

  _checkLocked(client) {
    if (!this.ipLimiter.isLocked(client.key)) return false;
    const retryAfter = Math.ceil(this.ipLimiter.retryAfterMs(client.key) / 1000);
    send(client.ws, { type: 'auth-failed', reason: 'locked', retryAfter,
      message: `Too many failed attempts. Try again in ${plural(Math.ceil(retryAfter / 60), 'minute', 'minutes')}.` });
    return true;
  }

  // The attempt was already counted when it started (see _onJoin).
  _authFailed(client, why) {
    this.log(`[auth] failed sign-in from ${client.ip} (${why}), ${this.ipLimiter.count(client.key)}/${this.config.maxFailsPerIp}`);
    if (this.room && why === 'password') {
      this._activity('warn', `Wrong email or password from ${client.ip}`);
      this.room.roomFails++;
      if (this.room.roomFails >= this.config.maxFailsPerRoom) {
        this._rotateCode();
        this._activity('bad', 'Too many wrong passwords: the room code was changed automatically');
        send(this.hostWs, { type: 'security-alert',
          message: 'Too many wrong passwords for your room. The room code was changed automatically.' });
      }
      this._sendHostState();
    }
    // Same message for a wrong code, email or password so none of them can be probed.
    send(client.ws, { type: 'auth-failed', reason: 'invalid', message: 'Room code, email or password is incorrect.' });
  }

  // Step 1: the device sends its public value A; the laptop answers with the salt, the
  // PBKDF2 rounds and its public value B. Nothing here tells a stranger whether the room
  // code or email is right: a wrong email gets a made-up salt that looks the same.
  async _onJoin(client, msg) {
    if (client.role !== 'none') return;
    if (this._checkLocked(client)) return;
    if (!this.accounts.exists) {
      return send(client.ws, { type: 'auth-failed', reason: 'no-account',
        message: "This laptop hasn't finished setting up. Create the account in its host panel first." });
    }
    if (this.accounts.needsUpgrade) {
      return send(client.ws, { type: 'auth-failed', reason: 'upgrade-needed',
        message: 'Your laptop needs a one-time security update: open the host panel on the laptop, enter your password there, then sign in again.' });
    }
    if (typeof msg.A !== 'string') {
      // A page from before the secure sign-in (it sends the password itself).
      return send(client.ws, { type: 'auth-failed', reason: 'update-app',
        message: 'This page is out of date. Reload it to get the latest Chicken Remote, then sign in again.' });
    }
    if (!this.srpBucket.take()) {
      return send(client.ws, { type: 'auth-failed', reason: 'busy', retryAfter: 3,
        message: 'Your laptop is busy with other sign-ins right now. Try again in a few seconds.' });
    }
    this.ipLimiter.fail(client.key); // counts until the proof checks out
    client.role = 'authenticating';
    const m = await loadSrp();
    let A = null;
    try {
      A = m.fromB64(msg.A, m.GROUP.len);
      m.checkPublic(m.GROUP, m.toBigInt(A));
    } catch {
      A = null;
    }
    if (!A) {
      client.role = 'none';
      return this._authFailed(client, 'bad-request');
    }
    const email = normalizeEmail(msg.email).slice(0, 254);
    const emailOk = this.accounts.emailMatches(email);
    const rec = this.accounts.srpRecord;
    const salt = emailOk ? rec.salt : this.accounts.fakeSalt(email);
    const start = await m.serverStart(rec.verifier);
    if (client.ws.readyState !== OPEN || client.role !== 'authenticating') return;
    client.role = 'challenge';
    client.auth = {
      A, b: start.b, B: start.B, v: start.v, verifier: rec.verifier, salt, email, emailOk,
      host: normalizeHostName(msg.host), code: normalizeRoomCode(msg.code), name: cleanName(msg.name),
      expires: this.now() + CHALLENGE_MS,
    };
    send(client.ws, { type: 'auth-challenge', salt: m.toB64(salt), iterations: rec.iterations, B: m.toB64(start.Bbytes) });
  }

  // Step 2: the device's proof M1. If it is right, the laptop sends its own proof M2, which
  // the device checks before it sends anything else.
  async _onAuthProof(client, msg) {
    if (client.role !== 'challenge' || !client.auth) return;
    const a = client.auth;
    client.auth = null;
    client.role = 'authenticating';
    const m = await loadSrp();
    let proofs = null;
    let M1 = null;
    try {
      M1 = m.fromB64(msg.M1, m.PROOF_BYTES);
      proofs = await m.serverProofs({ A: a.A, b: a.b, B: a.B, v: a.v, salt: a.salt, email: a.email, host: a.host });
    } catch {
      proofs = null;
    }
    if (client.ws.readyState !== OPEN) return;
    client.role = 'none';
    if (this.now() > a.expires) {
      return send(client.ws, { type: 'auth-failed', reason: 'expired', message: 'That took too long. Sign in again.' });
    }
    const rec = this.accounts.srpRecord;
    const passwordOk = Boolean(proofs && m.equalBytes(M1, proofs.M1) && a.emailOk && rec && rec.verifier.equals(a.verifier));
    const roomOk = Boolean(this.room && a.code && a.code === this.room.code);
    if (!passwordOk || !roomOk) return this._authFailed(client, roomOk ? 'password' : 'code');
    if (!this._hostAllowed(a.host, client)) return this._wrongAddress(client, a.host);
    this.ipLimiter.reset(client.key);
    client.role = 'proven';
    client.proven = { name: a.name, M2: proofs.M2, resumeKey: proofs.resumeKey, host: a.host };
    send(client.ws, { type: 'auth-ok', M2: m.toB64(proofs.M2) });
  }

  // Every address this laptop can be reached at. A sign-in made for any other address is a
  // fake page passing messages on to this laptop, so it is refused even with the right password.
  _allowedHosts(client) {
    const hosts = new Set();
    const port = this.config.publicPort;
    const add = (h) => { if (h) hosts.add(String(h).trim().toLowerCase()); };
    const withPort = (name) => {
      add(`${name}:${port}`);
      if (port === 80 || port === 443) add(name);
    };
    for (const name of ['localhost', '127.0.0.1', '[::1]']) withPort(name);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) withPort(a.family === 'IPv6' || a.family === 6 ? `[${a.address.split('%')[0]}]` : a.address);
    }
    const hostname = os.hostname().toLowerCase();
    if (hostname) { withPort(hostname); withPort(`${hostname}.local`); }
    const tunnel = this.urls?.().tunnel;
    if (tunnel) { try { add(new URL(tunnel).host); } catch { /* ignore */ } }
    for (const h of this.config.publicHosts || []) add(h);
    if (client.proxyHost) add(client.proxyHost);
    return hosts;
  }

  _hostAllowed(host, client) {
    return Boolean(host) && this._allowedHosts(client).has(host);
  }

  _wrongAddress(client, host) {
    const shown = showHost(host);
    this.log(`[auth] blocked a sign-in with the right password through an unknown address "${shown}" (${client.ip})`);
    this._activity('bad', `Blocked a sign-in through "${shown}", an address this laptop doesn't use (${client.ip})`);
    send(this.hostWs, { type: 'security-alert',
      message: `Someone signed in with your correct password through "${shown}", an address this laptop doesn't use, so it was blocked. ` +
        'If that was not you, a fake link may be passing your sign-in on: change your password. ' +
        'If you do use that address, add it to PUBLIC_HOSTS in the .env file.' });
    this._sendHostState();
    send(client.ws, { type: 'auth-failed', reason: 'wrong-address',
      message: `Your laptop doesn't use the address "${shown}", so it refused the sign-in. Use the computer address shown in its host panel.` });
  }

  // Step 3, after the device has checked the laptop's proof: a remembered Chromebook signs
  // this sign-in with its key; anything else gets an email code.
  async _onContinue(client, msg) {
    if (client.role !== 'proven' || !client.proven) return;
    const p = client.proven;
    client.proven = null;
    client.role = 'authenticating';
    if (!this.hostWs) {
      client.role = 'none';
      return send(client.ws, { type: 'host-offline', message: 'The host computer is offline.' });
    }
    const d = msg.device;
    if (d && typeof d === 'object' && typeof d.id === 'string' && typeof d.signature === 'string') {
      const m = await loadSrp();
      const device = this.accounts.findDevice(d.id);
      let sig = null;
      try { sig = m.fromB64(d.signature, 64); } catch { sig = null; }
      if (client.ws.readyState !== OPEN) return;
      if (device && sig && verifyDeviceSignature(device.publicKey, m.deviceMessage(p.M2), sig)) {
        this.accounts.touchDevice(device);
        client.role = 'none';
        this._activity('info', `${p.name} signed in from a remembered Chromebook (${client.ip})`);
        return this._requestApproval(client, { name: p.name, verifiedBy: 'trusted-device', proven: p });
      }
      this.log(`[auth] ${p.name} (${client.ip}) used a device key this laptop doesn't trust; asking for an email code`);
    }
    if (client.ws.readyState !== OPEN) return;
    client.role = 'code';
    client.signIn = { name: p.name, challenge: this._newChallenge(), proven: p };
    return this._emailSignInCode(client);
  }

  async _emailSignInCode(client) {
    const s = client.signIn;
    const emailHint = maskEmail(this.accounts.email);
    if (this.mailLimiter.isLocked('sign-in')) {
      client.role = 'none';
      client.signIn = null;
      return send(client.ws, { type: 'auth-failed', reason: 'mail-limit', message: 'Too many sign-in codes were sent. Wait a few minutes and try again.' });
    }
    this.mailLimiter.fail('sign-in');
    send(client.ws, { type: 'code-sending', emailHint });
    const code = s.challenge.issue();
    const mail = this.accounts.mail;
    try {
      await this.mailer.send(mail, {
        to: this.accounts.email,
        ...codeEmail({ purpose: 'sign-in', code, computerName: this.accounts.computerName, deviceName: s.name, ip: client.ip }),
      });
    } catch (err) {
      const why = friendlyMailError(err, mail);
      this.log(`[auth] sending the sign-in code failed: ${err.message}`);
      this._activity('bad', `Couldn't email a sign-in code for ${s.name}: ${why}`);
      send(this.hostWs, { type: 'security-alert', message: `Couldn't email a sign-in code. ${why}` });
      this._sendHostState();
      if (client.signIn !== s) return;
      client.role = 'none';
      client.signIn = null;
      return send(client.ws, { type: 'auth-failed', reason: 'mail-failed',
        message: "The laptop couldn't send the code email. Check the email settings in its host panel." });
    }
    this.log(`[auth] sign-in code emailed for ${s.name} (${client.ip})`);
    this._activity('info', `Sign-in code emailed for ${s.name} (${client.ip})`);
    this._sendHostState();
    if (client.signIn !== s) return;
    send(client.ws, {
      type: 'code-required', emailHint, length: 6,
      resendIn: Math.ceil(s.challenge.resendWaitMs() / 1000),
      expiresIn: Math.ceil(s.challenge.expiresInMs() / 1000),
    });
  }

  async _onVerifyCode(client, msg) {
    if (client.role !== 'code' || !client.signIn) return;
    if (this._checkLocked(client)) return;
    const s = client.signIn;
    const reset = (reason, message) => {
      client.role = 'none';
      client.signIn = null;
      send(client.ws, { type: 'auth-failed', reason, message });
    };
    if (this.codeLimiter.isLocked('sign-in')) {
      return reset('code-paused', 'Too many wrong codes were entered. Sign-in is paused for a while.');
    }
    const result = s.challenge.check(msg.code);
    if (result === 'ok') {
      client.role = 'none';
      client.signIn = null;
      // "Remember this Chromebook": its public key; the private key stays in the Chromebook.
      const devicePublicKey = msg.remember ? parseDeviceKey(msg.devicePublicKey) : null;
      this._activity('good', `${s.name} entered the right email code (${client.ip})`);
      return this._requestApproval(client, { name: s.name, verifiedBy: 'email', devicePublicKey, proven: s.proven });
    }
    if (result === 'expired') return reset('code-expired', 'The code expired. Sign in again to get a new one.');
    // Wrong codes count like wrong passwords.
    this.ipLimiter.fail(client.key);
    this.codeLimiter.fail('sign-in');
    this._activity('warn', `Wrong sign-in code from ${s.name} (${client.ip})`);
    this._sendHostState();
    if (result === 'locked') return reset('code-locked', 'Too many wrong codes. Sign in again to get a new one.');
    send(client.ws, { type: 'code-invalid', attemptsLeft: s.challenge.attemptsLeft,
      message: `That code isn't right. ${plural(s.challenge.attemptsLeft, 'try', 'tries')} left.` });
  }

  async _onResendCode(client) {
    if (client.role !== 'code' || !client.signIn) return;
    const wait = client.signIn.challenge.resendWaitMs();
    if (wait > 0) return send(client.ws, { type: 'code-wait', resendIn: Math.ceil(wait / 1000) });
    return this._emailSignInCode(client);
  }

  _requestApproval(client, { name, verifiedBy, devicePublicKey = null, proven }) {
    if (client.ws.readyState !== OPEN) return;
    if (!this.hostWs) return send(client.ws, { type: 'host-offline', message: 'The host computer is offline.' });
    if (!this.room || !this.accounts.exists) {
      return send(client.ws, { type: 'denied', reason: 'room-closed', message: 'The host closed the room.' });
    }
    if (this.pending.size >= MAX_PENDING) {
      return send(client.ws, { type: 'denied', reason: 'busy', message: 'The host is busy. Try again shortly.' });
    }
    const id = randomToken(12);
    const timer = setTimeout(() => this._resolvePending(id, false, 'timeout'), this.config.approvalTimeoutSeconds * 1000);
    const entry = { id, client, name, ip: client.ip, timer, verifiedBy, devicePublicKey, proven };
    this.pending.set(id, entry);
    client.role = 'pending';
    client.requestId = id;
    this.log(`[auth] ${name} (${client.ip}) signed in (${verifiedBy}), waiting for host approval`);
    send(client.ws, { type: 'waiting-approval', hostName: this.room.hostName, timeoutSeconds: this.config.approvalTimeoutSeconds, verifiedBy });
    send(this.hostWs, { type: 'join-request', requestId: id, name, ip: client.ip, replacing: Boolean(this.session), verifiedBy,
      timeoutSeconds: this.config.approvalTimeoutSeconds });
  }

  async _resolvePending(requestId, approve, reason) {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    const { client } = entry;
    client.requestId = null;
    send(this.hostWs, { type: 'join-resolved', requestId, approved: approve, reason });
    if (!approve || client.ws.readyState !== OPEN || !this.hostWs || !this.room) {
      client.role = 'none';
      const messages = {
        denied: 'The host declined the connection.',
        timeout: 'The host did not respond in time.',
        'host-offline': 'The host computer went offline.',
        'room-code-changed': 'The room code was changed by the host.',
        'room-closed': 'The host closed the room.',
        cancelled: 'Request cancelled.',
      };
      if (reason === 'denied') this._activity('warn', `You declined ${entry.name} (${entry.ip})`);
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
      verifiedBy: entry.verifiedBy,
      // From the sign-in: both sides derived it, it never crossed the network.
      resumeKey: entry.proven.resumeKey,
      host: entry.proven.host,
      approvedAt: this.now(),
      suspendTimer: null,
    };
    this.session = session;
    client.role = 'session';
    this.log(`[session] ${session.name} (${session.ip}) approved`);
    this._activity('good', `${session.name} is now controlling this laptop (${session.ip})`);
    let device = null;
    if (entry.devicePublicKey && this.accounts.exists) {
      device = { id: this.accounts.addDevice(entry.name, entry.devicePublicKey).id, days: DEVICE_DAYS };
      this._activity('info', `${entry.name} is remembered for ${DEVICE_DAYS} days (no email code needed)`);
    }
    const iceServers = await this.ice.getIceServers(`client-${session.id}`);
    send(client.ws, {
      type: 'approved', sessionId: session.id,
      iceServers, hostName: this.room.hostName, inputEnabled: this.inputEnabled,
      resumeGraceSeconds: this.allowResume ? this.config.resumeGraceSeconds : 0,
      device,
    });
    send(this.hostWs, { type: 'session-start', sessionId: session.id, name: session.name, ip: session.ip });
    this.input?.setActive(this.inputEnabled);
    this._sendHostState();
  }

  // A dropped connection comes back with an HMAC (keyed by the sign-in's resume key) over this
  // connection's nonce. The laptop answers with its own HMAC, which the device checks.
  async _onResume(client, msg) {
    if (client.role !== 'none') return;
    if (this._checkLocked(client)) return;
    const s = this.session;
    const host = normalizeHostName(msg.host);
    const nonce = client.nonce;
    client.role = 'authenticating';
    const m = await loadSrp();
    let ok = false;
    let laptopProof = null;
    if (s && this.allowResume && this.room && normalizeRoomCode(msg.code) === this.room.code && msg.sessionId === s.id && host === s.host) {
      try {
        const proof = m.fromB64(msg.proof, m.PROOF_BYTES);
        ok = m.equalBytes(proof, await m.hmac(s.resumeKey, m.resumeMessage('client', nonce, s.id, host)));
        if (ok) laptopProof = await m.hmac(s.resumeKey, m.resumeMessage('laptop', nonce, s.id, host));
      } catch {
        ok = false;
      }
    }
    if (client.ws.readyState !== OPEN) return;
    client.role = 'none';
    if (!ok || this.session !== s) {
      this.ipLimiter.fail(client.key);
      return send(client.ws, { type: 'resume-failed', message: 'Session expired. Please sign in again.' });
    }
    client.nonce = crypto.randomBytes(32); // each nonce is good for one resume
    if (s.suspendTimer) { clearTimeout(s.suspendTimer); s.suspendTimer = null; }
    const old = s.client;
    if (old && old.ws !== client.ws) {
      old.role = 'none';
      try { old.ws.close(4001, 'resumed elsewhere'); } catch { /* ignore */ }
    }
    s.ws = client.ws;
    s.client = client;
    s.ip = client.ip;
    client.role = 'session';
    this.log(`[session] ${s.name} resumed from ${client.ip}`);
    const iceServers = await this.ice.getIceServers(`client-${s.id}`);
    send(client.ws, { type: 'resumed', sessionId: s.id, proof: m.toB64(laptopProof), iceServers,
      hostName: this.room.hostName, inputEnabled: this.inputEnabled,
      resumeGraceSeconds: this.config.resumeGraceSeconds });
    send(this.hostWs, { type: 'peer-resumed', sessionId: s.id });
    this._sendHostState();
  }

  _onClientClose(client) {
    if (client.requestId) this._resolvePending(client.requestId, false, 'cancelled');
    client.signIn = null;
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
    this._activity('info', `${s.name} disconnected (${reason.replace(/-/g, ' ')})`);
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

module.exports = { SignalingHub, clientIp, ipKey, isLoopback, cleanName, MIN_PASSWORD, PROTOCOL };
