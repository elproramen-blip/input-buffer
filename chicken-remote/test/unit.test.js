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

// ---- browser-side pure logic (ES modules)
const loadCommon = () => import('../public/js/common.js');

test('quality ladder starts at the requested quality and only gets cheaper', async () => {
  const { buildLadder } = await loadCommon();
  const ladder = buildLadder(1080, { resolution: '1080p', fps: 60, bitrate: 0 });
  assert.equal(ladder[0].height, 1080);
  assert.equal(ladder[0].fps, 60);
  for (const t of ladder) assert.ok(t.height <= 1080 && t.kbps <= ladder[0].kbps);
  assert.equal(ladder.at(-1).fps, 30, 'frame rate drops only as a last resort');
  // Explicit bitrate is honored; resolution can't exceed the source.
  const fixed = buildLadder(720, { resolution: '1080p', fps: 60, bitrate: 25000 });
  assert.equal(fixed[0].height, 720);
  assert.equal(fixed[0].kbps, 25000);
  // Native uses the source height.
  assert.equal(buildLadder(1440, { resolution: 'native', fps: 60, bitrate: 0 })[0].height, 1440);
});

test('adaptive controller: warm-up, step down on loss, step up when healthy', async () => {
  const { adaptStep, ADAPT_WARMUP_MS } = await loadCommon();
  let ctl = { tier: 0, tiers: 4, good: 0, bad: 0 };
  const lossy = { loss: 0.08, availBps: 1e6, limit: 'bandwidth' };
  // During warm-up the low starting bitrate is ignored.
  ctl = adaptStep(ctl, 10000, { ...lossy, elapsedMs: 2000 });
  assert.equal(ctl.decision, 'hold');
  ctl = adaptStep(ctl, 10000, { ...lossy, elapsedMs: ADAPT_WARMUP_MS + 1 });
  assert.equal(ctl.decision, 'hold', 'one bad sample is not enough');
  ctl = adaptStep(ctl, 10000, { ...lossy, elapsedMs: ADAPT_WARMUP_MS + 2 });
  assert.equal(ctl.decision, 'down');
  assert.equal(ctl.tier, 1);
  const healthy = { loss: 0, availBps: 20e6, limit: 'none', elapsedMs: 60000 };
  for (let i = 0; i < 4; i++) { ctl = adaptStep(ctl, 6000, healthy); assert.equal(ctl.decision, 'hold'); }
  ctl = adaptStep(ctl, 6000, healthy);
  assert.equal(ctl.decision, 'up');
  assert.equal(ctl.tier, 0);
  // CPU-limited encoder also steps down; never below the last tier.
  ctl = { tier: 3, tiers: 4, good: 0, bad: 5 };
  ctl = adaptStep(ctl, 2000, { loss: 0, availBps: 20e6, limit: 'cpu', elapsedMs: 60000 });
  assert.equal(ctl.tier, 3);
});

test('Windows backend protocol: queues until READY, forwards commands, panic, restart', { skip: process.platform === 'win32' }, async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-fakeps-'));
  const out = path.join(dir, 'received.txt');
  // Stand-in for powershell.exe: records args + stdin lines, speaks the helper protocol.
  fs.writeFileSync(path.join(dir, 'powershell.exe'), `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(out)}, 'ARGS ' + process.argv.slice(2).join(' ') + '\\n');
setTimeout(() => console.log('READY'), 100);
require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  fs.appendFileSync(${JSON.stringify(out)}, l + '\\n');
  if (l === 'K 1 0 1') console.log('PANIC');
  if (l === 'CRASH') process.exit(3);
  if (l === 'Q') process.exit(0);
});
`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
  const { WindowsBackend } = require('../server/backends/windows');
  const logs = [];
  const be = new WindowsBackend({ log: (l) => logs.push(l) });
  try {
    be.send('K 17 0 1'); // before READY -> queued
    const panic = new Promise((r) => be.once('panic', r));
    await new Promise((r) => setTimeout(r, 400));
    be.send('M 3 4');
    be.send('K 1 0 1');
    await panic;
    be.send('CRASH');
    await new Promise((r) => setTimeout(r, 1200)); // restarts after 500 ms
    be.send('B 0 1');
    await new Promise((r) => setTimeout(r, 300));
    const lines = fs.readFileSync(out, 'utf8').trim().split('\n');
    assert.match(lines[0], /^ARGS -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File .*input-helper\.ps1$/);
    assert.deepEqual(lines.slice(1, 5), ['K 17 0 1', 'M 3 4', 'K 1 0 1', 'CRASH']);
    assert.match(lines[5], /^ARGS /, 'helper restarted');
    assert.equal(lines[6], 'B 0 1');
    assert.ok(logs.some((l) => /restarting/.test(l)));
  } finally {
    be.close();
    process.env.PATH = oldPath;
  }
});

