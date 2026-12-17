'use strict';
// Integration tests: start the real server and talk to it over WebSockets.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const http = require('http');

const { start } = require('../server/index');
const { DryRunBackend } = require('../server/backends/dryrun');
const { AccountStore } = require('../server/account');
const { SmtpError } = require('../server/mailer');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { hashPasswordAsync } = require('../server/auth');
const {
  OWNER, TEST_ITERATIONS, fakeMailer, accountStore, tempDataDir, srpLogin, newDevice, deviceSignature, resumeProof,
} = require('./helpers');

function connect(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.inbox = [];
    ws.waiters = [];
    ws.on('message', (d) => {
      const msg = JSON.parse(d);
      const i = ws.waiters.findIndex((w) => w.types.includes(msg.type));
      if (i >= 0) ws.waiters.splice(i, 1)[0].resolve(msg);
      else ws.inbox.push(msg);
    });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

// The next message of `type` (or of any type in an array of types).
function next(ws, type, timeout = 3000) {
  const types = [].concat(type);
  const i = ws.inbox.findIndex((m) => types.includes(m.type));
  if (i >= 0) return Promise.resolve(ws.inbox.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${types}`)), timeout);
    ws.waiters.push({ types, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
}

const sendJson = (ws, msg) => ws.send(JSON.stringify(msg));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(extra = {}, { withAccount = true } = {}) {
  const backend = new DryRunBackend();
  const mailer = fakeMailer();
  const accounts = withAccount ? await accountStore() : new AccountStore({ dir: tempDataDir(), iterations: TEST_ITERATIONS });
  const app = start({
    publicPort: 0, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    backend, accounts, mailer, log: () => {}, resumeGraceSeconds: 2, approvalTimeoutSeconds: 2,
    maxFailsPerIp: 3, maxFailsPerRoom: 100, codeResendSeconds: 0.2, ...extra,
  });
  const { publicPort, hostPort } = await app.ready;
  const pub = `ws://127.0.0.1:${publicPort}/ws`;
  const hostUrl = `ws://127.0.0.1:${hostPort}/host-ws`;
  const host = await connect(hostUrl, { Origin: `http://localhost:${hostPort}` });
  let code = null;
  if (withAccount) {
    sendJson(host, { type: 'create-room' });
    code = (await next(host, 'host-state')).room.code;
  }
  // The address the test "Chromebook" connects to; it goes into the sign-in proofs.
  const addr = `127.0.0.1:${publicPort}`;
  return { app, backend, mailer, accounts, host, pub, hostUrl, hostPort, publicPort, code, addr };
}

const io = (c) => ({ send: (m) => sendJson(c, m), receive: (types) => next(c, types) });

// The Chromebook's password sign-in (join, then the proofs). Anything can be overridden.
const login = (c, ctx, extra = {}) => srpLogin(io(c), {
  code: ctx.code.toLowerCase(), email: ` ${OWNER.email.toUpperCase()} `, password: OWNER.password, name: 'Chromebook', host: ctx.addr, ...extra,
});

// Password sign-in, then the email code (or a remembered device's signature), then approval.
async function signIn(ctx, { name = 'Chromebook', headers = {}, remember = false, device = null } = {}) {
  const c = await connect(ctx.pub, headers);
  const hello = await next(c, 'hello');
  const auth = await login(c, ctx, { name });
  assert.equal(auth.failed, undefined, auth.failed?.message);
  assert.equal(auth.laptopOk, true, 'the laptop proves it knows the password');
  sendJson(c, { type: 'continue', device: device ? { id: device.id, signature: await deviceSignature(device.key, auth.M2) } : null });
  let key = null;
  if (!device) {
    const required = await next(c, 'code-required');
    assert.equal(required.emailHint, 'ow•••@gmail.com');
    const mail = await ctx.mailer.next();
    assert.equal(mail.to, OWNER.email);
    key = remember ? newDevice() : null;
    sendJson(c, { type: 'verify-code', code: mail.code, remember, devicePublicKey: key?.publicKey });
  }
  const waiting = await next(c, 'waiting-approval');
  const req = await next(ctx.host, 'join-request');
  assert.equal(req.verifiedBy, device ? 'trusted-device' : 'email');
  sendJson(ctx.host, { type: 'approve', requestId: req.requestId });
  const approved = await next(c, 'approved');
  const start = await next(ctx.host, 'session-start');
  return { c, hello, auth, approved, start, req, waiting, device: approved.device ? { id: approved.device.id, key } : null };
}

// Up to the email code: password sign-in, then "continue" without a device.
async function untilCode(c, ctx, extra = {}) {
  const auth = await login(c, ctx, extra);
  assert.equal(auth.failed, undefined, auth.failed?.message);
  sendJson(c, { type: 'continue', device: null });
  return auth;
}

const get = (port, p, headers = {}) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, headers }, (r) => { r.resume(); resolve(r.statusCode); });
  req.on('error', reject);
});
const alive = async (ctx) => (await get(ctx.publicPort, '/healthz')) === 200;

