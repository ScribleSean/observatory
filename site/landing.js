// The landing page's motion. Everything it shows is written into the page at build time (scripts/landing.mjs) from the
// demo's snapshot, so the page reads complete without this script. It fetches nothing and waits on nothing: the sky is
// drawn on the first frame whether or not the fonts have loaded, and drawn again once they have.
(() => {
  const html = document.documentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const frozen = () => reduce.matches || html.classList.contains('still');
  const data = JSON.parse(document.getElementById('data').textContent);
  const $ = id => document.getElementById(id);
  const on = (target, type, handler, options) => target.addEventListener(type, handler, options);
  const TAU = Math.PI * 2;

  /* ---------- The sky: each plan limit is an orbit, today's sessions move along them ---------- */
  const sky = $('sky'), hero = $('hero'), card = $('card');
  const ctx = sky.getContext('2d');
  const INK = '17,17,19', SOLID = '#111113', ACC = '#1f3dff', PAPER = '#f5f4f0';
  const MONO = 'GM, ui-monospace, Menlo, monospace';
  const K = 0.42, PSI = -0.12, COS = Math.cos(PSI), SIN = Math.sin(PSI);
  // How much faster a body moves on the near side of its orbit, and how far ahead the trail reaches.
  const SWING = 0.2, TRAIL = 8;
  const rings = data.rings;
  // Only a ring with a reading is labeled and answers the pointer. One with no reading is drawn dashed.
  const outer = rings.reduce((last, ring, index) => ring.used === null ? last : index, -1);
  const share = rings.map((_, index) => rings.length < 2 ? 0.6 : 0.34 + index * (0.97 - 0.34) / (rings.length - 1));
  // A small seeded generator, so the sky is the same on every visit.
  const seeded = text => { let state = 2166136261; for (let at = 0; at < text.length; at++) state = Math.imul(state ^ text.charCodeAt(at), 16777619); state >>>= 0;
    return () => { state = (state + 0x6d2b79f5) >>> 0; let value = Math.imul(state ^ (state >>> 15), state | 1); value ^= value + Math.imul(value ^ (value >>> 7), value | 61); return ((value ^ (value >>> 14)) >>> 0) / 4294967296; }; };
  const named = data.bodies.filter(body => body.name);
  // The named sessions sit on the near side in the still frame, apart from each other: at 0.85 and 2.35 radians.
  const STILL_ANGLES = [0.85, 2.35, 1.6];
  const bodies = data.bodies.map(body => {
    const next = seeded(body.seed), f = share[body.ring], mega = body.tokens / 1e6;
    const label = named.indexOf(body);
    return { ring: body.ring, name: body.name ?? null, detail: body.detail ?? null, mega,
      size: 2 + Math.sqrt(mega) * 1.25,
      // Bodies named on one ring keep one speed, so they never close in on each other.
      omega: 0.075 / f ** 1.5 * (label >= 0 ? 1 : 0.8 + next() * 0.45),
      start: label >= 0 ? STILL_ANGLES[label % STILL_ANGLES.length] : next() * TAU };
  });
  const count = bodies.length;
  const labelWidth = new Float64Array(count), spot = new Int8Array(count), placed = new Float64Array(count * 4), plates = new Float64Array(16 * 4), bx = new Float64Array(count), by = new Float64Array(count), bd = new Float64Array(count), bt = new Float64Array(count);
  const glows = new Float64Array(rings.length), targets = new Float64Array(rings.length);

  let W = 0, H = 0, dpr = 1, CX = 0, CY = 0, R = 0, phone = false, callouts = true;
  let gridLayer = null, ringLayer = null, ringPaths = [], labelFont = '', detailFont = '', labelSize = 12;
  const layer = () => { const canvas = document.createElement('canvas'); canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); return canvas; };
  let PX = 0, PY = 0;
  const point = (radius, angle) => {
    const ex = radius * Math.cos(angle), ey = K * radius * Math.sin(angle);
    PX = CX + ex * COS - ey * SIN; PY = CY + ex * SIN + ey * COS;
  };
  const ellipse = (radius, from, to) => {
    const path = new Path2D(), steps = Math.max(8, Math.ceil(Math.abs(to - from) / 0.02));
    for (let index = 0; index <= steps; index++) { point(radius, from + (to - from) * index / steps); if (index) path.lineTo(PX, PY); else path.moveTo(PX, PY); }
    return path;
  };

  // Everything that does not move is drawn once per size: the dot grid, the axes, the rings, their arcs and labels.
  function layout() {
    const box = sky.getBoundingClientRect();
    W = Math.max(1, Math.round(box.width)); H = Math.max(1, Math.round(box.height));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    sky.width = Math.round(W * dpr); sky.height = Math.round(H * dpr);
    phone = W < 700;
    callouts = !phone || window.innerWidth > 900; // beside the headline the frame is narrow on a laptop too
    CX = W * 0.5; CY = H * 0.52;
    R = phone ? W * 0.56 : Math.min(W * 0.42, H * 0.44 / K);
    labelSize = phone ? 10 : 13;
    // The highest ring label stays below the frame's caption: the star moves down if it would not.
    if (outer >= 0) CY = Math.max(CY, (phone ? 56 : 44) + labelSize + K * R * share[outer] * COS);
    labelFont = `500 ${phone ? 10 : 12}px ${MONO}`; detailFont = `400 ${phone ? 10 : 12}px ${MONO}`;
    ctx.font = labelFont;
    for (let index = 0; index < count; index++) if (bodies[index].name)
      labelWidth[index] = Math.max(ctx.measureText(bodies[index].name).width, ctx.measureText(bodies[index].detail).width);

    gridLayer = layer();
    const g = gridLayer.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = `rgba(${INK},.16)`;
    const step = phone ? 20 : 24;
    for (let x = (CX % step); x < W; x += step) for (let y = (CY % step); y < H; y += step) g.fillRect(Math.round(x), Math.round(y), 1, 1);
    g.strokeStyle = `rgba(${INK},.18)`; g.lineWidth = 1;
    g.beginPath(); g.moveTo(0, Math.round(CY) + 0.5); g.lineTo(W, Math.round(CY) + 0.5); g.moveTo(Math.round(CX) + 0.5, 0); g.lineTo(Math.round(CX) + 0.5, H); g.stroke();

    ringPaths = rings.map((_, index) => ellipse(R * share[index], 0, TAU));
    ringLayer = layer();
    const r = ringLayer.getContext('2d');
    r.setTransform(dpr, 0, 0, dpr, 0, 0);
    rings.forEach((ring, index) => {
      const radius = R * share[index];
      r.lineWidth = 1; r.strokeStyle = `rgba(${INK},${ring.used === null ? 0.3 : 0.35})`;
      r.setLineDash(ring.used === null ? [3, 5] : []); r.stroke(ringPaths[index]); r.setLineDash([]);
      if (ring.used === null) return;
      const from = Math.PI / 2, to = from - ring.used / 100 * TAU;
      r.lineCap = 'butt'; r.lineWidth = ring.hot ? 4 : 3; r.strokeStyle = ring.hot ? ACC : SOLID;
      r.stroke(ellipse(radius, from, to));
      point(radius, to); r.fillStyle = ring.hot ? ACC : SOLID; r.fillRect(PX - 4.5, PY - 4.5, 9, 9);
      point(radius, from); r.fillStyle = SOLID; r.fillRect(PX - 0.75, PY - 8, 1.5, 16);
    });
    // Each ring's label sits on its far side, on a plate of paper so a body passing behind stays behind. The forecast
    // of the limit that may run out is set in white on the accent.
    r.font = `500 ${labelSize}px ${MONO}`; r.textBaseline = 'middle';
    const spacing = phone ? 0.6 : 1;
    r.letterSpacing = `${spacing}px`;
    rings.forEach((ring, index) => {
      if (ring.used === null) return;
      point(R * share[index], -Math.PI / 2);
      const parts = [[ring.name.toUpperCase(), SOLID, null], [ring.figure.toUpperCase(), `rgba(${INK},.6)`, null]];
      if (ring.phrase) parts.push([ring.phrase.toUpperCase(), ring.hot ? PAPER : `rgba(${INK},.6)`, ring.hot ? ACC : null]);
      const gap = labelSize * 1.2, inset = labelSize * 0.5;
      const widths = parts.map(([text]) => r.measureText(text).width);
      const total = widths.reduce((sum, width) => sum + width, 0) + gap * (parts.length - 1) + inset;
      let x = PX - total / 2;
      const half = labelSize * 0.95;
      r.fillStyle = PAPER; r.fillRect(x - 10, PY - half, total + 20, half * 2);
      if (index < 16) { plates[index * 4] = x - 10; plates[index * 4 + 1] = PY - half; plates[index * 4 + 2] = x + total + 10; plates[index * 4 + 3] = PY + half; }
      parts.forEach(([text, color, block], at) => {
        if (block) { r.fillStyle = block; r.fillRect(x, PY - half, widths[at] + inset, half * 2); x += inset / 2; }
        r.fillStyle = color; r.fillText(text, x, PY + 0.5); x += widths[at] + gap + (block ? inset / 2 : 0);
      });
    });
  }

  // The angle a body has at time t: a steady mean angle, pushed ahead on the near side so it speeds up there.
  const angleAt = (body, t) => { const mean = body.start - body.omega * t; return mean - SWING * Math.cos(mean); };

  function drawBody(index) {
    const body = bodies[index], depth = (bd[index] + 1) / 2, lit = glows[body.ring];
    const alpha = Math.min(1, (0.5 + 0.5 * depth) * (1 + 0.4 * lit));
    const size = body.size * (0.75 + 0.25 * depth) * (phone ? 0.8 : 1);
    const radius = R * share[body.ring];
    const step = 0.012 + 0.004 * Math.sqrt(body.mega);
    ctx.strokeStyle = SOLID;
    for (let at = 0; at < TRAIL; at++) {
      point(radius, bt[index] + at * step); const x0 = PX, y0 = PY;
      point(radius, bt[index] + (at + 1) * step);
      ctx.globalAlpha = alpha * 0.4 * (1 - at / TRAIL); ctx.lineWidth = Math.max(1, size * 0.9 * (1 - at / (TRAIL + 2)));
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(PX, PY); ctx.stroke();
    }
    ctx.globalAlpha = alpha; ctx.fillStyle = SOLID;
    ctx.beginPath(); ctx.arc(bx[index], by[index], size, 0, TAU); ctx.fill();
    ctx.globalAlpha = 1;
  }

  function drawSky(t) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, sky.width, sky.height);
    ctx.drawImage(gridLayer, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineCap = 'butt';
    for (let index = 0; index < count; index++) {
      const body = bodies[index], angle = angleAt(body, t);
      point(R * share[body.ring], angle);
      bx[index] = PX; by[index] = PY; bd[index] = Math.sin(angle); bt[index] = angle;
    }
    for (let index = 0; index < count; index++) if (bd[index] < 0) drawBody(index);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(ringLayer, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // The ring under the pointer thickens, eased in and out.
    for (let index = 0; index < rings.length; index++) {
      if (glows[index] < 0.01) continue;
      ctx.globalAlpha = glows[index]; ctx.lineWidth = 2; ctx.strokeStyle = rings[index].hot ? ACC : SOLID;
      ctx.stroke(ringPaths[index]);
    }
    ctx.globalAlpha = 1;
    // The star: a solid disc that sends out a ring every three seconds, the way the app reads every few minutes.
    ctx.strokeStyle = SOLID; ctx.lineWidth = 1;
    for (let wave = 0; wave < 2; wave++) {
      const k = ((t / 3) + wave / 2) % 1;
      ctx.globalAlpha = 0.5 * (1 - k); ctx.beginPath(); ctx.arc(CX, CY, 9 + k * (phone ? 26 : 40), 0, TAU); ctx.stroke();
    }
    ctx.globalAlpha = 1; ctx.fillStyle = SOLID; ctx.beginPath(); ctx.arc(CX, CY, phone ? 5 : 6, 0, TAU); ctx.fill();
    for (let index = 0; index < count; index++) if (bd[index] >= 0) drawBody(index);
    // A running session is named only on the near half of its orbit, fading in from the side, and not on a phone. Its
    // label takes the first of four spots around the body (keeping last frame's spot while it still fits) that stays in
    // the frame and clear of the ring labels and of the other session labels.
    ctx.textBaseline = 'alphabetic';
    let shown = 0;
    for (let index = 0; index < count; index++) {
      const body = bodies[index];
      if (!callouts || !body.name || bd[index] <= 0) continue;
      const width = labelWidth[index], height = labelSize * 2 + 6;
      let chosen = -1;
      for (let attempt = 0; attempt < 4 && chosen < 0; attempt++) {
        const which = (spot[index] + attempt) % 4, right = which % 2 === 0, above = which < 2;
        const x0 = right ? bx[index] + 16 : bx[index] - 16 - width, y0 = above ? by[index] - 20 - labelSize : by[index] + 16;
        if (x0 < 8 || x0 + width > W - 8 || y0 < 8 || y0 + height > H - 8) continue;
        let clear = true;
        for (let at = 0; at < rings.length && at < 16 && clear; at++)
          if (x0 < plates[at * 4 + 2] && x0 + width > plates[at * 4] && y0 < plates[at * 4 + 3] && y0 + height > plates[at * 4 + 1]) clear = false;
        for (let at = 0; at < shown && clear; at++)
          if (x0 < placed[at * 4 + 2] + 6 && x0 + width + 6 > placed[at * 4] && y0 < placed[at * 4 + 3] + 4 && y0 + height + 4 > placed[at * 4 + 1]) clear = false;
        if (clear) { chosen = which; placed[shown * 4] = x0; placed[shown * 4 + 1] = y0; placed[shown * 4 + 2] = x0 + width; placed[shown * 4 + 3] = y0 + height; }
      }
      if (chosen < 0) continue;
      spot[index] = chosen; shown++;
      const fade = Math.min(1, bd[index] / 0.35), eased = fade * fade * (3 - 2 * fade);
      const side = chosen % 2 === 0 ? 1 : -1, above = chosen < 2;
      const x = placed[(shown - 1) * 4], top = placed[(shown - 1) * 4 + 1], y = top + labelSize;
      ctx.globalAlpha = eased; ctx.strokeStyle = SOLID; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(bx[index] + 6 * side, by[index] + (above ? -6 : 6)); ctx.lineTo(bx[index] + 14 * side, above ? y + 4 : top + 2); ctx.stroke();
      ctx.globalAlpha = eased * 0.9; ctx.fillStyle = PAPER; ctx.fillRect(x - 4, top - 3, labelWidth[index] + 8, labelSize * 2 + 10);
      ctx.globalAlpha = eased; ctx.font = labelFont; ctx.fillStyle = SOLID; ctx.fillText(body.name, x, y);
      ctx.globalAlpha = eased * 0.6; ctx.font = detailFont; ctx.fillText(body.detail, x, y + labelSize + 5);
    }
    ctx.globalAlpha = 1;
  }

  /* The frame clock: it advances by the real time between frames, capped, so speed never depends on frame rate and a
     pause resumes where it stopped. The still frame is t = 0. */
  let clock = 0, last = -1, frame = 0, skyVisible = true;
  const easing = () => { for (let index = 0; index < rings.length; index++) if (Math.abs(glows[index] - targets[index]) > 0.004) return true; return false; };
  const running = () => skyVisible && !document.hidden && (!frozen() || easing());
  function tick(now) {
    frame = 0;
    const dt = last < 0 ? 0 : Math.min(0.1, (now - last) / 1000);
    last = now;
    if (!frozen()) clock += dt;
    const rate = frozen() ? 1 : 1 - Math.exp(-dt * 9);
    for (let index = 0; index < rings.length; index++) glows[index] += (targets[index] - glows[index]) * rate;
    drawSky(clock);
    if (running()) frame = requestAnimationFrame(tick); else last = -1;
  }
  const wake = () => { if (!frame && running()) { last = -1; frame = requestAnimationFrame(tick); } };
  const redraw = () => { layout(); drawSky(frozen() ? 0 : clock); };

  // Pointing at a ring shows its reading. Distances are measured on the flattened orbit, then scaled back to pixels.
  let shownRing = -1;
  function ringAt(x, y) {
    const dx = x - CX, dy = y - CY, ex = dx * COS + dy * SIN, ey = (-dx * SIN + dy * COS) / K;
    const rho = Math.hypot(ex, ey), phi = Math.atan2(ey, ex), scale = Math.hypot(Math.cos(phi), K * Math.sin(phi));
    let best = -1, nearest = 18;
    for (let index = 0; index < rings.length; index++) {
      if (rings[index].used === null) continue;
      const away = Math.abs(rho - R * share[index]) * scale;
      if (away < nearest) { nearest = away; best = index; }
    }
    return best;
  }
  const text = (tag, className, value) => { const node = document.createElement(tag); node.className = className; node.textContent = value; return node; };
  function point2card(index, x, y) {
    if (index !== shownRing) {
      shownRing = index;
      targets.fill(0);
      if (index >= 0) {
        targets[index] = 1;
        const ring = rings[index];
        card.replaceChildren(text('div', 't', ring.name), text('div', 'f', ring.figure),
          ...(ring.headline ? [text('div', ring.hot ? 's acc' : 's', ring.headline)] : []), ...(ring.resets ? [text('div', 'r', ring.resets)] : []));
      }
      card.classList.toggle('on', index >= 0);
      if (frozen()) for (let at = 0; at < rings.length; at++) glows[at] = targets[at];
      wake();
      if (frozen()) drawSky(0);
    }
    if (index >= 0) {
      const left = Math.min(Math.max(8, x + 18), W - 280), top = Math.min(Math.max(8, y + 18), H - 140);
      card.style.transform = `translate3d(${left}px,${top}px,0)`;
    }
  }
  const pointer = event => { const box = sky.getBoundingClientRect(); const x = event.clientX - box.left, y = event.clientY - box.top; point2card(ringAt(x, y), x, y); };
  on(hero, 'pointermove', event => { if (event.pointerType === 'mouse') pointer(event); }, { passive: true });
  on(hero, 'pointerdown', event => { if (event.pointerType !== 'mouse' && !event.target.closest('a, button, .ask')) pointer(event); }, { passive: true });
  on(hero, 'pointerleave', () => point2card(-1, 0, 0));

  /* ---------- The readout: one rolling strip per digit, moved by transform only ---------- */
  const num = $('num'), inst = $('inst'), wins = $('wins'), rname = $('rname'), fw = $('fw'), fr = $('fr'), fc = $('fc');
  const items = [...wins.children];
  const digits = [...num.querySelectorAll('.digit')];
  for (const digit of digits) {
    const strip = document.createElement('span');
    strip.className = 'strip';
    // A blank row after the 9, for a number with fewer digits.
    for (const value of ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '']) strip.append(text('span', '', value));
    digit.replaceChildren(strip);
  }
  const roll = left => {
    const padded = String(left).padStart(digits.length, ' ');
    digits.forEach((digit, index) => { const value = padded[index] === ' ' ? 10 : Number(padded[index]); digit.firstChild.style.transform = `translate3d(0,${-value * 0.8}em,0)`; });
  };
  // The strips start on the final digits, so the page never shows a wrong number; only an entrance rolls them from zero.
  roll(data.limits[data.lead].left);
  const numeric = data.limits.map((limit, index) => limit.left === null ? -1 : index).filter(index => index >= 0);
  let current = data.lead, swapTimer = 0;
  function show(index, { instant = false } = {}) {
    const limit = data.limits[index];
    if (!limit || limit.left === null) return;
    current = index;
    roll(limit.left);
    num.setAttribute('aria-label', `${limit.left} percent left`);
    items.forEach((item, at) => { item.classList.toggle('on', at === index); item.querySelector('button')?.setAttribute('aria-pressed', String(at === index)); });
    const words = () => { rname.textContent = limit.title; fw.textContent = limit.claim; fr.textContent = limit.resets ?? ''; fc.classList.toggle('hot', limit.hot); };
    clearTimeout(swapTimer);
    if (instant || frozen()) { inst.classList.remove('swap'); words(); return; }
    inst.classList.add('swap');
    swapTimer = setTimeout(() => { words(); inst.classList.remove('swap'); }, 360);
  }
  const CYCLE_MS = 5600, HOLD_MS = 9000;
  let cycleTimer = 0, heldUntil = 0, instVisible = false, rolled = false;
  const schedule = () => {
    clearTimeout(cycleTimer);
    if (frozen() || document.hidden || !instVisible || !rolled || numeric.length < 2) return;
    cycleTimer = setTimeout(() => {
      if (performance.now() >= heldUntil) show(numeric[(numeric.indexOf(current) + 1) % numeric.length]);
      schedule();
    }, Math.max(CYCLE_MS, heldUntil - performance.now()));
  };
  // A click, Enter or Space picks a limit. Only that is announced, never the rotation.
  const said = $('said');
  const pick = event => {
    const button = event.target.closest('button[data-i]');
    if (!button) return;
    const index = Number(button.dataset.i), limit = data.limits[index];
    heldUntil = performance.now() + HOLD_MS;
    if (index !== current) show(index);
    said.textContent = `${limit.title}: ${limit.left} percent left. ${[limit.claim, limit.resets].filter(Boolean).join('. ')}.`;
    schedule();
  };
  on(wins, 'click', pick);

  /* ---------- Entrances ----------
     The page is written with every final figure in place, and an entrance only ever runs inside animation frames: the
     first frame sets the starting state, two frames later the section moves to its final state. With no frames (a
     background tab, a paused page), with reduced motion or with no script, nothing moves and the final figures stay. A
     page hidden part way through finishes at once. */
  const black = $('black'), table = $('computers'), week = $('week');
  const counters = [...week.querySelectorAll('[data-to]')];
  const unit = (kind, value) => {
    if (kind === 'usd') return `$${Math.round(value).toLocaleString('en-US')}`;
    if (kind === 'compact') return value >= 1e9 ? `${Math.round(value / 1e9)}B` : value >= 1e6 ? `${Math.round(value / 1e6)}M` : `${Math.round(value / 1e3)}K`;
    return Math.round(value).toLocaleString('en-US');
  };
  let epoch = 0;
  const enter = (target, start, go) => requestAnimationFrame(() => {
    if (document.hidden || frozen()) return;
    const at = epoch;
    target.classList.add('from');
    start();
    requestAnimationFrame(() => requestAnimationFrame(() => { if (at !== epoch) return; target.classList.toggle('from', false); go(at); }));
  });
  // Counts up on the frame clock, so it takes the same time at any frame rate, and ends on the dashboard's own text.
  const countUp = (cells, at) => {
    const begin = performance.now(), length = 1400;
    const step = now => {
      if (at !== epoch) return;
      const k = Math.min(1, (now - begin) / length), eased = 1 - (1 - k) ** 3;
      for (const cell of cells) cell.textContent = k < 1 ? unit(cell.dataset.kind, Number(cell.dataset.to) * eased) : cell.dataset.text;
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  };
  const reveal = target => {
    if (target === inst) {
      enter(inst, () => roll(0), () => { roll(data.limits[current].left); rolled = true; schedule(); });
      return;
    }
    if (target === black) {
      enter(black, () => black.classList.add('typing'), at => {
        const rows = [...black.querySelectorAll('.term .row')];
        rows.forEach((row, index) => setTimeout(() => { if (at === epoch) row.classList.add('in'); }, 120 + index * 200));
        setTimeout(() => { if (at === epoch) black.classList.toggle('typing', false); }, 120 + rows.length * 200);
      });
      return;
    }
    if (target === table) {
      enter(table, () => {}, () => table.querySelectorAll('.tr:not(.th)').forEach((row, index) => { row.style.transitionDelay = `${index * 80}ms`; }));
      return;
    }
    if (target === week) enter(week, () => { for (const cell of counters) cell.textContent = unit(cell.dataset.kind, 0); }, at => countUp(counters, at));
  };
  // Every section to its final state, at once.
  const finish = () => {
    epoch++;
    for (const target of [inst, black, table, week]) for (const name of ['from', 'typing', 'swap']) target.classList.toggle(name, false);
    for (const row of black.querySelectorAll('.term .row')) row.classList.add('in');
    for (const cell of counters) cell.textContent = cell.dataset.text;
    rolled = true;
    show(current, { instant: true });
    for (let at = 0; at < rings.length; at++) glows[at] = targets[at];
    if (W) drawSky(0);
  };

  /* ---------- Copy ---------- */
  const copied = button => { button.textContent = 'Copied'; button.classList.add('done'); setTimeout(() => { button.textContent = 'Copy'; button.classList.remove('done'); }, 1600); };
  for (const button of document.querySelectorAll('[data-copy]')) on(button, 'click', () => {
    const value = $(button.dataset.copy).textContent;
    // Where the clipboard is not allowed, the line is selected so a keyboard copy takes it.
    const fallback = () => { const range = document.createRange(); range.selectNodeContents($(button.dataset.copy)); getSelection().removeAllRanges(); getSelection().addRange(range); };
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(value).then(() => copied(button), fallback); else fallback();
  });

  /* ---------- Start ---------- */
  redraw();
  if (frozen()) finish();
  if (typeof IntersectionObserver === 'function') {
    new IntersectionObserver(entries => { skyVisible = entries.some(entry => entry.isIntersecting); wake(); }).observe(hero);
    new IntersectionObserver(entries => { instVisible = entries.some(entry => entry.isIntersecting); schedule(); }).observe(inst);
    const once = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) { once.unobserve(entry.target); if (!frozen()) reveal(entry.target); }
    }, { threshold: 0.2 });
    for (const target of [inst, black, table, week]) once.observe(target);
  } else { instVisible = true; rolled = true; }
  wake();

  // A new size is drawn in the same frame, so the sky never shows stretched or blank.
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => redraw()).observe(sky);
  else on(window, 'resize', redraw);
  // The labels are drawn again once the fonts arrive. A font that fails to load leaves the fallback in place.
  if (document.fonts) {
    document.fonts.ready.then(redraw, () => {});
    on(document.fonts, 'loadingdone', redraw);
  }
  on(document, 'visibilitychange', () => { html.classList.toggle('paused', document.hidden); if (document.hidden) finish(); wake(); schedule(); });
  const settle = () => { if (frozen()) { clearTimeout(cycleTimer); finish(); } else { wake(); schedule(); } };
  new MutationObserver(settle).observe(html, { attributes: true, attributeFilter: ['class'] });
  on(reduce, 'change', settle);
})();
