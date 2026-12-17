'use strict';
// Chicken Remote server. Run this on the HOST (your gaming laptop).
//
//  - Public server  (PUBLIC_PORT, default 8080): the Chromebook client page and
//    its signaling WebSocket. Expose this to the internet with a tunnel.
//  - Host server    (HOST_PORT, default 8081, bound to 127.0.0.1 ONLY): the host
//    control panel that captures the screen, approves devices and forwards
//    input to the Windows input helper. Never exposed.

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const { load } = require('./config');
const { IceProvider } = require('./ice');
const { SignalingHub, isLoopback } = require('./signaling');
const { InputAgent } = require('./input');
const { AccountStore } = require('./account');
const { SmtpMailer } = require('./mailer');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.jpg': 'image/jpeg', '.webp': 'image/webp', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "media-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-store',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function createBackend(config, log) {
  let name = config.inputBackend;
  if (name === 'auto') name = process.platform === 'win32' ? 'windows' : 'dryrun';
  if (name === 'windows') {
    const { WindowsBackend } = require('./backends/windows');
    return new WindowsBackend({ log });
  }
  const { DryRunBackend } = require('./backends/dryrun');
  if (process.platform === 'win32') log('[input] WARNING: dry-run input backend: remote input will NOT reach Windows');
  return new DryRunBackend({ log, verbose: process.env.INPUT_VERBOSE === '1' });
}

function lanUrls(port, secure) {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) urls.push(`${secure ? 'https' : 'http'}://${a.address}:${port}`);
    }
  }
  return urls;
}

function staticHandler(root, { allowHost }) {
  const hostDir = path.join(root, 'host') + path.sep;
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, SECURITY_HEADERS);
      return res.end();
    }
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      res.writeHead(400, SECURITY_HEADERS);
      return res.end();
    }
    if (urlPath === '/') urlPath = allowHost ? '/host/host.html' : '/index.html';
    if (urlPath === '/healthz') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
      return res.end('ok');
    }
    const file = path.normalize(path.join(root, urlPath));
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403, SECURITY_HEADERS);
      return res.end();
    }
    // Check the *resolved* path (case-insensitive for Windows) so encoded
    // "../" or different casing can't reach the host panel on the public port.
    if (!allowHost && file.toLowerCase().startsWith(hostDir.toLowerCase())) {
      res.writeHead(404, SECURITY_HEADERS);
      return res.end('Not found');
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' });
        return res.end('Not found');
      }
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  };
}

function startHeartbeat(wss) {
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 15_000);
  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
  });
  wss.on('close', () => clearInterval(timer));
}

