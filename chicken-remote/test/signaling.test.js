'use strict';
// Integration tests: start the real server and talk to it over WebSockets.
const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('ws');
const http = require('http');

const { start } = require('../server/index');
const { DryRunBackend } = require('../server/backends/dryrun');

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

async function setup(extra = {}) {
  const backend = new DryRunBackend();
  const app = start({
    publicPort: 0, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    hostPassword: '', backend, log: () => {}, resumeGraceSeconds: 2, approvalTimeoutSeconds: 2,
    maxFailsPerIp: 3, maxFailsPerRoom: 100, ...extra,
  });
  const { publicPort, hostPort } = await app.ready;
  const pub = `ws://127.0.0.1:${publicPort}/ws`;
  const hostUrl = `ws://127.0.0.1:${hostPort}/host-ws`;
  const host = await connect(hostUrl, { Origin: `http://localhost:${hostPort}` });
  sendJson(host, { type: 'create-room', password: 'letmein99', hostName: 'Test PC' });
  const state = await next(host, 'host-state');
  return { app, backend, host, pub, hostUrl, hostPort, publicPort, code: state.room.code };
}

async function joinAndApprove(ctx, name = 'Chromebook', headers = {}) {
  const c = await connect(ctx.pub, headers);
  await next(c, 'hello');
  sendJson(c, { type: 'join', code: ctx.code.toLowerCase(), password: 'letmein99', name });
  await next(c, 'waiting-approval');
  const req = await next(ctx.host, 'join-request');
  sendJson(ctx.host, { type: 'approve', requestId: req.requestId });
  const approved = await next(c, 'approved');
  const start = await next(ctx.host, 'session-start');
  return { c, approved, start, req };
}

test('host panel rejects foreign origins and non-loopback paths', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(connect(ctx.hostUrl, { Origin: 'https://evil.example' }));
    await assert.rejects(connect(ctx.hostUrl));
    // The host page is not served on the public port.
    const get = (p) => new Promise((resolve) => http.get(`http://127.0.0.1:${ctx.publicPort}${p}`, (r) => { r.resume(); resolve(r.statusCode); }));
    for (const p of ['/host/host.html', '/js%2F..%2Fhost/host.js', '/js/%2e%2e/host/host.js', '/%2e%2e/server/auth.js', '/..%2Fpackage.json']) {
      assert.ok([403, 404].includes(await get(p)), p);
    }
    assert.equal(await get('/js/client.js'), 200);
  } finally { await ctx.app.stop(); }
});

