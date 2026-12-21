import test from 'node:test';
import assert from 'node:assert/strict';
import { readingsFor, windowForecast, engineForecast, scarcest, sentence, when, between, projection, burnAfter, forecast, lookbackMs, offReason, earlyMs, tooEarly, lastReading } from '../lib/forecast.mjs';
import { ENGINE_OFF_MS } from '../lib/freshness.mjs';

const HOUR = 3600000;
const now = Date.parse('2026-11-12T15:00:00Z'); // Thursday, 10 AM in New York
const context = { now, timeZone: 'America/New_York' };
const iso = at => new Date(at).toISOString();
// Readings every 10 minutes for the last `hours`, falling `perHour` points an hour to `remaining` now.
const burning = (remaining, perHour, hours, resetsAt) => Array.from({ length: hours * 6 }, (_, index) => {
  const ago = (hours * 6 - index) * HOUR / 6;
  return { at: now - ago, remaining: remaining + perHour * ago / HOUR, resetsAt };
});

test('no reading means unknown, not zero', () => {
  const result = windowForecast({ remaining: null, resetsAt: null, durationMinutes: 300, readings: [], now });
  assert.equal(result.status, 'unknown');
  assert.equal(result.remaining, null);
});

// A weekly window opened 30 hours ago: 60 points at 2 an hour.
const WEEK = 10080, steadyReset = now + (168 - 30) * HOUR;

test('steady use runs out before the reset at the measured pace', () => {
  const result = windowForecast({ remaining: 40, resetsAt: iso(steadyReset), durationMinutes: WEEK, readings: burning(40, 2, 24, steadyReset), now });
  assert.equal(result.status, 'runs-out');
  assert.equal(result.ratePerHour, 2);
  assert.ok(Math.abs(Date.parse(result.runoutAt) - (now + 20 * HOUR)) < 60000);
  // A day of readings measures the pace, but is too little history for a range.
  assert.equal(result.confidence, 'medium');
  assert.equal(result.earliestAt, null);
});

test('a burst fades toward the average pace since the window opened', () => {
  // 20 points in 100 hours, then 5 an hour for the last hour.
  const reset = now + 68 * HOUR;
  const readings = burning(80, 5, 1, reset);
  const ahead = projection({ remaining: 80, resetsAt: iso(reset), durationMinutes: WEEK, readings, now });
  assert.equal(ahead.pace.average, 0.2);
  assert.ok(Math.abs(ahead.pace.recent - 5) < 0.01);
  // An hour on, most of the burst still counts. Two days on, the average has taken over.
  assert.ok(burnAfter(ahead.pace, 1) > 3.5 && burnAfter(ahead.pace, 1) < 5);
  assert.ok(Math.abs(burnAfter(ahead.pace, 48) - (0.2 * 48 + 4.8 * 2)) < 0.01);
  // A straight line at 5 an hour would run out in 16 hours. The window lasts.
  assert.equal(windowForecast({ remaining: 80, resetsAt: iso(reset), durationMinutes: WEEK, readings, now }).status, 'room');
});

test('a quiet hour does not hide a week of steady use', () => {
  // 80 points in 100 hours, and nothing in the last hour.
  const reset = now + 68 * HOUR;
  const result = windowForecast({ remaining: 20, resetsAt: iso(reset), durationMinutes: WEEK, readings: burning(20, 0, 1, reset), now });
  assert.equal(result.status, 'runs-out');
  assert.ok(Date.parse(result.runoutAt) > now + 25 * HOUR && Date.parse(result.runoutAt) < now + 28 * HOUR);
});

// Six weeks of the same week: 2 points an hour for 8 hours on weekdays, nothing otherwise.
function workweeks(until) {
  const readings = [];
  const opened = at => Math.floor((at - 4 * 24 * HOUR) / (7 * 24 * HOUR)) * 7 * 24 * HOUR + 4 * 24 * HOUR; // windows open Mondays 00:00 UTC
  let used = 0, window = opened(until - 42 * 24 * HOUR);
  for (let at = window; at <= until; at += HOUR / 2) {
    if (opened(at) !== window) { window = opened(at); used = 0; }
    readings.push({ at, remaining: 100 - used, resetsAt: window + 7 * 24 * HOUR });
    const date = new Date(at), weekday = date.getUTCDay(), hour = date.getUTCHours();
    if (weekday >= 1 && weekday <= 5 && hour >= 14 && hour < 22) used = Math.min(100, used + 1);
  }
  return readings;
}

