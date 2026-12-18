'use strict';
// End-to-end test: real Chromium host + real Chromium client + real server.
// Video, the data channels and the whole input path are exercised; the
// dry-run backend records what would be injected into Windows.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { chromium } = require('playwright');
const { start } = require('../server/index');
const { DryRunBackend } = require('../server/backends/dryrun');
const { AccountStore } = require('../server/account');
const { WebSocketServer } = require('ws');
const { OWNER, TEST_ITERATIONS, fakeMailer, startFakeSmtp, tempDataDir, accountStore } = require('./helpers');

const SHOTS = process.env.SHOT_DIR || '';
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

// Types an emailed code into the six code boxes.
async function typeCode(page, boxes, code) {
  await page.click(`${boxes} input:first-child`);
  await page.keyboard.type(code);
}

// The remembered-device keys the app keeps in IndexedDB (never the private key's bytes).
const deviceKeys = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const r = indexedDB.open('chicken-remote', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('devices');
  r.onerror = () => reject(r.error);
  r.onsuccess = () => {
    const db = r.result;
    const all = db.transaction('devices').objectStore('devices').getAll();
    all.onsuccess = () => {
      db.close();
      resolve(all.result.map((d) => ({ id: d.id, type: d.privateKey.type, extractable: d.privateKey.extractable, alg: d.privateKey.algorithm.namedCurve })));
    };
  };
}));

// Everything the page sends over its WebSockets.
function recordFrames(page) {
  const sent = [];
  page.on('websocket', (ws) => ws.on('framesent', (f) => sent.push(String(f.payload))));
  return sent;
}