test('host panel rejects foreign origins and non-loopback paths', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(connect(ctx.hostUrl, { Origin: 'https://evil.example' }));
    await assert.rejects(connect(ctx.hostUrl));
    // The host page is not served on the public port, and nothing outside the app's own files is.
    for (const p of ['/host/host.html', '/js%2F..%2Fhost/host.js', '/js/%2e%2e/host/host.js', '/%2e%2e/server/auth.js', '/..%2Fpackage.json',
      '/%2e%2e/data/account.json', '/HOST/host.html', '/host./host.html', '/host%20/host.html', '/host::$INDEX_ALLOCATION/host.html',
      '/js/package.json', '/%00', '/js/client.js%00.png', '/js/client.js/', '//js/client.js']) {
      assert.ok([400, 403, 404].includes(await get(ctx.publicPort, p)), p);
    }
    assert.equal(await get(ctx.publicPort, '/js/client.js'), 200);
    assert.equal(await get(ctx.publicPort, '/'), 200);
    // The host panel answers only to this computer's own names (no DNS rebinding).
    assert.equal(await get(ctx.hostPort, '/', { Host: `localhost:${ctx.hostPort}` }), 200);
    assert.equal(await get(ctx.hostPort, '/', { Host: `evil.example:${ctx.hostPort}` }), 421);
    await assert.rejects(connect(ctx.hostUrl, { Origin: `http://localhost:${ctx.hostPort}`, Host: `evil.example:${ctx.hostPort}` }));
  } finally { await ctx.app.stop(); }
});

test('full flow: password, email code, host approval, signal relay, input gating', async () => {
  const ctx = await setup();
  try {
    // Input before any session is refused by the server.
    sendJson(ctx.host, { type: 'input', sessionId: 'x', events: [{ t: 'k', c: 'KeyW', d: 1 }] });
    await sleep(50);
    assert.equal(ctx.backend.history.filter((l) => l.startsWith('K')).length, 0);

    const { c, approved, start, hello } = await signIn(ctx);
    assert.equal(hello.proto, 2);
    assert.equal(approved.hostName, 'Test PC');
    assert.equal(approved.device, null, 'not remembered unless asked');
    assert.equal(approved.resumeToken, undefined, 'no bearer tokens: resuming needs the key from the sign-in');
    assert.ok(Array.isArray(approved.iceServers));
    assert.equal(start.name, 'Chromebook');
    assert.ok(ctx.backend.history.includes('O 1'), 'overlay shown when control starts');
    const mail = ctx.mailer.sent[0];
    assert.match(mail.subject, /^\d{6} is your Chicken Remote sign-in code$/);
    assert.match(mail.text, /"Chromebook" \(127\.0\.0\.1\) is signing in to "Test PC"/);

    // Signal relay both ways
    sendJson(ctx.host, { type: 'signal', sessionId: start.sessionId, data: { sdp: 'offer' } });
    assert.deepEqual((await next(c, 'signal')).data, { sdp: 'offer' });
    sendJson(c, { type: 'signal', data: { sdp: 'answer' } });
    assert.deepEqual((await next(ctx.host, 'signal')).data, { sdp: 'answer' });

    // Input with the right session id is forwarded
    sendJson(ctx.host, { type: 'input', sessionId: start.sessionId, events: [{ t: 'k', c: 'KeyW', d: 1 }] });
    await sleep(50);
    assert.ok(ctx.backend.history.includes('K 17 0 1'));

    // Host disables input -> held keys released, further input dropped
    sendJson(ctx.host, { type: 'set-input-enabled', enabled: false });
    await next(c, 'input-enabled');
    assert.ok(ctx.backend.history.includes('K 17 0 0'));
    const before = ctx.backend.history.length;
    sendJson(ctx.host, { type: 'input', sessionId: start.sessionId, events: [{ t: 'k', c: 'KeyA', d: 1 }] });
    await sleep(50);
    assert.equal(ctx.backend.history.slice(before).filter((l) => l.startsWith('K')).length, 0);
    sendJson(ctx.host, { type: 'set-input-enabled', enabled: true });

    // Host ends session
    sendJson(ctx.host, { type: 'end-session' });
    assert.equal((await next(c, 'session-ended')).reason, 'ended-by-host');
    assert.ok(ctx.backend.history.includes('O 0'));
    c.close();
  } finally { await ctx.app.stop(); }
});

