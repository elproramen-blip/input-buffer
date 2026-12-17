'use strict';
// The laptop side of the password sign-in. The math lives in public/js/srp.js, an ES module
// shared with the Chromebook app, so both sides always compute exactly the same thing.

const crypto = require('crypto');
const path = require('path');
const { pathToFileURL } = require('url');

let loading = null;
function srp() {
  loading ||= import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'srp.js')).href);
  return loading;
}

const MAX_PASSWORD = 128;

// What the laptop stores instead of the password: { salt, iterations, verifier } as Buffers.
async function makeRecord(password, { iterations } = {}) {
  const m = await srp();
  const r = await m.makeVerifier(password, { iterations });
  return { salt: Buffer.from(r.salt), iterations: r.iterations, verifier: Buffer.from(r.verifier) };
}

// Checks a password typed in the host panel against the stored verifier.
async function checkRecord(password, record) {
  if (typeof password !== 'string' || !password || password.length > MAX_PASSWORD || !record) return false;
  const m = await srp();
  const x = await m.deriveX(password, record.salt, record.iterations);
  const v = Buffer.from(m.toBytes(m.verifierOf(m.GROUP, x), m.GROUP.len));
  return v.length === record.verifier.length && crypto.timingSafeEqual(v, record.verifier);
}

// A remembered Chromebook's public key: ECDSA P-256 in SPKI form, as WebCrypto exports it.
function parseDeviceKey(b64) {
  if (typeof b64 !== 'string' || b64.length > 400) return null;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return key.export({ format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

// WebCrypto ECDSA signatures are r||s (64 bytes), not DER.
function verifyDeviceSignature(publicKeyDer, message, signature) {
  try {
    const key = crypto.createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
    return crypto.verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}

module.exports = { srp, makeRecord, checkRecord, parseDeviceKey, verifyDeviceSignature, MAX_PASSWORD };