test('start-bitrate hint is added to video codecs only', async () => {
  const { withStartBitrate } = await loadCommon();
  const sdp = [
    'v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=rtpmap:111 opus/48000/2', 'a=fmtp:111 minptime=10;useinbandfec=1',
    'm=video 9 UDP/TLS/RTP/SAVPF 102 96 97', 'a=rtpmap:102 H264/90000',
    'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    'a=rtpmap:96 VP8/90000', 'a=rtpmap:97 rtx/90000', 'a=fmtp:97 apt=96', '',
  ].join('\r\n');
  const out = withStartBitrate(sdp, 6000).split('\r\n');
  assert.ok(out.includes('a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;x-google-start-bitrate=6000'));
  assert.ok(out.includes('a=fmtp:96 x-google-start-bitrate=6000'), 'VP8 gets an fmtp line');
  assert.ok(out.includes('a=fmtp:111 minptime=10;useinbandfec=1'), 'audio untouched');
  assert.ok(out.includes('a=fmtp:97 apt=96'), 'rtx untouched');
  // idempotent
  assert.equal(withStartBitrate(withStartBitrate(sdp, 6000), 6000), withStartBitrate(sdp, 6000));
});

test('website: every local link, asset and #anchor in docs/ exists', () => {
  const fs = require('fs');
  const path = require('path');
  const docs = path.resolve(__dirname, '..', '..', 'docs');
  for (const page of ['index.html', 'app/index.html']) {
    const file = path.join(docs, page);
    const html = fs.readFileSync(file, 'utf8');
    for (const [, url] of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) continue; // external
      const [rel, frag] = url.split('#');
      let target = rel ? path.resolve(path.dirname(file), rel) : file;
      if (rel.endsWith('/') || rel === '.' || (fs.existsSync(target) && fs.statSync(target).isDirectory())) target = path.join(target, 'index.html');
      assert.ok(target.startsWith(docs + path.sep), `${page}: ${url} points outside the site`);
      assert.ok(fs.existsSync(target), `${page}: ${url} is missing`);
      if (frag) assert.ok(fs.readFileSync(target, 'utf8').includes(`id="${frag}"`), `${page}: ${url} has no #${frag} target`);
    }
  }
});

// ------------------------------------------------------------------ accounts

const fs = require('fs');
const path = require('path');
const { AccountStore, CodeChallenge, maskEmail } = require('../server/account');
const { sendMail, normalizeMailSettings, friendlyMailError, buildMessage } = require('../server/mailer');
const { codeEmail } = require('../server/emails');
const helpers = require('./helpers');

