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

const SHOTS = process.env.SHOT_DIR || '';
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }); };

async function waitFor(fn, { timeout = 15000, interval = 100, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout waiting for ${message}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

test('host streams to client; input, quality and reconnect work end to end', { timeout: 120000 }, async () => {
  const backend = new DryRunBackend();
  const app = start({
    publicPort: 0, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    hostPassword: '', backend, log: () => {}, stunUrls: [],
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
    for (const [name, p] of [['host', host], ['client', client]]) {
      p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
      p.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
    }

    // ---- host creates a room
    await host.goto(`http://localhost:${hostPort}/?testpattern`);
    await host.waitForSelector('#setup-form:not([hidden])');
    await host.fill('#password', 'chicken123');
    await host.fill('#password2', 'chicken123');
    await host.click('#setup-form button[type=submit]');
    await host.waitForSelector('#room-view:not([hidden])');
    const code = (await host.textContent('#room-code')).trim();
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    await shot(host, 'host-room');

    // ---- client dashboard + wrong password
    await client.goto(`http://127.0.0.1:${publicPort}/`);
    await client.waitForFunction(() => document.querySelector('#st-server').textContent === 'Online');
    await shot(client, 'client-dashboard');
    await client.click('#btn-join');
    await client.fill('#j-code', code.replace('-', '').toLowerCase());
    assert.equal(await client.inputValue('#j-code'), code, 'code auto-formats');
    await client.fill('#j-password', 'wrong-password');
    await client.click('#join-form button[type=submit]');
    await client.waitForSelector('#join-error .alert');
    assert.match(await client.textContent('#join-error'), /incorrect/);

    // ---- correct password -> waits for approval
    await client.fill('#j-password', 'chicken123');
    await client.fill('#j-name', 'Test Chromebook');
    await client.click('#join-form button[type=submit]');
    await client.waitForFunction(() => /approve/.test(document.querySelector('#connecting-title').textContent));

    // ---- host approves (starts capture in the same click)
    await host.waitForSelector('#request-modal:not([hidden])');
    assert.equal(await host.textContent('#req-name'), 'Test Chromebook');
    await shot(host, 'host-request');
    await host.click('#req-approve');
    await host.waitForSelector('#control-banner:not([hidden])');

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
    const codec = await client.evaluate(() => window.__client.lastStats?.codec);
    assert.equal(codec, 'H264', 'H.264 negotiated first');
    assert.ok(backend.history.includes('O 1'), 'host overlay turned on');
    await client.evaluate(() => { document.querySelector('#hud').classList.remove('hide'); });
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

    // ---- signaling drop: stream keeps running, session resumes with new token
    const sessionId = app.hub.session.id;
    const oldToken = await client.evaluate(() => window.__client.session.resumeToken);
    await client.evaluate(() => window.__client.ws.close());
    await client.waitForFunction((t) => window.__client.session?.resumeToken && window.__client.session.resumeToken !== t, oldToken, { timeout: 10000 });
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
    assert.ok(backend.history.includes('O 0'), 'overlay off');
    assert.match(await client.textContent('#recent-list'), new RegExp(code));

    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.stop();
  }
});

test('host restart: client keeps retrying, host re-approves, stream resumes; responsive layout', { timeout: 120000 }, async () => {
  const backend = new DryRunBackend();
  const app = start({
    publicPort: 0, hostPort: 0, publicBind: '127.0.0.1', openBrowser: false, tunnel: 'off',
    hostPassword: 'preset-pass', backend, log: () => {}, stunUrls: [],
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

    await host.goto(`http://localhost:${hostPort}/?testpattern`);
    await host.waitForSelector('#preset-note:not([hidden])');
    await host.click('#setup-form button[type=submit]'); // uses HOST_PASSWORD from config
    await host.waitForSelector('#room-view:not([hidden])');
    const code = (await host.textContent('#room-code')).trim();

    const approveNext = async () => {
      await host.waitForSelector('#request-modal:not([hidden])', { timeout: 15000 });
      await host.click('#req-approve');
    };
    await client.goto(`http://127.0.0.1:${publicPort}/`);
    await client.click('#btn-join');
    await client.fill('#j-code', code);
    await client.fill('#j-password', 'preset-pass');
    await client.click('#join-form button[type=submit]');
    await approveNext();
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected', null, { timeout: 20000 });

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

    // Host comes back; client's automatic re-join shows up as a new request
    await host.goto(`http://localhost:${hostPort}/?testpattern`);
    await host.waitForSelector('#room-view:not([hidden])');
    assert.equal((await host.textContent('#room-code')).trim(), code, 'room survives host panel reload');
    await approveNext();
    await client.waitForFunction(() => window.__client.pc?.connectionState === 'connected' &&
      document.querySelector('#video').videoWidth > 0, null, { timeout: 20000 });
    assert.equal(await client.isHidden('#reconnect'), true);

    // Responsive: small screen dashboard
    await client.evaluate(() => document.querySelector('#hud-disconnect').click());
    await client.setViewportSize({ width: 390, height: 844 });
    await client.waitForSelector('#view-dashboard:not([hidden])');
    const overflow = await client.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert.equal(overflow, false, 'no horizontal scrolling on a phone-sized screen');
    await client.click('#btn-join');
    await shot(client, 'client-mobile-join');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.stop();
  }
});
