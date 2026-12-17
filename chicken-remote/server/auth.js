'use strict';
// Room codes, password hashing and brute-force protection.

const crypto = require('crypto');

// No 0/O, 1/I/L to avoid typos when reading the code off the laptop screen.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateRoomCode(groups = 2, groupLen = 4) {
  const parts = [];
  for (let g = 0; g < groups; g++) {
    let s = '';
    for (let i = 0; i < groupLen; i++) s += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    parts.push(s);
  }
  return parts.join('-');
}

function normalizeRoomCode(input) {
  if (typeof input !== 'string') return '';
  const clean = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (clean.length !== 8) return '';
  return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32, SCRYPT_PARAMS);
  return { salt, hash };
}

function hashPasswordAsync(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(String(password), salt, 32, SCRYPT_PARAMS, (err, hash) => (err ? reject(err) : resolve({ salt, hash })));
  });
}

function verifyPassword(password, record) {
  if (!record || typeof password !== 'string') return false;
  const hash = crypto.scryptSync(password, record.salt, 32, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(hash, record.hash);
}

function verifyPasswordAsync(password, record) {
  return new Promise((resolve) => {
    if (!record || typeof password !== 'string' || password.length > 256) return resolve(false);
    crypto.scrypt(password, record.salt, 32, SCRYPT_PARAMS, (err, hash) => {
      if (err) return resolve(false);
      resolve(crypto.timingSafeEqual(hash, record.hash));
    });
  });
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Sliding-window failure counter. Once a key reaches `max` failures inside
// `windowMs` it is locked until the oldest failure expires.
class FailureLimiter {
  constructor({ max, windowMs, now = () => Date.now() }) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
    this.failures = new Map();
  }
  _prune(key) {
    const list = this.failures.get(key);
    if (!list) return [];
    const cutoff = this.now() - this.windowMs;
    const kept = list.filter((t) => t > cutoff);
    if (kept.length) this.failures.set(key, kept);
    else this.failures.delete(key);
    return kept;
  }
  isLocked(key) {
    return this._prune(key).length >= this.max;
  }
  retryAfterMs(key) {
    const list = this._prune(key);
    if (list.length < this.max) return 0;
    return Math.max(0, list[0] + this.windowMs - this.now());
  }
  fail(key) {
    const list = this._prune(key);
    list.push(this.now());
    this.failures.set(key, list);
    return list.length;
  }
  reset(key) {
    this.failures.delete(key);
  }
}

// TURN REST API credentials (coturn `use-auth-secret`): time-limited, so
// a leaked credential stops working after `ttlSeconds`.
function turnRestCredentials(secret, label, ttlSeconds = 6 * 3600) {
  const username = `${Math.floor(Date.now() / 1000) + ttlSeconds}:${label}`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

module.exports = {
  CODE_ALPHABET,
  generateRoomCode,
  normalizeRoomCode,
  randomToken,
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
  tokensEqual,
  FailureLimiter,
  turnRestCredentials,
};
