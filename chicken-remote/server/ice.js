'use strict';
// Builds the list of STUN/TURN servers handed to both peers.
// TURN credentials are only ever sent to the host and to an *approved* client.

const { turnRestCredentials } = require('./auth');

class IceProvider {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
    this.cfCache = null; // { servers, expires }
  }

  hasTurn() {
    const c = this.config;
    return Boolean(c.turnUrls.length || (c.cfTurnKeyId && c.cfTurnApiToken) ||
      c.extraIce.some((s) => [].concat(s.urls || []).some((u) => /^turns?:/.test(u))));
  }

  async getIceServers(label = 'chicken') {
    const c = this.config;
    const servers = [];
    if (c.stunUrls.length) servers.push({ urls: c.stunUrls });

    if (c.turnUrls.length) {
      if (c.turnSecret) {
        servers.push({ urls: c.turnUrls, ...turnRestCredentials(c.turnSecret, label) });
      } else {
        servers.push({ urls: c.turnUrls, username: c.turnUsername, credential: c.turnCredential });
      }
    }

    if (c.cfTurnKeyId && c.cfTurnApiToken) {
      try {
        servers.push(...await this._cloudflareTurn());
      } catch (err) {
        console.error(`[ice] Cloudflare TURN credentials failed: ${err.message}`);
      }
    }

    servers.push(...c.extraIce);
    return servers;
  }

  async _cloudflareTurn() {
    const now = Date.now();
    if (this.cfCache && this.cfCache.expires > now + 60_000) return this.cfCache.servers;
    const ttl = 12 * 3600;
    const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(this.config.cfTurnKeyId)}/credentials/generate-ice-servers`;
    const res = await this.fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.config.cfTurnApiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    let servers = body.iceServers;
    if (!Array.isArray(servers)) servers = servers ? [servers] : [];
    this.cfCache = { servers, expires: now + ttl * 1000 };
    return servers;
  }
}

module.exports = { IceProvider };
