// Chicken Remote animated background: twinkling stars, rising embers, shooting
// stars, star lines and a glow that follow the mouse, sparks where you click,
// and a little parallax.
// The layers that only need CSS (sky, aurora, neon floor, vignette, grain) are
// in css/app.css; this file adds the <canvas> layer to the page's .bg-fx.
//
// It is decoration, so it keeps out of the way: it stops while a stream is on
// screen (body.streaming), during a live session on the host (body.live), in
// background tabs and with "reduce motion" (one still frame instead), and runs
// at 30 fps with fewer pixels on small devices like most Chromebooks.
//
// Options on the .bg-fx element: data-density="0.2".."2" (default 1) scales the
// number of stars and embers; data-meteors="off" turns shooting stars off.
// .bg-fx[data-state] reads running, paused or still.

const root = document.querySelector('.bg-fx');
if (root && !root.querySelector('.bg-canvas')) init(root);

function init(root) {
  const canvas = document.createElement('canvas');
  canvas.className = 'bg-canvas';
  const glow = root.querySelector('.bg-glow');
  root.insertBefore(canvas, glow);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const reduceMq = matchMedia('(prefers-reduced-motion: reduce)');
  const small = (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) < 4;
  const minFrameMs = small ? 1000 / 31 : 0;
  const density = Math.min(2, Math.max(0.2, Number(root.dataset.density) || 1));
  const meteorsOn = root.dataset.meteors !== 'off';

  // One soft round sprite per color, drawn once; every particle is a drawImage of one.
  const COLORS = {
    star: [214, 226, 255], warm: [255, 214, 160], orange: [255, 138, 31],
    amber: [255, 194, 61], cyan: [56, 214, 255], violet: [155, 123, 255],
  };
  const sprites = {};
  for (const [name, [r, g, b]] of Object.entries(COLORS)) {
    const s = document.createElement('canvas');
    s.width = s.height = 64;
    const c = s.getContext('2d');
    const grad = c.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, `rgba(${r},${g},${b},1)`);
    grad.addColorStop(0.16, `rgba(${r},${g},${b},0.9)`);
    grad.addColorStop(0.42, `rgba(${r},${g},${b},0.22)`);
    grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    c.fillStyle = grad;
    c.fillRect(0, 0, 64, 64);
    sprites[name] = s;
  }
  // A four-point glint for the brightest stars.
  const glint = document.createElement('canvas');
  glint.width = glint.height = 64;
  {
    const c = glint.getContext('2d');
    for (const horizontal of [true, false]) {
      const lg = horizontal ? c.createLinearGradient(0, 32, 64, 32) : c.createLinearGradient(32, 0, 32, 64);
      lg.addColorStop(0, 'rgba(255, 250, 240, 0)');
      lg.addColorStop(0.5, 'rgba(255, 250, 240, 0.95)');
      lg.addColorStop(1, 'rgba(255, 250, 240, 0)');
      c.fillStyle = lg;
      if (horizontal) c.fillRect(0, 31, 64, 2); else c.fillRect(31, 0, 2, 64);
    }
  }

  const rand = (a, b) => a + Math.random() * (b - a);
  const pick = (weighted) => {
    let x = Math.random();
    for (const [value, w] of weighted) if ((x -= w) <= 0) return value;
    return weighted[0][0];
  };

  let W = 0;
  let H = 0;
  let dpr = 1;
  const stars = [];
  const embers = [];
  let meteors = [];
  let nextMeteor = 0;
  let sparks = [];
  let rings = [];

  const newStar = () => {
    const z = Math.random() ** 1.7; // depth: most stars are far away
    return {
      x: Math.random() * W, y: Math.random() * H, z,
      r: 0.35 + z * 1.3, a: rand(0.3, 0.95),
      tw: rand(0.5, 2.4), ph: rand(0, Math.PI * 2), // twinkle speed and phase
      vx: -rand(1, 6) * (0.3 + z), // px/s, a slow drift to the left
      c: Math.random() < 0.14 ? 'warm' : 'star', ox: 0, oy: 0,
      g: z > 0.45 && Math.random() < 0.3, // big enough to glint
    };
  };
  const newEmber = (anywhere) => {
    const z = rand(0.25, 1);
    return {
      x: Math.random() * W, y: anywhere ? Math.random() * H : H + rand(10, 90), z,
      r: 0.9 + z * 2, a: rand(0.35, 0.85),
      vy: -rand(10, 28) * (0.45 + z), // rising, px/s
      sw: rand(6, 24), sf: rand(0.12, 0.45), ph: rand(0, Math.PI * 2), // sideways sway
      c: pick([['orange', 0.42], ['amber', 0.3], ['cyan', 0.16], ['violet', 0.12]]), ox: 0, oy: 0,
    };
  };
  const newMeteor = () => {
    const angle = rand(0.35, 0.6); // below the horizon line, heading left
    const speed = rand(950, 1450);
    return {
      x: rand(W * 0.35, W * 1.1), y: rand(-H * 0.05, H * 0.32),
      vx: -Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
      len: rand(150, 280), life: 0.85, max: 0.85,
    };
  };

  function resize() {
    const w = innerWidth;
    const h = innerHeight;
    dpr = Math.min(small ? 1 : 1.5, window.devicePixelRatio || 1);
    if (W && H) for (const p of stars.concat(embers)) { p.x *= w / W; p.y *= h / H; }
    W = w;
    H = h;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const fit = (list, n, make) => {
      while (list.length < n) list.push(make(true));
      list.length = n;
    };
    const area = w * h;
    fit(stars, Math.min(280, Math.round((area / 7600) * density)), newStar);
    fit(embers, Math.min(70, Math.round((area / 34000) * density)), newEmber);
    if (!running) still();
  }

  // ---- pointer: a glow follows it, nearby stars link up and step aside
  const ptr = { x: 0, y: 0, sx: 0, sy: 0, on: false };
  const par = { x: 0, y: 0, cssX: '', cssY: '' };
  const pointerOff = () => { ptr.on = false; root.classList.remove('pointer'); };
  addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    ptr.x = e.clientX;
    ptr.y = e.clientY;
    if (!ptr.on) {
      ptr.on = true;
      ptr.sx = ptr.x;
      ptr.sy = ptr.y;
      if (running) root.classList.add('pointer');
    }
  }, { passive: true });
  document.addEventListener('mouseout', (e) => { if (!e.relatedTarget) pointerOff(); });
  addEventListener('blur', pointerOff);
  // A small burst of sparks and a ripple wherever you click or tap.
  addEventListener('pointerdown', (e) => {
    if (!running) return;
    for (let i = 0; i < 16; i++) {
      const a = rand(0, Math.PI * 2);
      const v = rand(70, 270);
      const life = rand(0.45, 0.95);
      sparks.push({
        x: e.clientX, y: e.clientY, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 40, life, max: life,
        r: rand(0.9, 2.1), c: pick([['orange', 0.5], ['amber', 0.35], ['warm', 0.15]]),
      });
    }
    if (sparks.length > 160) sparks = sparks.slice(-160);
    rings.push({ x: e.clientX, y: e.clientY, t: 0 });
  }, { passive: true });

  function step(dt, t) {
    const k = 1 - Math.exp(-dt * 7);
    ptr.sx += (ptr.x - ptr.sx) * k;
    ptr.sy += (ptr.y - ptr.sy) * k;
    // Parallax eases back to the middle when the mouse leaves.
    const kp = 1 - Math.exp(-dt * 2.5);
    par.x += ((ptr.on ? ptr.sx / W - 0.5 : 0) - par.x) * kp;
    par.y += ((ptr.on ? ptr.sy / H - 0.5 : 0) - par.y) * kp;
    const cssX = par.x.toFixed(3);
    const cssY = par.y.toFixed(3);
    if (cssX !== par.cssX) root.style.setProperty('--px', (par.cssX = cssX));
    if (cssY !== par.cssY) root.style.setProperty('--py', (par.cssY = cssY));
    if (glow && ptr.on) glow.style.transform = `translate3d(${ptr.sx.toFixed(1)}px, ${ptr.sy.toFixed(1)}px, 0)`;

    for (const s of stars) {
      s.x += s.vx * dt;
      if (s.x < -6) s.x += W + 12;
    }
    for (let i = 0; i < embers.length; i++) {
      embers[i].y += embers[i].vy * dt;
      if (embers[i].y < -24) embers[i] = newEmber(false);
    }
    if (meteorsOn) {
      if (!nextMeteor) nextMeteor = t + rand(2.5, 6);
      if (t > nextMeteor) {
        meteors.push(newMeteor());
        nextMeteor = t + rand(6, 13);
      }
      for (const m of meteors) {
        m.x += m.vx * dt;
        m.y += m.vy * dt;
        m.life -= dt;
      }
      meteors = meteors.filter((m) => m.life > 0);
    }
    if (sparks.length) {
      const drag = Math.exp(-dt * 3.2);
      for (const p of sparks) {
        p.vx *= drag;
        p.vy = p.vy * drag - 36 * dt; // sparks float up like the embers
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.life -= dt;
      }
      sparks = sparks.filter((p) => p.life > 0);
    }
    if (rings.length) {
      for (const r of rings) r.t += dt;
      rings = rings.filter((r) => r.t < 0.65);
    }
  }

  // Push a particle away from the pointer, easing in and out.
  const R = 150;
  function nudge(p, x, y, strength) {
    let tx = 0;
    let ty = 0;
    if (ptr.on) {
      const dx = x - ptr.sx;
      const dy = y - ptr.sy;
      const d2 = dx * dx + dy * dy;
      if (d2 < R * R && d2 > 0.01) {
        const d = Math.sqrt(d2);
        const f = (1 - d / R) ** 2 * strength;
        tx = (dx / d) * f;
        ty = (dy / d) * f;
      }
    }
    p.ox += (tx - p.ox) * 0.12;
    p.oy += (ty - p.oy) * 0.12;
  }

  const near = [];
  function draw(t) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const scroll = window.scrollY || 0;
    near.length = 0;

    for (const s of stars) {
      let x = s.x - par.x * 34 * s.z;
      let y = s.y - par.y * 22 * s.z - scroll * 0.07 * s.z;
      y = ((y % H) + H) % H;
      nudge(s, x, y, 24 * (0.4 + s.z));
      x += s.ox;
      y += s.oy;
      const tw = 0.5 + 0.5 * Math.sin(t * s.tw + s.ph);
      ctx.globalAlpha = s.a * tw;
      const size = s.r * 6;
      ctx.drawImage(sprites[s.c], x - size / 2, y - size / 2, size, size);
      if (s.g && tw > 0.8) {
        ctx.globalAlpha = s.a * ((tw - 0.8) / 0.2) * 0.85;
        const gs = s.r * 13;
        ctx.drawImage(glint, x - gs / 2, y - gs / 2, gs, gs);
      }
      if (ptr.on && near.length < 3 * 30) {
        const dx = x - ptr.sx;
        const dy = y - ptr.sy;
        if (dx * dx + dy * dy < 200 * 200) near.push(x, y, Math.sqrt(dx * dx + dy * dy));
      }
    }

    // Star lines around the pointer, fading with distance from it.
    if (near.length >= 6) {
      ctx.lineWidth = 0.8;
      ctx.strokeStyle = 'rgb(255, 196, 130)';
      for (let i = 0; i < near.length; i += 3) {
        for (let j = i + 3; j < near.length; j += 3) {
          const dx = near[i] - near[j];
          const dy = near[i + 1] - near[j + 1];
          const d2 = dx * dx + dy * dy;
          if (d2 > 120 * 120) continue;
          const fade = 1 - Math.max(near[i + 2], near[j + 2]) / 200;
          ctx.globalAlpha = (1 - Math.sqrt(d2) / 120) * fade * 0.65;
          ctx.beginPath();
          ctx.moveTo(near[i], near[i + 1]);
          ctx.lineTo(near[j], near[j + 1]);
          ctx.stroke();
        }
      }
    }

    for (const e of embers) {
      let x = e.x + Math.sin(t * e.sf * Math.PI * 2 + e.ph) * e.sw - par.x * 46 * e.z;
      let y = e.y - par.y * 30 * e.z;
      nudge(e, x, y, 40 * (0.5 + e.z));
      x += e.ox;
      y += e.oy;
      // Fade in over the bottom quarter of the screen, out over the top half.
      const life = Math.max(0, Math.min(1, (H - e.y) / (H * 0.25), e.y / (H * 0.5)));
      ctx.globalAlpha = e.a * life * (0.78 + 0.22 * Math.sin(t * 2.6 + e.ph));
      const size = e.r * 7;
      ctx.drawImage(sprites[e.c], x - size / 2, y - size / 2, size, size);
    }

    for (const m of meteors) {
      const speed = Math.hypot(m.vx, m.vy);
      const tx = m.x - (m.vx / speed) * m.len;
      const ty = m.y - (m.vy / speed) * m.len;
      const g = ctx.createLinearGradient(m.x, m.y, tx, ty);
      g.addColorStop(0, 'rgba(255, 244, 228, 1)');
      g.addColorStop(0.25, 'rgba(255, 190, 110, 0.55)');
      g.addColorStop(1, 'rgba(255, 138, 31, 0)');
      ctx.globalAlpha = Math.min(1, m.life / 0.3, (m.max - m.life) / 0.08);
      ctx.strokeStyle = g;
      ctx.lineWidth = 1.7;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(m.x, m.y);
      ctx.stroke();
      ctx.drawImage(sprites.warm, m.x - 7, m.y - 7, 14, 14);
    }

    for (const p of sparks) {
      ctx.globalAlpha = p.life / p.max;
      const size = p.r * 7;
      ctx.drawImage(sprites[p.c], p.x - size / 2, p.y - size / 2, size, size);
    }
    if (rings.length) {
      ctx.strokeStyle = 'rgb(255, 176, 96)';
      ctx.lineWidth = 1.5;
      for (const r of rings) {
        const k = r.t / 0.65;
        ctx.globalAlpha = (1 - k) * 0.55;
        ctx.beginPath();
        ctx.arc(r.x, r.y, 6 + 120 * (1 - (1 - k) ** 3), 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }

  // ---- run only when it can be seen and isn't in the way
  let running = false;
  let raf = 0;
  let last = 0;
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (minFrameMs && now - last < minFrameMs - 2) return;
    const dt = Math.min(0.05, Math.max(0, (now - last) / 1000));
    last = now;
    step(dt, now / 1000);
    draw(now / 1000);
  }
  function still() {
    if (!W) return;
    const on = ptr.on;
    ptr.on = false;
    draw(0);
    ptr.on = on;
  }
  function update() {
    const b = document.body.classList;
    const want = !document.hidden && !reduceMq.matches && !b.contains('streaming') && !b.contains('live');
    if (want && !running) {
      running = true;
      last = performance.now();
      raf = requestAnimationFrame(frame);
      if (ptr.on) root.classList.add('pointer');
    } else if (!want && running) {
      running = false;
      cancelAnimationFrame(raf);
      root.classList.remove('pointer');
    }
    if (!running && reduceMq.matches) still();
    root.dataset.state = running ? 'running' : reduceMq.matches ? 'still' : 'paused';
  }

  let resizeRaf = 0;
  addEventListener('resize', () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(resize);
  }, { passive: true });
  document.addEventListener('visibilitychange', update);
  if (reduceMq.addEventListener) reduceMq.addEventListener('change', update);
  new MutationObserver(update).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  resize();
  update();
}