test('full flow: password, host approval, signal relay, input gating', async () => {
  const ctx = await setup();
  try {
    // Input before any session is refused by the server.
    sendJson(ctx.host, { type: 'input', sessionId: 'x', events: [{ t: 'k', c: 'KeyW', d: 1 }] });
    await sleep(50);
    assert.equal(ctx.backend.history.filter((l) => l.startsWith('K')).length, 0);

    const { c, approved, start } = await joinAndApprove(ctx);
    assert.equal(approved.hostName, 'Test PC');
    assert.ok(Array.isArray(approved.iceServers));
    assert.equal(start.name, 'Chromebook');
    assert.ok(ctx.backend.history.includes('O 1'), 'overlay shown when control starts');

    // Signal relay both ways
    sendJson(ctx.host, { type: 'signal', sessionId: start.sessionId, data: { sdp: 'offer' } });
    assert.deepEqual((await next(c, 'signal')).data, { sdp: 'offer' });
    sendJson(c, { type: 'signal', data: { sdp: 'answer' } });
    const hs = await next(ctx.host, 'signal');
    assert.deepEqual(hs.data, { sdp: 'answer' });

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

test('wrong password and wrong code fail identically, then IP gets locked', async () => {
  const ctx = await setup();
  try {
    const c = await connect(ctx.pub);
    sendJson(c, { type: 'join', code: ctx.code, password: 'wrong-pass', name: 'x' });
    const a = await next(c, 'auth-failed');
    sendJson(c, { type: 'join', code: 'ZZZZ-ZZZZ', password: 'letmein99', name: 'x' });
    const b = await next(c, 'auth-failed');
    assert.equal(a.message, b.message);
    sendJson(c, { type: 'join', code: ctx.code, password: 'wrong-again', name: 'x' });
    await next(c, 'auth-failed');
    // Now locked, even with the right password
    sendJson(c, { type: 'join', code: ctx.code, password: 'letmein99', name: 'x' });
    const locked = await next(c, 'auth-failed');
    assert.equal(locked.reason, 'locked');
    assert.equal(ctx.host.inbox.some((m) => m.type === 'join-request'), false, 'host never bothered');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('rate limit is per real client IP behind a tunnel', async () => {
  const ctx = await setup();
  try {
    const attacker = await connect(ctx.pub, { 'CF-Connecting-IP': '6.6.6.6' });
    for (let i = 0; i < 3; i++) {
      sendJson(attacker, { type: 'join', code: ctx.code, password: 'bad-guess', name: 'x' });
      await next(attacker, 'auth-failed');
    }
    // A different real IP still gets through to host approval.
    const { c } = await joinAndApprove(ctx, 'Chromebook', { 'CF-Connecting-IP': '1.1.1.1' });
    attacker.close(); c.close();
  } finally { await ctx.app.stop(); }
});

test('too many wrong passwords rotates the room code and alerts the host', async () => {
  const ctx = await setup({ maxFailsPerIp: 100, maxFailsPerRoom: 3 });
  try {
    const c = await connect(ctx.pub);
    for (let i = 0; i < 3; i++) {
      sendJson(c, { type: 'join', code: ctx.code, password: `bad-${i}xx`, name: 'x' });
      await next(c, 'auth-failed');
    }
    const alert = await next(ctx.host, 'security-alert');
    assert.match(alert.message, /room code was changed/);
    let st;
    do { st = await next(ctx.host, 'host-state'); } while (st.room.code === ctx.code);
    assert.notEqual(st.room.code, ctx.code);
    c.close();
  } finally { await ctx.app.stop(); }
});

test('host denial and approval timeout', async () => {
  const ctx = await setup();
  try {
    const c = await connect(ctx.pub);
    sendJson(c, { type: 'join', code: ctx.code, password: 'letmein99', name: 'Phone' });
    const req = await next(ctx.host, 'join-request');
    sendJson(ctx.host, { type: 'deny', requestId: req.requestId });
    assert.equal((await next(c, 'denied')).reason, 'denied');

    sendJson(c, { type: 'join', code: ctx.code, password: 'letmein99', name: 'Phone' });
    await next(ctx.host, 'join-request');
    assert.equal((await next(c, 'denied', 4000)).reason, 'timeout');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('client signaling drop -> resume with token within grace; token rotates', async () => {
  const ctx = await setup();
  try {
    const { c, approved } = await joinAndApprove(ctx);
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
    const { c } = await joinAndApprove(ctx);
    sendJson(ctx.host, { type: 'input', sessionId: (await Promise.resolve(ctx.app.hub.session.id)), events: [{ t: 'k', c: 'ShiftLeft', d: 1 }] });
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
    const { c } = await joinAndApprove(ctx);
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
    const { c } = await joinAndApprove(ctx);
    ctx.backend.emit('panic');
    assert.equal((await next(c, 'session-ended')).reason, 'host-panic-hotkey');
    c.close();
  } finally { await ctx.app.stop(); }
});

test('a second approved device replaces the first', async () => {
  const ctx = await setup();
  try {
    const first = await joinAndApprove(ctx, 'A');
    const second = await joinAndApprove(ctx, 'B');
    assert.equal((await next(first.c, 'session-ended')).reason, 'replaced');
    assert.equal(ctx.app.hub.session.name, 'B');
    first.c.close(); second.c.close();
  } finally { await ctx.app.stop(); }
});