async function waitFor(fn, { timeout = 15000, interval = 100, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${message}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

test('account + email code sign-in, streaming, input, quality and reconnect end to end', { timeout: 150000 }, async () => {
  const backend = new DryRunBackend();
  // A real SMTP conversation: the host panel is set up to send through this local server.
  const smtp = await startFakeSmtp();
  const app = start({
    publicPort: 0, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    backend, log: () => {}, stunUrls: [], accounts: new AccountStore({ dir: tempDataDir(), iterations: TEST_ITERATIONS }),
  });
  const { publicPort, hostPort } = await app.ready;
  const browser = await chromium.launch({
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });
  const errors = [];
  try {
    const hostCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const clientCtx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const host = await hostCtx.newPage();
    const client = await clientCtx.newPage();
    const clientFrames = recordFrames(client);
    for (const [name, p] of [['host', host], ['client', client]]) {
      p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
      p.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
    }

    // ---- first run: create the account and verify the email
    await host.goto(`http://localhost:${hostPort}/?testpattern`);
    await host.waitForSelector('#setup-form:not([hidden])');
    await host.fill('#host-name', OWNER.computerName);
    await host.fill('#acct-email', OWNER.email);
    await host.fill('#acct-password', OWNER.password);
    await host.fill('#acct-password2', 'something-else');
    await host.click('#setup-submit');
    assert.match(await host.textContent('#setup-error'), /different/);
    await host.fill('#acct-password2', OWNER.password);
    await host.click('#setup-submit');
    assert.match(await host.textContent('#setup-error'), /app password/, 'Gmail needs an app password');
    await host.click('#setup-mail details summary');
    await host.check('#setup-mail [data-f=custom]');
    await host.fill('#setup-mail [data-f=host]', '127.0.0.1');
    await host.fill('#setup-mail [data-f=port]', String(smtp.port));
    await host.selectOption('#setup-mail [data-f=security]', 'none');
    await host.fill('#setup-mail [data-f=from]', 'chicken@test.local');
    await shot(host, 'host-setup');
    await host.click('#setup-submit');
    await host.waitForSelector('#verify-form:not([hidden])');
    const verifyMail = await smtp.next();
    assert.deepEqual(verifyMail.to, [OWNER.email]);
    assert.match(verifyMail.subject, /verification code/i);
    assert.match(await host.textContent('#verify-email'), /^ow•+@gmail\.com$/);
    await shot(host, 'host-verify');
    await typeCode(host, '#verify-code', verifyMail.code === '000000' ? '111111' : '000000');
    await host.waitForSelector('#verify-error:not(:empty)');
    assert.match(await host.textContent('#verify-error'), /isn't right/);
    await typeCode(host, '#verify-code', verifyMail.code);
    await host.waitForSelector('#setup-done:not([hidden])');
    await host.waitForSelector('#room-view:not([hidden])');
    assert.equal(app.accounts.email, OWNER.email, 'account saved');
    const code = (await host.textContent('#room-code')).trim();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    await shot(host, 'host-room');

    // ---- client dashboard + wrong password (no email is sent)
    await client.goto(`http://127.0.0.1:${publicPort}/`);
    await client.waitForFunction(() => document.querySelector('#st-server').textContent === 'Online');
    assert.equal(await client.getAttribute('.bg-fx', 'data-state'), 'running', 'animated background on the dashboard');
    assert.equal(await client.locator('.bg-fx canvas').count(), 1);
    assert.match(await client.textContent('#view-dashboard'), /Made by Gracco/);
    assert.match(await host.textContent('body'), /Made by Gracco/);
    await shot(client, 'client-dashboard');
    await client.click('#btn-join');
    await client.fill('#j-code', code.replace('-', '').toLowerCase());
    assert.equal(await client.inputValue('#j-code'), code, 'code auto-formats');
    await client.fill('#j-email', OWNER.email);
    await client.fill('#j-password', 'wrong-password');
    await client.click('#j-submit');
    await client.waitForSelector('#join-error .alert');
    assert.match(await client.textContent('#join-error'), /incorrect/);
    assert.equal(smtp.messages.length, 1, 'no code for a wrong password');

    // ---- right password -> code emailed -> wrong code -> right code -> waits for approval
    await client.fill('#j-password', OWNER.password);
    await client.fill('#j-name', 'Test Chromebook');
    await client.click('#j-submit');
    await client.waitForSelector('#view-code:not([hidden])');
    const signInMail = await smtp.next();
    assert.match(signInMail.subject, /sign-in code/i);
    assert.match(signInMail.text, /Test Chromebook/);
    await client.waitForSelector('#code-sending', { state: 'hidden' });
    assert.match(await client.textContent('#code-email'), /^ow•+@gmail\.com$/);
    await shot(client, 'client-code');
    await typeCode(client, '#code-boxes', signInMail.code === '000000' ? '111111' : '000000');
    await client.waitForSelector('#code-error:not(:empty)');
    assert.match(await client.textContent('#code-error'), /4 tries left/);
    await client.check('#code-remember');
    await typeCode(client, '#code-boxes', signInMail.code);
    await client.waitForFunction(() => /approve/.test(document.querySelector('#connecting-title').textContent));
    assert.match(await client.textContent('#connecting-steps'), /Email code verified/);
    await shot(client, 'client-waiting');

    // ---- host approves (starts capture in the same click)
    await host.waitForSelector('#request-modal:not([hidden])');
    assert.equal(await host.textContent('#req-name'), 'Test Chromebook');
    assert.match(await host.textContent('#req-verified'), /Email code verified/);
    await shot(host, 'host-request');
    // Approve starts disabled (a stray key can't approve) and nothing in the dialog has focus.
    assert.equal(await host.isDisabled('#req-approve'), true);
    assert.equal(await host.evaluate(() => document.activeElement.id), 'req-dialog');
    await host.keyboard.press('Enter');
    await host.keyboard.press('Space');
    await host.waitForTimeout(300);
    assert.equal(await host.isVisible('#request-modal'), true, 'keys did not approve');
    await host.click('#req-approve'); // waits until it is enabled
    await host.waitForSelector('#control-banner:not([hidden])');

    // ---- "Remember this Chromebook": a non-extractable key in the browser, its public half on the laptop
    await waitFor(async () => (await deviceKeys(client)).length === 1, { message: 'device key saved' });
    const [key] = await deviceKeys(client);
    assert.deepEqual({ type: key.type, extractable: key.extractable, alg: key.alg }, { type: 'private', extractable: false, alg: 'P-256' });
    assert.deepEqual(app.accounts.publicInfo().devices.map((d) => d.name), ['Test Chromebook']);
    assert.equal(app.accounts.findDevice(key.id).name, 'Test Chromebook');
    await host.waitForSelector('#device-list .device-row');
    // The password never left the page, and the page doesn't keep it.
    assert.ok(clientFrames.length > 5);
    assert.equal(clientFrames.filter((f) => f.includes(OWNER.password) || f.includes('wrong-password')).length, 0, 'password never sent');
    assert.equal(await client.evaluate((pw) => JSON.stringify({ ...localStorage, ...sessionStorage }).includes(pw) ||
      JSON.stringify(window.__client.creds, (k, v) => (typeof v === 'bigint' ? v.toString(16) : v)).includes(pw), OWNER.password), false, 'password not kept');
    assert.equal(await client.evaluate(() => typeof window.__client.creds?.x?.value), 'bigint', 'only the derived secret is kept, for re-joins');

    // ---- video arrives and keeps playing
    await client.waitForFunction(() => {
      const v = document.querySelector('#video');
      return v.videoWidth > 0 && !v.paused;
    }, null, { timeout: 20000 });
    const frames1 = await client.evaluate(() => document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames);
    await client.waitForTimeout(1500);
    const frames2 = await client.evaluate(() => document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames);
    assert.ok(frames2 > frames1 + 20, `frames advancing (${frames1} -> ${frames2})`);
    await client.waitForFunction(() => /FPS/.test(document.querySelector('#stats-overlay').textContent) &&
      /Ping\s*\d+ ms/.test(document.querySelector('#stats-overlay').textContent), null, { timeout: 10000 });
    // Auto codec: H.264, unless software H.264 couldn't keep up and the host moved to VP8.
    const codec = await client.evaluate(() => window.__client.lastStats?.codec);
    const movedToVp8 = await host.evaluate(() => window.__host.softwareH264);
    assert.equal(codec, movedToVp8 ? 'VP8' : 'H264', 'H.264 first');
    // The picture is sized for the Chromebook's screen from the first frame.
    assert.deepEqual(await host.evaluate(() => window.__host.quality.screen), await client.evaluate(() => ({ w: Math.round(screen.width * devicePixelRatio), h: Math.round(screen.height * devicePixelRatio) })));
    assert.ok(backend.history.includes('O 1'), 'host overlay turned on');
    await client.evaluate(() => { document.querySelector('#hud').classList.remove('hide'); });
    // Numbers from the laptop are shown as text, never as page markup.
    await host.evaluate(() => window.__host.channels.reliable.send(JSON.stringify({
      type: 'host-stats', encoder: '<img id=pwn1 src=x>', tier: { fps: '<img id=pwn2 src=x onerror="window.pwned=1">', height: 720 } })));
    await client.waitForTimeout(1500);
    assert.equal(await client.locator('#pwn1, #pwn2').count(), 0);
    assert.equal(await client.evaluate(() => window.pwned), undefined);
    // The animated background stays out of the way while streaming, on both sides.
    await client.waitForFunction(() => document.querySelector('.bg-fx').dataset.state === 'paused');
    await host.waitForFunction(() => document.querySelector('.bg-fx').dataset.state === 'paused');
    await shot(client, 'client-stream');
    await shot(host, 'host-active');
    // ---- keyboard
    await client.focus('#video');
    await client.keyboard.down('w');
    await client.keyboard.down('Shift');
    await client.keyboard.press('Space');
    await client.keyboard.up('Shift');
    await client.keyboard.up('w');
    await waitFor(() => backend.history.includes('K 17 0 0'), { message: 'W key up' });
    const keys = backend.history.filter((l) => l.startsWith('K'));
    assert.deepEqual(keys.slice(0, 6), ['K 17 0 1', 'K 42 0 1', 'K 57 0 1', 'K 57 0 0', 'K 42 0 0', 'K 17 0 0']);

    // ---- relative mouse (game mode): drive the capture object directly, since
    // headless Chromium cannot grant real pointer lock.
    await client.evaluate(() => { const i = window.__client.input; i.dx = 15; i.dy = -7; i._flushMotion(); });
    await waitFor(() => backend.history.includes('M 15 -7'), { message: 'relative move' });

    // ---- desktop mode: absolute pointer + clicks + wheel
    await client.evaluate(() => document.querySelector('#hud-mode').click());
    const box = await client.locator('#video').boundingBox();
    await client.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await client.mouse.down({ button: 'right' });
    await client.mouse.up({ button: 'right' });
    await client.mouse.wheel(0, 100);
    await waitFor(() => backend.history.includes('B 2 0') && backend.history.some((l) => l.startsWith('W ')), { message: 'click + wheel' });
    const abs = backend.history.filter((l) => l.startsWith('A '));
    assert.ok(abs.length > 0);
    const [, ax, ay] = abs.at(-1).split(' ').map(Number);
    assert.ok(Math.abs(ax - 32768) < 1500 && Math.abs(ay - 32768) < 1500, `centered absolute move (${ax},${ay})`);
    assert.ok(backend.history.includes('W -120'));

    // ---- blur releases held keys
    await client.keyboard.down('a');
    await waitFor(() => backend.history.includes('K 30 0 1'), { message: 'A down' });
    await client.evaluate(() => window.dispatchEvent(new Event('blur')));
    await waitFor(() => backend.history.includes('K 30 0 0'), { message: 'A released on blur' });
    await client.keyboard.up('a');

    // ---- quality change reaches the host encoder
    await client.evaluate(() => {
      const s = document.querySelector('#q-res'); s.value = '540p'; s.dispatchEvent(new Event('change'));
      const f = document.querySelector('#q-fps'); f.value = '30'; f.dispatchEvent(new Event('change'));
      const b = document.querySelector('#q-bitrate'); b.value = '3000'; b.dispatchEvent(new Event('change'));
    });
    await host.waitForFunction(() => {
      const enc = window.__host.videoSender?.getParameters().encodings[0];
      return enc && Math.abs(enc.scaleResolutionDownBy - 720 / 540) < 0.01 && enc.maxFramerate === 30 && enc.maxBitrate === 3000000;
    }, null, { timeout: 10000 });
    await client.waitForFunction(() => window.__client.lastStats?.height === 540, null, { timeout: 15000 });

    // ---- codec picked on the Chromebook: the laptop renegotiates the same connection
    const pcBefore = await host.evaluate(() => window.__host.pcId);
    const [pick, want] = codec === 'VP8' ? ['h264', 'H264'] : ['vp8', 'VP8'];
    await client.evaluate((v) => { const c = document.querySelector('#q-codec'); c.value = v; c.dispatchEvent(new Event('change')); }, pick);
    await client.waitForFunction((w) => window.__client.lastStats?.codec === w, want, { timeout: 15000 });
    assert.equal(await host.evaluate(() => window.__host.pcId), pcBefore, 'same peer connection');
    assert.equal(await host.evaluate(() => {
      const enc = window.__host.videoSender.getParameters().encodings[0];
      return Math.abs(enc.scaleResolutionDownBy - 720 / 540) < 0.01 && enc.maxFramerate === 30 && enc.maxBitrate === 3000000;
    }), true, 'quality settings kept across the codec change');
    await client.waitForFunction(() => window.__client.lastStats?.height === 540, null, { timeout: 15000 });

    // ---- signaling drop: stream keeps running, the session resumes on a new connection
    const sessionId = app.hub.session.id;
    await client.evaluate(() => { window.__oldConn = window.__client.conn; window.__client.ws.close(); });
    await client.waitForFunction(() => window.__client.conn && window.__client.conn !== window.__oldConn &&
      window.__client.conn.stage === 'session' && window.__client.conn.proven, null, { timeout: 10000 });
    assert.equal(app.hub.session.id, sessionId);
    assert.equal(await client.evaluate(() => window.__client.pc.connectionState), 'connected');

    // ---- peer connection loss: client asks for a fresh connection and recovers
    const oldPcId = await host.evaluate(() => window.__host.pcId);
    await client.evaluate(() => {
      // Kill the peer connection, then do what the recovery timer does after a failure.
      const c = window.__client;
      c.pc.close();
      c.ws.send(JSON.stringify({ type: 'signal', data: { kind: 'need-offer' } }));
    });
    await host.waitForFunction((id) => window.__host.pcId > id, oldPcId, { timeout: 10000 });
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected', null, { timeout: 20000 });

    // ---- host ends the session
    await host.click('#end-session');
    await client.waitForSelector('#view-dashboard:not([hidden])');
    assert.match(await client.textContent('#dash-alerts'), /host ended/);
    await client.waitForFunction(() => document.querySelector('.bg-fx').dataset.state === 'running');
    assert.ok(backend.history.includes('O 0'), 'overlay off');
    assert.match(await client.textContent('#recent-list'), new RegExp(code));

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.stop();
    await smtp.close();
  }
});

test('host restart: a remembered Chromebook signs in again without a code; responsive layout', { timeout: 120000 }, async () => {
  const backend = new DryRunBackend();
  const mailer = fakeMailer();
  const app = start({
    publicPort: 0, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    backend, log: () => {}, stunUrls: [], accounts: await accountStore(), mailer,
  });
  const { publicPort, hostPort } = await app.ready;
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const errors = [];
  try {
    const host = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    // Chromebook-sized, then phone-sized client
    const clientCtx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const client = await clientCtx.newPage();
    for (const [n, p] of [['host', host], ['client', client]]) p.on('pageerror', (e) => errors.push(`${n}: ${e.message}`));

    // The account already exists, so the room opens by itself.
    await host.goto(`http://localhost:${hostPort}/?testpattern`);
    await host.waitForSelector('#room-view:not([hidden])');
    const code = (await host.textContent('#room-code')).trim();

    const approveNext = async () => {
      await host.waitForSelector('#request-modal:not([hidden])', { timeout: 15000 });
      await host.click('#req-approve');
    };
    await client.goto(`http://127.0.0.1:${publicPort}/`);
    await client.click('#btn-join');
    await client.fill('#j-code', code);
    await client.fill('#j-email', OWNER.email.toUpperCase());
    await client.fill('#j-password', OWNER.password);
    await client.click('#j-submit');
    await client.waitForSelector('#view-code:not([hidden])');
    await client.check('#code-remember');
    await typeCode(client, '#code-boxes', (await mailer.next()).code);
    await approveNext();
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected', null, { timeout: 20000 });
    const emailsSent = mailer.sent.length;

    // Settings panel screenshot
    await client.evaluate(() => document.querySelector('#hud-settings').click());
    await client.waitForTimeout(1200);
    await shot(client, 'client-settings');
    await client.evaluate(() => document.querySelector('#hud-settings').click());

    // Host panel goes away (tab closed / reloaded)
    await host.goto('about:blank');
    await client.waitForFunction(() => /Host went offline/.test(document.querySelector('#reconnect-title').textContent) ||
      /Host went offline/.test(document.querySelector('#connecting-title').textContent), null, { timeout: 10000 });
    await shot(client, 'client-host-offline');

    // Host comes back; the client's automatic sign-in uses its trusted-device token (no email code)
    await host.goto(`http://localhost:${hostPort}/?testpattern`);
    await host.waitForSelector('#room-view:not([hidden])');
    assert.equal((await host.textContent('#room-code')).trim(), code, 'room survives host panel reload');
    await host.waitForSelector('#request-modal:not([hidden])', { timeout: 15000 });
    assert.match(await host.textContent('#req-verified'), /Trusted device/);
    await host.click('#req-approve');
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected' &&
      document.querySelector('#video').videoWidth > 0, null, { timeout: 20000 });
    assert.equal(await client.isHidden('#reconnect'), true);
    assert.equal(mailer.sent.length, emailsSent, 'no email code for a trusted device');

    // Removing the device on the laptop means the next sign-in needs a code again
    await host.click('#device-list [data-remove]');
    await host.waitForSelector('#devices-empty:not([hidden])');
    assert.equal(app.accounts.publicInfo().devices.length, 0);

    // Responsive: small screen dashboard
    await client.evaluate(() => document.querySelector('#hud-disconnect').click());
    await client.setViewportSize({ width: 390, height: 844 });
    await client.waitForSelector('#view-dashboard:not([hidden])');
    const overflow = await client.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, 'no horizontal scrolling on a phone-sized screen');
    // "Reduce motion" turns the background into a still picture, and back.
    await client.emulateMedia({ reducedMotion: 'reduce' });
    await client.waitForFunction(() => document.querySelector('.bg-fx').dataset.state === 'still');
    await client.emulateMedia({ reducedMotion: 'no-preference' });
    await client.waitForFunction(() => document.querySelector('.bg-fx').dataset.state === 'running');
    await client.click('#btn-join');
    await shot(client, 'client-mobile-join');
    assert.equal(await client.inputValue('#j-email'), OWNER.email.toUpperCase(), 'email remembered');
    await client.fill('#j-code', code);
    await client.fill('#j-password', OWNER.password);
    await client.click('#j-submit');
    await client.waitForSelector('#view-code:not([hidden])');
    assert.equal(mailer.sent.length, emailsSent + 1, 'a removed device gets an email code again');
    await client.click('#code-cancel');
    await client.waitForSelector('#view-dashboard:not([hidden])');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.stop();
  }
});

// ---------------------------------------------------------------------------
// The GitHub Pages website, exactly as used in production: the site is served
// over HTTPS as elproramen-blip.github.io and the laptop is reached through a
// "trycloudflare" address over WSS. Both host names are mapped to local test
// servers with a self-signed certificate.
//   SITE_IMG_DIR=site/img npm run test:e2e   also regenerates the site screenshots
const fs = require('fs');
const os = require('os');
const https = require('https');
const { execFileSync } = require('child_process');

const TUNNEL_NAME = 'seasonal-deck-organisms-sf';
const TUNNEL_HOST = `${TUNNEL_NAME}.trycloudflare.com`;
const PAGES_HOST = 'elproramen-blip.github.io';
const SITE_IMG_DIR = process.env.SITE_IMG_DIR ? path.resolve(process.env.SITE_IMG_DIR) : '';

function selfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', `subjectAltName=DNS:${TUNNEL_HOST},DNS:${PAGES_HOST},DNS:localhost`,
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  return { cert: path.join(dir, 'cert.pem'), key: path.join(dir, 'key.pem') };
}

