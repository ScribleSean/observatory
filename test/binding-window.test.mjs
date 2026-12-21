// Which limit window binds: the one that runs out first at the current pace (bindingWindow in lib/forecast.mjs), per
// provider in the panel and across every provider for the menu bar icon (lib/glance-view.mjs). Every name is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindingWindow, engineForecast, worded } from '../lib/forecast.mjs';
import { glanceView, windowShort } from '../lib/glance-view.mjs';

const HOUR = 3600000;
const now = Date.parse('2026-12-16T12:50:00Z'); // Wednesday, 7:50 AM in New York
const timeZone = 'America/New_York';
const iso = at => at === null ? null : new Date(at).toISOString();
const fiveHour = now + 4 * HOUR, week = now + 58 * HOUR;
const win = (windowId, status, remaining, resetsAt, extra = {}) => ({ windowId, window: windowId, status, remaining, resetsAt: iso(resetsAt),
  runoutAt: null, earliestAt: null, latestAt: null, ratePerHour: 1, confidence: 'high', ...extra });

test('a window forecast to run out binds before one with less left that lasts to its reset', () => {
  // The menu bar once said "45% week" while the 5-hour window, with more left, was the one running out.
  const session = win('five_hour', 'runs-out', 60, fiveHour, { runoutAt: iso(now + 1.7 * HOUR) });
  const weekly = win('seven_day', 'room', 55, week);
  assert.equal(bindingWindow([weekly, session]), session);
  // Two run-outs: the earlier one binds.
  const sooner = win('seven_day', 'runs-out', 70, week, { runoutAt: iso(now + HOUR) });
  assert.equal(bindingWindow([session, sooner]), sooner);
  // A spent window binds before any run-out, and of two spent windows the one that stays spent longer.
  const spent = win('five_hour', 'out', 0, fiveHour), spentWeek = win('seven_day', 'out', 0, week);
  assert.equal(bindingWindow([sooner, spent]), spent);
  assert.equal(bindingWindow([spent, spentWeek]), spentWeek);
  // With room everywhere, the window with the least left.
  assert.equal(bindingWindow([win('five_hour', 'room', 30, fiveHour), win('seven_day', 'room', 80, week)]).windowId, 'five_hour');
});

test('a tie goes to the window that resets later', () => {
  assert.equal(bindingWindow([win('five_hour', 'room', 40, fiveHour), win('seven_day', 'room', 40, week)]).windowId, 'seven_day');
  const at = iso(now + 2 * HOUR);
  assert.equal(bindingWindow([win('five_hour', 'runs-out', 40, fiveHour, { runoutAt: at }), win('seven_day', 'runs-out', 60, week, { runoutAt: at })]).windowId, 'seven_day');
});

test('a missing window never binds and leaves the choice to the others, and no data binds nothing', () => {
  const missing = { ...win('five_hour', 'unknown', null, fiveHour), remaining: null };
  assert.equal(bindingWindow([missing, win('seven_day', 'room', 55, week)]).windowId, 'seven_day');
  assert.equal(bindingWindow([missing]), null);
  assert.equal(bindingWindow([]), null);
  assert.equal(bindingWindow(null), null);
  // A window too new to forecast binds only by having the least left.
  assert.equal(bindingWindow([win('five_hour', 'early', 97, fiveHour), win('seven_day', 'room', 30, week)]).windowId, 'seven_day');
  // The engine verdict follows the same rule.
  assert.equal(engineForecast('claude', 'Claude', [win('five_hour', 'runs-out', 60, fiveHour, { runoutAt: iso(now + HOUR) }), win('seven_day', 'room', 55, week)]).windowId, 'five_hour');
});

test('window names shorten for the menu bar', () => {
  assert.equal(windowShort('5-hour'), '5h');
  assert.equal(windowShort('weekly'), 'week');
  assert.equal(windowShort('2.5-hour'), '2.5h');
  assert.equal(windowShort('30-day'), '30-day');
});

