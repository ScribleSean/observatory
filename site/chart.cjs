// Shared by the build (Node, for the static page) and the page itself (for scrubbing), so both draw the same thing.
var ObsChart = (function () {
  var NOW = 138.6, WEEK = 168, DAYS = ['Fri', 'Sat', 'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
  var NAMES = { all: 'Claude', fable: 'Fable' };
  var T = []; for (var i = 0; i <= 138; i++) T.push(i); T.push(NOW);

  // A time in hours since the window opened (Fri 5 PM), worded with its day: "Tue 6 PM", "Thu 11:36 AM".
  function label(h) {
    var mins = Math.round(h * 60) + 17 * 60, day = Math.floor(mins / 1440), m = mins % 1440, hr = Math.floor(m / 60), mi = m % 60;
    return DAYS[day] + ' ' + ((hr % 12) || 12) + (mi ? ':' + (mi < 10 ? '0' : '') + mi : '') + (hr < 12 ? ' AM' : ' PM');
  }
  function valueAt(r, t) { var v = 0; for (var i = 0; i < T.length && T[i] <= t + 1e-9; i++) v = r[i]; return v; }

  // The product's rule: the pace is the last day of readings (the time since the window opened, when that is less),
  // a window says nothing until a tenth of it has passed unless 25% or less is left or it burns fast, and a run-out
  // time is said to the hour.
  function forecast(r, t) {
    var used = valueAt(r, t), left = 100 - used;
    var fast = used >= 20 && used / 100 >= 3 * t / WEEK;
    if (t < WEEK * 0.1 && left > 25 && !fast) return { used: used, status: 'early', rate: null };
    var span = Math.min(24, t), rate = span > 0 ? (used - valueAt(r, t - span)) / span : 0;
    if (rate > 0) {
      var out = t + left / rate;
      if (out < WEEK) return { used: used, status: 'runs-out', rate: rate, at: Math.round(out) };
    }
    return { used: used, status: 'room', rate: rate, tight: left <= 25 };
  }

  function state(R, key, t) {
    var f = forecast(R[key], t), name = NAMES[key], when = label(t), lead, at = '', phrase;
    if (f.status === 'early') { lead = name + ':'; phrase = 'Too early to forecast'; }
    else if (f.status === 'runs-out') { lead = name + ' may run out'; at = label(f.at); phrase = 'may run out ' + at; }
    else if (f.tight) { lead = name + ' lasts until'; at = 'Fri 5 PM'; phrase = 'lasts until Fri 5 PM'; }
    else { lead = name + ' has room'; at = 'to the reset'; phrase = 'has room to the reset'; }
    var pct = Math.round(f.used);
    return { t: t, key: key, name: name, when: when, lead: lead, at: at, phrase: phrase, used: pct,
      star: f.status === 'runs-out' ? 'bar' : 'dot', isNow: Math.abs(t - NOW) < 1e-6, f: f,
      valuetext: when + ', ' + pct + '% used, ' + name + ' ' + (f.status === 'early' ? 'too early to forecast' : phrase) };
  }

  // The Refractor at side 18 (lib/glance-icon.mjs SNAPPED[18]): the tube fills to the share used, the star is the state.
  function mark(used, star) {
    var f = Math.min(1, Math.max(0.04, used / 100)), x = (2.5 + 10 * f).toFixed(2), y = (12 - 5 * f).toFixed(2);
    return '<svg viewBox="0 0 18 18" aria-hidden="true"><path d="M2.5 12L12.5 7" stroke="currentColor" stroke-width="4" opacity=".28"/>'
      + '<path d="M2.5 12L' + x + ' ' + y + '" stroke="var(--claude)" stroke-width="4"/>'
      + '<path d="M1 12.75L2.875 11.8125" stroke="currentColor" stroke-width="2"/>'
      + '<path d="M7.5 12L5 17M7.5 12L10 17" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/>'
      + (star === 'bar' ? '<rect x="14" y="1" width="2" height="6" rx=".5" fill="var(--claude)"/>' : '<circle cx="15" cy="4" r="2" fill="var(--claude)"/>')
      + '</svg>';
  }

  function svg(G, R, key, t) {
    var r = R[key], s = state(R, key, t), f = s.f;
    var X = function (h) { return +(G.x0 + h * (G.x1 - G.x0) / WEEK).toFixed(1); };
    var Y = function (p) { return +(G.yb - p * (G.yb - G.yt) / 100).toFixed(1); };
    var fs = G.fs, o = [];
    o.push('<defs><clipPath id="past-' + G.id + '"><rect x="0" y="0" width="' + X(t) + '" height="' + G.h + '"/></clipPath></defs>');
    o.push('<g class="grid">' + [0, 25, 50, 75, 100].map(function (p) { return '<path d="M0 ' + Y(p) + 'H' + G.w + '"/>'; }).join('') + '</g>');
    o.push('<text class="ylab" x="2" y="' + (Y(100) - fs * 0.6).toFixed(1) + '">100%</text><text class="ylab" x="2" y="' + (Y(50) - fs * 0.6).toFixed(1) + '">50%</text>');
    var mids = [7, 31, 55, 79, 103, 127, 151];
    o.push('<g class="tick">' + mids.map(function (h) { return '<path d="M' + X(h) + ' ' + G.yb + 'v' + Math.round(fs * 0.6) + '"/>'; }).join('') + '</g>');
    o.push('<g class="days">' + mids.map(function (h, i) { return '<text x="' + X(h) + '" y="' + G.ay + '">' + DAYS[i + 1] + '</text>'; }).join('') + '</g>');
    o.push('<path class="even" d="M' + X(0) + ' ' + Y(0) + 'L' + X(WEEK) + ' ' + Y(100) + '"/>');
    var d = 'M' + X(0) + ' ' + Y(0);
    for (var i = 1; i < T.length; i++) d += 'H' + X(T[i]) + 'V' + Y(r[i]);
    var area = d + 'H' + X(NOW) + 'V' + Y(0) + 'Z';
    o.push('<path class="area later" d="' + area + '"/><path class="line later" d="' + d + '"/>');
    o.push('<g clip-path="url(#past-' + G.id + ')"><path class="area" d="' + area + '"/><path class="line" d="' + d + '"/></g>');
    o.push('<path class="reset" d="M' + X(WEEK) + ' ' + G.yt0 + 'V' + G.yb + '"/>');
    var sx = X(t), sy = Y(f.used);
    o.push('<path class="scrub" d="M' + sx + ' ' + G.yt0 + 'V' + G.yb + '"/>');
    if (f.status === 'runs-out') {
      var rx = X(f.at), ry = Y(100);
      o.push('<path class="proj" d="M' + sx + ' ' + sy + 'L' + rx + ' ' + ry + '"/>');
      o.push('<circle class="ring" cx="' + rx + '" cy="' + ry + '" r="' + (fs * 0.42).toFixed(1) + '"/>');
      var w = Math.max(s.at.length, 11) * fs * 0.62 + fs * 1.2, bh = fs * 2.9, right = rx - fs * 0.9, left = right - w, by = ry + fs * 0.9;
      if (left < fs * 5) { left = rx + fs * 0.9; right = left + w; }
      o.push('<path class="leader" d="M' + rx + ' ' + ry + 'L' + (left > rx ? left : right).toFixed(1) + ' ' + (by + fs * 0.4).toFixed(1) + '"/>');
      o.push('<rect class="call" x="' + left.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="' + (fs * 0.45).toFixed(1) + '"/>');
      o.push('<text class="callt" x="' + (left + fs * 0.6).toFixed(1) + '" y="' + (by + fs * 1.25).toFixed(1) + '">' + s.at + '</text>');
      o.push('<text class="calls" x="' + (left + fs * 0.6).toFixed(1) + '" y="' + (by + fs * 2.35).toFixed(1) + '">at this pace</text>');
    } else if (f.status === 'room' && f.rate > 0) {
      var end = Math.min(100, f.used + f.rate * (WEEK - t));
      o.push('<path class="proj" d="M' + sx + ' ' + sy + 'L' + X(WEEK) + ' ' + Y(end) + '"/>');
    }
    o.push('<circle class="dot" cx="' + sx + '" cy="' + sy + '" r="' + (fs * 0.4).toFixed(1) + '"/>');
    var tx = sx + fs * 0.7, anchor = 'start';
    o.push('<text class="nowt" x="' + tx.toFixed(1) + '" y="' + (sy + fs * 1.45).toFixed(1) + '" text-anchor="' + anchor + '">' + s.used + '%</text>');
    return o.join('');
  }

  return { NOW: NOW, label: label, state: state, svg: svg, mark: mark,
    G: { dk: { id: 'dk', w: 1000, h: 470, x0: 0, x1: 998, yt: 58, yt0: 30, yb: 420, fs: 13, ay: 454 },
         ph: { id: 'ph', w: 600, h: 570, x0: 0, x1: 597, yt: 72, yt0: 40, yb: 500, fs: 21, ay: 546 } } };
})();
if (typeof module !== 'undefined') module.exports = ObsChart;