test('with weeks of history the forecast states a range, and an idle weekend ahead widens it', () => {
  // Friday 22:00 UTC, the work week over: 80 used, 20 left, reset Monday.
  const friday = Date.parse('2026-11-13T22:00:00Z');
  const readings = workweeks(friday);
  const current = readings.at(-1);
  assert.equal(current.remaining, 20);
  const input = { remaining: 20, resetsAt: iso(current.resetsAt), durationMinutes: WEEK, readings: readings.slice(0, -1), now: friday };
  const ahead = projection(input);
  const sunday = ahead.after(48);
  // The average pace says 23 more points by Sunday night. Past Fridays say that is too many.
  assert.equal(sunday.left, 0);
  assert.ok(sunday.high > 10, 'the range admits the idle weekends that past forecasts missed');
  const result = windowForecast(input);
  assert.equal(result.status, 'runs-out');
  assert.equal(result.confidence, 'high');
  assert.ok(Date.parse(result.earliestAt) < Date.parse(result.runoutAt), 'the early end comes before the single time');
  assert.equal(result.latestAt, null, 'the optimistic end lasts to the reset');
  assert.equal(sentence([engineForecast('claude', 'Claude', [{ ...result, window: 'weekly' }])], { now: friday, timeZone: 'America/New_York' }).startsWith('Claude may run out from '), true);
});

test('a window that has room in every past week says so with high confidence', () => {
  // Tuesday 1 PM UTC, before the day's work: past the first tenth of the week. These weeks use 80 points, so the range
  // reaches a run-out on Saturday, but the forecast itself lasts. Monday noon, with nothing spent, is too early (below).
  const tuesday = Date.parse('2026-11-10T13:00:00Z');
  const readings = workweeks(tuesday);
  const result = windowForecast({ remaining: readings.at(-1).remaining, resetsAt: iso(readings.at(-1).resetsAt), durationMinutes: WEEK, readings: readings.slice(0, -1), now: tuesday });
  assert.equal(result.status, 'room');
  assert.equal(result.confidence, 'high');
  assert.ok(Date.parse(result.earliestAt) < Date.parse(result.resetsAt));
});

test('Monday noon, twelve hours into the week, is too early to forecast', () => {
  const monday = Date.parse('2026-11-09T12:00:00Z');
  const readings = workweeks(monday);
  const result = windowForecast({ remaining: readings.at(-1).remaining, resetsAt: iso(readings.at(-1).resetsAt), durationMinutes: WEEK, readings: readings.slice(0, -1), now: monday });
  assert.equal(result.status, 'early');
  assert.equal(result.runoutAt, null);
});

test('the range is worded by how sure it is', () => {
  const claude = { engine: 'claude', name: 'Claude', status: 'runs-out', remaining: 30, at: '2026-11-13T21:00:00Z', resetsAt: '2026-11-13T22:00:00Z', confidence: 'high' };
  assert.equal(sentence([{ ...claude, earliestAt: '2026-11-13T20:00:00Z', latestAt: '2026-11-13T21:40:00Z' }], context), 'Claude may run out Fri 3–5 PM.');
  assert.equal(sentence([{ ...claude, earliestAt: '2026-11-13T02:00:00Z', latestAt: '2026-11-13T13:00:00Z' }], context), 'Claude may run out Thu 9 PM to Fri 8 AM.');
  assert.equal(sentence([{ ...claude, earliestAt: '2026-11-13T20:00:00Z', latestAt: null }], context), 'Claude may run out from Fri 3 PM.');
  assert.equal(sentence([{ ...claude, status: 'room', remaining: 17, at: null, earliestAt: '2026-11-13T20:00:00Z', latestAt: null }], context), 'Claude likely lasts until Fri 5 PM.');
  assert.equal(sentence([{ ...claude, status: 'room', remaining: 17, at: null, earliestAt: null, latestAt: null }], context), 'Claude lasts until Fri 5 PM.');
  // With plenty left, a pessimistic end before the reset is not worth a warning.
  assert.equal(sentence([{ ...claude, status: 'room', remaining: 60, at: null, earliestAt: '2026-11-13T20:00:00Z', latestAt: null }], context), 'Claude has room.');
  // No range: the single time, as a pace.
  assert.equal(sentence([claude], context), 'Claude runs out Fri 4 PM at this pace.');
});

test('ranges read as hours in a day, a night across two days, or days', () => {
  assert.equal(between('2026-11-12T20:00:00Z', '2026-11-12T23:00:00Z', context), 'Thu 3–6 PM');
  assert.equal(between('2026-11-12T16:00:00Z', '2026-11-12T19:00:00Z', context), 'Thu 11 AM–2 PM');
  assert.equal(between('2026-11-13T11:00:00Z', '2026-11-13T14:00:00Z', context), 'Fri 6–9 AM');
  assert.equal(between('2026-11-12T20:00:00Z', '2026-11-12T20:20:00Z', context), 'Thu 3 PM');
  assert.equal(between('2026-11-13T20:00:00Z', '2026-11-15T20:00:00Z', context), 'Fri to Sun');
  assert.equal(between('2026-11-12T20:00:00Z', '2026-11-14T20:00:00Z', context), 'by Sat');
  assert.equal(between('2026-11-17T20:00:00Z', '2026-11-20T20:00:00Z', context), 'Nov 17 to Nov 20');
  assert.equal(between('2026-11-12T20:00:00Z', '2026-11-20T20:00:00Z', context), 'Nov 12 to Nov 20');
});