function startTunnel(config, log, onUrl) {
  log(`[tunnel] starting Cloudflare quick tunnel -> http://localhost:${config.publicPort}`);
  let proc;
  try {
    proc = spawn(config.cloudflaredPath, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${config.publicPort}`],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    log(`[tunnel] could not start cloudflared: ${err.message}`);
    return null;
  }
  const scan = (chunk) => {
    const m = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m) { log(`[tunnel] public URL: ${m[0]}`); onUrl(m[0]); }
  };
  proc.stdout.on('data', scan);
  proc.stderr.on('data', scan);
  proc.on('error', (err) => log(`[tunnel] cloudflared not available (${err.message}). Install it or set TUNNEL=off.`));
  proc.on('exit', (code) => { log(`[tunnel] cloudflared exited (${code})`); onUrl(null); });
  return proc;
}

function start(overrides = {}) {
  const config = { ...load(), ...overrides };
  const log = overrides.log || ((...a) => console.log(new Date().toISOString().slice(11, 19), ...a));
  const backend = overrides.backend || createBackend(config, log);
  const input = new InputAgent(backend, { log });
  const ice = new IceProvider(config);
  const accounts = overrides.accounts || new AccountStore({ dir: config.dataDir, log });
  const mailer = overrides.mailer || new SmtpMailer();
  const hub = new SignalingHub({ config, ice, input, accounts, mailer, log });
  input.onPanic = () => hub._endSession('host-panic-hotkey');

  const secure = Boolean(config.tlsCert && config.tlsKey);
  let tunnelUrl = null;
  hub.urls = () => ({ lan: lanUrls(config.publicPort, secure), tunnel: tunnelUrl, site: config.siteUrl });

  // ---- public server
  const publicHandler = staticHandler(config.publicDir, { allowHost: false });
  const publicServer = secure
    ? https.createServer({ cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey) }, publicHandler)
    : http.createServer(publicHandler);
  const publicWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  startHeartbeat(publicWss);
  publicServer.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
    publicWss.handleUpgrade(req, socket, head, (ws) => {
      publicWss.emit('connection', ws, req);
      hub.attachClient(ws, req);
    });
  });

  // ---- host-only server (loopback)
  const hostServer = http.createServer(staticHandler(config.publicDir, { allowHost: true }));
  const hostWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  startHeartbeat(hostWss);
  hostServer.on('upgrade', (req, socket, head) => {
    const origin = req.headers.origin || '';
    const allowed = [`http://localhost:${config.hostPort}`, `http://127.0.0.1:${config.hostPort}`];
    if (new URL(req.url, 'http://x').pathname !== '/host-ws' || !isLoopback(req.socket.remoteAddress) || !allowed.includes(origin)) {
      log(`[host] rejected control connection (origin "${origin}", from ${req.socket.remoteAddress})`);
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      return socket.destroy();
    }
    hostWss.handleUpgrade(req, socket, head, (ws) => {
      hostWss.emit('connection', ws, req);
      hub.attachHost(ws);
    });
  });

  let tunnelProc = null;
  const ready = Promise.all([
    new Promise((resolve, reject) => {
      publicServer.once('error', reject);
      publicServer.listen(config.publicPort, config.publicBind, resolve);
    }),
    new Promise((resolve, reject) => {
      hostServer.once('error', reject);
      hostServer.listen(config.hostPort, '127.0.0.1', resolve);
    }),
  ]).then(() => {
    config.publicPort = publicServer.address().port;
    config.hostPort = hostServer.address().port;
    const hostUrl = `http://localhost:${config.hostPort}`;
    log('');
    log('  Chicken Remote is running');
    log(`  Host control panel (open on THIS computer): ${hostUrl}`);
    for (const u of lanUrls(config.publicPort, secure)) log(`  Client URL on the same network:             ${u}`);
    log(`  Input backend: ${backend.name}`);
    log(accounts.exists
      ? `  Account: ${accounts.email} (data in ${config.dataDir})`
      : '  No account yet: create it in the host control panel.');
    log('');
    if (config.tunnel === 'cloudflared') {
      tunnelProc = startTunnel(config, log, (url) => { tunnelUrl = url; hub._sendHostState(); });
    }
    if (config.openBrowser && process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', hostUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    }
    return { publicPort: config.publicPort, hostPort: config.hostPort };
  });

  async function stop() {
    input.close();
    if (tunnelProc) tunnelProc.kill();
    for (const ws of [...publicWss.clients, ...hostWss.clients]) ws.terminate();
    publicWss.close();
    hostWss.close();
    await Promise.all([
      new Promise((r) => publicServer.close(r)),
      new Promise((r) => hostServer.close(r)),
    ]);
  }

  return { config, hub, input, backend, accounts, mailer, ready, stop };
}

if (require.main === module) {
  const app = start();
  app.ready.catch((err) => {
    console.error(`Failed to start: ${err.message}`);
    if (err.code === 'EADDRINUSE') console.error('Another program (or another copy of Chicken Remote) is using the port. Change PUBLIC_PORT / HOST_PORT in .env.');
    process.exit(1);
  });
  const shutdown = () => { console.log('\nShutting down...'); app.stop().finally(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { start };
