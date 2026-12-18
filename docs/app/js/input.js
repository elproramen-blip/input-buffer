// Captures keyboard and mouse on the client and sends compact events over
// the WebRTC data channels.
//   reliable channel: keys, buttons, wheel (must never be lost)
//   motion channel:   mouse movement (unordered, no retransmits = lowest latency)

const MOTION_INTERVAL_MS = 4; // coalesce mouse movement to at most 250 packets/s
const HOTKEY_CODE = 'KeyM'; // Ctrl+Alt+Shift+M: open menu / free the mouse

// Where the picture sits inside the <video> element (object-fit: contain), with
// its offset snapped to whole device pixels. The page positions the picture by
// this same box, so a stream one pixel narrower than the screen (1365 wide on a
// 1366 screen) shows 1:1 instead of half a pixel off the grid, which would blur
// every column; and the pointer maps onto exactly what is shown.
export function videoBox(v) {
  const vw = v.videoWidth; const vh = v.videoHeight;
  const r = v.getBoundingClientRect();
  if (!vw || !vh || !r.width || !r.height) return null;
  const scale = Math.min(r.width / vw, r.height / vh);
  const w = vw * scale; const h = vh * scale;
  const dpr = window.devicePixelRatio || 1;
  const snap = (px) => Math.floor(px * dpr) / dpr;
  return { r, w, h, ox: snap((r.width - w) / 2), oy: snap((r.height - h) / 2) };
}

export class InputCapture {
  constructor({ stage, video, sendReliable, sendMotion, onHotkey, onLockChange }) {
    this.stage = stage;
    this.video = video;
    this.sendReliable = sendReliable;
    this.sendMotion = sendMotion;
    this.onHotkey = onHotkey;
    this.onLockChange = onLockChange;
    this.mode = 'game';
    this.sensitivity = 1;
    this.rawMouse = true;
    this.keyboardEnabled = true;
    this.active = false;
    this.pressed = new Set();
    this.buttons = new Set();
    this.dx = 0; this.dy = 0; this.fracX = 0; this.fracY = 0;
    this.abs = null;
    this.lastMotion = 0;
    this.motionTimer = null;
    this.useRawUpdate = 'onpointerrawupdate' in window;
    this._bind();
  }

  get locked() { return document.pointerLockElement === this.video; }

  setActive(active) {
    this.active = active;
    if (!active) { this.releaseAll(); if (this.locked) document.exitPointerLock(); }
  }

  setMode(mode) {
    this.mode = mode === 'desktop' ? 'desktop' : 'game';
    this.stage.classList.toggle('game-mode', this.mode === 'game');
    this.stage.classList.toggle('desktop-mode', this.mode === 'desktop');
    if (this.mode === 'desktop' && this.locked) document.exitPointerLock();
  }

  async lockPointer() {
    if (this.locked || this.mode !== 'game') return;
    try {
      // unadjustedMovement = raw mouse deltas without ChromeOS acceleration.
      await this.video.requestPointerLock(this.rawMouse ? { unadjustedMovement: true } : undefined);
    } catch {
      try { await this.video.requestPointerLock(); } catch { /* user gesture missing */ }
    }
  }

  releaseAll() {
    this.pressed.clear();
    this.buttons.clear();
    this.dx = this.dy = 0;
    this.sendReliable([{ t: 'r' }]);
  }