test('wrong password, email or room code fail identically, send no email, then the IP is locked', async () => {
  const ctx = await setup({ maxFailsPerIp: 4 });
  try {
    const c = await connect(ctx.pub);
    const a = await login(c, ctx, { password: 'wrong-pass' });
    const b = await login(c, ctx, { code: 'ZZZZ-ZZZZ' });
    const d = await login(c, ctx, { email: 'someone@else.com' });
    assert.equal(a.failed.message, b.failed.message);
    assert.equal(a.failed.message, d.failed.message);
    assert.match(a.failed.message, /Room code, email or password is incorrect/);
    // A wrong email gets a challenge that looks like the real one (and is the same every time).
    assert.equal(d.challenge.iterations, a.challenge.iterations);
    assert.equal(Buffer.from(d.challenge.salt, 'base64').length, Buffer.from(a.challenge.salt, 'base64').length);
    assert.notEqual(d.challenge.salt, a.challenge.salt);
    await login(c, ctx, { password: 'wrong-again' });
    // Now locked, even with everything right
    const locked = (await login(c, ctx)).failed;
    assert.equal(locked.reason, 'locked');
    assert.equal(ctx.mailer.sent.length, 0, 'no code email without the right password');
    assert.equal(ctx.host.inbox.some((m) => m.type === 'join-request'), false, 'host never bothered');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('wrong email codes: tries left, then a new sign-in is needed; resend waits and replaces the code', async () => {
  const ctx = await setup({ maxFailsPerIp: 50 });
  try {
    const c = await connect(ctx.pub);
    await untilCode(c, ctx);
    await next(c, 'code-sending');
    await next(c, 'code-required');
    const first = await ctx.mailer.next();

    // Resend right away is refused, after the wait it sends a new code and the old one stops working.
    sendJson(c, { type: 'resend-code' });
    assert.ok((await next(c, 'code-wait')).resendIn > 0);
    await sleep(250);
    sendJson(c, { type: 'resend-code' });
    await next(c, 'code-required');
    const second = await ctx.mailer.next();
    if (first.code !== second.code) {
      sendJson(c, { type: 'verify-code', code: first.code });
      assert.equal((await next(c, 'code-invalid')).attemptsLeft, 4);
    } else {
      sendJson(c, { type: 'verify-code', code: '000000' === first.code ? '111111' : '000000' });
      await next(c, 'code-invalid');
    }
    const wrong = second.code === '123456' ? '654321' : '123456';
    for (let left = 3; left >= 1; left--) {
      sendJson(c, { type: 'verify-code', code: wrong });
      const inv = await next(c, 'code-invalid');
      assert.equal(inv.attemptsLeft, left);
      assert.match(inv.message, /isn't right/);
    }
    sendJson(c, { type: 'verify-code', code: wrong });
    assert.equal((await next(c, 'auth-failed')).reason, 'code-locked');
    // The right code no longer helps: the attempt is over.
    sendJson(c, { type: 'verify-code', code: second.code });
    await sleep(100);
    assert.equal(c.inbox.some((m) => m.type === 'waiting-approval'), false);
    const st = ctx.app.hub.activity.map((a) => a.text).join('\n');
    assert.match(st, /Wrong sign-in code/);
    c.close();
  } finally { await ctx.app.stop(); }
});

test('remember this device: a device key skips the email code until removed', async () => {
  const ctx = await setup({ maxFailsPerIp: 50 });
  try {
    const first = await signIn(ctx, { remember: true });
    assert.equal(first.approved.device.days, 30);
    assert.ok(first.device.id);
    first.c.close();
    await next(ctx.host, 'peer-disconnected');

    const mails = ctx.mailer.sent.length;
    const second = await signIn(ctx, { device: first.device });
    assert.equal(ctx.mailer.sent.length, mails, 'no email for a remembered device');
    assert.equal(second.waiting.verifiedBy, 'trusted-device');
    second.c.close();

    // The password is still required with a remembered device.
    const c = await connect(ctx.pub);
    assert.equal((await login(c, ctx, { password: 'nope-nope' })).failed.reason, 'invalid');

    // A signature from an earlier sign-in (or by another key) is worth nothing.
    const third = await login(c, ctx);
    sendJson(c, { type: 'continue', device: { id: first.device.id, signature: await deviceSignature(first.device.key, second.auth.M2) } });
    await next(c, 'code-required');
    sendJson(c, { type: 'cancel' });
    const fourth = await login(c, ctx);
    sendJson(c, { type: 'continue', device: { id: first.device.id, signature: await deviceSignature(newDevice(), fourth.M2) } });
    await next(c, 'code-required');
    sendJson(c, { type: 'cancel' });
    assert.ok(third.laptopOk);

    // Removing the device on the laptop makes the key worthless.
    sendJson(ctx.host, { type: 'host-hello' });
    let st;
    do { st = await next(ctx.host, 'host-state'); } while (!st.account.devices.length);
    assert.equal(st.account.devices[0].name, 'Chromebook');
    assert.equal(JSON.stringify(st).includes('publicKey'), false);
    sendJson(ctx.host, { type: 'device-remove', id: st.account.devices[0].id });
    do { st = await next(ctx.host, 'host-state'); } while (st.account.devices.length);
    const fifth = await login(c, ctx);
    sendJson(c, { type: 'continue', device: { id: first.device.id, signature: await deviceSignature(first.device.key, fifth.M2) } });
    await next(c, 'code-required');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('a failing email server is reported to both sides', async () => {
  const ctx = await setup();
  try {
    ctx.mailer.failWith = new SmtpError('535 bad', { kind: 'auth' });
    const c = await connect(ctx.pub);
    await untilCode(c, ctx);
    const failed = await next(c, 'auth-failed');
    assert.equal(failed.reason, 'mail-failed');
    const alert = await next(ctx.host, 'security-alert');
    assert.match(alert.message, /rejected the username or password/);
    assert.ok(ctx.app.hub.activity.some((a) => a.level === 'bad' && /Couldn't email a sign-in code/.test(a.text)));
    c.close();
  } finally { await ctx.app.stop(); }
});

test('rate limit is per real client IP behind a tunnel', async () => {
  const ctx = await setup();
  try {
    const attacker = await connect(ctx.pub, { 'CF-Connecting-IP': '6.6.6.6' });
    for (let i = 0; i < 3; i++) assert.equal((await login(attacker, ctx, { password: 'bad-guess' })).failed.reason, 'invalid');
    assert.equal((await login(attacker, ctx)).failed.reason, 'locked');
    // Changing the address inside one IPv6 /64 doesn't help.
    for (let i = 1; i <= 3; i++) {
      const v6 = await connect(ctx.pub, { 'CF-Connecting-IP': `2001:db8:1:2::${i}` });
      assert.equal((await login(v6, ctx, { password: 'bad-guess' })).failed.reason, 'invalid');
      v6.close();
    }
    const v6 = await connect(ctx.pub, { 'CF-Connecting-IP': '2001:db8:1:2:ffff::9' });
    assert.equal((await login(v6, ctx)).failed.reason, 'locked');
    // Made-up X-Forwarded-For entries don't help either: only the proxy's own (last) entry counts.
    const xff = await connect(ctx.pub, { 'X-Forwarded-For': '1.1.1.1, 6.6.6.6' });
    assert.equal((await login(xff, ctx)).failed.reason, 'locked');
    // A different real IP still gets through to host approval.
    const { c } = await signIn(ctx, { headers: { 'CF-Connecting-IP': '1.1.1.1' } });
    attacker.close(); v6.close(); xff.close(); c.close();
  } finally { await ctx.app.stop(); }
});

test('too many wrong passwords rotates the room code and alerts the host', async () => {
  const ctx = await setup({ maxFailsPerIp: 100, maxFailsPerRoom: 3 });
  try {
    const c = await connect(ctx.pub);
    for (let i = 0; i < 3; i++) assert.ok((await login(c, ctx, { password: `bad-${i}xxx` })).failed);
    const alert = await next(ctx.host, 'security-alert');
    assert.match(alert.message, /room code was changed/);
    let st;
    do { st = await next(ctx.host, 'host-state'); } while (st.room.code === ctx.code);
    assert.notEqual(st.room.code, ctx.code);
    assert.ok(st.activity.some((a) => /room code was changed/.test(a.text)));
    c.close();
  } finally { await ctx.app.stop(); }
});

test('host denial and approval timeout', async () => {
  const ctx = await setup();
  try {
    const c = await connect(ctx.pub);
    await untilCode(c, ctx, { name: 'Phone' });
    sendJson(c, { type: 'verify-code', code: (await ctx.mailer.next()).code });
    const req = await next(ctx.host, 'join-request');
    sendJson(ctx.host, { type: 'deny', requestId: req.requestId });
    assert.equal((await next(c, 'denied')).reason, 'denied');

    await untilCode(c, ctx, { name: 'Phone' });
    sendJson(c, { type: 'verify-code', code: (await ctx.mailer.next()).code });
    await next(ctx.host, 'join-request');
    assert.equal((await next(c, 'denied', 4000)).reason, 'timeout');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('client signaling drop -> resume with a proof of the session key; proofs work once', async () => {
  const ctx = await setup({ maxFailsPerIp: 50 });
  try {
    const { c, approved, auth } = await signIn(ctx);
    const sid = approved.sessionId;
    c.terminate();
    const disc = await next(ctx.host, 'peer-disconnected');
    assert.equal(disc.sessionId, sid);

    // Without the key from the sign-in, knowing the room code and session id isn't enough.
    const x = await connect(ctx.pub);
    const xh = await next(x, 'hello');
    sendJson(x, { type: 'resume', code: ctx.code, sessionId: sid, host: ctx.addr, proof: await resumeProof(new Uint8Array(32), xh.nonce, sid, ctx.addr) });
    await next(x, 'resume-failed');

    const c2 = await connect(ctx.pub);
    const h2 = await next(c2, 'hello');
    const proof = await resumeProof(auth.resumeKey, h2.nonce, sid, ctx.addr);
    sendJson(c2, { type: 'resume', code: ctx.code, sessionId: sid, host: ctx.addr, proof });
    const resumed = await next(c2, 'resumed');
    // The laptop proves it holds the key too.
    assert.equal(resumed.proof, await resumeProof(auth.resumeKey, h2.nonce, sid, ctx.addr, 'laptop'));
    await next(ctx.host, 'peer-resumed');

    // The same proof is useless on another connection (each has its own nonce)...
    const c3 = await connect(ctx.pub);
    await next(c3, 'hello');
    sendJson(c3, { type: 'resume', code: ctx.code, sessionId: sid, host: ctx.addr, proof });
    await next(c3, 'resume-failed');
    // ...and so is a proof made for another address.
    const c4 = await connect(ctx.pub);
    const h4 = await next(c4, 'hello');
    sendJson(c4, { type: 'resume', code: ctx.code, sessionId: sid, host: 'evil.example', proof: await resumeProof(auth.resumeKey, h4.nonce, sid, 'evil.example') });
    await next(c4, 'resume-failed');
    assert.equal(ctx.app.hub.session.ws, ctx.app.hub.session.client.ws);
    c2.close(); c3.close(); c4.close(); x.close();
  } finally { await ctx.app.stop(); }
});

test('session ends when the client does not come back within the grace period', async () => {
  const ctx = await setup();
  try {
    const { c } = await signIn(ctx);
    sendJson(ctx.host, { type: 'input', sessionId: ctx.app.hub.session.id, events: [{ t: 'k', c: 'ShiftLeft', d: 1 }] });
    await sleep(50);
    c.terminate();
    const ended = await next(ctx.host, 'session-ended', 4000);
    assert.equal(ended.reason, 'reconnect-timeout');
    assert.ok(ctx.backend.history.includes('K 42 0 0'), 'held Shift released');
  } finally { await ctx.app.stop(); }
});

test('host going offline ends the session and keeps the room for when it returns', async () => {
  const ctx = await setup();
  try {
    const { c } = await signIn(ctx);
    ctx.host.close();
    assert.equal((await next(c, 'session-ended')).reason, 'host-offline');
    const host2 = await connect(ctx.hostUrl, { Origin: `http://127.0.0.1:${ctx.hostPort}` });
    sendJson(host2, { type: 'host-hello' });
    const st = await next(host2, 'host-state');
    assert.equal(st.room.code, ctx.code);
    c.close(); host2.close();
  } finally { await ctx.app.stop(); }
});

test('panic hotkey ends the session', async () => {
  const ctx = await setup();
  try {
    const { c } = await signIn(ctx);
    ctx.backend.emit('panic');
    assert.equal((await next(c, 'session-ended')).reason, 'host-panic-hotkey');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('a second approved device replaces the first', async () => {
  const ctx = await setup();
  try {
    const first = await signIn(ctx, { name: 'A' });
    const second = await signIn(ctx, { name: 'B' });
    assert.equal((await next(first.c, 'session-ended')).reason, 'replaced');
    assert.equal(ctx.app.hub.session.name, 'B');
    first.c.close(); second.c.close();
  } finally { await ctx.app.stop(); }
});

test('account: create with an emailed code, saved on disk, password change and reset', async () => {
  const ctx = await setup({}, { withAccount: false });
  const result = async (op) => {
    for (;;) { const m = await next(ctx.host, 'account-result'); if (!op || m.op === op) return m; }
  };
  try {
    sendJson(ctx.host, { type: 'host-hello' });
    assert.equal((await next(ctx.host, 'host-state')).account, null);

    // Nobody can sign in before the account exists.
    const c = await connect(ctx.pub);
    assert.equal((await next(c, 'hello')).accountReady, false);
    assert.equal((await login(c, { code: 'AAAA-AAAA', addr: ctx.addr })).failed.reason, 'no-account');
    sendJson(ctx.host, { type: 'create-room' });
    assert.match((await next(ctx.host, 'error')).message, /account first/);

    // Validation
    const gmail = { provider: 'gmail', pass: 'abcd efgh ijkl mnop' };
    sendJson(ctx.host, { type: 'account-create', email: 'not-an-email', password: OWNER.password, mail: gmail });
    assert.equal((await result('create')).field, 'email');
    sendJson(ctx.host, { type: 'account-create', email: OWNER.email, password: 'short', mail: gmail });
    assert.equal((await result('create')).field, 'password');
    sendJson(ctx.host, { type: 'account-create', email: OWNER.email, password: OWNER.password, mail: { provider: 'gmail', pass: '' } });
    assert.equal((await result('create')).field, 'mail-pass');

    // Create: a code is emailed with the Gmail settings
    sendJson(ctx.host, { type: 'account-create', email: ` ${OWNER.email} `, password: OWNER.password, computerName: 'Nitro', mail: gmail });
    const created = await result('create');
    assert.equal(created.ok, true, created.message);
    const mail = await ctx.mailer.next();
    assert.deepEqual(
      { host: mail.settings.host, port: mail.settings.port, security: mail.settings.security, user: mail.settings.user, pass: mail.settings.pass },
      { host: 'smtp.gmail.com', port: 465, security: 'tls', user: OWNER.email, pass: 'abcdefghijklmnop' },
    );
    assert.match(mail.subject, /verification code/);
    let st;
    do { st = await next(ctx.host, 'host-state'); } while (!st.accountChallenge);
    assert.equal(st.accountChallenge.purpose, 'verify');
    assert.equal(st.account, null, 'not saved before the email is verified');

    sendJson(ctx.host, { type: 'account-code', code: mail.code === '000000' ? '000001' : '000000' });
    const wrong = await result('verify');
    assert.equal(wrong.ok, false);
    assert.equal(wrong.field, 'code');
    sendJson(ctx.host, { type: 'account-code', code: mail.code });
    assert.equal((await result('verify')).ok, true);
    do { st = await next(ctx.host, 'host-state'); } while (!st.account);
    assert.equal(st.account.email, OWNER.email);
    assert.equal(st.account.computerName, 'Nitro');
    assert.equal(st.account.mail.user, OWNER.email);
    const json = JSON.stringify(st);
    assert.ok(!json.includes('abcdefghijklmnop'), 'host state never includes the email password');
    assert.ok(!/"hash"|"salt"|"verifier"/.test(json), 'or the password verifier');

    // Saved on disk, survives a restart
    const reloaded = new AccountStore({ dir: ctx.accounts.dir });
    assert.equal(reloaded.email, OWNER.email);
    assert.equal(await reloaded.checkPassword(OWNER.password), true);

    // Change password needs the current one
    sendJson(ctx.host, { type: 'account-password', password: 'wrong-current', newPassword: 'brand-new-pass' });
    assert.equal((await result('password')).field, 'password');
    sendJson(ctx.host, { type: 'account-password', password: OWNER.password, newPassword: 'brand-new-pass' });
    assert.equal((await result('password')).ok, true);
    assert.equal(await ctx.accounts.checkPassword('brand-new-pass'), true);

    // Forgot password: reset with an emailed code
    sendJson(ctx.host, { type: 'account-forgot' });
    assert.equal((await result('forgot')).ok, true);
    const reset = await ctx.mailer.next();
    assert.match(reset.subject, /password reset code/);
    sendJson(ctx.host, { type: 'account-code', code: reset.code, newPassword: 'short' });
    assert.equal((await result('reset')).field, 'newPassword');
    sendJson(ctx.host, { type: 'account-code', code: reset.code, newPassword: 'after-reset-1' });
    assert.equal((await result('reset')).ok, true);
    assert.equal(await ctx.accounts.checkPassword('after-reset-1'), true);

    // Email settings: a test email is sent before saving
    sendJson(ctx.host, { type: 'account-mail', password: 'after-reset-1', mail: { provider: 'smtp', host: 'mail.example.com', port: 587, security: 'starttls', user: 'me@example.com', pass: 'pw' } });
    assert.equal((await result('mail')).ok, true);
    assert.match((await ctx.mailer.next()).subject, /can send you codes/);
    assert.equal(ctx.accounts.mail.host, 'mail.example.com');

    // Delete needs the password
    sendJson(ctx.host, { type: 'account-delete', password: 'nope-nope-nope' });
    assert.equal((await result('delete')).ok, false);
    sendJson(ctx.host, { type: 'account-delete', password: 'after-reset-1' });
    assert.equal((await result('delete')).ok, true);
    assert.equal(new AccountStore({ dir: ctx.accounts.dir }).exists, false);
    c.close();
  } finally { await ctx.app.stop(); }
});

// ------------------------------------------------------------ attacks found in testing

test('pages from before the secure sign-in are told to reload, and their password is ignored', async () => {
  const ctx = await setup();
  try {
    const c = await connect(ctx.pub);
    await next(c, 'hello');
    sendJson(c, { type: 'join', code: ctx.code, email: OWNER.email, password: OWNER.password, name: 'Old page' });
    assert.equal((await next(c, 'auth-failed')).reason, 'update-app');
    assert.equal(ctx.mailer.sent.length, 0);
    c.close();
  } finally { await ctx.app.stop(); }
});

test('a sign-in relayed through another address is refused even with the right password', async () => {
  const ctx = await setup();
  try {
    const c = await connect(ctx.pub);
    await next(c, 'hello');
    const relayed = await login(c, ctx, { host: 'evil.example' });
    assert.equal(relayed.failed.reason, 'wrong-address');
    assert.match((await next(ctx.host, 'security-alert')).message, /evil\.example/);
    assert.equal(ctx.mailer.sent.length, 0, 'no email code');
    assert.equal(ctx.host.inbox.some((m) => m.type === 'join-request'), false, 'the host is never asked');
    c.close();
  } finally { await ctx.app.stop(); }
  // Addresses the owner adds to PUBLIC_HOSTS, and the quick tunnel's own name, are fine.
  const ctx2 = await setup({ publicHosts: ['remote.example.com'] });
  try {
    const c = await connect(ctx2.pub);
    await next(c, 'hello');
    assert.equal((await login(c, ctx2, { host: 'remote.example.com' })).laptopOk, true);
    c.close();
    const t = await connect(ctx2.pub, { Host: 'quiet-fox-runs.trycloudflare.com' });
    await next(t, 'hello');
    assert.equal((await login(t, ctx2, { host: 'quiet-fox-runs.trycloudflare.com' })).laptopOk, true);
    t.close();
  } finally { await ctx2.app.stop(); }
});

test('version 1 accounts: remote sign-in waits for the one-time update in the host panel', async () => {
  const dir = tempDataDir();
  const old = await hashPasswordAsync(OWNER.password);
  fs.writeFileSync(path.join(dir, 'account.json'), JSON.stringify({
    version: 1, email: OWNER.email, computerName: 'Old PC', createdAt: 1,
    mail: { provider: 'smtp', host: '127.0.0.1', port: 25, security: 'none', user: '', pass: '', from: OWNER.email },
    password: { salt: old.salt.toString('base64'), hash: old.hash.toString('base64') }, devices: [],
  }));
  const ctx = await setup({ accounts: new AccountStore({ dir, iterations: TEST_ITERATIONS }) }, { withAccount: false });
  const result = async (op) => { for (;;) { const m = await next(ctx.host, 'account-result'); if (m.op === op) return m; } };
  try {
    sendJson(ctx.host, { type: 'create-room' });
    ctx.code = (await next(ctx.host, 'host-state')).room.code;
    const c = await connect(ctx.pub);
    assert.equal((await next(c, 'hello')).accountUpgrade, true);
    assert.equal((await login(c, ctx)).failed.reason, 'upgrade-needed');
    sendJson(ctx.host, { type: 'account-upgrade', password: 'not-my-password' });
    assert.equal((await result('upgrade')).field, 'password');
    sendJson(ctx.host, { type: 'account-upgrade', password: OWNER.password });
    assert.equal((await result('upgrade')).ok, true);
    const raw = fs.readFileSync(path.join(dir, 'account.json'), 'utf8');
    assert.equal(JSON.parse(raw).version, 2);
    assert.ok(!raw.includes('"hash"'));
    c.close();
    const { c: c2 } = await signIn(ctx);
    c2.close();
  } finally { await ctx.app.stop(); }
});

test('malformed requests and frames never crash the server', async () => {
  const ctx = await setup();
  const raw = (port, text) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.end(text));
    s.on('data', () => {});
    s.on('error', () => resolve());
    s.on('close', () => resolve());
  });
  try {
    assert.ok([400, 404].includes(await get(ctx.publicPort, '/%00')));
    const upgrade = (target) => `GET ${target} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    await raw(ctx.publicPort, upgrade('//['));
    await raw(ctx.hostPort, upgrade('//['));
    assert.ok(await alive(ctx), 'still up after bad upgrade targets');
    // A message over the size limit, and a text frame that isn't UTF-8.
    const big = await connect(ctx.pub);
    big.on('error', () => {});
    big.send('x'.repeat(70 * 1024));
    const bad = await connect(ctx.pub);
    bad.on('error', () => {});
    bad._socket.write(Buffer.from([0x81, 0x82, 0, 0, 0, 0, 0xc3, 0x28]));
    await sleep(200);
    assert.ok(await alive(ctx), 'still up after bad frames');
    // Junk messages are ignored.
    const j = await connect(ctx.pub);
    for (const m of ['{', 'null', '[]', '{"type":5}', JSON.stringify({ type: 'join', A: 'AAAA' }), JSON.stringify({ type: 'auth-proof', M1: 'x' }),
      JSON.stringify({ type: 'continue', device: { id: 1 } }), JSON.stringify({ type: 'resume', proof: 7 })]) j.send(m);
    await sleep(200);
    assert.ok(await alive(ctx));
    j.close();
  } finally { await ctx.app.stop(); }
});

test('connection limits per address and sign-in math limits for everyone', async () => {
  const ctx = await setup({ maxSocketsPerIp: 3, srpPerSecond: 0.01, srpBurst: 2, maxFailsPerIp: 50 });
  try {
    const mine = [];
    for (let i = 0; i < 3; i++) mine.push(await connect(ctx.pub, { 'CF-Connecting-IP': '6.6.6.6' }));
    await assert.rejects(connect(ctx.pub, { 'CF-Connecting-IP': '6.6.6.6' }), 'a fourth socket from one address is refused');
    const other = await connect(ctx.pub, { 'CF-Connecting-IP': '7.7.7.7' });
    await next(other, 'hello');
    // Two sign-ins use up the burst; the third is told the laptop is busy.
    assert.ok((await login(mine[0], ctx, { password: 'nope-nope' })).failed);
    assert.ok((await login(mine[1], ctx, { password: 'nope-nope' })).failed);
    assert.equal((await login(other, ctx)).failed.reason, 'busy');
    for (const c of [...mine, other]) c.close();
  } finally { await ctx.app.stop(); }
});
