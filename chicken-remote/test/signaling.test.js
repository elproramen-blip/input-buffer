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
const { OWNER, fakeMailer, accountStore, tempDataDir } = require('./helpers');

function connect(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.inbox = [];
    ws.waiters = [];
    ws.on('message', (d) => {
      const msg = JSON.parse(d);
      const i = ws.waiters.findIndex((w) => w.type === msg.type);
      if (i >= 0) ws.waiters.splice(i, 1)[0].resolve(msg);
      else ws.inbox.push(msg);
    });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function next(ws, type, timeout = 3000) {
  const i = ws.inbox.findIndex((m) => m.type === type);
  if (i >= 0) return Promise.resolve(ws.inbox.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeout);
    ws.waiters.push({ type, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
}

const sendJson = (ws, msg) => ws.send(JSON.stringify(msg));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(extra = {}, { withAccount = true } = {}) {
  const backend = new DryRunBackend();
  const mailer = fakeMailer();
  const accounts = withAccount ? await accountStore() : new AccountStore({ dir: tempDataDir() });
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
  return { app, backend, mailer, accounts, host, pub, hostUrl, hostPort, publicPort, code };
}

const join = (c, ctx, extra = {}) => sendJson(c, {
  type: 'join', code: ctx.code.toLowerCase(), email: ` ${OWNER.email.toUpperCase()} `, password: OWNER.password, name: 'Chromebook', ...extra,
});

// Sign in with the emailed code and get approved on the host.
async function signIn(ctx, { name = 'Chromebook', headers = {}, remember = false, deviceToken } = {}) {
  const c = await connect(ctx.pub, headers);
  await next(c, 'hello');
  join(c, ctx, { name, deviceToken });
  if (!deviceToken) {
    const required = await next(c, 'code-required');
    assert.equal(required.emailHint, 'ow•••@gmail.com');
    const mail = await ctx.mailer.next();
    assert.equal(mail.to, OWNER.email);
    sendJson(c, { type: 'verify-code', code: mail.code, remember });
  }
  const waiting = await next(c, 'waiting-approval');
  const req = await next(ctx.host, 'join-request');
  assert.equal(req.verifiedBy, deviceToken ? 'trusted-device' : 'email');
  sendJson(ctx.host, { type: 'approve', requestId: req.requestId });
  const approved = await next(c, 'approved');
  const start = await next(ctx.host, 'session-start');
  return { c, approved, start, req, waiting };
}

test('host panel rejects foreign origins and non-loopback paths', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(connect(ctx.hostUrl, { Origin: 'https://evil.example' }));
    await assert.rejects(connect(ctx.hostUrl));
    // The host page is not served on the public port.
    const get = (p) => new Promise((resolve) => http.get(`http://127.0.0.1:${ctx.publicPort}${p}`, (r) => { r.resume(); resolve(r.statusCode); }));
    for (const p of ['/host/host.html', '/js%2F..%2Fhost/host.js', '/js/%2e%2e/host/host.js', '/%2e%2e/server/auth.js', '/..%2Fpackage.json', '/%2e%2e/data/account.json']) {
      assert.ok([403, 404].includes(await get(p)), p);
    }
    assert.equal(await get('/js/client.js'), 200);
  } finally { await ctx.app.stop(); }
});

test('full flow: password, email code, host approval, signal relay, input gating', async () => {
  const ctx = await setup();
  try {
    // Input before any session is refused by the server.
    sendJson(ctx.host, { type: 'input', sessionId: 'x', events: [{ t: 'k', c: 'KeyW', d: 1 }] });
    await sleep(50);
    assert.equal(ctx.backend.history.filter((l) => l.startsWith('K')).length, 0);

    const { c, approved, start } = await signIn(ctx);
    assert.equal(approved.hostName, 'Test PC');
    assert.equal(approved.deviceToken, undefined, 'not remembered unless asked');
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
    join(c, ctx, { password: 'wrong-pass' });
    const a = await next(c, 'auth-failed');
    join(c, ctx, { code: 'ZZZZ-ZZZZ' });
    const b = await next(c, 'auth-failed');
    join(c, ctx, { email: 'someone@else.com' });
    const d = await next(c, 'auth-failed');
    assert.equal(a.message, b.message);
    assert.equal(a.message, d.message);
    assert.match(a.message, /Room code, email or password is incorrect/);
    join(c, ctx, { password: 'wrong-again' });
    await next(c, 'auth-failed');
    // Now locked, even with everything right
    join(c, ctx);
    const locked = await next(c, 'auth-failed');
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
    join(c, ctx);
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

test('remember this device: trusted devices skip the email code until removed', async () => {
  const ctx = await setup();
  try {
    const first = await signIn(ctx, { remember: true });
    assert.ok(first.approved.deviceToken);
    assert.equal(first.approved.deviceDays, 30);
    first.c.close();
    await next(ctx.host, 'peer-disconnected');

    const mails = ctx.mailer.sent.length;
    const second = await signIn(ctx, { deviceToken: first.approved.deviceToken });
    assert.equal(ctx.mailer.sent.length, mails, 'no email for a trusted device');
    assert.equal(second.waiting.verifiedBy, 'trusted-device');
    second.c.close();

    // The password is still required with a trusted device.
    const c = await connect(ctx.pub);
    join(c, ctx, { password: 'nope-nope', deviceToken: first.approved.deviceToken });
    await next(c, 'auth-failed');

    // Removing the device on the laptop makes the token worthless.
    sendJson(ctx.host, { type: 'host-hello' });
    let st;
    do { st = await next(ctx.host, 'host-state'); } while (!st.account.devices.length);
    assert.equal(st.account.devices[0].name, 'Chromebook');
    sendJson(ctx.host, { type: 'device-remove', id: st.account.devices[0].id });
    do { st = await next(ctx.host, 'host-state'); } while (st.account.devices.length);
    join(c, ctx, { deviceToken: first.approved.deviceToken });
    await next(c, 'code-required');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('a failing email server is reported to both sides', async () => {
  const ctx = await setup();
  try {
    ctx.mailer.failWith = new SmtpError('535 bad', { kind: 'auth' });
    const c = await connect(ctx.pub);
    join(c, ctx);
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
    for (let i = 0; i < 3; i++) {
      join(attacker, ctx, { password: 'bad-guess' });
      await next(attacker, 'auth-failed');
    }
    // A different real IP still gets through to host approval.
    const { c } = await signIn(ctx, { headers: { 'CF-Connecting-IP': '1.1.1.1' } });
    attacker.close(); c.close();
  } finally { await ctx.app.stop(); }
});

test('too many wrong passwords rotates the room code and alerts the host', async () => {
  const ctx = await setup({ maxFailsPerIp: 100, maxFailsPerRoom: 3 });
  try {
    const c = await connect(ctx.pub);
    for (let i = 0; i < 3; i++) {
      join(c, ctx, { password: `bad-${i}xxx` });
      await next(c, 'auth-failed');
    }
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
    join(c, ctx, { name: 'Phone' });
    sendJson(c, { type: 'verify-code', code: (await ctx.mailer.next()).code });
    const req = await next(ctx.host, 'join-request');
    sendJson(ctx.host, { type: 'deny', requestId: req.requestId });
    assert.equal((await next(c, 'denied')).reason, 'denied');

    join(c, ctx, { name: 'Phone' });
    sendJson(c, { type: 'verify-code', code: (await ctx.mailer.next()).code });
    await next(ctx.host, 'join-request');
    assert.equal((await next(c, 'denied', 4000)).reason, 'timeout');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('client signaling drop -> resume with token within grace; token rotates', async () => {
  const ctx = await setup();
  try {
    const { c, approved } = await signIn(ctx);
    c.terminate();
    const disc = await next(ctx.host, 'peer-disconnected');
    assert.equal(disc.sessionId, approved.sessionId);

    const c2 = await connect(ctx.pub);
    sendJson(c2, { type: 'resume', code: ctx.code, sessionId: approved.sessionId, resumeToken: approved.resumeToken });
    const resumed = await next(c2, 'resumed');
    assert.notEqual(resumed.resumeToken, approved.resumeToken);
    await next(ctx.host, 'peer-resumed');

    // Old token no longer works
    const c3 = await connect(ctx.pub);
    sendJson(c3, { type: 'resume', code: ctx.code, sessionId: approved.sessionId, resumeToken: approved.resumeToken });
    await next(c3, 'resume-failed');
    c2.close(); c3.close();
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
    sendJson(c, { type: 'join', code: 'AAAA-AAAA', email: OWNER.email, password: OWNER.password, name: 'x' });
    assert.equal((await next(c, 'auth-failed')).reason, 'no-account');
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
    assert.ok(!/"hash"|"salt"/.test(json), 'or the password hash');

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
