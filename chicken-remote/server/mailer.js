'use strict';
// Minimal SMTP client for the verification-code emails. Supports implicit TLS
// (port 465, what Gmail uses below), STARTTLS (port 587) and, for tests and
// local relays only, plain connections. No dependencies.

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');

const GMAIL = { host: 'smtp.gmail.com', port: 465, security: 'tls' };
const SECURITY = ['tls', 'starttls', 'none'];
const EMAIL_RE = /^[^\s@<>()[\]",;:\\]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

class SmtpError extends Error {
  constructor(message, { kind = 'protocol', code, reply } = {}) {
    super(message);
    this.kind = kind; // connect | tls | auth | rejected | timeout | protocol | config
    this.code = code;
    this.reply = reply;
  }
}

function isEmail(s) {
  return typeof s === 'string' && s.length <= 254 && EMAIL_RE.test(s);
}

function isLoopbackHost(host) {
  return ['localhost', '127.0.0.1', '::1'].includes(String(host).toLowerCase());
}

// Turns what the user typed in the host panel into complete SMTP settings.
// Returns { settings } or { error, field }.
function normalizeMailSettings(input, accountEmail) {
  const m = input && typeof input === 'object' ? input : {};
  const provider = m.provider === 'smtp' ? 'smtp' : 'gmail';
  const clean = (v, max = 254) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  if (provider === 'gmail') {
    const user = clean(m.user) || accountEmail;
    const pass = clean(m.pass, 200).replace(/\s+/g, ''); // app passwords are shown as "abcd efgh ijkl mnop"
    if (!isEmail(user)) return { error: 'Enter the Gmail address that sends the codes.', field: 'user' };
    if (!pass) return { error: 'Paste the 16-letter Gmail app password.', field: 'pass' };
    return { settings: { provider, ...GMAIL, user, pass, from: user } };
  }
  const host = clean(m.host, 253);
  const port = parseInt(m.port, 10);
  const security = SECURITY.includes(m.security) ? m.security : 'tls';
  const user = clean(m.user);
  const pass = clean(m.pass, 200);
  const from = clean(m.from) || (isEmail(user) ? user : accountEmail);
  if (!/^[a-z0-9.-]+$/i.test(host) && !isLoopbackHost(host)) return { error: 'Enter the email server name, like smtp.example.com.', field: 'host' };
  if (!(port > 0 && port < 65536)) return { error: 'Enter the email server port (usually 465 or 587).', field: 'port' };
  if (!isEmail(from)) return { error: 'Enter the address the codes are sent from.', field: 'from' };
  if (user && !pass) return { error: 'Enter the email server password.', field: 'pass' };
  if (security === 'none' && user && !isLoopbackHost(host)) {
    return { error: 'Use TLS or STARTTLS: the password would be sent unencrypted.', field: 'security' };
  }
  return { settings: { provider, host, port, security, user, pass, from } };
}

// Settings without the password, safe to show in the host panel.
function describeMailSettings(s) {
  if (!s) return null;
  return { provider: s.provider, host: s.host, port: s.port, security: s.security, user: s.user, from: s.from };
}

function friendlyMailError(err, settings) {
  const gmail = settings && settings.provider === 'gmail';
  switch (err && err.kind) {
    case 'auth':
      return gmail
        ? 'Gmail did not accept the app password. Create an app password at myaccount.google.com/apppasswords (it needs 2-Step Verification) and paste its 16 letters. Your normal Gmail password does not work here.'
        : 'The email server rejected the username or password.';
    case 'connect':
      return `Couldn't reach ${settings ? settings.host : 'the email server'}. Check this laptop's internet connection; some networks block email ports.`;
    case 'tls':
      return 'The secure connection to the email server failed.';
    case 'timeout':
      return 'The email server took too long to answer. Try again.';
    case 'rejected':
      return `The email server refused the message${err.reply ? `: ${err.reply}` : '.'}`;
    case 'config':
      return err.message;
    default:
      return `Sending the email failed${err && err.message ? ` (${err.message})` : ''}.`;
  }
}

// ------------------------------------------------------------ message format

function encodeHeader(value) {
  const s = String(value).replace(/[\r\n]+/g, ' ');
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

function base64Lines(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function rfc5322Date(d = new Date()) {
  return d.toUTCString().replace(/GMT$/, '+0000');
}

function buildMessage({ from, fromName, to, subject, text, html, date }) {
  const boundary = `cr-${crypto.randomBytes(12).toString('hex')}`;
  const domain = from.split('@')[1] || 'localhost';
  const part = (type, body) => [
    `--${boundary}`,
    `Content-Type: ${type}; charset=utf-8`,
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(body),
  ].join('\r\n');
  const name = fromName ? `"${encodeHeader(fromName).replace(/["\\]/g, '')}" ` : '';
  return [
    `From: ${name}<${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${rfc5322Date(date)}`,
    `Message-ID: <${crypto.randomBytes(16).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    part('text/plain', text),
    part('text/html', html || text),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

// ---------------------------------------------------------------- connection

class Connection {
  constructor(socket) {
    this.replies = [];
    this.waiters = [];
    this.lines = [];
    this.buf = '';
    this.error = null;
    this.attach(socket);
  }

  attach(socket) {
    if (this.socket) this.socket.removeAllListeners('data');
    this.socket = socket;
    this.buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      this.buf += chunk;
      if (this.buf.length > 64 * 1024) return this.fail(new SmtpError('Reply too long', { kind: 'protocol' }));
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        this.lines.push(line);
        if (/^\d{3}(?: |$)/.test(line)) {
          const reply = { code: parseInt(line.slice(0, 3), 10), lines: this.lines.map((l) => l.slice(4)), text: this.lines.join(' ') };
          this.lines = [];
          const w = this.waiters.shift();
          if (w) w.resolve(reply); else this.replies.push(reply);
        } else if (!/^\d{3}-/.test(line)) {
          return this.fail(new SmtpError(`Unexpected reply: ${line.slice(0, 80)}`, { kind: 'protocol' }));
        }
      }
    });
    socket.on('error', (err) => {
      const tlsFail = /certificate|self.signed|SSL|TLS|altname/i.test(`${err.code} ${err.message}`);
      this.fail(new SmtpError(err.message, { kind: tlsFail ? 'tls' : 'connect', code: err.code }));
    });
    socket.on('close', () => this.fail(new SmtpError('The email server closed the connection.', { kind: 'protocol' })));
  }

  fail(err) {
    if (this.error) return;
    this.error = err;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  read() {
    if (this.replies.length) return Promise.resolve(this.replies.shift());
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async command(line, expect, { kind = 'rejected', hide = false } = {}) {
    if (this.error) throw this.error;
    this.socket.write(`${line}\r\n`);
    const reply = await this.read();
    if (!expect.includes(reply.code)) {
      const authFail = reply.code === 535 || reply.code === 534 || (kind === 'auth' && reply.code >= 500);
      const what = hide ? 'AUTH' : line.slice(0, 60);
      throw new SmtpError(`${what} -> ${reply.text.slice(0, 200)}`, {
        kind: authFail ? 'auth' : kind, code: reply.code, reply: reply.lines.join(' ').slice(0, 200),
      });
    }
    return reply;
  }
}

function openSocket({ host, port, security }, tlsOptions) {
  return new Promise((resolve, reject) => {
    const servername = net.isIP(host) ? undefined : host;
    const socket = security === 'tls'
      ? tls.connect({ host, port, servername, ...tlsOptions })
      : net.connect({ host, port });
    const onError = (err) => {
      socket.destroy();
      const tlsFail = /certificate|self.signed|SSL|TLS|altname/i.test(`${err.code} ${err.message}`);
      reject(new SmtpError(err.message, { kind: tlsFail ? 'tls' : 'connect', code: err.code }));
    };
    socket.once('error', onError);
    socket.once(security === 'tls' ? 'secureConnect' : 'connect', () => {
      socket.removeListener('error', onError);
      resolve(socket);
    });
  });
}

function upgradeToTls(socket, host, tlsOptions) {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({ socket, servername: net.isIP(host) ? undefined : host, ...tlsOptions });
    secure.once('error', (err) => reject(new SmtpError(err.message, { kind: 'tls', code: err.code })));
    secure.once('secureConnect', () => resolve(secure));
  });
}

function capabilities(reply) {
  const caps = new Map();
  for (const l of reply.lines.slice(1)) {
    const [k, ...rest] = l.trim().split(/\s+/);
    if (k) caps.set(k.toUpperCase(), rest.map((r) => r.toUpperCase()));
  }
  return caps;
}

async function sendMail(settings, message, { timeoutMs = 20000, tlsOptions = {}, fromName = 'Chicken Remote' } = {}) {
  if (!settings || !settings.host) throw new SmtpError('Email sending is not set up.', { kind: 'config' });
  if (!isEmail(message.to)) throw new SmtpError('That email address does not look right.', { kind: 'config' });
  if (!isEmail(settings.from)) throw new SmtpError('The sender address does not look right.', { kind: 'config' });
  if (settings.security === 'none' && settings.user && !isLoopbackHost(settings.host)) {
    throw new SmtpError('Refusing to send the email password without encryption.', { kind: 'config' });
  }

  let socket;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new SmtpError('timeout', { kind: 'timeout' })), timeoutMs);
  });

  const run = async () => {
    socket = await openSocket(settings, tlsOptions);
    const conn = new Connection(socket);
    const greeting = await conn.read();
    if (greeting.code !== 220) throw new SmtpError(`Server greeting: ${greeting.text}`, { kind: 'connect' });
    let caps = capabilities(await conn.command('EHLO [127.0.0.1]', [250], { kind: 'protocol' }));

    if (settings.security === 'starttls') {
      if (!caps.has('STARTTLS')) throw new SmtpError('The email server does not offer STARTTLS.', { kind: 'tls' });
      await conn.command('STARTTLS', [220], { kind: 'tls' });
      socket = await upgradeToTls(socket, settings.host, tlsOptions);
      conn.attach(socket);
      caps = capabilities(await conn.command('EHLO [127.0.0.1]', [250], { kind: 'protocol' }));
    }

    if (settings.user) {
      const mechs = caps.get('AUTH') || [];
      const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
      if (mechs.includes('PLAIN') || !mechs.includes('LOGIN')) {
        await conn.command(`AUTH PLAIN ${b64(`\u0000${settings.user}\u0000${settings.pass}`)}`, [235], { kind: 'auth', hide: true });
      } else {
        await conn.command('AUTH LOGIN', [334], { kind: 'auth' });
        await conn.command(b64(settings.user), [334], { kind: 'auth', hide: true });
        await conn.command(b64(settings.pass), [235], { kind: 'auth', hide: true });
      }
    }

    await conn.command(`MAIL FROM:<${settings.from}>`, [250]);
    await conn.command(`RCPT TO:<${message.to}>`, [250, 251]);
    await conn.command('DATA', [354]);
    const body = buildMessage({ ...message, from: settings.from, fromName }).replace(/^\./gm, '..');
    const done = await conn.command(`${body}\r\n.`, [250]);
    conn.socket.write('QUIT\r\n');
    conn.socket.end();
    return { accepted: [message.to], response: done.text };
  };

  try {
    const result = await Promise.race([run(), timeout]);
    if (socket) setTimeout(() => socket.destroy(), 1000).unref(); // let QUIT go out
    return result;
  } catch (err) {
    if (socket) socket.destroy();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

class SmtpMailer {
  constructor(options = {}) {
    this.options = options;
  }
  send(settings, message) {
    return sendMail(settings, message, this.options);
  }
}

module.exports = {
  SmtpMailer, SmtpError, sendMail, buildMessage, normalizeMailSettings, describeMailSettings,
  friendlyMailError, isEmail, GMAIL,
};