test('an idle window has room', () => {
  const reset = now + 48 * HOUR;
  const result = windowForecast({ remaining: 30, resetsAt: iso(reset), durationMinutes: 10080, readings: burning(30, 0, 24, reset), now });
  assert.equal(result.status, 'room');
  assert.equal(result.runoutAt, null);
});

test('a window that resets before it would run out has room', () => {
  const reset = now + 5 * HOUR;
  const result = windowForecast({ remaining: 40, resetsAt: iso(reset), durationMinutes: 10080, readings: burning(40, 2, 24, reset), now });
  assert.equal(result.status, 'room');
});

test('a spent window is out until its reset', () => {
  const result = windowForecast({ remaining: 0, resetsAt: iso(now + 3 * HOUR), durationMinutes: 300, readings: [], now });
  assert.equal(result.status, 'out');
});

test('readings from before a reset do not count toward the pace', () => {
  const oldReset = now - 2 * HOUR, reset = now + 3 * HOUR;
  const before = burning(5, 10, 3, oldReset).filter(reading => reading.at < oldReset);
  const after = burning(98, 1, 2, reset);
  const result = windowForecast({ remaining: 98, resetsAt: iso(reset), durationMinutes: 300, readings: [...before, ...after], now });
  assert.equal(result.ratePerHour, 1);
  assert.equal(result.status, 'room');
});

test('a reset further off than the window is long falls back to the straight line', () => {
  // The stored length says a week, and the reset is 200 hours away.
  const reset = now + 200 * HOUR;
  const result = windowForecast({ remaining: 50, resetsAt: iso(reset), durationMinutes: WEEK, readings: burning(50, 2, 24, reset), now });
  assert.equal(result.status, 'runs-out');
  assert.equal(result.ratePerHour, 2);
});

test('one reading and the window length give the average pace, at low confidence', () => {
  // Half of a 5-hour window spent in its first two hours.
  const result = windowForecast({ remaining: 50, resetsAt: iso(now + 3 * HOUR), durationMinutes: 300, readings: [], now });
  assert.equal(result.status, 'runs-out');
  assert.equal(result.ratePerHour, 25);
  assert.equal(result.confidence, 'low');
  assert.equal(Math.round((Date.parse(result.runoutAt) - now) / HOUR), 2);
});

test('readings of a window that changed length under the same name are left out', () => {
  const reset = now + 24 * HOUR;
  const point = (ago, r, d) => ({ p: 'codex', w: 'primary', o: 'Mac', t: iso(now - ago * HOUR), r, x: iso(reset), d });
  const view = { limitHistory: [{ host: 'Mac', points: [point(3, 10, 300), point(2, 90, 43200), point(1, 89, 43200)] }] };
  assert.deepEqual(readingsFor(view, 'codex', 'primary', 43200).map(reading => reading.remaining), [90, 89]);
  assert.equal(readingsFor(view, 'codex', 'primary').length, 3);
});

test('too few readings and no window length give no pace and a low confidence', () => {
  const result = windowForecast({ remaining: 50, resetsAt: iso(now + 4 * HOUR), durationMinutes: null,
    readings: [{ at: now - 5 * 60000, remaining: 51, resetsAt: now + 4 * HOUR }], now });
  assert.equal(result.status, 'early');
  assert.equal(result.ratePerHour, null);
  assert.equal(result.confidence, 'low');
});

test('the pace looks back about a day for long windows and an hour or two for short ones', () => {
  assert.equal(lookbackMs(10080), 24 * HOUR);
  assert.equal(lookbackMs(300), 2 * HOUR);
  assert.equal(lookbackMs(null), HOUR);
});

test('an engine is as tight as its tightest window', () => {
  const engine = engineForecast('claude', 'Claude', [
    { status: 'room', remaining: 20, resetsAt: iso(now + HOUR), runoutAt: null, confidence: 'high', window: '5-hour' },
    { status: 'runs-out', remaining: 60, resetsAt: iso(now + 90 * HOUR), runoutAt: iso(now + 30 * HOUR), confidence: 'high', window: 'weekly' },
  ]);
  assert.equal(engine.status, 'runs-out');
  assert.equal(engine.remaining, 60);
  assert.equal(engine.window, 'weekly');
});

test('the scarcer engine is the one that runs out, even with more left', () => {
  const claude = { engine: 'claude', name: 'Claude', status: 'runs-out', remaining: 40, at: iso(now + 10 * HOUR) };
  const codex = { engine: 'codex', name: 'Codex', status: 'room', remaining: 20, at: null };
  assert.equal(scarcest([codex, claude]), claude);
  assert.equal(scarcest([codex, { ...claude, status: 'room' }]).engine, 'codex');
});

