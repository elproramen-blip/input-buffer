'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const auth = require('../server/auth');
const { InputAgent } = require('../server/input');
const { DryRunBackend } = require('../server/backends/dryrun');
const { KEYMAP } = require('../server/keymap');
const { IceProvider } = require('../server/ice');
const { clientIp } = require('../server/signaling');

test('room codes are 8 chars from the unambiguous alphabet', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const code = auth.generateRoomCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    seen.add(code);
  }
  assert.equal(seen.size, 500);
});

test('room code normalization accepts lower case and missing dash', () => {
  assert.equal(auth.normalizeRoomCode('abcd efgh'), 'ABCD-EFGH');
  assert.equal(auth.normalizeRoomCode('ABCD-EFGH'), 'ABCD-EFGH');
  assert.equal(auth.normalizeRoomCode('ABC'), '');
  assert.equal(auth.normalizeRoomCode(null), '');
});

test('password hashing verifies only the right password', async () => {
  const rec = auth.hashPassword('hunter22');
  assert.equal(auth.verifyPassword('hunter22', rec), true);
  assert.equal(auth.verifyPassword('hunter23', rec), false);
  assert.equal(await auth.verifyPasswordAsync('hunter22', rec), true);
  assert.equal(await auth.verifyPasswordAsync('nope', rec), false);
  assert.equal(await auth.verifyPasswordAsync(42, rec), false);
});

test('failure limiter locks after max failures and unlocks after the window', () => {
  let t = 0;
  const lim = new auth.FailureLimiter({ max: 3, windowMs: 1000, now: () => t });
  lim.fail('ip'); lim.fail('ip');
  assert.equal(lim.isLocked('ip'), false);
  lim.fail('ip');
  assert.equal(lim.isLocked('ip'), true);
  assert.equal(lim.retryAfterMs('ip'), 1000);
  t = 1001;
  assert.equal(lim.isLocked('ip'), false);
});

test('TURN REST credentials are HMAC based and expire in the future', () => {
  const { username, credential } = auth.turnRestCredentials('secret', 'x', 60);
  const [exp] = username.split(':');
  assert.ok(Number(exp) > Date.now() / 1000);
  assert.ok(credential.length > 10);
});

test('input agent translates events into helper commands', () => {
  const be = new DryRunBackend();
  const agent = new InputAgent(be, { log: () => {} });
  agent.handle({ t: 'k', c: 'KeyW', d: 1 });
  agent.handle({ t: 'k', c: 'ArrowUp', d: 1 });
  agent.handle({ t: 'm', x: 5.4, y: -3 });
  agent.handle({ t: 'a', x: 0.5, y: 1.5 });
  agent.handle({ t: 'b', b: 2, d: 1 });
  agent.handle({ t: 'w', y: 120 });
  agent.handle({ t: 'k', c: 'NotAKey', d: 1 });
  agent.handle({ t: 'b', b: 9, d: 1 });
  agent.handle({ t: 'k', c: 'KeyQ', d: 0 }); // stray key-up ignored
  assert.deepEqual(be.history, [
    'K 17 0 1', 'K 72 1 1', 'M 5 -3', 'A 32768 65535', 'B 2 1', 'W -120',
  ]);
  be.history.length = 0;
  agent.releaseAll();
  assert.deepEqual(be.history.sort(), ['B 2 0', 'K 17 0 0', 'K 72 1 0'].sort());
});

test('keymap covers the gaming essentials', () => {
  for (const code of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space', 'ShiftLeft', 'ControlLeft', 'Escape', 'Tab',
    'Enter', 'AltLeft', 'Digit1', 'F5', 'ArrowLeft', 'MetaLeft']) {
    assert.ok(KEYMAP[code], code);
  }
});

test('ICE provider includes STUN and configured TURN', async () => {
  const ice = new IceProvider({ stunUrls: ['stun:a'], turnUrls: ['turn:t:3478'], turnUsername: 'u', turnCredential: 'p',
    turnSecret: '', cfTurnKeyId: '', cfTurnApiToken: '', extraIce: [] });
  const servers = await ice.getIceServers();
  assert.deepEqual(servers, [{ urls: ['stun:a'] }, { urls: ['turn:t:3478'], username: 'u', credential: 'p' }]);
  assert.equal(ice.hasTurn(), true);
});

test('client IP uses tunnel headers only for loopback connections', () => {
  const req = (addr, headers = {}) => ({ socket: { remoteAddress: addr }, headers });
  assert.equal(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '1.2.3.4' }), true), '1.2.3.4');
  assert.equal(clientIp(req('10.0.0.5', { 'cf-connecting-ip': '1.2.3.4' }), true), '10.0.0.5');
  assert.equal(clientIp(req('::ffff:10.0.0.5'), true), '10.0.0.5');
});
