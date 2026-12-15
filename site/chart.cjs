// Shared by the build (Node, for the static page) and the page itself (for scrubbing), so both draw the same thing.
const ObsChart = (function () {
  const NOW = 138.6, WEEK = 168, DAYS = ['Fri', 'Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  const NAMES = { all: 'Claude', fable: 'Fable' };
  const T = []; for (let i = 0; i <= 138; i++) T.push(i); T.push(NOW);

  // A time in hours since the window opened (Fri 5 PM), worded with its day: "Tue 6 PM", "Thu 11:36 AM".
  function label(h) {
    const mins = Math.round(h * 60) + 17 * 60, day = Math.floor(mins / 1440), m = mins % 1440, hr = Math.floor(m / 60), mi = m % 60;
    return DAYS[day] + ' ' + ((hr % 12) || 12) + (mi ? ':' + (mi < 10 ? '0' : '') + mi : '') + (hr < 12 ? ' AM' : ' PM');
  }
  function valueAt(r, t) { let v = 0; for (let i = 0; i < T.length && T[i] <= t + 1e-9; i++) v = r[i]; return v; }

  // Each hour's forecast is the app's own (lib/forecast.mjs windowForecast and worded), worked out by the build from
  // the readings before that hour and passed in as F: {s: status, l, w, x: the headline's lead, time and tail,
  // r: the claimed run-out in hours since the window opened, k: the share left at the reset}.
  function at(F, key, t) { const i = T.indexOf(t); return F[key][i < 0 ? T.length - 1 : i]; }

  function state(R, F, key, t) {
    const f = at(F, key, t), name = NAMES[key], when = label(t), used = Math.round(valueAt(R[key], t));
    const head = f.w ? f.l + ' ' + f.w + (f.x ? ' ' + f.x : '') : f.l;
    return { t: t, key: key, name: name, when: when, lead: f.l, at: f.w, tail: f.x, used: used,
      star: f.s === 'runs-out' ? 'bar' : 'dot', isNow: Math.abs(t - NOW) < 1e-6, f: f,
      valuetext: when + ', ' + used + '% used, ' + head };
  }

  // The Refractor at side 18 (lib/glance-icon.mjs SNAPPED[18]): the tube fills to the share used, the star is the state.
  function mark(used, star) {
    const f = Math.min(1, Math.max(0.04, used / 100)), x = (2.5 + 10 * f).toFixed(2), y = (12 - 5 * f).toFixed(2);
    return '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 12L12.5 7" stroke="currentColor" stroke-width="4" opacity=".28"/>'
      + '<path d="M2.5 12L' + x + ' ' + y + '" stroke="var(--claude)" stroke-width="4"/>'
      + '<path d="M1 12.75L2.875 11.8125" stroke="currentColor" stroke-width="2"/>'
      + '<path d="M7.5 12L5 17M7.5 12L10 17" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/>'
      + (star === 'bar' ? '<rect x="14" y="1" width="2" height="6" rx=".5" fill="var(--claude)"/>' : '<circle cx="15" cy="4" r="2" fill="var(--claude)"/>')
      + '</svg>';
  }

  function svg(G, R, F, key, t) {
    const r = R[key], s = state(R, F, key, t), f = s.f;
    const X = function (h) { return +(G.x0 + h * (G.x1 - G.x0) / WEEK).toFixed(1); };
    const Y = function (p) { return +(G.yb - p * (G.yb - G.yt) / 100).toFixed(1); };
    const fs = G.fs, o = [];
    o.push('<defs><clipPath id="past-' + G.id + '"><rect x="0" y="0" width="' + X(t) + '" height="' + G.h + '"/></clipPath></defs>');
    o.push('<g class="grid">' + [0, 25, 50, 75, 100].map(function (p) { return '<path d="M0 ' + Y(p) + 'H' + G.w + '"/>'; }).join('') + '</g>');
    o.push('<text class="ylab" x="2" y="' + (Y(100) - fs * 0.6).toFixed(1) + '">100%</text><text class="ylab" x="2" y="' + (Y(50) - fs * 0.6).toFixed(1) + '">50%</text>');
    const mids = [7, 31, 55, 79, 103, 127, 151];
    o.push('<g class="tick">' + mids.map(function (h) { return '<path d="M' + X(h) + ' ' + G.yb + 'v' + Math.round(fs * 0.6) + '"/>'; }).join('') + '</g>');
    o.push('<g class="days">' + mids.map(function (h, i) { return '<text x="' + X(h) + '" y="' + G.ay + '">' + DAYS[i + 1] + '</text>'; }).join('') + '</g>');
    o.push('<path class="even" d="M' + X(0) + ' ' + Y(0) + 'L' + X(WEEK) + ' ' + Y(100) + '"/>');
    let d = 'M' + X(0) + ' ' + Y(0);
    for (let i = 1; i < T.length; i++) d += 'H' + X(T[i]) + 'V' + Y(r[i]);
    const area = d + 'H' + X(NOW) + 'V' + Y(0) + 'Z';
    o.push('<path class="area later" d="' + area + '"/><path class="line later" d="' + d + '"/>');
    o.push('<g clip-path="url(#past-' + G.id + ')"><path class="area" d="' + area + '"/><path class="line" d="' + d + '"/></g>');
    o.push('<path class="reset" d="M' + X(WEEK) + ' ' + G.yt0 + 'V' + G.yb + '"/>');
    const sx = X(t), sy = Y(s.used);
    o.push('<path class="scrub" d="M' + sx + ' ' + G.yt0 + 'V' + G.yb + '"/>');
    if (f.s === 'runs-out' && f.r !== null) {
      const rx = X(f.r), ry = Y(100);
      o.push('<path class="proj" d="M' + sx + ' ' + sy + 'L' + rx + ' ' + ry + '"/>');
      o.push('<circle class="ring" cx="' + rx + '" cy="' + ry + '" r="' + (fs * 0.42).toFixed(1) + '"/>');
      const w = Math.max(s.at.length, 11) * fs * 0.62 + fs * 1.2, bh = fs * 2.9, by = ry + fs * 0.9;
      let right = rx - fs * 0.9, left = right - w;
      if (left < fs * 5) { left = rx + fs * 0.9; right = left + w; }
      o.push('<path class="leader" d="M' + rx + ' ' + ry + 'L' + (left > rx ? left : right).toFixed(1) + ' ' + (by + fs * 0.4).toFixed(1) + '"/>');
      o.push('<rect class="call" x="' + left.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="' + (fs * 0.45).toFixed(1) + '"/>');
      o.push('<text class="callt" x="' + (left + fs * 0.6).toFixed(1) + '" y="' + (by + fs * 1.25).toFixed(1) + '">' + (s.lead.endsWith('from') ? 'From ' : '') + s.at + '</text>');
      o.push('<text class="calls" x="' + (left + fs * 0.6).toFixed(1) + '" y="' + (by + fs * 2.35).toFixed(1) + '">' + (f.x || 'forecast range') + '</text>');
    } else if (f.s === 'room' && f.k !== null) {
      const end = 100 - f.k;
      o.push('<path class="proj" d="M' + sx + ' ' + sy + 'L' + X(WEEK) + ' ' + Y(end) + '"/>');
    }
    o.push('<circle class="dot" cx="' + sx + '" cy="' + sy + '" r="' + (fs * 0.4).toFixed(1) + '"/>');
    const tx = sx + fs * 0.7, anchor = 'start';
    o.push('<text class="nowt" x="' + tx.toFixed(1) + '" y="' + (sy + fs * 1.45).toFixed(1) + '" text-anchor="' + anchor + '">' + s.used + '%</text>');
    return o.join('');
  }

  return { NOW: NOW, T: T, WEEK: WEEK, label: label, state: state, svg: svg, mark: mark,
    G: { dk: { id: 'dk', w: 1000, h: 470, x0: 0, x1: 998, yt: 58, yt0: 30, yb: 420, fs: 13, ay: 454 },
         ph: { id: 'ph', w: 600, h: 570, x0: 0, x1: 597, yt: 72, yt0: 40, yb: 500, fs: 21, ay: 546 } } };
})();
if (typeof module !== 'undefined') module.exports = ObsChart;