test('the sentence names the scarcer engine first', () => {
  const claude = { engine: 'claude', name: 'Claude', status: 'runs-out', remaining: 40, at: '2026-11-13T21:00:00Z', confidence: 'high' };
  const codex = { engine: 'codex', name: 'Codex', status: 'room', remaining: 80, at: null };
  assert.equal(sentence([codex, claude], context), 'Claude runs out Fri 4 PM at this pace. Codex has room.');
  assert.equal(sentence([{ ...claude, status: 'room' }, codex], context), 'Claude and Codex have room.');
  assert.equal(sentence([{ ...claude, status: 'out', at: '2026-11-12T20:00:00Z' }, codex], context), 'Claude is out until Thu 3 PM. Codex has room.');
});

test('a tight window that lasts says when it resets', () => {
  const claude = { engine: 'claude', name: 'Claude', status: 'room', remaining: 17, resetsAt: '2026-11-13T22:00:00Z', at: null };
  assert.equal(sentence([claude], context), 'Claude lasts until Fri 5 PM.');
});

test('times read as a weekday and hour, rounded to a quarter hour', () => {
  assert.equal(when('2026-11-12T20:10:00Z', context), 'Thu 3:15 PM', 'a time today still names its day');
  assert.equal(when('2026-11-14T13:00:00Z', context), 'Sat 8 AM');
  assert.equal(when('2026-12-03T13:00:00Z', context), 'Dec 3');
});

test('the forecast reads stored limit history and leaves absent windows out', () => {
  const reset = steadyReset;
  const points = burning(40, 2, 24, reset).map(reading => ({ p: 'claude', w: 'seven_day', o: 'Mac', t: iso(reading.at), r: reading.remaining, x: iso(reset), d: 10080 }));
  const view = { limitHistory: [{ host: 'Mac', points }], claudeLimits: { windows: [{ bucket: 'claude', window: 'seven_day', durationMinutes: 10080, resetsAt: iso(reset) }] }, quota: { windows: [] } };
  const rows = [
    { provider: 'claude', bucket: 'claude', windowId: 'five_hour', window: '5-hour', remaining: null, absent: 'Not reported', stale: false },
    { provider: 'claude', bucket: 'claude', windowId: 'seven_day', window: 'weekly', remaining: 40, stale: false, resetsAt: iso(reset) },
  ];
  const result = forecast(view, rows, context);
  assert.equal(result.engines[0].status, 'runs-out');
  assert.equal(result.engines[1].status, 'unknown');
  assert.equal(result.menu, 'Claude 40%');
  assert.equal(result.sentence, 'Claude runs out Fri 6 AM at this pace. Codex has no current reading.');
});

test('a window with no current number keeps the engine from saying it has room', () => {
  const engine = engineForecast('claude', 'Claude', [
    { status: 'room', remaining: 80, resetsAt: iso(now + HOUR), runoutAt: null, confidence: 'high', window: '5-hour' },
    { status: 'unknown', remaining: null, resetsAt: null, runoutAt: null, confidence: 'low', window: 'weekly' },
  ]);
  assert.equal(engine.status, 'unknown');
  assert.equal(engine.remaining, null);
});

// Off: an engine that cannot be used shows Off, never its last number.
const codexRows = [{ provider: 'codex', bucket: 'codex', windowId: 'primary', window: 'monthly', remaining: 78, stale: false, resetsAt: iso(now + 20 * 24 * HOUR) }];
const codexView = quota => ({ claudeLimits: { windows: [] }, quota: { status: 'ok', checkedAt: iso(now - 60000),
  windows: [{ bucket: 'codex', window: 'primary', durationMinutes: 43200, remainingPercent: 78, resetsAt: iso(now + 20 * 24 * HOUR) }], ...quota } });
const codexOf = result => result.engines.find(engine => engine.engine === 'codex');

test('each off signal has its own reason, and an on engine has none', () => {
  const fresh = { status: 'ok', checkedAt: iso(now - 60000) };
  assert.equal(offReason(fresh, 'auto', now), null);
  assert.equal(offReason(fresh, 'off', now), 'off');
  assert.equal(offReason({ status: 'needs-auth', checkedAt: null }, 'auto', now), 'signed-out');
  assert.equal(offReason({ ...fresh, plan: 'free' }, 'auto', now), 'no-plan');
  assert.equal(offReason({ ...fresh, plan: 'plus' }, 'auto', now), null);
  assert.equal(offReason({ status: 'stale', checkedAt: iso(now - ENGINE_OFF_MS) }, 'auto', now), 'no-reading');
  assert.equal(offReason({ status: 'stale', checkedAt: iso(now - ENGINE_OFF_MS + 60000) }, 'auto', now), null);
  assert.equal(offReason({ status: 'unavailable' }, 'auto', now), null, 'never read is Unknown, not Off');
});

test('"on" keeps a free plan shown, but a sign-out still reads Off', () => {
  assert.equal(offReason({ status: 'ok', checkedAt: iso(now), plan: 'free' }, 'on', now), null);
  assert.equal(offReason({ status: 'needs-auth' }, 'on', now), 'signed-out');
});

