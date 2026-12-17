// Password sign-in without sending the password (SRP-6a, the formulas of RFC 5054).
//
// The laptop keeps only a "verifier" made from the password. When the Chromebook signs in,
// each side proves it knows its half without revealing it:
//  - the password never leaves the Chromebook, so nobody on the network (or behind a fake
//    computer address) can read it, and every guess needs a live try on the real laptop;
//  - the laptop proves it really knows your password before the app sends anything else,
//    so a fake laptop is caught right away;
//  - both proofs include the computer address the Chromebook connected to, so a fake laptop
//    that passes messages on to the real one is refused by the real one.
//
// Used by the Chromebook app (public/js/client.js) and by the server (server/srp.js).
// Needs WebCrypto and BigInt: Chrome, and Node 20 or newer.

const te = new TextEncoder();
const webcrypto = () => {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error('WebCrypto is not available (Node 20 or newer is needed)');
  return c;
};

// RFC 3526 2048-bit MODP group (OpenSSL "modp14"), generator 2.
const MODP14 =
  'FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74' +
  '020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437' +
  '4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED' +
  'EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05' +
  '98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB' +
  '9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B' +
  'E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718' +
  '3995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF';

export function makeGroup(primeHex, g, hash = 'SHA-256') {
  const N = BigInt(`0x${primeHex.replace(/\s+/g, '')}`);
  return { N, g: BigInt(g), len: Math.ceil(N.toString(16).length / 2), hash };
}
export const GROUP = makeGroup(MODP14, 2);

// PBKDF2-SHA256 rounds that turn the password into the secret exponent. Slow on purpose, so a
// stolen verifier is expensive to guess against. The laptop says which count it used.
export const ITERATIONS = 600000;
export const MIN_ITERATIONS = 100000;
export const MAX_ITERATIONS = 5000000;
export const SALT_BYTES = 16;
export const PROOF_BYTES = 32;

// ------------------------------------------------------------------ bytes

const asBytes = (p) => (typeof p === 'string' ? te.encode(p) : p instanceof Uint8Array ? p : new Uint8Array(p));

export function concat(...parts) {
  const bufs = parts.map(asBytes);
  const out = new Uint8Array(bufs.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of bufs) { out.set(b, o); o += b.length; }
  return out;
}

// Length-prefixed parts, so different inputs can never produce the same bytes.
export function encodeParts(...parts) {
  const bufs = parts.map(asBytes);
  const out = new Uint8Array(bufs.reduce((n, b) => n + 4 + b.length, 0));
  const view = new DataView(out.buffer);
  let o = 0;
  for (const b of bufs) {
    view.setUint32(o, b.length);
    out.set(b, o + 4);
    o += 4 + b.length;
  }
  return out;
}