test('email codes: 6 digits, single use, 5 tries, expiry and resend wait', () => {
  let now = 1_000_000;
  const ch = new CodeChallenge({ now: () => now });
  const code = ch.issue();
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '000001' : '000000';
  assert.equal(ch.check(wrong), 'wrong');
  assert.equal(ch.attemptsLeft, 4);
  assert.equal(ch.check(` ${code.slice(0, 3)}-${code.slice(3)} `), 'ok', 'spaces and dashes are ignored');
  assert.equal(ch.check(code), 'expired', 'single use');

  const c2 = new CodeChallenge({ now: () => now });
  const k = c2.issue();
  for (let i = 0; i < 4; i++) assert.equal(c2.check('12345'), 'wrong');
  assert.equal(c2.check('abcdef'), 'locked');
  assert.equal(c2.check(k), 'locked', 'no more tries, even with the right code');

  const c3 = new CodeChallenge({ now: () => now });
  const k3 = c3.issue();
  assert.ok(c3.resendWaitMs() > 0);
  now += 31_000;
  assert.equal(c3.resendWaitMs(), 0);
  now += 10 * 60_000;
  assert.equal(c3.check(k3), 'expired');
  // Codes are random
  const seen = new Set(Array.from({ length: 200 }, () => new CodeChallenge().issue()));
  assert.ok(seen.size > 190);
});

test('account store: saved without secrets in clear, password check, trusted devices', async () => {
  let now = Date.now();
  const store = await helpers.accountStore();
  const dir = store.dir;
  const raw = fs.readFileSync(path.join(dir, 'account.json'), 'utf8');
  assert.ok(!raw.includes(helpers.OWNER.password), 'password is hashed');
  assert.equal(await store.checkPassword(helpers.OWNER.password), true);
  assert.equal(await store.checkPassword('nope'), false);
  assert.equal(store.emailMatches(' OWNER@Gmail.com '), true);
  assert.equal(maskEmail('owner@gmail.com'), 'ow•••@gmail.com');
  assert.equal(maskEmail('al@x.io'), 'a•••@x.io');

  const s2 = new AccountStore({ dir, now: () => now });
  const { token, device } = s2.addDevice('School Chromebook');
  assert.ok(!fs.readFileSync(path.join(dir, 'account.json'), 'utf8').includes(token), 'only a hash of the token is stored');
  assert.equal(new AccountStore({ dir, now: () => now }).useDevice(token).id, device.id);
  assert.equal(s2.useDevice(`${token}x`), null);
  assert.equal(s2.publicInfo().devices.length, 1);
  assert.equal(JSON.stringify(s2.publicInfo()).includes('tokenHash'), false);
  now += 31 * 86_400_000;
  assert.equal(s2.useDevice(token), null, 'trusted devices expire after 30 days');
  assert.equal(s2.publicInfo().devices.length, 0);
  const again = s2.addDevice('Phone');
  s2.setPassword(s2.data.password);
  assert.equal(s2.useDevice(again.token), null, 'a password change signs trusted devices out');
  s2.delete();
  assert.equal(fs.existsSync(path.join(dir, 'account.json')), false);
  assert.equal(await s2.checkPassword(helpers.OWNER.password), false);
});

test('mail settings: Gmail preset, custom servers, no passwords over plain connections', () => {
  const g = normalizeMailSettings({ provider: 'gmail', pass: ' abcd efgh ijkl mnop ' }, 'me@gmail.com');
  assert.deepEqual(g.settings, { provider: 'gmail', host: 'smtp.gmail.com', port: 465, security: 'tls', user: 'me@gmail.com', pass: 'abcdefghijklmnop', from: 'me@gmail.com' });
  assert.equal(normalizeMailSettings({ provider: 'gmail', pass: '' }, 'me@gmail.com').field, 'pass');
  assert.equal(normalizeMailSettings({ provider: 'smtp', host: 'bad host!', port: 465 }, 'me@x.com').field, 'host');
  assert.equal(normalizeMailSettings({ provider: 'smtp', host: 'mail.x.com', port: 0 }, 'me@x.com').field, 'port');
  assert.equal(normalizeMailSettings({ provider: 'smtp', host: 'mail.x.com', port: 25, security: 'none', user: 'u@x.com', pass: 'p' }, 'me@x.com').field, 'security');
  assert.ok(normalizeMailSettings({ provider: 'smtp', host: '127.0.0.1', port: 25, security: 'none' }, 'me@x.com').settings);
  assert.match(friendlyMailError({ kind: 'auth' }, g.settings), /app password/);
});