test('a plan that ended reads Off instead of the free allowance', () => {
  const result = forecast(codexView({ plan: 'free' }), codexRows, context);
  const codex = codexOf(result);
  assert.equal(codex.status, 'off');
  assert.equal(codex.figure, 'Off');
  assert.equal(codex.remaining, null);
  assert.equal(codex.phrase, 'has no plan');
  assert.equal(result.menu, null, 'an Off engine never fills the menu bar');
  assert.equal(result.scarce, null);
});

test('a signed-out engine reads Off', () => {
  const codex = codexOf(forecast(codexView({ status: 'needs-auth' }), codexRows, context));
  assert.equal(codex.status, 'off');
  assert.equal(codex.phrase, 'is signed out');
});

test('an engine set off in the config reads Off', () => {
  const codex = codexOf(forecast(codexView({}), codexRows, { ...context, settings: { codex: 'off' } }));
  assert.equal(codex.status, 'off');
  assert.equal(codex.phrase, 'is off');
});

test('an engine with no reading for a day says since when', () => {
  const last = now - 3 * 24 * HOUR;
  const codex = codexOf(forecast(codexView({ status: 'stale', checkedAt: iso(last) }), [{ ...codexRows[0], stale: true }], context));
  assert.equal(codex.status, 'off');
  assert.equal(codex.at, iso(last));
  assert.equal(codex.phrase, 'has no reading since Mon 10 AM');
});

test('a paid plan with a fresh reading keeps its number', () => {
  const result = forecast(codexView({ plan: 'plus' }), codexRows, context);
  assert.equal(codexOf(result).status, 'room');
  assert.equal(codexOf(result).remaining, 78);
  assert.equal(result.menu, 'Codex 78%');
});

test('off engines come last in the sentence', () => {
  const result = forecast({ ...codexView({ plan: 'free' }), claudeLimits: { windows: [{ bucket: 'claude', window: 'seven_day', durationMinutes: WEEK, resetsAt: iso(now + 48 * HOUR) }] } },
    [...codexRows, { provider: 'claude', bucket: 'claude', windowId: 'seven_day', window: 'weekly', remaining: 30, stale: false, resetsAt: iso(now + 48 * HOUR) }], context);
  assert.equal(result.sentence, 'Claude has room. Codex has no plan.');
});

// Grok: optional, with a limit when the app reports one and requests either way.
const grokRow = { provider: 'grok', bucket: 'grok', windowId: 'weekly', window: 'weekly', remaining: 70, stale: false, resetsAt: iso(now + 4 * 24 * HOUR) };
const grokSource = extra => ({ status: 'ok', checkedAt: iso(now - 2 * HOUR), validUntil: iso(now + 20 * HOUR),
  windows: [{ bucket: 'grok', window: 'weekly', durationMinutes: 10080, remainingPercent: 70, resetsAt: iso(now + 4 * 24 * HOUR) }],
  requests: { timeZone: 'America/New_York', checkedAt: iso(now - 60000), days: [{ date: '2026-11-11', count: 9 }, { date: '2026-11-12', count: 3 }] }, ...extra });

test('no Grok tile unless its source is set up', () => {
  assert.deepEqual(forecast(codexView({}), codexRows, context).engines.map(engine => engine.engine), ['claude', 'codex']);
  assert.deepEqual(forecast({ ...codexView({}), grokLimits: { status: 'not-connected', windows: [] } }, codexRows, context).engines.map(engine => engine.engine), ['claude', 'codex']);
});

test('Grok with a limit shows the share left, today\'s requests and when it was read', () => {
  const grok = forecast({ ...codexView({}), grokLimits: grokSource() }, [...codexRows, grokRow], context).engines.find(engine => engine.engine === 'grok');
  assert.equal(grok.status, 'room');
  assert.equal(grok.remaining, 70);
  assert.equal(grok.detail, '3 requests today · as of Thu 8 AM');
});

test('Grok without limit data shows its requests and no percent', () => {
  const result = forecast({ ...codexView({}), grokLimits: grokSource({ windows: [] }) }, codexRows, context);
  const grok = result.engines.find(engine => engine.engine === 'grok');
  assert.equal(grok.status, 'usage');
  assert.equal(grok.figure, '3');
  assert.equal(grok.remaining, null);
  assert.equal(grok.phrase, 'has 3 requests today');
  assert.equal(result.menu, 'Codex 78%', 'a request count never fills the menu bar');
});

test('three engines with room share one sentence', () => {
  assert.equal(sentence([{ name: 'Claude', status: 'room', remaining: 80 }, { name: 'Codex', status: 'room', remaining: 70 }, { name: 'Grok', status: 'room', remaining: 60 }], context),
    'Grok, Claude and Codex have room.');
});