  // ---------------------------------------------------------------- events
  _bind() {
    const v = this.video;
    window.addEventListener('keydown', (e) => this._onKey(e, 1), true);
    window.addEventListener('keyup', (e) => this._onKey(e, 0), true);
    window.addEventListener('blur', () => this.active && this.releaseAll());
    document.addEventListener('visibilitychange', () => { if (document.hidden && this.active) this.releaseAll(); });

    document.addEventListener('pointerlockchange', () => {
      if (!this.locked && this.buttons.size) this.releaseAll();
      this.onLockChange?.(this.locked);
    });

    v.addEventListener('mousedown', (e) => {
      if (!this.active) return;
      e.preventDefault();
      v.focus({ preventScroll: true });
      if (this.mode === 'game' && !this.locked) { this.lockPointer(); return; } // first click only captures
      this._button(e.button, 1, e);
    });
    // mouseup on document so releasing outside the video still counts.
    document.addEventListener('mouseup', (e) => {
      if (!this.active || !this.buttons.has(e.button)) return;
      this._button(e.button, 0, e);
    });
    v.addEventListener('contextmenu', (e) => e.preventDefault());
    v.addEventListener('auxclick', (e) => e.preventDefault());

    const onMove = (e) => {
      if (!this.active) return;
      if (this.mode === 'game') {
        if (!this.locked) return;
        // Sub-pixel accumulation keeps low sensitivities smooth.
        const fx = e.movementX * this.sensitivity + this.fracX;
        const fy = e.movementY * this.sensitivity + this.fracY;
        const ix = Math.trunc(fx); const iy = Math.trunc(fy);
        this.fracX = fx - ix; this.fracY = fy - iy;
        this.dx += ix; this.dy += iy;
      } else {
        const p = this._toVideo(e.clientX, e.clientY);
        if (!p) return;
        this.abs = p;
      }
      this._scheduleMotion();
    };
    if (this.useRawUpdate) {
      // pointerrawupdate is not aligned to animation frames: lower latency for games.
      document.addEventListener('pointerrawupdate', (e) => { if (this.mode === 'game') onMove(e); });
      document.addEventListener('mousemove', (e) => { if (this.mode === 'desktop') onMove(e); });
    } else {
      document.addEventListener('mousemove', onMove);
    }

    v.addEventListener('wheel', (e) => {
      if (!this.active) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      // ~100 px per notch in Chrome -> 120 per notch in Windows
      const y = Math.round(e.deltaY * unit * 1.2);
      const x = Math.round(e.deltaX * unit * 1.2);
      if (x || y) this.sendReliable([{ t: 'w', x, y }]);
    }, { passive: false });
  }

  _onKey(e, down) {
    if (!this.active) return;
    if (e.target.closest?.('#panel, .modal')) return; // typing in our own settings
    if (down && e.ctrlKey && e.altKey && e.shiftKey && e.code === HOTKEY_CODE) {
      e.preventDefault();
      this.releaseAll();
      if (this.locked) document.exitPointerLock();
      this.onHotkey?.();
      return;
    }
    if (!this.keyboardEnabled || !e.code) return;
    e.preventDefault();
    e.stopPropagation();
    if (down) this.pressed.add(e.code);
    else if (!this.pressed.delete(e.code)) return;
    this.sendReliable([{ t: 'k', c: e.code, d: down }]);
  }

  _button(button, down, e) {
    if (button < 0 || button > 4) return;
    if (down) this.buttons.add(button); else this.buttons.delete(button);
    const events = [];
    if (this.mode === 'desktop') {
      const p = this._toVideo(e.clientX, e.clientY);
      if (p) events.push({ t: 'a', x: p.x, y: p.y }); // position travels with the click
    } else {
      this._flushMotion(); // movement before the click must arrive first
    }
    events.push({ t: 'b', b: button, d: down });
    this.sendReliable(events);
  }

  _scheduleMotion() {
    const now = performance.now();
    if (now - this.lastMotion >= MOTION_INTERVAL_MS) return this._flushMotion();
    if (!this.motionTimer) this.motionTimer = setTimeout(() => this._flushMotion(), MOTION_INTERVAL_MS);
  }

  _flushMotion() {
    clearTimeout(this.motionTimer);
    this.motionTimer = null;
    this.lastMotion = performance.now();
    if (this.mode === 'game') {
      if (!this.dx && !this.dy) return;
      this.sendMotion([{ t: 'm', x: this.dx, y: this.dy }]);
      this.dx = this.dy = 0;
    } else if (this.abs) {
      this.sendMotion([{ t: 'a', x: this.abs.x, y: this.abs.y }]);
      this.abs = null;
    }
  }

  // Map a client point to 0..1 coordinates of the remote screen, accounting
  // for letterboxing (the video uses object-fit: contain).
  _toVideo(clientX, clientY) {
    const b = videoBox(this.video);
    if (!b) return null;
    const x = (clientX - b.r.left - b.ox) / b.w; const y = (clientY - b.r.top - b.oy) / b.h;
    return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
  }
}
