'use strict';
// Test helpers: a tiny SMTP server that records what it receives, an
// in-memory mailer, a self-signed certificate and a ready-made account.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const tls = require('tls');
const { execFileSync } = require('child_process');

const crypto = require('crypto');
const { AccountStore } = require('../server/account');
const { srp, makeRecord } = require('../server/srp');

const OWNER = { email: 'owner@gmail.com', password: 'letmein99', computerName: 'Test PC' };

const codeOf = (text) => (/\b(\d{6})\b/.exec(text || '') || [])[1];

function queue() {
  const items = [];
  const waiters = [];
  return {
    items,
    push(item) {
      items.push(item);
      const w = waiters.shift();
      if (w) w();
    },
    next(timeout = 5000) {
      if (this.taken < items.length) return Promise.resolve(items[this.taken++]);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout waiting for an email')), timeout);
        waiters.push(() => { clearTimeout(t); resolve(items[this.taken++]); });
      });
    },
    taken: 0,
  };
}

// Records emails instead of sending them. Set `.failWith` to an error to simulate failures.
function fakeMailer() {
  const q = queue();
  return {
    sent: q.items,
    failWith: null,
    async send(settings, msg) {
      if (this.failWith) throw this.failWith;
      q.push({ settings, ...msg, code: codeOf(msg.text) });
    },
    next: (timeout) => q.next(timeout),
  };
}

function decodePart(raw, type) {
  const m = new RegExp(`Content-Type: ${type}[^\\r\\n]*\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+)`).exec(raw);
  return m ? Buffer.from(m[1].replace(/\r\n/g, ''), 'base64').toString('utf8') : '';
}

// Minimal SMTP server. tlsMode: 'none' | 'starttls' | 'tls'. auth: { user, pass } to require login.
function startFakeSmtp({ tlsMode = 'none', cert, key, auth = null, mechanisms = ['PLAIN', 'LOGIN'] } = {}) {
  const q = queue();
  const sockets = new Set();
  const secureContext = cert ? tls.createSecureContext({ cert, key }) : null;

  function handle(socket, secure, greet = true) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buf = '';
    let mode = 'cmd';
    let mail = null;
    let user = null;
    let loginUser = '';
    const write = (l) => socket.write(`${l}\r\n`);
    const b64d = (s) => Buffer.from(String(s || ''), 'base64').toString('utf8');
    const login = (u, p) => {
      if (auth && (u !== auth.user || p !== auth.pass)) return write('535 5.7.8 Username and Password not accepted.');
      user = u;
      write('235 2.7.0 Accepted');
    };
    const pump = () => {
      for (;;) {
        if (mode === 'data') {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          const raw = buf.slice(0, end).replace(/^\.\./gm, '.');
          buf = buf.slice(end + 5);
          mode = 'cmd';
          q.push({
            ...mail, user, secure, raw,
            subject: (/^Subject: (.*)$/m.exec(raw) || [])[1],
            fromHeader: (/^From: (.*)$/m.exec(raw) || [])[1],
            text: decodePart(raw, 'text/plain'),
            html: decodePart(raw, 'text/html'),
            code: codeOf(decodePart(raw, 'text/plain')),
          });
          write('250 2.0.0 OK queued');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (mode === 'login-user') { loginUser = b64d(line); mode = 'login-pass'; write('334 UGFzc3dvcmQ6'); continue; }
        if (mode === 'login-pass') { mode = 'cmd'; login(loginUser, b64d(line)); continue; }
        const [verb, arg1, arg2] = line.split(' ');
        switch (verb.toUpperCase()) {
          case 'EHLO':
            write([
              '250-fake.smtp at your service',
              ...(tlsMode === 'starttls' && !secure ? ['250-STARTTLS'] : []),
              `250-AUTH ${mechanisms.join(' ')}`,
              '250 8BITMIME',
            ].join('\r\n'));
            break;
          case 'STARTTLS': {
            write('220 2.0.0 Ready to start TLS');
            socket.removeAllListeners('data');
            const secureSocket = new tls.TLSSocket(socket, { isServer: true, secureContext });
            handle(secureSocket, true, false);
            return;
          }
          case 'AUTH':
            if (arg1 === 'PLAIN') { const [, u, p] = b64d(arg2).split('\u0000'); login(u, p); }
            else if (arg1 === 'LOGIN') { mode = 'login-user'; write('334 VXNlcm5hbWU6'); }
            else write('504 5.5.4 Unrecognized authentication type');
            break;
          case 'MAIL':
            if (auth && !user) { write('530 5.7.0 Authentication Required'); break; }
            mail = { from: (/<(.*)>/.exec(line) || [])[1], to: [] };
            write('250 2.1.0 OK');
            break;
          case 'RCPT':
            mail.to.push((/<(.*)>/.exec(line) || [])[1]);
            write('250 2.1.5 OK');
            break;
          case 'DATA':
            mode = 'data';
            write('354 Go ahead');
            break;
          case 'QUIT':
            write('221 2.0.0 Bye');
            socket.end();
            return;
          default:
            write('502 5.5.2 Unknown command');
        }
      }
    };
    socket.on('data', (chunk) => { buf += chunk; pump(); });
    if (greet) write('220 fake.smtp ESMTP ready');
  }

  const server = tlsMode === 'tls'
    ? tls.createServer({ cert, key }, (s) => handle(s, true))
    : net.createServer((s) => handle(s, false));
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      messages: q.items,
      next: (timeout) => q.next(timeout),
      close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(r); }),
    }));
  });
}