test('an engine whose saved windows are gone still reads Off a day after its last stored reading', () => {
  const view = { claudeLimits: { status: 'unavailable', windows: [] }, quota: { windows: [] },
    limitHistory: [{ host: 'Mac', points: [{ p: 'claude', w: 'seven_day', o: 'Mac', t: iso(now - 8 * 24 * HOUR), r: 40, x: iso(now - HOUR), d: 10080 }] }] };
  const claude = forecast(view, [{ provider: 'claude', bucket: '', windowId: '', window: '', remaining: null, stale: false }], context).engines[0];
  assert.equal(claude.status, 'off');
  assert.equal(claude.off, 'no-reading');
  assert.equal(claude.phrase, 'has no reading since Nov 4');
});

test('a request count is named in the sentence', () => {
  const result = forecast({ ...codexView({}), grokLimits: grokSource({ windows: [] }) }, codexRows, context);
  assert.equal(result.sentence, 'Codex has room. Claude has no current reading. Grok has 3 requests today.');
});

test('a reading weeks old is named by its date, not a weekday', () => {
  assert.equal(when(iso(now - 20 * 24 * HOUR), context), 'Oct 23');
});

// Also a fresh install with no window length and 10% left: a quarter or less left is never "too early".
test('without a measured pace a tight window says when it resets, not that it lasts', () => {
  const row = { ...grokRow, remaining: 10 };
  const source = grokSource({ windows: [{ bucket: 'grok', window: 'weekly', remainingPercent: 10, resetsAt: grokRow.resetsAt }] });
  const grok = forecast({ ...codexView({}), grokLimits: source }, [...codexRows, row], context).engines.find(engine => engine.engine === 'grok');
  assert.equal(grok.phrase, 'resets Mon 10 AM');
  assert.equal(tooEarly({ remaining: 10, resetsAt: grokRow.resetsAt, durationMinutes: null, readings: [], now }), false);
});

test('a tight window of known length says when it runs out at its average pace', () => {
  // 90 points in the three days since the weekly window opened.
  const row = { ...grokRow, remaining: 10 };
  const grok = forecast({ ...codexView({}), grokLimits: grokSource() }, [...codexRows, row], context).engines.find(engine => engine.engine === 'grok');
  assert.equal(grok.phrase, 'runs out around Thu 6 PM at this pace');
});

test('a window the provider never named does not hide the ones it did', () => {
  const rows = [{ provider: 'codex', bucket: 'codex', windowId: 'secondary', window: 'weekly', remaining: 60, stale: false, resetsAt: iso(now + 3 * 24 * HOUR) },
    { provider: 'codex', bucket: '', windowId: '', window: '5-hour', remaining: null, stale: false, gap: true }];
  const view = codexView({});
  view.quota.windows.push({ bucket: 'codex', window: 'secondary', durationMinutes: WEEK, remainingPercent: 60, resetsAt: iso(now + 3 * 24 * HOUR) });
  assert.equal(codexOf(forecast(view, rows, context)).status, 'room');
});

test('today\'s requests use the time zone the log was counted in', () => {
  const source = grokSource({ windows: [], requests: { timeZone: 'Asia/Tokyo', checkedAt: '2026-11-13T00:55:00Z', days: [{ date: '2026-11-13', count: 4 }] } });
  const grok = forecast({ ...codexView({}), grokLimits: source }, codexRows, { ...context, now: Date.parse('2026-11-13T01:00:00Z') }).engines.find(engine => engine.engine === 'grok');
  assert.equal(grok.figure, '4');
});

test('requests counted on an earlier day give no number for today', () => {
  const source = grokSource({ windows: [], requests: { timeZone: 'America/New_York', checkedAt: iso(now - 14 * HOUR), days: [{ date: '2026-11-11', count: 40 }] } });
  const result = forecast({ ...codexView({}), grokLimits: source }, codexRows, context);
  const grok = result.engines.find(engine => engine.engine === 'grok');
  assert.notEqual(grok.figure, '0');
  assert.equal(grok.status, 'unknown');
});

test('a malformed count is unknown, not zero', () => {
  const source = grokSource({ windows: [], requests: { timeZone: 'America/New_York', checkedAt: iso(now), days: [{ date: '2026-11-12', count: 3.5 }] } });
  assert.equal(forecast({ ...codexView({}), grokLimits: source }, codexRows, context).engines.find(engine => engine.engine === 'grok').status, 'unknown');
});

test('a reset that has already passed is room, not a run-out', () => {
  const reset = now - 2 * 60000;
  const result = windowForecast({ remaining: 30, resetsAt: iso(reset), durationMinutes: 300, readings: burning(30, 6, 2, reset), now });
  assert.equal(result.status, 'room');
  assert.equal(result.runoutAt, null);
});

// A plan change in the middle of a weekly window: the share left falls at once with the same reset.
const stepReset = now + 100 * HOUR;
const stepped = (before, after, minutesAgo) => burning(before, 0.2, 24, stepReset).map(reading =>
  reading.at >= now - minutesAgo * 60000 ? { ...reading, remaining: after } : reading);