test('email message: headers, base64 parts, escaped HTML', () => {
  const e = codeEmail({ purpose: 'sign-in', code: '042917', computerName: 'Nitro', deviceName: '<img src=x>', ip: '1.2.3.4' });
  assert.equal(e.subject, '042917 is your Chicken Remote sign-in code');
  assert.ok(!e.html.includes('<img src=x>'));
  assert.ok(e.html.includes('&lt;img src=x&gt;'));
  const raw = buildMessage({ from: 'me@gmail.com', fromName: 'Chicken Remote', to: 'you@gmail.com', ...e });
  assert.match(raw, /^From: "Chicken Remote" <me@gmail.com>\r\n/);
  assert.match(raw, /\r\nSubject: 042917 is your Chicken Remote sign-in code\r\n/);
  assert.match(raw, /\r\nDate: \w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} \+0000\r\n/);
  assert.ok(raw.split('\r\n').every((l) => l.length <= 998));
  assert.ok(buildMessage({ from: 'a@b.co', to: 'c@d.co', subject: 'Grüße', text: 'x' }).includes('Subject: =?UTF-8?B?'));
});

test('SMTP client: AUTH PLAIN and LOGIN, wrong password, refused plain-text passwords', async () => {
  const smtp = await helpers.startFakeSmtp({ auth: { user: 'me@x.com', pass: 's3cret' } });
  try {
    const base = { host: '127.0.0.1', port: smtp.port, security: 'none', user: 'me@x.com', pass: 's3cret', from: 'me@x.com' };
    const e = codeEmail({ purpose: 'verify', code: '314159', computerName: 'Nitro' });
    await sendMail(base, { to: 'owner@gmail.com', ...e });
    const got = await smtp.next();
    assert.deepEqual(got.to, ['owner@gmail.com']);
    assert.equal(got.from, 'me@x.com');
    assert.equal(got.user, 'me@x.com');
    assert.equal(got.code, '314159');
    assert.match(got.html, /314159/);

    const login = await helpers.startFakeSmtp({ auth: { user: 'me@x.com', pass: 's3cret' }, mechanisms: ['LOGIN'] });
    await sendMail({ ...base, port: login.port }, { to: 'owner@gmail.com', ...e });
    assert.equal((await login.next()).user, 'me@x.com');
    await login.close();

    await assert.rejects(sendMail({ ...base, pass: 'wrong' }, { to: 'owner@gmail.com', ...e }), (err) => {
      assert.equal(err.kind, 'auth');
      assert.ok(!err.message.includes(Buffer.from('wrong').toString('base64')), 'credentials are not in the error');
      return true;
    });
    await assert.rejects(sendMail({ ...base, host: 'mail.example.com' }, { to: 'owner@gmail.com', ...e }), (err) => err.kind === 'config');
    await assert.rejects(sendMail({ ...base, port: 1 }, { to: 'owner@gmail.com', ...e }), (err) => err.kind === 'connect');
  } finally { await smtp.close(); }
});

test('SMTP client: STARTTLS and implicit TLS verify the certificate', async (t) => {
  let cert;
  try { cert = helpers.selfSignedCert(['localhost']); } catch { return t.skip('openssl not available'); }
  const msg = { to: 'owner@gmail.com', ...codeEmail({ purpose: 'verify', code: '271828', computerName: 'Nitro' }) };
  for (const mode of ['starttls', 'tls']) {
    const smtp = await helpers.startFakeSmtp({ tlsMode: mode, cert: cert.cert, key: cert.key, auth: { user: 'me@x.com', pass: 'pw' } });
    try {
      const s = { host: 'localhost', port: smtp.port, security: mode, user: 'me@x.com', pass: 'pw', from: 'me@x.com' };
      await assert.rejects(sendMail(s, msg), (err) => err.kind === 'tls', `${mode}: untrusted certificate is refused`);
      await sendMail(s, msg, { tlsOptions: { ca: cert.cert } });
      const got = await smtp.next();
      assert.equal(got.secure, true);
      assert.equal(got.code, '271828');
    } finally { await smtp.close(); }
  }
});