// A combined snapshot with Claude and Codex limits, Grok with requests only and no limit, and nothing for Gemini.
function combined({ claude, codex, codexOff = false }) {
  const context = { now, timeZone };
  const row = (provider, name, window, windowId, remaining, resetsAt) => ({ provider, name, window, bucket: provider, windowId, remaining, note: '',
    low: remaining <= 15, spent: remaining <= 0.5, stale: false, checkedAt: iso(now - 2 * 60000), resetsAt: iso(resetsAt) });
  const windows = [
    { ...win('five_hour', ...claude[0]), engine: 'claude', name: 'Claude Code', window: '5-hour' },
    { ...win('seven_day', ...claude[1]), engine: 'claude', name: 'Claude Code', window: 'weekly' },
    ...(codexOff ? [] : [{ ...win('primary', ...codex[0]), engine: 'codex', name: 'Codex', window: '5-hour' },
      { ...win('secondary', ...codex[1]), engine: 'codex', name: 'Codex', window: 'weekly' }]),
  ];
  const engine = (id, name, own) => ({ ...engineForecast(id, name, own), name });
  const engines = [engine('claude', 'Claude', windows.slice(0, 2)), ...(codexOff ? [] : [engine('codex', 'Codex', windows.slice(2))]),
    { engine: 'grok', name: 'Grok', status: 'usage', figure: '4', remaining: null, window: null, windowId: null, at: null, resetsAt: null, confidence: 'low' }];
  return { schema: 'observatory-combined/1', generatedAt: iso(now - 60000),
    view: { timezone: timeZone, sourcesOff: codexOff ? ['codex'] : [],
      claudeLimits: { status: 'ok', windows: [] }, quota: codexOff ? { status: 'not-connected', windows: [] } : { status: 'ok', windows: [] },
      grokLimits: { status: 'ok', windows: [], requests: { days: [] } } },
    glance: { forecast: { schema: 'observatory-forecast/1', asOf: iso(now - 60000), timeZone,
      engines: engines.map(entry => worded(entry, entry.name, context)), windows: windows.map(entry => worded(entry, entry.engine === 'claude' ? 'Claude' : 'Codex', context)),
      scarce: null, sentence: 'Claude runs out.', menu: null },
    limits: [row('claude', 'Claude Code', '5-hour', 'five_hour', claude[0][1], claude[0][2]), row('claude', 'Claude Code', 'weekly', 'seven_day', claude[1][1], claude[1][2]),
      ...(codexOff ? [] : [row('codex', 'Codex', '5-hour', 'primary', codex[0][1], codex[0][2]), row('codex', 'Codex', 'weekly', 'secondary', codex[1][1], codex[1][2])])] } };
}

test('the icon shows the one limit closest to running out, named by provider and window', () => {
  // The owner's case: the weekly window is 45% used with room, the 5-hour one 40% used and running out.
  const view = glanceView(combined({ claude: [['runs-out', 60, fiveHour, { runoutAt: iso(now + 1.7 * HOUR) }], ['room', 55, week]], codexOff: true }), { now, timeZone });
  assert.equal(view.icon.text, '40%');
  assert.equal(view.icon.fraction, 0.4);
  assert.equal(view.icon.state, 'over-pace');
  assert.match(view.icon.tip, /^Claude 5-hour: 40% used/);
  assert.deepEqual(view.icon.readout, [{ id: 'binding', engine: 'claude', windowId: 'five_hour', provider: 'Claude', label: 'Claude 5-hour', short: '5h', percent: 40, text: '40%', tone: 'normal' }]);
  // Codex runs out sooner than Claude: the icon moves to Codex.
  const both = glanceView(combined({ claude: [['runs-out', 60, fiveHour, { runoutAt: iso(now + 1.7 * HOUR) }], ['room', 55, week]],
    codex: [['room', 90, fiveHour], ['runs-out', 20, week, { runoutAt: iso(now + HOUR) }]] }), { now, timeZone });
  assert.equal(both.icon.readout[0].label, 'Codex weekly');
  assert.equal(both.icon.readout[0].short, 'week');
  assert.equal(both.icon.text, '80%');
});