test('a plan change in the middle of a week is not read as use', () => {
  // 90% left on the old plan, then 30% left on the new one from 20 minutes ago, with nothing spent since.
  const result = windowForecast({ remaining: 30, resetsAt: iso(stepReset), durationMinutes: WEEK, readings: stepped(90, 30, 20), now });
  // Read as use, the fall would be 60 points in an hour and the window would be gone within the hour.
  // The week's average on the new plan (70 points in 68 hours) still says it runs out, about 31 hours on.
  assert.equal(result.status, 'runs-out');
  assert.ok(Date.parse(result.runoutAt) > now + 30 * HOUR && Date.parse(result.runoutAt) < now + 32 * HOUR, result.runoutAt);
  const ahead = projection({ remaining: 30, resetsAt: iso(stepReset), durationMinutes: WEEK, readings: stepped(90, 30, 20), now });
  assert.equal(ahead.pace.recent, 0);
  // Right after the change there is no pace since it yet: the average since the window opened stands in.
  const fresh = projection({ remaining: 30, resetsAt: iso(stepReset), durationMinutes: WEEK, readings: stepped(90, 30, 5), now });
  assert.equal(fresh.pace.measured, false);
  assert.equal(fresh.pace.recent, fresh.pace.average);
});

test('a fast fall in a short window, or a slow one in a week, is still use', () => {
  // A 5-hour window can really lose 30 points in ten minutes.
  const reset = now + 4 * HOUR;
  const readings = burning(40, 0, 1, reset).map(reading => reading.at < now - 600000 ? { ...reading, remaining: 70 } : reading);
  assert.equal(projection({ remaining: 40, resetsAt: iso(reset), durationMinutes: 300, readings, now }).pace.recent, 30);
  // 30 points over the last hour of a week is a burst, not a plan change.
  const burst = projection({ remaining: 50, resetsAt: iso(stepReset), durationMinutes: WEEK, readings: burning(50, 30, 1, stepReset), now });
  assert.ok(Math.abs(burst.pace.recent - 30) < 1e-6);
});

test('the range from past forecasts does not count a plan change as use', () => {
  // Three weeks of readings every 10 minutes at a steady 0.03 points an hour, with one fall of 25 points ten days ago.
  const reset = now + 24 * HOUR;
  const steady = Array.from({ length: 21 * 144 }, (_, index) => {
    const ago = (21 * 144 - index) * HOUR / 6;
    return { at: now - ago, remaining: 60 + 0.03 * ago / HOUR, resetsAt: reset };
  });
  const changed = steady.map(reading => reading.at < now - 10 * 24 * HOUR ? { ...reading, remaining: reading.remaining + 25 } : reading);
  // Every forecast made in the three days before the change spans it: counted as use, they would put the top of the range near 25.
  const range = readings => projection({ remaining: 60, resetsAt: iso(reset), durationMinutes: WEEK, readings, now }).miss(72);
  assert.ok(range(steady).high < 1);
  assert.ok(range(changed).high < 1, String(range(changed).high));
});

// The evidence: within an hour of the weekly reset, with 97% left, the forecast said "may run out Sat 11 PM to Sun 2 PM",
// the last hour's 3 points carried over the week.
test('regression: 97% left under an hour into the week is too early to forecast, not a run-out', () => {
  const reset = now + 168 * HOUR - 48 * 60000, opened = reset - 168 * HOUR;
  // A reading every 5 minutes since the reset, 3 points spent so far.
  const readings = Array.from({ length: 10 }, (_, index) => ({ at: opened + index * 5 * 60000, remaining: 100 - 3 * index / 9.6, resetsAt: reset }));
  const input = { remaining: 97, resetsAt: iso(reset), durationMinutes: WEEK, readings, now };
  // The pace alone says it runs out: this is what the gate stops.
  assert.ok(projection(input).after(167).left === 0);
  const result = windowForecast(input);
  assert.equal(result.status, 'early');
  assert.deepEqual([result.runoutAt, result.earliestAt, result.latestAt, result.ratePerHour, result.leftAtReset], [null, null, null, null, null]);
  const engine = engineForecast('claude', 'Claude', [{ ...result, window: 'weekly' }]);
  assert.equal(sentence([engine], context), 'Claude: Too early to forecast.');
  // Past the first tenth of the week the same pace is forecast again.
  assert.equal(tooEarly({ ...input, now: opened + 17 * HOUR }), false);
});

