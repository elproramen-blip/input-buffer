// "Remember this Chromebook": a key pair made by the browser, one per account email.
//
// The private key is created non-extractable and kept in IndexedDB: no script, not even this
// app, can read it or copy it to another computer. The laptop keeps only the public key. A
// remembered Chromebook signs each sign-in only after the laptop has proved it knows your
// password, and the signature covers that one sign-in, so a fake laptop never gets anything
// it could use.

import { toB64 } from './srp.js';

const DB_NAME = 'chicken-remote';
const STORE = 'devices';
const keyFor = (email) => String(email || '').trim().toLowerCase();

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB is blocked'));
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('aborted'));
    });
  } finally {
    db.close();
  }
}

// A new key pair; `publicKey` (SPKI, base64) is what the laptop stores.
export async function createKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return { pair, publicKey: toB64(spki) };
}

export function save(email, { id, pair, days }) {
  return withStore('readwrite', (store) => store.put({ id, privateKey: pair.privateKey, expiresAt: Date.now() + days * 86_400_000 }, keyFor(email)));
}

export async function load(email) {
  const rec = await withStore('readonly', (store) => store.get(keyFor(email)));
  if (!rec || typeof rec.id !== 'string' || !(rec.privateKey instanceof CryptoKey)) return null;
  if (!(rec.expiresAt > Date.now())) {
    await forget(email);
    return null;
  }
  return rec;
}

export function forget(email) {
  return withStore('readwrite', (store) => store.delete(keyFor(email)));
}

export async function sign(rec, bytes) {
  return toB64(new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, rec.privateKey, bytes)));
}
