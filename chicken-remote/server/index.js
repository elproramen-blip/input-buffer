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
const { SignalingHub, isLoopback, clientIp, ipKey } = require('./signaling');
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

// Every file that may be served, found once at startup: a request is looked up by its exact
// path and never turned into a file path, so "..", %00, odd casing or Windows tricks like
// "host." or "host::$INDEX_ALLOCATION" can't reach anything else. The public port gets no
// host panel files.
function fileMap(root, { allowHost }) {
  const files = new Map();
  const walk = (dir, url) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!allowHost && !url && entry.name === 'host') continue;
        walk(full, `${url}/${entry.name}`);
      } else if (entry.isFile() && entry.name !== 'package.json' && MIME[path.extname(entry.name).toLowerCase()]) {
        files.set(`${url}/${entry.name}`, full);
      }
    }
  };
  walk(root, '');
  return files;
}

function reply(res, status, body = '') {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(body);
}

function staticHandler(root, { allowHost, hostOk = () => true }) {
  const files = fileMap(root, { allowHost });
  const home = allowHost ? '/host/host.html' : '/index.html';
  return (req, res) => {
    try {
      if (!hostOk(req)) return reply(res, 421, 'Wrong address');
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply(res, 405);
      let urlPath;
      try { urlPath = new URL(req.url, 'http://x').pathname; } catch { return reply(res, 400); }
      if (urlPath === '/') urlPath = home;
      if (urlPath === '/healthz') return reply(res, 200, 'ok');
      let file = files.get(urlPath);
      if (!file) { try { file = files.get(decodeURIComponent(urlPath)); } catch { /* bad escape */ } }
      if (!file) return reply(res, 404, 'Not found');
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) return reply(res, 404, 'Not found');
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[path.extname(file).toLowerCase()], 'Content-Length': st.size });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
      });
    } catch {
      try { reply(res, 500); } catch { res.destroy(); }
    }
  };
}

function refuse(socket, status, text) {
  socket.once('finish', () => socket.destroy());
  try { socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch { socket.destroy(); }
}

function pathOf(req) {
  try { return new URL(req.url, 'http://x').pathname; } catch { return null; }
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
  require('./srp').srp().catch((err) => log(`[auth] the sign-in module failed to load: ${err.message}`));
  input.onPanic = () => hub._endSession('host-panic-hotkey');

  const secure = Boolean(config.tlsCert && config.tlsKey);
  let tunnelUrl = null;
  hub.urls = () => ({ lan: lanUrls(config.publicPort, secure), tunnel: tunnelUrl, site: config.siteUrl });

  // ---- public server
  const publicHandler = staticHandler(config.publicDir, { allowHost: false });
  const publicServer = secure
    ? https.createServer({ cert: fs.readFileSync(config.tlsCert), key: fs.readFileSync(config.tlsKey) }, publicHandler)
    : http.createServer(publicHandler);
  publicServer.maxConnections = Math.max(64, config.maxSockets * 2);
  const publicWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  startHeartbeat(publicWss);
  // Open sockets per device address (an IPv6 /64 counts as one), and in total.
  const perIp = new Map();
  const tooMany = (key) => (perIp.get(key) || 0) >= config.maxSocketsPerIp || publicWss.clients.size >= config.maxSockets;
  publicServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      if (pathOf(req) !== '/ws') return refuse(socket, 404, 'Not Found');
      const key = ipKey(clientIp(req, config.trustProxyHeaders));
      if (tooMany(key)) {
        log(`[server] refused a connection: too many open from ${key}`);
        return refuse(socket, 503, 'Service Unavailable');
      }
      publicWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => {});
        // (the new socket is already in publicWss.clients here)
        if ((perIp.get(key) || 0) >= config.maxSocketsPerIp || publicWss.clients.size > config.maxSockets) {
          return ws.close(1013, 'Too many connections');
        }
        perIp.set(key, (perIp.get(key) || 0) + 1);
        ws.on('close', () => {
          const n = (perIp.get(key) || 1) - 1;
          if (n > 0) perIp.set(key, n); else perIp.delete(key);
        });
        publicWss.emit('connection', ws, req);
        hub.attachClient(ws, req);
      });
    } catch (err) {
      log(`[server] bad connection request: ${err.message}`);
      socket.destroy();
    }
  });

  // ---- host-only server (loopback)
  // Only this computer's own names are answered: a web page whose name points at 127.0.0.1
  // (DNS rebinding) sends its own name, so it gets nothing.
  const hostNames = () => {
    const port = hostServer.address()?.port;
    return new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);
  };
  const hostOk = (req) => hostNames().has(String(req.headers.host || '').toLowerCase());
  const hostServer = http.createServer(staticHandler(config.publicDir, { allowHost: true, hostOk }));
  const hostWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  startHeartbeat(hostWss);
  hostServer.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      const origin = req.headers.origin || '';
      const allowed = [`http://localhost:${config.hostPort}`, `http://127.0.0.1:${config.hostPort}`];
      if (pathOf(req) !== '/host-ws' || !isLoopback(req.socket.remoteAddress) || !allowed.includes(origin) || !hostOk(req)) {
        log(`[host] rejected control connection (origin "${String(origin).slice(0, 100)}", from ${req.socket.remoteAddress})`);
        return refuse(socket, 403, 'Forbidden');
      }
      hostWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('error', () => {});
        hostWss.emit('connection', ws, req);
        hub.attachHost(ws);
      });
    } catch (err) {
      log(`[host] bad connection request: ${err.message}`);
      socket.destroy();
    }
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
  if (Number(process.versions.node.split('.')[0]) < 20) {
    console.error(`Chicken Remote needs Node.js 20 or newer (this computer has ${process.version}). Install the LTS version from https://nodejs.org and start it again.`);
    process.exit(1);
  }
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