test('the early period scales with the window: a tenth of it, a day at most, an hour with no length', () => {
  assert.equal(earlyMs(10080), 16.8 * HOUR);
  assert.equal(earlyMs(300), 0.5 * HOUR);
  assert.equal(earlyMs(43200), 24 * HOUR);
  assert.equal(earlyMs(null), HOUR);
  const at = (minutes, elapsedMinutes, remaining) => {
    const reset = now + (minutes - elapsedMinutes) * 60000;
    return tooEarly({ remaining, resetsAt: iso(reset), durationMinutes: minutes, readings: [], now });
  };
  // The 5-hour window: 20 minutes in is early, 40 is not.
  assert.equal(at(300, 20, 90), true);
  assert.equal(at(300, 40, 90), false);
  // The Codex 30-day window: a day, not three.
  assert.equal(at(43200, 20 * 60, 95), true);
  assert.equal(at(43200, 25 * 60, 95), false);
  // With no length, the window's own readings count: three of them over an hour.
  const unknown = readings => tooEarly({ remaining: 90, resetsAt: iso(now + 2 * HOUR), durationMinutes: null, readings, now });
  const reading = minutesAgo => ({ at: now - minutesAgo * 60000, remaining: 90 + minutesAgo / 30, resetsAt: now + 2 * HOUR });
  assert.equal(unknown([reading(70)]), true);
  assert.equal(unknown([reading(30), reading(20)]), true);
  assert.equal(unknown([reading(70), reading(35)]), false);
});

test('an early window leads the engine over room, but a real run-out or out wins over it', () => {
  const window = (status, remaining, extra = {}) => ({ status, remaining, resetsAt: iso(now + 100 * HOUR), runoutAt: null, earliestAt: null, latestAt: null, confidence: 'low', ratePerHour: null, ...extra });
  // Early leads only as the lowest window: a 5-hour window that just reset does not replace a tight weekly verdict.
  const tight = engineForecast('codex', 'Codex', [{ ...window('early', 97), windowId: 'primary' }, { ...window('room', 15, { ratePerHour: 0.1 }), windowId: 'secondary' }]);
  assert.deepEqual([tight.status, tight.windowId, tight.remaining], ['room', 'secondary', 15]);
  assert.equal(engineForecast('claude', 'Claude', [window('early', 60), window('room', 80)]).status, 'early');
  assert.equal(engineForecast('claude', 'Claude', [window('early', 97), window('runs-out', 30, { runoutAt: iso(now + 2 * HOUR) })]).status, 'runs-out');
  assert.equal(engineForecast('claude', 'Claude', [window('early', 97), window('out', 0)]).status, 'out');
  // In the one-number spot an early engine ranks after one that runs out and before one with room.
  const engines = [{ name: 'Codex', status: 'room', remaining: 40 }, { name: 'Claude', status: 'early', remaining: 97 }];
  assert.equal(scarcest(engines).name, 'Claude');
  assert.equal(scarcest([...engines, { name: 'Grok', status: 'runs-out', remaining: 50, at: iso(now + HOUR) }]).name, 'Grok');
});

// A runaway burn inside the gate is forecast: Codex weekly windows that ran out 3 to 5% into the week read
// "Too early to forecast" until the reviews caught it.
test('a runaway burn inside the gate is forecast, a modest one is not', () => {
  const week = 10080 * 60000;
  const at = (used, elapsedPercent) => {
    const opened = now - week * elapsedPercent / 100, reset = opened + week;
    const readings = Array.from({ length: 6 }, (_, index) => ({ at: opened + (now - opened) * index / 6, remaining: 100 - used * index / 6, resetsAt: reset }));
    return { remaining: 100 - used, resetsAt: iso(reset), durationMinutes: WEEK, readings, now };
  };
  // 94% used at 3.2% of the week, as recorded: runs out, not "too early".
  assert.equal(tooEarly(at(94, 3.2)), false);
  assert.equal(windowForecast(at(94, 3.2)).status, 'runs-out');
  // 40 used at 5% elapsed: over 20 points and over three times the share elapsed.
  assert.equal(tooEarly(at(40, 5)), false);
  assert.equal(windowForecast(at(40, 5)).status, 'runs-out');
  // Under 20 points, or under three times the share elapsed, stays early.
  assert.equal(windowForecast(at(15, 2)).status, 'early');
  assert.equal(windowForecast(at(25, 9)).status, 'early');
  // A quarter or less left is forecast whatever the time: 76 used at 9.5% is under three times, but tight.
  assert.equal(tooEarly(at(76, 9.5)), false);
});

// Dec 20: Grok Bot's cached weekly reading stays good for a day, so its row is current (not stale) once it is past the
// ten minutes a fresh reading gets. The panel then showed Unknown instead of the reading with its date.
test('a current reading older than a fresh one shows dated instead of Unknown', () => {
  const now = Date.parse('2026-12-21T04:39:00Z');
  const row = { provider: 'grok', window: 'Weekly', remaining: 77.3, stale: false, checkedAt: '2026-12-21T03:21:36Z', resetsAt: '2026-12-22T22:30:41Z' };
  const reading = lastReading(row, now, 'America/New_York');
  assert.equal(reading.remaining, 77.3);
  assert.match(reading.asOf, /10:21/);
  assert.deepEqual(lastReading({ ...row, checkedAt: '2026-12-21T04:35:00Z' }, now, 'America/New_York'), { remaining: 77.3, asOf: null });
  assert.equal(lastReading({ ...row, resetsAt: '2026-12-21T04:00:00Z' }, now, 'America/New_York'), null);
  assert.equal(lastReading({ ...row, stale: undefined }, now, 'America/New_York'), null);
});