export function toB64(bytes) {
  let s = '';
  for (const b of asBytes(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

// Throws on anything that is not base64 of exactly `length` bytes (when given).
export function fromB64(text, length) {
  if (typeof text !== 'string' || text.length > 4096) throw new Error('bad base64');
  const bin = atob(text);
  if (length !== undefined && bin.length !== length) throw new Error('wrong length');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toBigInt(bytes) {
  let hex = '';
  for (const b of asBytes(bytes)) hex += b.toString(16).padStart(2, '0');
  return hex ? BigInt(`0x${hex}`) : 0n;
}

export function toBytes(n, length) {
  let hex = n.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  if (hex.length / 2 > length) throw new Error('number too large');
  hex = hex.padStart(length * 2, '0');
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function randomBytes(n) {
  return webcrypto().getRandomValues(new Uint8Array(n));
}

// Constant-time comparison.
export function equalBytes(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function digest(alg, ...parts) {
  return new Uint8Array(await webcrypto().subtle.digest(alg, concat(...parts)));
}

export const sha256Parts = (...parts) => digest('SHA-256', encodeParts(...parts));

export async function hmac(key, ...parts) {
  const k = await webcrypto().subtle.importKey('raw', asBytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await webcrypto().subtle.sign('HMAC', k, encodeParts(...parts)));
}

export const normalizeEmail = (email) => String(email ?? '').trim().toLowerCase();
export const normalizeHost = (host) => String(host ?? '').trim().toLowerCase();

// --------------------------------------------------------- RFC 5054 math

export function modPow(base, exp, mod) {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

// k = H(N | PAD(g))
export async function computeK(grp) {
  return toBigInt(await digest(grp.hash, toBytes(grp.N, grp.len), toBytes(grp.g, grp.len)));
}

// u = H(PAD(A) | PAD(B))
export async function computeU(grp, A, B) {
  return toBigInt(await digest(grp.hash, toBytes(A, grp.len), toBytes(B, grp.len)));
}

// A and B must be in 1..N-1 (A % N == 0 would let a fake client skip the password).
export function checkPublic(grp, X) {
  if (typeof X !== 'bigint' || X <= 0n || X >= grp.N) throw new Error('invalid public value');
}

export const verifierOf = (grp, x) => modPow(grp.g, x, grp.N);

// B = k*v + g^b
export async function serverPublic(grp, v, b) {
  return ((await computeK(grp)) * v + modPow(grp.g, b, grp.N)) % grp.N;
}

// S = (B - k*g^x) ^ (a + u*x)
export async function clientSecret(grp, { a, A, B, x }) {
  checkPublic(grp, B);
  const u = await computeU(grp, A, B);
  if (u === 0n) throw new Error('invalid public value');
  const k = await computeK(grp);
  const base = (((B - k * modPow(grp.g, x, grp.N)) % grp.N) + grp.N) % grp.N;
  return modPow(base, a + u * x, grp.N);
}

// S = (A * v^u) ^ b
export async function serverSecret(grp, { A, B, b, v }) {
  checkPublic(grp, A);
  const u = await computeU(grp, A, B);
  if (u === 0n) throw new Error('invalid public value');
  return modPow((A * modPow(v, u, grp.N)) % grp.N, b, grp.N);
}

// 256 random bits, as RFC 5054 asks for a and b.
export const randomScalar = () => toBigInt(randomBytes(32));

// ----------------------------------------------------- Chicken Remote use

export async function deriveX(password, salt, iterations) {
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new Error('unexpected password settings');
  }
  const c = webcrypto();
  const key = await c.subtle.importKey('raw', te.encode(String(password).normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await c.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: asBytes(salt), iterations }, key, 256);
  return toBigInt(new Uint8Array(bits));
}

// What the laptop stores instead of the password.
export async function makeVerifier(password, { salt = randomBytes(SALT_BYTES), iterations = ITERATIONS } = {}) {
  const x = await deriveX(password, salt, iterations);
  return { salt, iterations, verifier: toBytes(verifierOf(GROUP, x), GROUP.len) };
}

// The session key and both proofs. Everything both sides agreed on is in M1 and M2, including
// the computer address (host) the Chromebook connected to.
export async function sessionProofs({ S, A, B, salt, email, host }) {
  const L = GROUP.len;
  const K = await sha256Parts('CR-SRP-K', toBytes(S, L));
  const h = normalizeHost(host);
  const M1 = await sha256Parts('CR-SRP-M1', normalizeEmail(email), salt, toBytes(A, L), toBytes(B, L), h, K);
  const M2 = await sha256Parts('CR-SRP-M2', toBytes(A, L), M1, h, K);
  const resumeKey = await hmac(K, 'CR-RESUME-KEY');
  return { M1, M2, resumeKey };
}

// Chromebook, step 1: a fresh secret a and the public A sent with "join".
export function clientStart() {
  const a = randomScalar();
  const A = modPow(GROUP.g, a, GROUP.N);
  return { a, A, Abytes: toBytes(A, GROUP.len) };
}

// Chromebook, step 2: answer the laptop's challenge (salt, iterations, B).
export async function clientProofs({ a, A, x, B: Bbytes, salt, email, host }) {
  const B = toBigInt(Bbytes);
  const S = await clientSecret(GROUP, { a, A, B, x });
  return sessionProofs({ S, A, B, salt, email, host });
}

// Laptop, step 1: the public B for this attempt.
export async function serverStart(verifierBytes) {
  const v = toBigInt(verifierBytes);
  const b = randomScalar();
  const B = await serverPublic(GROUP, v, b);
  return { v, b, B, Bbytes: toBytes(B, GROUP.len) };
}

// Laptop, step 2: the proofs to expect (M1) and to send back (M2).
export async function serverProofs({ A: Abytes, b, B, v, salt, email, host }) {
  const A = toBigInt(Abytes);
  const S = await serverSecret(GROUP, { A, B, b, v });
  return sessionProofs({ S, A, B, salt, email, host });
}

// Signed by a remembered Chromebook's key right after the laptop proved itself.
export const deviceMessage = (M2) => encodeParts('CR-DEVICE-V1', M2);

// A dropped connection comes back with an HMAC over the laptop's fresh nonce; the laptop
// answers with its own, so neither side can be impersonated on resume either.
export const resumeMessage = (who, nonce, sessionId, host) =>
  encodeParts(who === 'laptop' ? 'CR-RESUMED-V1' : 'CR-RESUME-V1', nonce, String(sessionId), normalizeHost(host));
