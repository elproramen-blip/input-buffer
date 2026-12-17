'use strict';
// The laptop owner's Chicken Remote account: email + password (scrypt hash),
// the email settings used to send codes, and the devices trusted to skip the
// email code. Stored in DATA_DIR/account.json on the laptop only; nothing is
// kept on the Chromebook except an optional trusted-device token.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { hashPassword, verifyPasswordAsync, randomToken } = require('./auth');
const { describeMailSettings } = require('./mailer');

const MIN_PASSWORD = 8;
const MAX_DEVICES = 20;
const DEVICE_DAYS = 30;
const CODE_DIGITS = 6;
const CODE_TTL_MS = 10 * 60_000;
const CODE_ATTEMPTS = 5;
const CODE_RESEND_MS = 30_000;

// Verified against when there is no account, so every failure takes as long as a real check.
const DUMMY_RECORD = hashPassword('timing-equaliser');

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();

function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '•••';
  const keep = local.length <= 3 ? 1 : 2;
  return `${local.slice(0, keep)}${'•'.repeat(Math.min(6, Math.max(3, local.length - keep)))}@${domain}`;
}

class AccountStore {
  constructor({ dir, now = () => Date.now(), log = () => {} }) {
    this.dir = dir;
    this.file = path.join(dir, 'account.json');
    this.now = now;
    this.log = log;
    this.data = this._load();
  }

  _load() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`[account] could not read ${this.file}: ${err.message}`);
      return null;
    }
    if (!raw || raw.version !== 1 || typeof raw.email !== 'string' || !raw.password) return null;
    return {
      ...raw,
      password: { salt: unb64(raw.password.salt), hash: unb64(raw.password.hash) },
      devices: Array.isArray(raw.devices) ? raw.devices.filter((d) => d && d.id && d.tokenHash) : [],
    };
  }

  _save() {
    if (!this.data) {
      try { fs.unlinkSync(this.file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      return;
    }
    fs.mkdirSync(this.dir, { recursive: true });
    const out = { ...this.data, password: { salt: b64(this.data.password.salt), hash: b64(this.data.password.hash) } };
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get exists() { return Boolean(this.data); }
  get email() { return this.data ? this.data.email : null; }
  get computerName() { return this.data ? this.data.computerName : null; }
  get mail() { return this.data ? this.data.mail : null; }

  // `password` is a { salt, hash } record (see auth.hashPasswordAsync).
  create({ email, computerName, password, mail }) {
    this.data = { version: 1, email, computerName, password, mail, createdAt: this.now(), devices: [] };
    this._save();
  }

  // Everything the host panel may show; never the password hash or the email password.
  publicInfo() {
    if (!this.data) return null;
    this._pruneDevices();
    return {
      email: this.data.email,
      emailHint: maskEmail(this.data.email),
      computerName: this.data.computerName,
      createdAt: this.data.createdAt,
      mail: describeMailSettings(this.data.mail),
      devices: this.data.devices.map(({ id, name, createdAt, lastUsedAt, expiresAt }) => ({ id, name, createdAt, lastUsedAt, expiresAt })),
    };
  }

  emailMatches(email) {
    return Boolean(this.data) && typeof email === 'string' && email.trim().toLowerCase() === this.data.email.toLowerCase();
  }

  async checkPassword(password) {
    const ok = await verifyPasswordAsync(password, this.data ? this.data.password : DUMMY_RECORD);
    return Boolean(this.data) && ok;
  }

  // A new password signs every trusted device out.
  setPassword(record) {
    this.data.password = record;
    this.data.devices = [];
    this._save();
  }

  setMail(mail) {
    this.data.mail = mail;
    this._save();
  }

  setComputerName(name) {
    this.data.computerName = name;
    this._save();
  }

  delete() {
    this.data = null;
    this._save();
  }

  addDevice(name) {
    this._pruneDevices();
    const token = randomToken(32);
    const now = this.now();
    const device = {
      id: randomToken(9), name, tokenHash: sha256(token).toString('hex'),
      createdAt: now, lastUsedAt: now, expiresAt: now + DEVICE_DAYS * 86_400_000,
    };
    this.data.devices.push(device);
    while (this.data.devices.length > MAX_DEVICES) this.data.devices.shift();
    this._save();
    return { token, device };
  }

  // Returns the trusted device for a token (and marks it used), or null.
  useDevice(token) {
    if (!this.data || typeof token !== 'string' || token.length < 20 || token.length > 128) return null;
    this._pruneDevices();
    const h = sha256(token);
    const device = this.data.devices.find((d) => crypto.timingSafeEqual(Buffer.from(d.tokenHash, 'hex'), h));
    if (!device) return null;
    device.lastUsedAt = this.now();
    this._save();
    return device;
  }

  removeDevice(id) {
    if (!this.data) return null;
    const device = this.data.devices.find((d) => d.id === id);
    if (!device) return null;
    this.data.devices = this.data.devices.filter((d) => d !== device);
    this._save();
    return device;
  }

  clearDevices() {
    if (!this.data) return 0;
    const n = this.data.devices.length;
    this.data.devices = [];
    this._save();
    return n;
  }

  _pruneDevices() {
    if (!this.data) return;
    const now = this.now();
    const kept = this.data.devices.filter((d) => d.expiresAt > now);
    if (kept.length !== this.data.devices.length) {
      this.data.devices = kept;
      this._save();
    }
  }
}

// One emailed code: 6 random digits, stored only as a salted hash, valid for
// 10 minutes and 5 tries, single use.
class CodeChallenge {
  constructor({ now = () => Date.now(), ttlMs = CODE_TTL_MS, maxAttempts = CODE_ATTEMPTS, resendMs = CODE_RESEND_MS } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxAttempts = maxAttempts;
    this.resendMs = resendMs;
    this.hash = null;
    this.issuedAt = 0;
    this.attempts = 0;
  }

  issue() {
    const code = String(crypto.randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, '0');
    this.salt = crypto.randomBytes(16);
    this.hash = this._hash(code);
    this.issuedAt = this.now();
    this.attempts = 0;
    return code;
  }

  _hash(code) {
    return crypto.createHash('sha256').update(this.salt).update(code).digest();
  }

  // 'ok' | 'wrong' | 'locked' (no tries left) | 'expired'
  check(input) {
    if (!this.hash || this.now() > this.issuedAt + this.ttlMs) return 'expired';
    if (this.attempts >= this.maxAttempts) return 'locked';
    this.attempts++;
    const code = String(input ?? '').replace(/[\s-]/g, '');
    if (code.length === CODE_DIGITS && /^\d+$/.test(code) && crypto.timingSafeEqual(this._hash(code), this.hash)) {
      this.hash = null; // single use
      return 'ok';
    }
    return this.attempts >= this.maxAttempts ? 'locked' : 'wrong';
  }

  get attemptsLeft() { return Math.max(0, this.maxAttempts - this.attempts); }
  resendWaitMs() { return Math.max(0, this.issuedAt + this.resendMs - this.now()); }
  expiresInMs() { return Math.max(0, this.issuedAt + this.ttlMs - this.now()); }
}

module.exports = {
  AccountStore, CodeChallenge, maskEmail,
  MIN_PASSWORD, DEVICE_DAYS, CODE_DIGITS, CODE_TTL_MS, CODE_ATTEMPTS, CODE_RESEND_MS,
};
