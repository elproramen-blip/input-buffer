'use strict';
// The laptop owner's Chicken Remote account: email, a password verifier (never the password
// itself), the email settings used to send codes, and the Chromebooks remembered to skip the
// email code (each one is a public key; its private key never leaves that Chromebook).
// Stored in DATA_DIR/account.json on the laptop only.
//
// Version 1 files (before the secure sign-in) kept a scrypt hash instead of the verifier. They
// still load, but remote sign-in stays off until the owner types the password once in the host
// panel (see `upgrade`): the verifier can only be made from the password.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyPasswordAsync, randomToken } = require('./auth');
const { checkRecord } = require('./srp');
const { describeMailSettings } = require('./mailer');

const MIN_PASSWORD = 8;
const MAX_DEVICES = 20;
const DEVICE_DAYS = 30;
const CODE_DIGITS = 6;
const CODE_TTL_MS = 10 * 60_000;
const CODE_ATTEMPTS = 5;
const CODE_RESEND_MS = 30_000;

const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => Buffer.from(String(s || ''), 'base64');
const normalizeEmail = (email) => (typeof email === 'string' ? email.trim().toLowerCase() : '');

function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!local || !domain) return '•••';
  const keep = local.length <= 3 ? 1 : 2;
  return `${local.slice(0, keep)}${'•'.repeat(Math.min(6, Math.max(3, local.length - keep)))}@${domain}`;
}

function loadSrp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rec = { salt: unb64(raw.salt), iterations: raw.iterations, verifier: unb64(raw.verifier) };
  const ok = rec.salt.length >= 8 && rec.verifier.length === 256 && Number.isInteger(rec.iterations) && rec.iterations > 0;
  return ok ? rec : null;
}

class AccountStore {
  constructor({ dir, now = () => Date.now(), log = () => {}, iterations } = {}) {
    this.dir = dir;
    this.file = path.join(dir, 'account.json');
    this.now = now;
    this.log = log;
    this.iterations = iterations; // PBKDF2 rounds for new verifiers (tests use fewer)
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
    if (!raw || typeof raw.email !== 'string') return null;
    const base = { email: raw.email, computerName: raw.computerName, mail: raw.mail, createdAt: raw.createdAt };
    if (raw.version === 2) {
      const srp = loadSrp(raw.srp);
      if (!srp) return null;
      const devices = (Array.isArray(raw.devices) ? raw.devices : [])
        .filter((d) => d && typeof d.id === 'string' && typeof d.publicKey === 'string')
        .map((d) => ({ ...d, publicKey: unb64(d.publicKey) }));
      return { ...base, srp, devices };
    }
    if (raw.version === 1 && raw.password) {
      // Old trusted-device tokens can't be used with the new sign-in, so they are dropped.
      return { ...base, srp: null, legacyPassword: { salt: unb64(raw.password.salt), hash: unb64(raw.password.hash) }, devices: [] };
    }
    return null;
  }

  _save() {
    if (!this.data) {
      try { fs.unlinkSync(this.file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      return;
    }
    const d = this.data;
    const base = { email: d.email, computerName: d.computerName, mail: d.mail, createdAt: d.createdAt };
    const out = d.srp
      ? {
        version: 2, ...base,
        srp: { salt: b64(d.srp.salt), iterations: d.srp.iterations, verifier: b64(d.srp.verifier) },
        devices: d.devices.map((dev) => ({ ...dev, publicKey: b64(dev.publicKey) })),
      }
      : { version: 1, ...base, password: { salt: b64(d.legacyPassword.salt), hash: b64(d.legacyPassword.hash) }, devices: [] };
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get exists() { return Boolean(this.data); }
  get email() { return this.data ? this.data.email : null; }
  get computerName() { return this.data ? this.data.computerName : null; }
  get mail() { return this.data ? this.data.mail : null; }
  // A version 1 account: remote sign-in waits until the owner enters the password in the host panel.
  get needsUpgrade() { return Boolean(this.data && !this.data.srp); }
  get srpRecord() { return this.data ? this.data.srp : null; }

  // `srp` is a { salt, iterations, verifier } record (see srp.makeRecord).
  create({ email, computerName, srp, mail }) {
    this.data = { email, computerName, srp, mail, createdAt: this.now(), devices: [] };
    this._save();
  }

  // Everything the host panel may show; never the verifier or the email password.
  publicInfo() {
    if (!this.data) return null;
    this._pruneDevices();
    return {
      email: this.data.email,
      emailHint: maskEmail(this.data.email),
      computerName: this.data.computerName,
      createdAt: this.data.createdAt,
      mail: describeMailSettings(this.data.mail),
      needsUpgrade: this.needsUpgrade,
      devices: this.data.devices.map(({ id, name, createdAt, lastUsedAt, expiresAt }) => ({ id, name, createdAt, lastUsedAt, expiresAt })),
    };
  }

  emailMatches(email) {
    return Boolean(this.data) && normalizeEmail(email) === this.data.email.toLowerCase();
  }

  // Salt shown for an email that isn't the account's, so a stranger can't tell which email is
  // right: always the same for the same email, and unrelated to the real one.
  fakeSalt(email) {
    const key = this.data?.srp ? this.data.srp.verifier : Buffer.alloc(32);
    const len = this.data?.srp ? this.data.srp.salt.length : 16;
    return crypto.createHmac('sha256', key).update(`chicken-remote fake salt\0${normalizeEmail(email)}`).digest().subarray(0, len);
  }

  // For the host panel (on the laptop itself).
  async checkPassword(password) {
    if (!this.data) return false;
    if (this.data.srp) return checkRecord(password, this.data.srp);
    return verifyPasswordAsync(password, this.data.legacyPassword);
  }

  // A new password signs every remembered device out.
  setPassword(srp) {
    this.data.srp = srp;
    delete this.data.legacyPassword;
    this.data.devices = [];
    this._save();
  }

  // Version 1 -> 2, once the owner has typed the password (checked with checkPassword).
  upgrade(srp) {
    this.setPassword(srp);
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

  // `publicKey`: the device's ECDSA P-256 public key (SPKI, see srp.parseDeviceKey).
  addDevice(name, publicKey) {
    this._pruneDevices();
    const now = this.now();
    const device = {
      id: randomToken(12), name, publicKey,
      createdAt: now, lastUsedAt: now, expiresAt: now + DEVICE_DAYS * 86_400_000,
    };
    this.data.devices.push(device);
    while (this.data.devices.length > MAX_DEVICES) this.data.devices.shift();
    this._save();
    return device;
  }

  findDevice(id) {
    if (!this.data || typeof id !== 'string' || id.length > 64) return null;
    this._pruneDevices();
    return this.data.devices.find((d) => d.id === id) || null;
  }

  touchDevice(device) {
    device.lastUsedAt = this.now();
    this._save();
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
  AccountStore, CodeChallenge, maskEmail, normalizeEmail,
  MIN_PASSWORD, DEVICE_DAYS, CODE_DIGITS, CODE_TTL_MS, CODE_ATTEMPTS, CODE_RESEND_MS,
};
