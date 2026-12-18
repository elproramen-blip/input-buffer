'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const auth = require('../server/auth');
const { InputAgent } = require('../server/input');
const { DryRunBackend } = require('../server/backends/dryrun');
const { KEYMAP } = require('../server/keymap');
const { IceProvider } = require('../server/ice');
const { clientIp, ipKey } = require('../server/signaling');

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

test('failure limiter keeps at most maxKeys addresses', () => {
  let t = 0;
  const lim = new auth.FailureLimiter({ max: 2, windowMs: 1000, maxKeys: 100, now: () => t });
  let sweeps = 0;
  const sweep = lim.sweep.bind(lim);
  lim.sweep = () => { sweeps++; sweep(); };
  for (let i = 0; i < 5000; i++) lim.fail(`10.0.${i >> 8}.${i & 255}`);
  assert.ok(lim.failures.size <= 100, `${lim.failures.size} keys kept`);
  assert.ok(sweeps <= 500, `${sweeps} sweeps for 4900 extra addresses: a flood must not sweep on every new one`);
  lim.sweep = sweep;
  lim.fail('6.6.6.6');
  lim.fail('6.6.6.6');
  lim.fail('6.6.6.6');
  assert.equal(lim.count('6.6.6.6'), 2, 'never more than max per key');
  assert.equal(lim.isLocked('6.6.6.6'), true);
  t += 1001;
  lim.sweep();
  assert.equal(lim.failures.size, 0, 'expired keys are swept');
});

test('token bucket: a burst, then a steady rate', () => {
  let t = 0;
  const bucket = new auth.TokenBucket({ ratePerSec: 2, burst: 3, now: () => t });
  assert.deepEqual([bucket.take(), bucket.take(), bucket.take(), bucket.take()], [true, true, true, false]);
  t += 500;
  assert.equal(bucket.take(), true);
  assert.equal(bucket.take(), false);
  t += 10_000;
  assert.deepEqual([bucket.take(), bucket.take(), bucket.take(), bucket.take()], [true, true, true, false]);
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
  assert.equal(clientIp(req('127.0.0.1', { 'cf-connecting-ip': '1.2.3.4' }), false), '127.0.0.1');
  // X-Forwarded-For: only the last entry (added by the proxy) counts; the rest is up to the device.
  assert.equal(clientIp(req('127.0.0.1', { 'x-forwarded-for': '9.9.9.9, 8.8.8.8, 5.6.7.8' }), true), '5.6.7.8');
  // Junk instead of an address is ignored.
  assert.equal(clientIp(req('127.0.0.1', { 'cf-connecting-ip': 'evil', 'x-forwarded-for': 'also-evil' }), true), '127.0.0.1');
});