// Mimics GitHub Pages: docs/ served under /input-buffer/.
function pagesServer(tls, port, addr) {
  const docs = path.resolve(__dirname, '..', '..', 'docs');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2' };
  const server = https.createServer({ cert: fs.readFileSync(tls.cert), key: fs.readFileSync(tls.key) }, (req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'https://x').pathname);
    if (p === '/input-buffer') { res.writeHead(301, { Location: '/input-buffer/' }); return res.end(); }
    if (!p.startsWith('/input-buffer/')) { res.writeHead(404); return res.end(); }
    p = p.slice('/input-buffer'.length);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(docs, p);
    if (!file.startsWith(docs + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, addr, () => resolve(server)); });
}

// Prefer the real URL shape (https://user.github.io/repo/ on port 443) using a second loopback
// address, since 127.0.0.1:443 is taken by the "tunnel"; fall back to port 8443.
async function listenPages(tls) {
  let last;
  for (const [addr, port] of [['127.0.0.2', 443], ['127.0.0.1', 8443]]) {
    try { return { server: await pagesServer(tls, port, addr), addr, port }; } catch (err) { last = err; }
  }
  throw last;
}

test('GitHub Pages website: landing page, computer address over wss, link prefill, reload resume', { timeout: 150000 }, async (t) => {
  let tls;
  try { tls = selfSignedCert(); } catch { return t.skip('openssl not available'); }
  const backend = new DryRunBackend();
  const mailer = fakeMailer();
  // The "tunnel" side: the real public server with TLS on 443.
  const app = start({
    publicPort: 443, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    backend, log: () => {}, stunUrls: [], tlsCert: tls.cert, tlsKey: tls.key,
    accounts: await accountStore(), mailer,
  });
  let pages, pagesAddr, pagesPort;
  try {
    await app.ready;
    ({ server: pages, addr: pagesAddr, port: pagesPort } = await listenPages(tls));
  } catch (err) {
    await app.stop().catch(() => {});
    return t.skip(`cannot listen on 443/8443 (${err.code || err.message})`);
  }
  const siteBase = `https://${PAGES_HOST}${pagesPort === 443 ? '' : `:${pagesPort}`}/input-buffer/`;
  app.hub.urls = () => ({ lan: [], tunnel: `https://${TUNNEL_HOST}`, site: siteBase });

  // Talk to the mapped hosts directly, never through an HTTP(S) proxy from the environment.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/_proxy$/i.test(k)) delete env[k];
  const browser = await chromium.launch({
    env,
    args: ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-proxy-server',
      '--ignore-certificate-errors', '--disable-features=UseDnsHttpsSvcb,EncryptedClientHello',
      `--host-resolver-rules=MAP ${TUNNEL_HOST} 127.0.0.1,MAP ${PAGES_HOST} ${pagesAddr}`],
  });
  const scale = SITE_IMG_DIR ? 2 : 1;
  const errors = [];
  try {
    const host = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: scale })).newPage();
    const client = await (await browser.newContext({ viewport: { width: 1366, height: 768 }, deviceScaleFactor: scale, ignoreHTTPSErrors: true })).newPage();
    for (const [n, p] of [['host', host], ['client', client]]) {
      p.on('pageerror', (e) => errors.push(`${n}: ${e.message}`));
      p.on('console', (m) => {
        if (m.type() !== 'error') return;
        if (SITE_IMG_DIR && /Failed to load resource/.test(m.text())) return; // screenshots don't exist yet
        errors.push(`${n} console: ${m.text()}`);
      });
    }
    const jpg = (page, name) => SITE_IMG_DIR && page.screenshot({ path: path.join(SITE_IMG_DIR, `${name}.jpg`), type: 'jpeg', quality: 80 });

    // ---- laptop: room + computer address + Chromebook link
    await host.goto(`http://localhost:${app.config.hostPort}/?testpattern`);
    await host.waitForSelector('#address-block:not([hidden])');
    await host.click('#btn-rename');
    await host.fill('#rename-input', 'Acer Nitro V 15');
    await host.click('#rename-submit');
    await host.waitForFunction(() => document.querySelector('#room-host-name').textContent === 'Acer Nitro V 15');
    assert.equal(await host.textContent('#computer-address'), TUNNEL_NAME);
    const code = (await host.textContent('#room-code')).trim();
    const link = await host.evaluate(() => window.__host.chromebookLink());
    assert.equal(link, `${siteBase}app/#server=${TUNNEL_NAME}&code=${code}`);

    // ---- landing page on "GitHub Pages"
    await client.goto(siteBase);
    assert.match(await client.title(), /Chicken Remote/);
    const h1Size = await client.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.hero h1')).fontSize));
    assert.ok(h1Size > 30, 'site.css applied');
    assert.equal(await client.evaluate(() => document.documentElement.classList.contains('js')), true, 'site.js runs under the CSP');
    assert.equal(await client.getAttribute('.bg-fx', 'data-state'), 'running', 'animated background runs under the CSP');
    const floorClear = await client.evaluate(() =>
      document.querySelector('.bg-floor').getBoundingClientRect().top >= document.querySelector('.hero .fine').getBoundingClientRect().bottom);
    assert.ok(floorClear, 'the neon floor starts below the hero text');
    assert.match(await client.textContent('.site-footer'), /Made by Gracco/);
    await client.evaluate(() => document.getElementById('faq').scrollIntoView());
    await client.waitForFunction(() => document.querySelector('#faq .sr').classList.contains('in'));
    assert.equal(await client.evaluate(() => document.fonts.check('700 20px "Space Grotesk"')), true, 'web fonts load');
    if (!SITE_IMG_DIR) {
      const broken = await client.evaluate(async () => {
        const imgs = [...document.images];
        for (const i of imgs) i.loading = 'eager';
        await Promise.all(imgs.map((i) => i.decode().catch(() => {})));
        return imgs.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src);
      });
      assert.deepEqual(broken, [], 'all landing images load');
    }
    await client.evaluate(() => window.scrollTo(0, 0));
    await client.click('.hero a[href="app/"]');
    await client.waitForURL(`${siteBase}app/`);
    await client.waitForSelector('#view-dashboard:not([hidden])');
    assert.equal(await client.textContent('#st-address'), 'Not set');

    // ---- an http:// LAN address can't be used from the https site
    await client.click('#btn-join');
    await client.fill('#j-server', 'http://192.168.1.20:8080');
    await client.fill('#j-code', code);
    await client.fill('#j-email', OWNER.email);
    await client.fill('#j-password', OWNER.password);
    await client.click('#j-submit');
    await client.waitForSelector('#join-error .alert');
    assert.match(await client.textContent('#join-error'), /secure https address/);

    // ---- typing just the tunnel words works; the code arrives by email
    await client.fill('#j-server', TUNNEL_NAME);
    await client.fill('#j-name', 'School Chromebook');
    await client.click('#j-submit');
    await client.waitForSelector('#view-code:not([hidden])', { timeout: 15000 });
    await typeCode(client, '#code-boxes', (await mailer.next()).code);
    await host.waitForSelector('#request-modal:not([hidden])', { timeout: 15000 });
    assert.equal(await host.textContent('#req-name'), 'School Chromebook');
    await host.click('#req-deny');
    await client.waitForSelector('#view-dashboard:not([hidden])');
    assert.match(await client.textContent('#dash-alerts'), /declined/);
    assert.equal(await client.textContent('#st-address'), TUNNEL_NAME);

    // ---- a link with an address this Chromebook never used: filled in, flagged, not connected
    await client.goto(`${siteBase}app/#server=other-words-here&code=${code}`);
    await client.waitForSelector('#join-modal:not([hidden])');
    assert.equal(await client.inputValue('#j-server'), 'other-words-here');
    assert.match(await client.textContent('#join-link-note'), /other-words-here.*host panel/);
    assert.equal(await client.evaluate(() => window.__client.server), `wss://${TUNNEL_HOST}/ws`, 'still only the address used before');
    await client.click('#j-cancel');

    // ---- the Chromebook link pre-fills the address and room code
    await client.goto(link);
    await client.waitForSelector('#join-modal:not([hidden])');
    assert.equal(await client.inputValue('#j-server'), TUNNEL_NAME);
    assert.equal(await client.isHidden('#join-link-note'), true, 'no warning for the address used before');
    assert.equal(await client.inputValue('#j-code'), code);
    assert.equal(new URL(client.url()).hash, '', 'room code removed from the address bar');
    assert.equal(await client.inputValue('#j-email'), OWNER.email, 'email remembered');
    await client.fill('#j-password', OWNER.password);
    await client.click('#j-submit');
    await client.waitForSelector('#view-code:not([hidden])', { timeout: 15000 });
    await typeCode(client, '#code-boxes', (await mailer.next()).code);
    await host.waitForSelector('#request-modal:not([hidden])', { timeout: 15000 });
    await host.click('#req-approve');
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected' &&
      document.querySelector('#video').videoWidth > 0, null, { timeout: 20000 });
    assert.equal(await client.evaluate(() => window.__client.server), `wss://${TUNNEL_HOST}/ws`);
    await client.focus('#video');
    await client.keyboard.press('w');
    await waitFor(() => backend.history.includes('K 17 0 0'), { message: 'key from the website client' });

    if (SITE_IMG_DIR) {
      fs.mkdirSync(SITE_IMG_DIR, { recursive: true });
      await client.waitForFunction(() => (window.__client.lastStats?.height || 0) >= 720, null, { timeout: 15000 });
      await client.waitForTimeout(2500);
      await client.evaluate(() => { document.querySelector('#hud').classList.remove('hide'); document.querySelector('#click-hint').hidden = true; });
      await jpg(client, 'stream');
      // Host panel: from the "REMOTE CONTROL ACTIVE" banner to the bottom of the room card.
      // (Renaming the computer scrolled the account card into view.)
      await host.evaluate(() => window.scrollTo(0, 0));
      await host.waitForTimeout(300);
      const banner = await host.locator('#control-banner').boundingBox();
      const room = await host.locator('#room-card').boundingBox();
      const top = Math.max(0, banner.y - 18);
      await host.screenshot({ path: path.join(SITE_IMG_DIR, 'host.jpg'), type: 'jpeg', quality: 80,
        clip: { x: 0, y: top, width: 1280, height: room.y + room.height + 18 - top } });
    }

    // ---- reloading the page resumes the session through the remembered address
    await client.reload();
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected' &&
      document.querySelector('#video').videoWidth > 0, null, { timeout: 20000 });

    // ---- leave: dashboard remembers the computer
    await client.evaluate(() => document.querySelector('#hud-disconnect').click());
    await client.waitForSelector('#view-dashboard:not([hidden])');
    const recentText = await client.textContent('#recent-list');
    assert.match(recentText, /Acer Nitro V 15/);
    assert.match(recentText, new RegExp(TUNNEL_NAME));
    await client.evaluate(() => { document.querySelector('#dash-alerts').replaceChildren(); });
    if (SITE_IMG_DIR) await client.waitForTimeout(1500); // let the entrance animations finish
    await jpg(client, 'dashboard');

    // ---- the app refuses to run inside another site's page (clickjacking)
    const framer = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
    await framer.setContent(`<iframe src="${siteBase}app/" width="900" height="600"></iframe><iframe src="${siteBase}" width="900" height="600"></iframe>`);
    const [appFrame, siteFrame] = framer.frames().slice(1);
    await appFrame.waitForFunction(() => /doesn't run inside other pages/.test(document.body.textContent));
    await siteFrame.waitForFunction(() => /in its own tab/.test(document.body.textContent) && !document.querySelector('.hero'));
    await framer.close();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise((r) => pages.close(r));
    await app.stop();
  }
});

