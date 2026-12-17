// Chicken Remote website: scroll reveal, sticky nav, spotlight cards, hero tilt, counters and
// the background floor fade. The animated background itself is app/js/bg.js.
// Everything here is decoration: the page is complete without it.
(() => {
  // Not inside another site's frame (clickjacking); GitHub Pages can't send the header for it.
  if (window.top !== window.self) {
    const p = document.createElement('p');
    p.style.cssText = 'font: 16px system-ui, sans-serif; color: #fff; padding: 24px';
    const a = Object.assign(document.createElement('a'), { href: location.href, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open the Chicken Remote website in its own tab' });
    a.style.color = '#8be9ff';
    p.append(a);
    document.body.replaceChildren(p);
    return;
  }
  const root = document.documentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  root.classList.add('js');

  // ---- reveal sections as they scroll into view
  const reveal = document.querySelectorAll('.sr');
  if ('IntersectionObserver' in window && !reduce) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        e.target.classList.add('in');
        io.unobserve(e.target);
      }
    }, { rootMargin: '0px 0px -6% 0px', threshold: 0.1 });
    reveal.forEach((el) => io.observe(el));
  } else {
    reveal.forEach((el) => el.classList.add('in'));
  }

  // ---- count the security numbers up when they appear
  const counters = document.querySelectorAll('[data-count]');
  const countUp = (el) => {
    const target = Number(el.dataset.count);
    if (!target || reduce) return;
    const start = performance.now();
    const step = (t) => {
      const p = Math.min(1, (t - start) / 1200);
      el.textContent = String(Math.round(target * (1 - (1 - p) ** 3)));
      if (p < 1) requestAnimationFrame(step);
    };
    el.textContent = '0';
    requestAnimationFrame(step);
  };
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        countUp(e.target);
        io.unobserve(e.target);
      }
    }, { threshold: 0.6 });
    counters.forEach((el) => io.observe(el));
  }

  // ---- nav gets a glass background once the page scrolls
  const nav = document.querySelector('.site-nav');
  const stage = document.getElementById('hero-stage');
  const frame = stage && stage.querySelector('.glow-border');
  const tilt = { scroll: 0, x: 0, y: 0 };
  const applyTilt = () => {
    if (!frame || reduce) return;
    frame.style.setProperty('--rx', `${(8 * (1 - tilt.scroll) - tilt.y * 6).toFixed(2)}deg`);
    frame.style.setProperty('--ry', `${(tilt.x * 8).toFixed(2)}deg`);
  };
  // The neon floor of the background (app/js/bg.js) fades once you scroll past the hero.
  const bg = document.querySelector('.bg-fx');
  let floor = '';
  const onScroll = () => {
    nav.classList.toggle('scrolled', window.scrollY > 8);
    tilt.scroll = Math.min(1, window.scrollY / 420);
    applyTilt();
    const f = (1 - 0.72 * Math.min(1, window.scrollY / 700)).toFixed(2);
    if (bg && f !== floor) bg.style.setProperty('--floor', (floor = f));
  };
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Put the floor's horizon just under the hero text, so its lines never cross words.
  const fine = document.querySelector('.hero .fine');
  const fitFloor = () => {
    if (!bg || !fine) return;
    const below = fine.getBoundingClientRect().bottom + window.scrollY + 26;
    const h = Math.max(0, Math.min(innerHeight * 0.36, innerHeight - below));
    bg.style.setProperty('--floor-h', `${Math.round(h)}px`);
  };
  addEventListener('resize', fitFloor, { passive: true });
  fitFloor();
  if (document.fonts) document.fonts.ready.then(fitFloor);

  if (reduce) return;

  // ---- the hero screenshot leans toward the mouse
  if (frame && matchMedia('(pointer: fine)').matches) {
    let raf = 0;
    addEventListener('pointermove', (e) => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        tilt.x = e.clientX / innerWidth - 0.5;
        tilt.y = e.clientY / innerHeight - 0.5;
        applyTilt();
      });
    }, { passive: true });
  }

  // ---- cards glow where the mouse is
  document.addEventListener('pointermove', (e) => {
    const card = e.target.closest && e.target.closest('.spot');
    if (!card) return;
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mx', `${e.clientX - r.left}px`);
    card.style.setProperty('--my', `${e.clientY - r.top}px`);
  }, { passive: true });
})();
