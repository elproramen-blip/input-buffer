'use strict';
// Loads configuration from environment variables and an optional .env file
// in the project root. No external dependency needed.

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    // Real environment variables win over the file.
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function bool(v, def) {
  if (v === undefined || v === '') return def;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function int(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

// "my-pc.example.com, https://remote.example.com" -> ['my-pc.example.com', 'remote.example.com']
function hostList(v) {
  return String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).map((s) => {
    if (!s.includes('://')) return s.replace(/\/.*$/, '');
    try { return new URL(s).host; } catch { return ''; }
  }).filter(Boolean);
}

function load() {
  loadDotEnv(process.env.CHICKEN_ENV_FILE || path.join(ROOT, '.env'));
  const env = process.env;

  let extraIce = [];
  if (env.ICE_SERVERS) {
    try {
      extraIce = JSON.parse(env.ICE_SERVERS);
      if (!Array.isArray(extraIce)) throw new Error('ICE_SERVERS must be a JSON array');
    } catch (err) {
      console.error(`[config] Ignoring invalid ICE_SERVERS: ${err.message}`);
      extraIce = [];
    }
  }

  const stunUrls = (env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478')
    .split(',').map((s) => s.trim()).filter(Boolean);

  return {
    root: ROOT,
    publicDir: path.join(ROOT, 'public'),
    // Client-facing server: the Chromebook connects here (directly on LAN or through a tunnel).
    publicPort: int(env.PUBLIC_PORT, 8080),
    publicBind: env.PUBLIC_BIND || '0.0.0.0',
    // Host-only control panel: ALWAYS bound to loopback so nobody else can reach it.
    hostPort: int(env.HOST_PORT, 8081),
    hostName: env.HOST_NAME || os.hostname(),
    // The account (email, password hash, email settings, trusted devices) is saved here.
    dataDir: path.resolve(ROOT, env.DATA_DIR || 'data'),
    // Optional HTTPS for the public server (for LAN use without a tunnel).
    tlsCert: env.TLS_CERT || '',
    tlsKey: env.TLS_KEY || '',
    // Input injection backend: "auto" = windows on win32, otherwise "dryrun" (logs only).
    inputBackend: env.INPUT_BACKEND || 'auto',
    // Start a Cloudflare quick tunnel automatically (needs cloudflared installed).
    tunnel: (env.TUNNEL || 'off').toLowerCase(),
    cloudflaredPath: env.CLOUDFLARED_PATH || 'cloudflared',
    openBrowser: bool(env.OPEN_BROWSER, process.platform === 'win32'),
    // Where the Chromebook web app is hosted (GitHub Pages). Shown in the host panel.
    siteUrl: (env.SITE_URL || 'https://elproramen-blip.github.io/input-buffer/').replace(/\/?$/, '/'),
    // Reconnect grace: an approved device may resume within this many seconds without re-approval.
    resumeGraceSeconds: int(env.RESUME_GRACE_SECONDS, 90),
    approvalTimeoutSeconds: int(env.APPROVAL_TIMEOUT_SECONDS, 60),
    // ICE / NAT traversal
    stunUrls,
    turnUrls: (env.TURN_URLS || '').split(',').map((s) => s.trim()).filter(Boolean),
    turnUsername: env.TURN_USERNAME || '',
    turnCredential: env.TURN_CREDENTIAL || '',
    turnSecret: env.TURN_SECRET || '', // coturn "use-auth-secret" / static-auth-secret
    cfTurnKeyId: env.CF_TURN_KEY_ID || '',
    cfTurnApiToken: env.CF_TURN_API_TOKEN || '',
    extraIce,
    // Behind a tunnel every request comes from 127.0.0.1; trust forwarding headers only then.
    trustProxyHeaders: bool(env.TRUST_PROXY_HEADERS, true),
    // Extra addresses this laptop is reached at (your own domain or a port forward). Sign-ins
    // made for any address this laptop doesn't know are refused, which stops fake pages that
    // pass the sign-in on. The LAN addresses, localhost and the quick tunnel are always known.
    publicHosts: hostList(env.PUBLIC_HOSTS),
    // Connection limits for the public port.
    maxSocketsPerIp: int(env.MAX_SOCKETS_PER_IP, 8),
    maxSockets: int(env.MAX_SOCKETS, 200),
    // Rate limiting
    maxFailsPerIp: int(env.MAX_FAILS_PER_IP, 5),
    failWindowMinutes: int(env.FAIL_WINDOW_MINUTES, 15),
    maxFailsPerRoom: int(env.MAX_FAILS_PER_ROOM, 10),
    maxCodeEmails: int(env.MAX_CODE_EMAILS, 6), // per 15 minutes
    maxWrongCodes: int(env.MAX_WRONG_CODES, 10), // per hour, all devices together
  };
}

module.exports = { load, loadDotEnv, hostList };