// A phishing link to a fake "laptop" (the attack found in testing): it gets no password, can't
// pass the laptop's proof, and the app stops before it shows anything or uses the device key.
test('fake laptop from a link: no password, no device key, stopped at the proof', { timeout: 90000 }, async () => {
  const docs = path.resolve(__dirname, '..', '..', 'docs');
  // A plain local copy of the site is enough here (the fake laptop is on loopback).
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
  const site = require('http').createServer((req, res) => {
    let p = new URL(req.url, 'http://x').pathname;
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(docs, p);
    if (!file.startsWith(docs + path.sep)) { res.writeHead(403); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(data);
    });
  });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const fake = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => fake.once('listening', r));
  const got = [];
  fake.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'hello', proto: 2, nonce: Buffer.alloc(32, 7).toString('base64'), hostOnline: true, hasRoom: true, accountReady: true }));
    ws.on('message', (d) => {
      const msg = JSON.parse(d);
      got.push(msg);
      if (msg.type === 'join') {
        ws.send(JSON.stringify({ type: 'auth-challenge', salt: Buffer.alloc(16, 1).toString('base64'), iterations: 100000, B: Buffer.alloc(256, 9).toString('base64') }));
      } else if (msg.type === 'auth-proof') {
        // It can't compute the real M2, so it tries its luck, then pushes a "stream" anyway.
        ws.send(JSON.stringify({ type: 'approved', sessionId: 'fake', iceServers: [], hostName: 'Totally your laptop' }));
        ws.send(JSON.stringify({ type: 'auth-ok', M2: Buffer.alloc(32, 3).toString('base64') }));
        ws.send(JSON.stringify({ type: 'signal', data: { kind: 'description', pcId: 1, description: { type: 'offer', sdp: 'v=0' } } }));
      }
    });
  });
  const browser = await chromium.launch();
  const errors = [];
  try {
    const client = await (await browser.newContext()).newPage();
    client.on('pageerror', (e) => errors.push(e.message));
    const frames = recordFrames(client);
    const fakeAddr = `http://127.0.0.1:${fake.address().port}`;
    await client.goto(`http://127.0.0.1:${site.address().port}/app/#server=${encodeURIComponent(fakeAddr)}&code=MAMP-HMUP`);
    await client.waitForSelector('#join-modal:not([hidden])');
    assert.match(await client.textContent('#join-link-note'), /127\.0\.0\.1/);
    await client.waitForTimeout(500);
    assert.equal(got.length + fake.clients.size, 0, 'opening the link connects to nothing');
    await client.fill('#j-email', OWNER.email);
    await client.fill('#j-password', OWNER.password);
    await client.click('#j-submit');
    await client.waitForFunction(() => /not your laptop/.test(document.querySelector('#dash-alerts').textContent), null, { timeout: 15000 });
    assert.equal(await client.isHidden('#view-stream'), true, 'no fake stream');
    assert.equal(await client.evaluate(() => window.__client.ws), null, 'disconnected');
    assert.equal(await client.evaluate(() => window.__client.server), null, 'and forgot the address');
    assert.equal(await client.textContent('#st-host'), '-', "the fake laptop's claims about itself aren't shown");
    const types2 = got.map((m) => m.type);
    assert.deepEqual(types2, ['join', 'auth-proof'], 'nothing after the failed proof');
    assert.equal(JSON.stringify(got).includes(OWNER.password), false, 'the fake laptop never saw the password');
    assert.equal(frames.some((f) => f.includes(OWNER.password)), false);
    await client.waitForTimeout(1500);
    assert.equal(fake.clients.size, 0, 'no reconnect to the fake address');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    fake.close();
    site.close();
  }
});