test('rate-limit keys: IPv4 one by one, a whole IPv6 /64 as one', () => {
  assert.equal(ipKey('1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(ipKey('2001:db8:aa:bb::1'), '2001:db8:aa:bb::/64');
  assert.equal(ipKey('2001:db8:aa:bb:1234:5678:9abc:def0'), '2001:db8:aa:bb::/64');
  assert.equal(ipKey('2001:DB8:AA:BB::FFFF'), '2001:db8:aa:bb::/64');
  assert.equal(ipKey('2001:db8::5'), '2001:db8:0:0::/64');
  assert.notEqual(ipKey('2001:db8:aa:bc::1'), ipKey('2001:db8:aa:bb::1'));
  assert.equal(ipKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
});

// ---- browser-side pure logic (ES modules)
const loadCommon = () => import('../public/js/common.js');

test('quality ladder starts at the requested quality and every step down is cheaper', async () => {
  const { buildLadder } = await loadCommon();
  for (const [src, q] of [
    [1080, { resolution: '1080p', fps: 60, bitrate: 0 }],
    [1080, { resolution: 'auto', fps: 60, bitrate: 0, screen: { w: 1366, h: 768 } }],
    [1440, { resolution: 'native', fps: 120, bitrate: 0 }],
    [720, { resolution: '1080p', fps: 60, bitrate: 25000 }],
  ]) {
    const ladder = buildLadder(src, q);
    assert.equal(ladder[0].fps, q.fps);
    for (let i = 1; i < ladder.length; i++) {
      assert.ok(ladder[i].kbps <= ladder[i - 1].kbps * 0.76, `step ${i} lowers the bitrate (${JSON.stringify(ladder)})`);
      assert.ok(ladder[i].height <= ladder[0].height);
    }
    assert.equal(ladder.at(-1).fps, 30, 'frame rate drops only as a last resort');
  }
  const ladder = buildLadder(1080, { resolution: '1080p', fps: 60, bitrate: 0 });
  assert.equal(ladder[0].height, 1080);
  assert.equal(ladder[0].kbps, 20000);
  // Explicit bitrate is honored; resolution can't exceed the source.
  const fixed = buildLadder(720, { resolution: '1080p', fps: 60, bitrate: 25000 });
  assert.equal(fixed[0].height, 720);
  assert.equal(fixed[0].kbps, 25000);
  // Native uses the source height.
  assert.equal(buildLadder(1440, { resolution: 'native', fps: 60, bitrate: 0 })[0].height, 1440);
  // No near-duplicate steps (768p -> 720p would only cost a keyframe).
  const heights = buildLadder(1080, { resolution: 'auto', fps: 60, bitrate: 0, screen: { w: 1366, h: 768 } }).map((t) => t.height);
  assert.ok(!heights.includes(720), heights.join());
});

test('"Match this screen" streams the height the picture fills on the Chromebook', async () => {
  const { targetHeight, validScreen, suggestedKbps, DEFAULT_QUALITY } = await loadCommon();
  assert.equal(DEFAULT_QUALITY.resolution, 'auto');
  const auto = (w, h) => ({ resolution: 'auto', screen: { w, h } });
  assert.equal(targetHeight(1080, auto(1366, 768), 1920), 768);
  assert.equal(targetHeight(1080, auto(1920, 1080), 1920), 1080);
  assert.equal(targetHeight(1080, auto(1280, 800), 1920), 720, '16:10 screen: the 16:9 picture is letterboxed');
  assert.equal(targetHeight(1080, auto(2560, 1440), 1920), 1080, 'never more than the laptop has');
  assert.equal(targetHeight(1200, auto(1366, 768), 1920), 768, '16:10 laptop on a 16:9 Chromebook: limited by height');
  assert.equal(targetHeight(1080, auto(400, 300), 1920), 360, 'floor');
  assert.equal(targetHeight(1080, { resolution: 'auto' }, 1920), 1080, 'screen unknown: send the source');
  assert.equal(targetHeight(1080, auto('x', 768), 1920), 1080, 'nonsense ignored');
  assert.equal(targetHeight(1440, { resolution: '720p' }, 2560), 720);
  assert.equal(validScreen({ w: 1e6, h: 768 }), null);
  assert.deepEqual(validScreen({ w: '1366', h: 768.4 }), { w: 1366, h: 768 });
  // Bitrate cap: smaller pictures get more bits per pixel, higher frame rates more bits.
  assert.ok(suggestedKbps(768, 60) > 20000 * (768 / 1080) ** 2);
  assert.ok(suggestedKbps(1080, 120) > suggestedKbps(1080, 60) && suggestedKbps(1080, 60) > suggestedKbps(1080, 30));
});

test('codec plan: Auto is H.264 then VP8; a VP8-only plan offers no H.264', async () => {
  const { codecPlan, preferCodecs } = await loadCommon();
  assert.deepEqual(codecPlan('auto'), ['video/H264', 'video/VP8']);
  assert.deepEqual(codecPlan('h264'), ['video/H264', 'video/VP8']);
  assert.deepEqual(codecPlan('vp8'), ['video/VP8']);
  assert.deepEqual(codecPlan('vp9'), ['video/VP9', 'video/VP8']);
  assert.deepEqual(codecPlan('av1'), ['video/AV1', 'video/VP8']);
  assert.deepEqual(codecPlan('nonsense'), ['video/H264', 'video/VP8']);
  // preferCodecs offers exactly the plan, plus retransmission/redundancy helpers.
  const caps = { codecs: [
    { mimeType: 'video/VP8' }, { mimeType: 'video/rtx' }, { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' },
    { mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f' },
    { mimeType: 'video/AV1' }, { mimeType: 'video/red' }, { mimeType: 'video/ulpfec' },
  ] };
  const saved = globalThis.RTCRtpSender;
  globalThis.RTCRtpSender = { getCapabilities: () => caps };
  try {
    let set = null;
    const tx = { setCodecPreferences: (c) => { set = c.map((x) => x.mimeType + (x.sdpFmtpLine?.includes('42e01f') && x.sdpFmtpLine.includes('mode=1') ? ':cb' : '')); } };
    assert.equal(preferCodecs(tx, codecPlan('vp8')), true);
    assert.deepEqual(set, ['video/VP8', 'video/rtx', 'video/red', 'video/ulpfec'], 'no H.264 for a Chromebook to pick');
    preferCodecs(tx, codecPlan('auto'));
    assert.equal(set[0], 'video/H264:cb', 'constrained baseline H.264 (packetization mode 1) first');
    assert.equal(set.filter((c) => c.startsWith('video/H264')).length, 3);
    assert.ok(set.indexOf('video/VP8') > set.lastIndexOf('video/H264:cb'));
    assert.ok(!set.includes('video/VP9') && !set.includes('video/AV1'));
  } finally { globalThis.RTCRtpSender = saved; }
});

test('adaptive controller: warm-up, steps down on loss or a real bandwidth shortage, never for a calm scene', async () => {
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
  const healthy = { loss: 0, availBps: 20e6, sendBps: 5e6, limit: 'none', elapsedMs: 60000 };
  for (let i = 0; i < 4; i++) { ctl = adaptStep(ctl, 6000, healthy); assert.equal(ctl.decision, 'hold'); }
  ctl = adaptStep(ctl, 6000, healthy);
  assert.equal(ctl.decision, 'up');
  assert.equal(ctl.tier, 0);

  // A calm scene: the encoder sends 1.2 Mbps, so the estimate sits at ~2 Mbps
  // against a 15 Mbps target. That is not a slow network: hold, and count as healthy.
  ctl = { tier: 1, tiers: 4, good: 0, bad: 0 };
  const calm = { loss: 0, availBps: 2e6, sendBps: 1.2e6, limit: 'none', elapsedMs: 60000 };
  for (let i = 0; i < 4; i++) { ctl = adaptStep(ctl, 15000, calm); assert.notEqual(ctl.decision, 'down'); }
  ctl = adaptStep(ctl, 15000, calm);
  assert.equal(ctl.decision, 'up', 'a calm scene lets quality recover');

  // A calm scene just after a congestion blip: the estimate fell to about what is
  // being sent, but the encoder has bits to spare (WebRTC reports no bandwidth
  // limit). Still not a slow network.
  ctl = { tier: 0, tiers: 4, good: 0, bad: 0 };
  const blip = { loss: 0, availBps: 1.3e6, sendBps: 1.5e6, limit: 'none', elapsedMs: 60000 };
  for (let i = 0; i < 6; i++) { ctl = adaptStep(ctl, 15000, blip); assert.equal(ctl.decision, 'hold'); }
  assert.equal(ctl.tier, 0);

  // The encoder already sends all the network allows, that is well short of the
  // target, and WebRTC has had to lower the picture for it.
  ctl = { tier: 0, tiers: 4, good: 0, bad: 0 };
  const short = { loss: 0, availBps: 5e6, sendBps: 4.6e6, limit: 'bandwidth', elapsedMs: 60000 };
  ctl = adaptStep(ctl, 15000, short);
  ctl = adaptStep(ctl, 15000, short);
  assert.equal(ctl.decision, 'down');

  // CPU pressure is WebRTC's to handle (it lowers the resolution itself): no step
  // down here, and no step up while it lasts.
  ctl = { tier: 2, tiers: 4, good: 4, bad: 0 };
  for (let i = 0; i < 6; i++) {
    ctl = adaptStep(ctl, 6000, { loss: 0, availBps: 20e6, sendBps: 5e6, limit: 'cpu', elapsedMs: 60000 });
    assert.equal(ctl.decision, 'hold');
  }
  assert.equal(ctl.tier, 2);
  // Never below the last tier.
  ctl = { tier: 3, tiers: 4, good: 0, bad: 5 };
  ctl = adaptStep(ctl, 2000, { ...lossy, elapsedMs: 60000 });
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
const { makeRecord, parseDeviceKey, verifyDeviceSignature } = require('../server/srp');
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

test('account store: only a verifier on disk, password check, remembered device keys', async () => {
  let now = Date.now();
  const store = await helpers.accountStore();
  const dir = store.dir;
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'account.json'), 'utf8'));
  assert.equal(raw.version, 2);
  assert.ok(!JSON.stringify(raw).includes(helpers.OWNER.password), 'no password on disk');
  assert.equal(raw.password, undefined);
  assert.equal(Buffer.from(raw.srp.verifier, 'base64').length, 256);
  assert.equal(await store.checkPassword(helpers.OWNER.password), true);
  assert.equal(await store.checkPassword('nope-nope'), false);
  assert.equal(store.emailMatches(' OWNER@Gmail.com '), true);
  assert.equal(maskEmail('owner@gmail.com'), 'ow•••@gmail.com');
  assert.equal(maskEmail('al@x.io'), 'a•••@x.io');
  // Made-up salts for wrong emails: the same every time for an email, different per email.
  assert.deepEqual(store.fakeSalt('me@gmail.com'), store.fakeSalt(' ME@gmail.com '));
  assert.notDeepEqual(store.fakeSalt('me@gmail.com'), store.fakeSalt('you@gmail.com'));
  assert.equal(store.fakeSalt('me@gmail.com').length, store.srpRecord.salt.length);

  const s2 = new AccountStore({ dir, now: () => now });
  const key = parseDeviceKey(helpers.newDevice().publicKey);
  const device = s2.addDevice('School Chromebook', key);
  const reloaded = new AccountStore({ dir, now: () => now });
  assert.deepEqual(reloaded.findDevice(device.id).publicKey, key);
  assert.equal(s2.findDevice('nope'), null);
  assert.equal(JSON.stringify(s2.publicInfo()).includes('publicKey'), false);
  now += 31 * 86_400_000;
  assert.equal(s2.findDevice(device.id), null, 'remembered devices expire after 30 days');
  assert.equal(s2.publicInfo().devices.length, 0);
  const again = s2.addDevice('Phone', key);
  s2.setPassword(s2.srpRecord);
  assert.equal(s2.findDevice(again.id), null, 'a password change signs remembered devices out');
  s2.delete();
  assert.equal(fs.existsSync(path.join(dir, 'account.json')), false);
  assert.equal(await s2.checkPassword(helpers.OWNER.password), false);
});

test('version 1 accounts load, wait for the upgrade, then save as version 2', async () => {
  const dir = helpers.tempDataDir();
  const old = await auth.hashPasswordAsync(helpers.OWNER.password);
  fs.writeFileSync(path.join(dir, 'account.json'), JSON.stringify({
    version: 1, email: helpers.OWNER.email, computerName: 'Old PC', mail: null, createdAt: 1,
    password: { salt: old.salt.toString('base64'), hash: old.hash.toString('base64') },
    devices: [{ id: 'x', name: 'Old token device', tokenHash: 'ab'.repeat(32), createdAt: 1, lastUsedAt: 1, expiresAt: Date.now() + 1e9 }],
  }));
  const store = new AccountStore({ dir, iterations: helpers.TEST_ITERATIONS });
  assert.equal(store.exists, true);
  assert.equal(store.needsUpgrade, true);
  assert.equal(store.publicInfo().devices.length, 0, 'old token devices are dropped');
  assert.equal(await store.checkPassword(helpers.OWNER.password), true, 'the old hash still checks the password');
  assert.equal(await store.checkPassword('wrong-one'), false);
  store.upgrade(await makeRecord(helpers.OWNER.password, { iterations: helpers.TEST_ITERATIONS }));
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'account.json'), 'utf8'));
  assert.equal(raw.version, 2);
  assert.equal(raw.password, undefined, 'the old hash is gone');
  const again = new AccountStore({ dir });
  assert.equal(again.needsUpgrade, false);
  assert.equal(await again.checkPassword(helpers.OWNER.password), true);
});

// ---- the password sign-in (SRP-6a) shared by the Chromebook app and the laptop
const loadSrp = () => import('../public/js/srp.js');

test('SRP math matches the RFC 5054 test vector', async () => {
  const srp = await loadSrp();
  const h = (s) => BigInt(`0x${s.replace(/\s+/g, '')}`);
  const G1024 = srp.makeGroup(`EEAF0AB9 ADB38DD6 9C33F80A FA8FC5E8 60726187 75FF3C0B 9EA2314C 9C256576 D674DF74 96EA81D3 383B4813 D692C6E0 E0D5D8E2 50B98BE4
    8E495C1D 6089DAD1 5DC7D7B4 6154D6B6 CE8EF4AD 69B15D49 82559B29 7BCF1885 C529F566 660E57EC 68EDBC3C 05726CC0 2FD4CBF4 976EAA9A FD5138FE 8376435B 9FC61D2F C0EB06E3`, 2, 'SHA-1');
  const V = {
    s: 'BEB25379 D1A8581E B5A72767 3A2441EE', k: '7556AA04 5AEF2CDD 07ABAF0F 665C3E81 8913186F', x: '94B7555A ABE9127C C58CCF49 93DB6CF8 4D16C124',
    v: '7E273DE8 696FFC4F 4E337D05 B4B375BE B0DDE156 9E8FA00A 9886D812 9BADA1F1 822223CA 1A605B53 0E379BA4 729FDC59 F105B478 7E5186F5 C671085A 1447B52A 48CF1970 B4FB6F84 00BBF4CE BFBB1681 52E08AB5 EA53D15C 1AFF87B2 B9DA6E04 E058AD51 CC72BFC9 033B564E 26480D78 E955A5E2 9E7AB245 DB2BE315 E2099AFB',
    a: '60975527 035CF2AD 1989806F 0407210B C81EDC04 E2762A56 AFD529DD DA2D4393', b: 'E487CB59 D31AC550 471E81F0 0F6928E0 1DDA08E9 74A004F4 9E61F5D1 05284D20',
    A: '61D5E490 F6F1B795 47B0704C 436F523D D0E560F0 C64115BB 72557EC4 4352E890 3211C046 92272D8B 2D1A5358 A2CF1B6E 0BFCF99F 921530EC 8E393561 79EAE45E 42BA92AE ACED8251 71E1E8B9 AF6D9C03 E1327F44 BE087EF0 6530E69F 66615261 EEF54073 CA11CF58 58F0EDFD FE15EFEA B349EF5D 76988A36 72FAC47B 0769447B',
    B: 'BD0C6151 2C692C0C B6D041FA 01BB152D 4916A1E7 7AF46AE1 05393011 BAF38964 DC46A067 0DD125B9 5A981652 236F99D9 B681CBF8 7837EC99 6C6DA044 53728610 D0C6DDB5 8B318885 D7D82C7F 8DEB75CE 7BD4FBAA 37089E6F 9C6059F3 88838E7A 00030B33 1EB76840 910440B1 B27AAEAE EB4012B7 D7665238 A8E3FB00 4B117B58',
    u: 'CE38B959 3487DA98 554ED47D 70A7AE5F 462EF019',
    S: 'B0DC82BA BCF30674 AE450C02 87745E79 90A3381F 63B387AA F271A10D 233861E3 59B48220 F7C4693C 9AE12B0A 6F67809F 0876E2D0 13800D6C 41BB59B6 D5979B5C 00A172B4 A2A5903A 0BDCAF8A 709585EB 2AFAFA8F 3499B200 210DCC1F 10EB3394 3CD67FC8 8A2F39A4 BE5BEC4E C0A3212D C346D7E4 74B29EDE 8A469FFE CA686E5A',
  };
  const salt = srp.toBytes(h(V.s), 16);
  const x = srp.toBigInt(await srp.digest('SHA-1', salt, await srp.digest('SHA-1', 'alice:password123')));
  assert.equal(x, h(V.x));
  assert.equal(await srp.computeK(G1024), h(V.k));
  const v = srp.verifierOf(G1024, x);
  assert.equal(v, h(V.v));
  const A = srp.modPow(G1024.g, h(V.a), G1024.N);
  assert.equal(A, h(V.A));
  const B = await srp.serverPublic(G1024, v, h(V.b));
  assert.equal(B, h(V.B));
  assert.equal(await srp.computeU(G1024, A, B), h(V.u));
  assert.equal(await srp.clientSecret(G1024, { a: h(V.a), A, B, x }), h(V.S));
  assert.equal(await srp.serverSecret(G1024, { A, B, b: h(V.b), v }), h(V.S));
});

test('SRP sign-in: both sides agree only with the right password and the same address', async () => {
  const srp = await loadSrp();
  const iterations = srp.MIN_ITERATIONS;
  const rec = await srp.makeVerifier('correct horse', { iterations });
  const email = 'owner@gmail.com';
  const run = async (password, { clientHost = 'pc.trycloudflare.com', serverHost = clientHost } = {}) => {
    const c = srp.clientStart();
    const s = await srp.serverStart(rec.verifier);
    const x = await srp.deriveX(password, rec.salt, iterations);
    const mine = await srp.clientProofs({ a: c.a, A: c.A, x, B: s.Bbytes, salt: rec.salt, email, host: clientHost });
    const theirs = await srp.serverProofs({ A: c.Abytes, b: s.b, B: s.B, v: s.v, salt: rec.salt, email: ` ${email.toUpperCase()}`, host: serverHost });
    return { mine, theirs };
  };
  const ok = await run('correct horse');
  assert.ok(srp.equalBytes(ok.mine.M1, ok.theirs.M1));
  assert.ok(srp.equalBytes(ok.mine.M2, ok.theirs.M2));
  assert.ok(srp.equalBytes(ok.mine.resumeKey, ok.theirs.resumeKey));
  const wrong = await run('wrong horse');
  assert.ok(!srp.equalBytes(wrong.mine.M1, wrong.theirs.M1));
  assert.ok(!srp.equalBytes(wrong.mine.M2, wrong.theirs.M2), 'a laptop without the verifier cannot answer');
  const relayed = await run('correct horse', { clientHost: 'evil.example', serverHost: 'pc.trycloudflare.com' });
  assert.ok(!srp.equalBytes(relayed.mine.M1, relayed.theirs.M1), 'proofs made for another address do not match');
  // Unicode passwords are normalized the same way on both sides.
  const nfc = await srp.makeVerifier('caf\u00e9-pass', { iterations, salt: rec.salt });
  const nfd = await srp.makeVerifier('cafe\u0301-pass', { iterations, salt: rec.salt });
  assert.deepEqual(nfc.verifier, nfd.verifier);
});

test('SRP rejects bad public values and odd password settings', async () => {
  const srp = await loadSrp();
  for (const X of [0n, srp.GROUP.N, srp.GROUP.N * 2n, -1n]) assert.throws(() => srp.checkPublic(srp.GROUP, X));
  const c = srp.clientStart();
  await assert.rejects(srp.clientProofs({ a: c.a, A: c.A, x: 5n, B: srp.toBytes(0n, srp.GROUP.len), salt: new Uint8Array(16), email: 'a@b.c', host: 'h' }));
  await assert.rejects(srp.serverProofs({ A: srp.toBytes(srp.GROUP.N - 0n, srp.GROUP.len + 1), b: 1n, B: 2n, v: 3n, salt: new Uint8Array(16), email: 'a@b.c', host: 'h' }));
  for (const n of [1000, srp.MIN_ITERATIONS - 1, srp.MAX_ITERATIONS + 1, 1.5, '600000']) {
    await assert.rejects(srp.deriveX('pw', new Uint8Array(16), n), /password settings/);
  }
  assert.throws(() => srp.fromB64(srp.toB64(new Uint8Array(31)), 32));
  assert.throws(() => srp.fromB64('not base64!!'));
});

test('remembered-device keys: P-256 only, signatures bound to one sign-in', async () => {
  const srp = await loadSrp();
  const device = helpers.newDevice();
  const key = parseDeviceKey(device.publicKey);
  assert.ok(key);
  const M2 = srp.randomBytes(32);
  const sig = Buffer.from(device.sign(srp.deviceMessage(M2)), 'base64');
  assert.equal(sig.length, 64);
  assert.equal(verifyDeviceSignature(key, srp.deviceMessage(M2), sig), true);
  assert.equal(verifyDeviceSignature(key, srp.deviceMessage(srp.randomBytes(32)), sig), false, 'useless for any other sign-in');
  assert.equal(verifyDeviceSignature(parseDeviceKey(helpers.newDevice().publicKey), srp.deviceMessage(M2), sig), false);
  const crypto = require('crypto');
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const k1 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  for (const bad of [rsa, k1, 'AAAA', '', null, 'x'.repeat(1000)]) assert.equal(parseDeviceKey(bad), null);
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
