'use strict';
// Validates remote input events and turns them into simple line commands
// for an OS backend (Windows SendInput helper, or a dry-run logger).
//
// Event format (sent by the client over the WebRTC data channel and
// forwarded by the host page):
//   {t:'k', c:'KeyW', d:1}         key down/up by KeyboardEvent.code
//   {t:'m', x:12, y:-3}            relative mouse move (pixels, pointer-lock mode)
//   {t:'a', x:0.5, y:0.25}         absolute mouse position, 0..1 of the captured screen
//   {t:'b', b:0, d:1}              mouse button (0 left, 1 middle, 2 right, 3 back, 4 forward)
//   {t:'w', y:-120, x:0}           wheel (120 = one notch)
//   {t:'r'}                        release everything

const { lookup } = require('./keymap');

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class InputAgent {
  constructor(backend, { log = console.log } = {}) {
    this.backend = backend;
    this.backendName = backend?.name || 'none';
    this.log = log;
    this.keysDown = new Map(); // code -> [scan, ext]
    this.buttonsDown = new Set();
    this.active = false;
    this.backend?.on?.('panic', () => this.onPanic?.());
  }

  handle(ev) {
    if (!ev || typeof ev !== 'object' || typeof ev.t !== 'string') return;
    switch (ev.t) {
      case 'k': {
        const entry = lookup(ev.c);
        if (!entry) return;
        const down = ev.d ? 1 : 0;
        if (down) this.keysDown.set(ev.c, entry);
        else if (!this.keysDown.delete(ev.c)) return; // ignore stray key-ups
        this._out(`K ${entry[0]} ${entry[1]} ${down}`);
        return;
      }
      case 'm': {
        const dx = Math.round(clamp(Number(ev.x) || 0, -2000, 2000));
        const dy = Math.round(clamp(Number(ev.y) || 0, -2000, 2000));
        if (dx || dy) this._out(`M ${dx} ${dy}`);
        return;
      }
      case 'a': {
        const x = Number(ev.x); const y = Number(ev.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        this._out(`A ${Math.round(clamp(x, 0, 1) * 65535)} ${Math.round(clamp(y, 0, 1) * 65535)}`);
        return;
      }
      case 'b': {
        const b = Number(ev.b);
        if (!Number.isInteger(b) || b < 0 || b > 4) return;
        const down = ev.d ? 1 : 0;
        if (down) this.buttonsDown.add(b);
        else if (!this.buttonsDown.delete(b)) return;
        this._out(`B ${b} ${down}`);
        return;
      }
      case 'w': {
        const y = Math.round(clamp(Number(ev.y) || 0, -1200, 1200));
        const x = Math.round(clamp(Number(ev.x) || 0, -1200, 1200));
        // Browser: positive deltaY = scroll down. Windows: positive = wheel away (up).
        if (y) this._out(`W ${-y}`);
        if (x) this._out(`H ${x}`);
        return;
      }
      case 'r':
        this.releaseAll();
        return;
      default:
        return;
    }
  }

  releaseAll() {
    for (const [, [scan, ext]] of this.keysDown) this._out(`K ${scan} ${ext} 0`);
    for (const b of this.buttonsDown) this._out(`B ${b} 0`);
    this.keysDown.clear();
    this.buttonsDown.clear();
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    this._out(`O ${active ? 1 : 0}`); // on-screen "REMOTE CONTROL ACTIVE" overlay on the host
    this.log(`[input] remote control ${active ? 'ACTIVE' : 'inactive'}`);
  }

  _out(line) {
    this.backend?.send(line);
  }

  close() {
    this.releaseAll();
    this.setActive(false);
    this.backend?.close?.();
  }
}

module.exports = { InputAgent };