function selfSignedCert(names = ['localhost']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', `subjectAltName=${names.map((n) => (/^[\d.]+$/.test(n) ? `IP:${n}` : `DNS:${n}`)).join(',')}`,
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  return { certFile: path.join(dir, 'cert.pem'), keyFile: path.join(dir, 'key.pem'),
    cert: fs.readFileSync(path.join(dir, 'cert.pem')), key: fs.readFileSync(path.join(dir, 'key.pem')) };
}

function tempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cr-data-'));
}

// An AccountStore in a fresh folder with the OWNER account already verified.
// Tests use the fewest PBKDF2 rounds the app accepts, to stay quick.
const TEST_ITERATIONS = 100_000;

async function accountStore(mail = { provider: 'smtp', host: '127.0.0.1', port: 25, security: 'none', user: '', pass: '', from: OWNER.email }) {
  const store = new AccountStore({ dir: tempDataDir(), iterations: TEST_ITERATIONS });
  store.create({ email: OWNER.email, computerName: OWNER.computerName, srp: await makeRecord(OWNER.password, { iterations: TEST_ITERATIONS }), mail });
  return store;
}

// The Chromebook side of the sign-in, as public/js/client.js does it. `send(msg)` sends a
// message; `receive(types)` resolves with the next message of one of those types.
async function srpLogin({ send, receive }, { code, email, password, name = 'Chromebook', host }) {
  const m = await srp();
  const start = m.clientStart();
  send({ type: 'join', code, email, name, host, A: m.toB64(start.Abytes) });
  const challenge = await receive(['auth-challenge', 'auth-failed']);
  if (challenge.type !== 'auth-challenge') return { failed: challenge };
  const salt = m.fromB64(challenge.salt);
  const x = await m.deriveX(password, salt, challenge.iterations);
  const proofs = await m.clientProofs({ a: start.a, A: start.A, x, B: m.fromB64(challenge.B, m.GROUP.len), salt, email, host });
  send({ type: 'auth-proof', M1: m.toB64(proofs.M1) });
  const ok = await receive(['auth-ok', 'auth-failed']);
  if (ok.type !== 'auth-ok') return { failed: ok, challenge };
  return { challenge, laptopOk: m.equalBytes(m.fromB64(ok.M2, m.PROOF_BYTES), proofs.M2), M2: proofs.M2, resumeKey: proofs.resumeKey };
}

// A remembered Chromebook's key pair (the browser makes the same kind with WebCrypto).
function newDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    sign: (bytes) => crypto.sign('sha256', Buffer.from(bytes), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64'),
  };
}

async function deviceSignature(device, M2) {
  const m = await srp();
  return device.sign(m.deviceMessage(M2));
}

// HMAC proof for resuming a session on the connection whose hello carried `nonce`.
async function resumeProof(resumeKey, nonce, sessionId, host, who = 'client') {
  const m = await srp();
  return m.toB64(await m.hmac(resumeKey, m.resumeMessage(who, m.fromB64(nonce, 32), sessionId, host)));
}

module.exports = {
  OWNER, TEST_ITERATIONS, codeOf, fakeMailer, startFakeSmtp, selfSignedCert, tempDataDir, accountStore,
  srpLogin, newDevice, deviceSignature, resumeProof,
};
