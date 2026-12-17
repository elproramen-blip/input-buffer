'use strict';
// Signaling hub: one host (your laptop), one room, at most one controlling
// client at a time. Before any WebRTC signaling is forwarded, a device must
//   1. know the room code,
//   2. sign in with the laptop owner's account email and password,
//   3. enter the 6-digit code emailed to that account (trusted devices skip this),
//   4. be approved by a click on the laptop.

const {
  generateRoomCode, normalizeRoomCode, randomToken, hashPasswordAsync, tokensEqual, FailureLimiter,
} = require('./auth');
const { CodeChallenge, maskEmail, MIN_PASSWORD, DEVICE_DAYS } = require('./account');
const { normalizeMailSettings, friendlyMailError, isEmail } = require('./mailer');
const { codeEmail, testEmail } = require('./emails');

const OPEN = 1; // WebSocket.OPEN
const MAX_PENDING = 3;
const MAX_ACTIVITY = 40;

function send(ws, msg) {
  if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(msg));
}

function cleanName(name, fallback = 'Unnamed device') {
  if (typeof name !== 'string') return fallback;
  const s = name.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
  return s || fallback;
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
    if (password.length < MIN_PASSWORD || password.length > 128) return fail(`Use at least ${MIN_PASSWORD} characters for the password.`, 'password');
    const mail = normalizeMailSettings(msg.mail, email);
    if (mail.error) return fail(mail.error, `mail-${mail.field}`);
    const computerName = cleanName(msg.computerName, cleanName(this.config.hostName, 'My PC'));
    const pending = { email, computerName, password: await hashPasswordAsync(password), mail: mail.settings };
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
      if (next.length < MIN_PASSWORD || next.length > 128) {
        return this._accountReply(op, false, `Use at least ${MIN_PASSWORD} characters for the new password.`, { field: 'newPassword' });
      }
      record = await hashPasswordAsync(next);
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
    if (next.length < MIN_PASSWORD || next.length > 128) {
      return this._accountReply('password', false, `Use at least ${MIN_PASSWORD} characters for the new password.`, { field: 'newPassword' });
    }
    this.accounts.setPassword(await hashPasswordAsync(next));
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
    const client = { ws, ip, role: 'none', requestId: null, signIn: null };
    ws.on('message', (data) => this._safe(() => this._onClientMessage(client, data)));
    ws.on('close', () => this._onClientClose(client));
    send(ws, { type: 'hello', hostOnline: Boolean(this.hostWs), hasRoom: Boolean(this.room), accountReady: this.accounts.exists });
  }

  async _onClientMessage(client, data) {
    const msg = this._parse(data);
    if (!msg) return;
    switch (msg.type) {
      case 'join':
        return this._onJoin(client, msg);
      case 'verify-code':
        return this._onVerifyCode(client, msg);
      case 'resend-code':
        return this._onResendCode(client);
      case 'resume':
        return this._onResume(client, msg);
      case 'cancel':
        if (client.requestId) this._resolvePending(client.requestId, false, 'cancelled');
        if (client.role === 'code') { client.role = 'none'; client.signIn = null; }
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
        message: `Too many failed attempts. Try again in ${plural(Math.ceil(retryAfter / 60), 'minute', 'minutes')}.` });
      return true;
    }
    return false;
  }

  async _authFailed(client, why) {
    const count = this.ipLimiter.fail(client.ip);
    this.log(`[auth] failed sign-in from ${client.ip} (${why}), ${count}/${this.config.maxFailsPerIp}`);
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

  async _onJoin(client, msg) {
    if (client.role !== 'none') return;
    if (await this._checkLocked(client)) return;
    if (!this.accounts.exists) {
      return send(client.ws, { type: 'auth-failed', reason: 'no-account',
        message: "This laptop hasn't finished setting up. Create the account in its host panel first." });
    }
    const code = normalizeRoomCode(msg.code);
    const roomOk = Boolean(this.room && code && code === this.room.code);
    const emailOk = this.accounts.emailMatches(msg.email);
    client.role = 'authenticating';
    const passwordOk = await this.accounts.checkPassword(msg.password); // always runs: every failure takes as long
    client.role = 'none';
    if (client.ws.readyState !== OPEN) return;
    if (!roomOk || !emailOk || !passwordOk || !this.room || this.room.code !== code) {
      return this._authFailed(client, roomOk ? 'password' : 'code');
    }
    this.ipLimiter.reset(client.ip);
    if (!this.hostWs) return send(client.ws, { type: 'host-offline', message: 'The host computer is offline.' });
    const name = cleanName(msg.name);
    const device = msg.deviceToken ? this.accounts.useDevice(msg.deviceToken) : null;
    if (device) {
      this._activity('info', `${name} signed in from a trusted device (${client.ip})`);
      return this._requestApproval(client, { name, verifiedBy: 'trusted-device', remember: false });
    }
    client.role = 'code';
    client.signIn = { name, challenge: this._newChallenge() };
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
    if (await this._checkLocked(client)) return;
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
      this._activity('good', `${s.name} entered the right email code (${client.ip})`);
      return this._requestApproval(client, { name: s.name, verifiedBy: 'email', remember: Boolean(msg.remember) });
    }
    if (result === 'expired') return reset('code-expired', 'The code expired. Sign in again to get a new one.');
    // Wrong codes count like wrong passwords.
    this.ipLimiter.fail(client.ip);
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

  _requestApproval(client, { name, verifiedBy, remember }) {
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
    const entry = { id, client, name, ip: client.ip, timer, verifiedBy, remember };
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
      resumeToken: randomToken(32),
      approvedAt: this.now(),
      suspendTimer: null,
    };
    this.session = session;
    client.role = 'session';
    this.log(`[session] ${session.name} (${session.ip}) approved`);
    this._activity('good', `${session.name} is now controlling this laptop (${session.ip})`);
    let trust = {};
    if (entry.remember && this.accounts.exists) {
      const { token } = this.accounts.addDevice(entry.name);
      trust = { deviceToken: token, deviceDays: DEVICE_DAYS };
      this._activity('info', `${entry.name} is trusted for ${DEVICE_DAYS} days (no email code needed)`);
    }
    const iceServers = await this.ice.getIceServers(`client-${session.id}`);
    send(client.ws, {
      type: 'approved', sessionId: session.id, resumeToken: session.resumeToken,
      iceServers, hostName: this.room.hostName, inputEnabled: this.inputEnabled,
      resumeGraceSeconds: this.allowResume ? this.config.resumeGraceSeconds : 0,
      ...trust,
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
      return send(client.ws, { type: 'resume-failed', message: 'Session expired. Please sign in again.' });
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

module.exports = { SignalingHub, clientIp, isLoopback, cleanName, MIN_PASSWORD };