test('the panel lists every provider and every window, marks each binding window, and says plainly when there is no limit data', () => {
  const view = glanceView(combined({ claude: [['room', 60, fiveHour], ['room', 55, week]], codex: [['room', 90, fiveHour], ['room', 95, week]] }), { now, timeZone });
  assert.deepEqual(view.providers.map(provider => [provider.name, provider.binding, provider.note, provider.windows.map(window => [window.window, window.percent, window.binding])]), [
    ['Claude', 'seven_day', null, [['5-hour', '40%', false], ['Weekly', '45%', true]]],
    ['Codex', 'primary', null, [['5-hour', '10%', true], ['Weekly', '5%', false]]],
    ['Grok', null, 'No limit data', []],
    ['Gemini', null, 'Gemini shares no limits locally', []],
  ]);
  assert.ok(view.providers[0].windows.every(window => typeof window.resets === 'string'));
  // Codex turned off in the settings file says so, and a provider whose window has no current reading binds nothing.
  const off = combined({ claude: [['unknown', null, fiveHour], ['room', 55, week]], codexOff: true });
  off.glance.limits[0].remaining = null;
  const quiet = glanceView(off, { now, timeZone });
  assert.equal(quiet.providers[1].note, 'Off in settings');
  assert.equal(quiet.providers[0].binding, 'seven_day');
  assert.equal(quiet.providers[0].windows[0].percent, 'Unknown');
});

test('the headline speaks for the same window as the icon, even where the stored lead engine differs', () => {
  // Both providers spent: the stored lead (forecast.scarce) is the one back soonest, the icon the one out longest.
  const out = combined({ claude: [['out', 0, fiveHour], ['room', 55, week]], codex: [['room', 90, fiveHour], ['out', 0, week]] });
  out.glance.forecast.scarce = { engine: 'claude', name: 'Claude', remaining: 0, status: 'out', window: '5-hour', windowId: 'five_hour' };
  const spent = glanceView(out, { now, timeZone });
  assert.equal(spent.icon.readout[0].label, 'Codex weekly');
  assert.equal(spent.headline.engine, 'codex');
  assert.equal(spent.headline.used, '100% of the week used');
  assert.equal(spent.headline.tone, 'out');
  assert.match(spent.headline.text, /^Codex/);
  assert.equal(spent.headline.resets, out.glance.forecast.windows.find(window => window.engine === 'codex' && window.windowId === 'secondary').resets);
  // A window too new to forecast ranks first for the stored lead, but the window with less left binds.
  const early = combined({ claude: [['early', 97, fiveHour], ['room', 90, week]], codex: [['room', 60, fiveHour], ['room', 30, week]] });
  early.glance.forecast.scarce = { engine: 'claude', name: 'Claude', remaining: 97, status: 'early', window: '5-hour', windowId: 'five_hour' };
  const view = glanceView(early, { now, timeZone });
  assert.equal(view.icon.readout[0].label, 'Codex weekly');
  assert.deepEqual([view.headline.engine, view.headline.tone, view.headline.used, view.headline.fraction], ['codex', 'room', '70% of the week used', 0.7]);
  assert.doesNotMatch(view.headline.text, /Too early/);
});

test('a spent window with no reset time still binds', () => {
  const view = glanceView(combined({ claude: [['room', 60, fiveHour], ['room', 55, week]], codex: [['out', 0, null], ['room', 80, week]] }), { now, timeZone });
  assert.equal(view.providers[1].binding, 'primary');
  assert.equal(view.icon.readout[0].label, 'Codex 5-hour');
  assert.equal(view.icon.text, '100%');
});
