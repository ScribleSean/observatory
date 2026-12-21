// Server-side renders of the Limits, Tokens, Screen time, Drift and Settings views (round 2), from
// the fictional fixture's settings echo and ledger history and from view-models shaped as lib/view-r2.mjs
// documents them. Unknown is never drawn as 0, limits show once with the computer they were read on, and
// Settings has no control that changes anything.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sampleR2Combined } from '../lib/sample-r2.mjs';
import { RANGE_UNITS } from '../lib/scope.mjs';
import { SESSION_DAYS } from '../lib/r2-shape.mjs';
import { combine } from '../lib/combine.mjs';
import { buildOverview } from '../lib/view-r2.mjs';
import { barPlots, ownSnapshot } from './helpers.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const { createServer } = await import('vite');
const { default: react } = await import('@vitejs/plugin-react');
const server = await createServer({ configFile: false, root, server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent', plugins: [react()],
  css: { postcss: {} } });
after(() => server.close());
const load = path => server.ssrLoadModule(path);
const { Limits, LimitsBody, devicePoints } = await load('/app/viewer/r2/views/Limits.tsx');
const { TokensBody } = await load('/app/viewer/r2/views/Tokens.tsx');
const { ScreenTimeBody } = await load('/app/viewer/r2/views/ScreenTime.tsx');
const { DriftBody, setupRows } = await load('/app/viewer/r2/views/Drift.tsx');
const { GrokRequestsRow } = await load('/app/viewer/r2/blocks/GrokRequests.tsx');
const { LimitMeter: LimitsNow } = await load('/app/viewer/r2/blocks/more.tsx');
const { R2Context } = await load('/app/viewer/r2/data.ts');
const { LimitMeter } = await load('/app/viewer/r2/blocks/LimitMeter.tsx');
const { SettingsBody, firstLedgerDate, COLLECT_EVERY_MINUTES } = await load('/app/viewer/r2/views/Settings.tsx');
const { dayColumns, Columns, PLOT, barHint, tapAction, drillUnit } = await load('/app/viewer/r2/views/parts.tsx');

const NOW = Date.parse('2026-11-18T15:00:00Z'), HOUR = 3600000;
const combined = sampleR2Combined(NOW);
const { view } = combined;
const TZ = view.timezone;
const html = element => renderToStaticMarkup(element);
const clean = (markup, label) => {
  for (const bad of ['NaN', 'undefined', 'null', 'Infinity', '—']) assert.ok(!markup.includes(bad), `${label} shows ${bad}`);
  return markup;
};

const periods = {
  day: { unit: 'day', first: '2026-11-18', last: '2026-11-18', dates: ['2026-11-18'], current: true, partial: false, label: 'Nov 18' },
  week: { unit: 'week', first: '2026-11-16', last: '2026-11-18', dates: ['2026-11-16', '2026-11-17', '2026-11-18'], current: true, partial: true, label: 'Nov 16 to 22' },
  month: { unit: 'month', first: '2026-11-01', last: '2026-11-18', dates: Array.from({ length: 18 }, (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`), current: true, partial: true, label: 'November 2026' },
  year: { unit: 'year', first: '2026-01-01', last: '2026-11-18', dates: [], current: true, partial: true, label: '2026' },
  last90: { unit: 'last90', first: '2026-08-21', last: '2026-11-18', dates: [], current: true, partial: false, label: 'Aug 21 to Nov 18' },
  all: { unit: 'all', first: '2026-07-22', last: '2026-11-18', dates: [], current: true, partial: false, label: 'All time' },
};
for (const unit of ['year', 'last90', 'all']) for (let date = periods[unit].first; date <= '2026-11-18'; ) {
  periods[unit].dates.push(date);
  const next = new Date(`${date}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1); date = next.toISOString().slice(0, 10);
}
const chips = (selected = ['Mac', 'Windows', 'Linux']) => combined.devices.map(device => ({ host: device.host, name: device.name, state: device.stale ? 'stale' : 'live', since: device.collectedAt, off: false, stateLabel: device.stateLabel, selected: selected.includes(device.host) }));
const frame = (unit = 'week', selected) => ({ scope: { devices: selected ?? ['Mac', 'Windows', 'Linux'], range: { unit, anchor: '2026-11-18' }, sources: ['claude', 'codex', 'grok'] },
  period: periods[unit], comparison: null, devices: chips(selected), sources: [], steps: { back: null, forward: null }, timeZone: TZ, generatedAt: combined.generatedAt, stale: false });
const num = (value, text, extra = {}) => ({ metric: null, unit: 'count', value, text, of: null, sumLabel: null, previous: null, delta: null, deltaText: null, breakdowns: {}, note: null, ...extra });
const part = (key, value, text) => ({ key, label: key, value, text, share: null, atLeast: null });

test('the collection interval Settings states is the one the collector writes', async () => {
  const source = await readFile(new URL('../scripts/collect.mjs', import.meta.url), 'utf8');
  const seconds = [...source.matchAll(/intervalSeconds:(\d+)/g)].map(match => Number(match[1]));
  assert.ok(seconds.length > 0);
  for (const value of seconds) assert.equal(value, COLLECT_EVERY_MINUTES * 60);
});

test('Settings shows each computer\'s sources from the settings echo, with no control that changes them', () => {
  const settingsVM = { frame: frame(), computers: view.config.map(row => ({ host: row.host, name: row.name, role: row.role, sources: row.sources, engines: row.engines, titles: row.titles })),
    sources: [{ id: 'claude', name: 'Claude Code', reads: 'Session logs', on: { Mac: true, Windows: true, Linux: true } },
      { id: 'codex', name: 'Codex', reads: 'Session logs and plan quota', on: { Mac: false, Windows: true, Linux: false } },
      { id: 'grok', name: 'Grok', reads: 'Requests per day', on: { Mac: true, Windows: false, Linux: false } }],
    roleAliases: [{ prefix: 'tidepool notes', role: 'Researcher' }], howToChange: 'Edit observatory.config.json on that computer. The next collection uses it.' };
  const markup = clean(html(createElement(SettingsBody, { vm: settingsVM, firstDate: firstLedgerDate(view), roleWeek: null, pins: null, now: NOW })), 'Settings');
  for (const control of ['<input', '<button', '<select', '<textarea', 'role="switch"', 'class="sw', 'onclick']) assert.ok(!markup.toLowerCase().includes(control), `no ${control}`);
  for (const name of ['Studio', 'Tower', 'Lab']) assert.ok(markup.includes(name), name);
  assert.ok(markup.includes('On · Studio, Tower and Lab'), 'Claude Code is on on every computer');
  assert.ok(markup.includes('On · Tower') && markup.includes('On · Studio and Tower'), 'Codex on Tower only, screen time off on Lab');
  for (const key of ['sources.claudeCode', 'sources.codexLimits', 'sources.grokLimits', 'sources.screenTime']) assert.ok(markup.includes(key), key);
  assert.ok(markup.includes('observatory.config.json') && markup.includes('The next collection uses it'));
  assert.ok(markup.includes(`kept for ${SESSION_DAYS} days`) && markup.includes(`every ${COLLECT_EVERY_MINUTES} minutes`));
  const first = view.ledgerHistory.find(row => row.host === 'Mac').firstDate;
  assert.equal(firstLedgerDate(view), first, 'history starts on the earliest first date, the Mac\'s');
  assert.ok(markup.includes(`, ${first.slice(0, 4)}`) && markup.includes('120 days'), 'the Mac keeps 120 days');
  assert.ok(!markup.includes('~/.observatory') && !markup.includes('90 days'), 'no placeholder from the mockup');
  assert.ok(markup.includes('titles starting &quot;tidepool notes&quot; read as Researcher'));
  assert.ok(markup.includes('Stale') && markup.includes('Live'));
});

const weekReset = NOW + 58 * HOUR;
const unread = { forecast: null, forecastText: 'Unknown', forecastStale: false, forecastResets: null };
const limitsVM = (weekly = {}) => ({ frame: frame(), headline: 'Claude has room', engines: [
  { engine: 'claude', name: 'Claude Code', plan: null, headline: 'Claude has room', windows: [
    { windowId: 'seven_day', label: 'weekly', remaining: null, resetsAt: null, readOn: null, checkedAt: null, state: 'stale', ...unread, pastWindows: [], ...weekly },
    { windowId: 'five_hour', label: '5 hour', remaining: null, resetsAt: null, readOn: null, checkedAt: '2026-11-12T10:00:00Z', state: 'stale', ...unread, pastWindows: [] }] },
  { engine: 'grok', name: 'Grok', plan: null, headline: 'Grok has room', windows: [] }] });
const grok = { total: num(null, 'Unknown', { unit: 'requests' }), days: view.grokLimits.requests.days.map(day => ({ date: day.date, value: day.count })),
  weekly: { remaining: 64, resetsAt: view.grokLimits.windows[0].resetsAt, checkedAt: view.grokLimits.windows[0].checkedAt } };

test('Limits reads Unknown, never 0, before the app reports a window', () => {
  const vm = limitsVM();
  const markup = clean(html(createElement(LimitsBody, { vm, grok, readings: [], byDevice: devicePoints(view, vm.engines[0].windows[0], NOW, TZ), now: NOW, timeZone: TZ })), 'Limits');
  assert.ok(markup.includes('Claude Code weekly limit') && markup.includes('Unknown'));
  assert.ok(!/>0%</.test(markup), 'no 0% for a window never read');
  assert.ok(markup.includes('not in the Nov 12, 5:00 AM read'), 'the 5 hour window says which read left it out, with its date');
  assert.ok(markup.includes('requests per day, last 30 days') && markup.includes('36% used'), 'Grok shows requests per day and the share of its weekly limit used');
  assert.ok(markup.includes('<rect class="unk outline"'), 'a day with no count read is drawn hollow');
  assert.ok(!markup.includes('$'), 'Grok requests are never in dollars');
});

test('Limits keeps the Grok limit in a week with no Grok requests yet', () => {
  const scope = { devices: ['Mac'], range: { unit: 'week', anchor: '2026-11-18' }, sources: ['claude'] };
  const markup = html(createElement(Limits, { snapshot: combined, scope, now: NOW }));
  assert.ok(markup.includes('Grok requests') && !markup.includes('off, or no requests read'));
});

test('an estimate says so on Limits and the Overview, beside an older live reading and once it is old itself', () => {
  const at = ago => new Date(NOW - ago * HOUR).toISOString();
  const row = (bucket, window, durationMinutes, used, extra) => ({ bucket, window, durationMinutes, remainingPercent: 100 - used, resetsAt: at(-30), checkedAt: at(0), source: 'live', ...extra });
  const guess = basis => ({ source: 'estimated', basis });
  const source = (provider, windows) => ({ status: 'stale', provider, scope: 'account', checkedAt: at(3), windows });
  const snapshot = ownSnapshot('Mac', NOW, value => ({ ...value,
    claudeLimits: source('Claude Code', [row('claude', 'five_hour', 300, 12, { ...guess('2 requests'), resetsAt: at(-2) }), row('claude', 'seven_day', 10080, 61, guess('7 requests'))]),
    grokLimits: { ...source('Grok', [row('grok', 'weekly', 10080, 10, guess('3 requests'))]), requests: { timeZone: 'UTC', checkedAt: at(0), days: [{ date: '2026-11-17', count: 3 }] } },
    providerLimits: { gemini: source('Gemini', [row('gemini', 'five_hour', 300, 14, { ...guess('5 requests'), resetsAt: at(-2) }), row('gemini', 'weekly', 10080, 28, { checkedAt: at(3) })]) } }));
  const scope = { devices: ['Mac'], range: { unit: 'week', anchor: '2026-11-18' }, sources: ['claude', 'codex', 'grok'] };
  for (const later of [0, 20 * 60000]) {
    const markup = html(createElement(Limits, { snapshot: combine([{ host: 'Mac', snapshot }], { now: NOW }), scope, now: NOW + later })).replace(/<!-- -->/g, '');
    const meter = name => markup.split('<div class="lim">').find(part => part.includes(`<span>${name}</span>`));
    for (const [name, basis] of [['Gemini 5 hour', '5 requests'], ['Claude Code 5 hour', '2 requests']]) {
      assert.match(meter(name), />estimated(, as of [^<]+)?<\/span>/, name);
      assert.ok(meter(name).includes(`From ${basis}`), name);
    }
    assert.ok(!/read on/i.test(meter('Gemini 5 hour')),'an estimate was not read');
    assert.ok(!meter('Gemini weekly').includes('estimated') && meter('Gemini weekly').includes('as of'), 'the live window beside it keeps its own date');
    // The strip, the chart, the week's table and the points by device all carry the Claude weekly estimate.
    assert.match(markup, /61%<[^]*?estimated, /);
    assert.ok(markup.includes('<span class="fa">estimated') && markup.includes('points of the weekly limit, estimated') && markup.includes('estimated on '));
    assert.ok(markup.includes('weekly limit 10% used, estimated') && markup.includes('10% used, estimated') && markup.includes('<span>3 requests</span>'));
  }
  const vm = { total: num(3, '3', { unit: 'requests' }), days: [], weekly: { remaining: 90, resetsAt: null, checkedAt: null, resets: null, basis: '3 requests' } };
  assert.ok(html(createElement(GrokRequestsRow, { vm, label: 'This week' })).includes('weekly limit 10% used, estimated'));
});

test('a limit that was never read shows its count and what to do on Limits and the Overview, with no percent or bar', () => {
  const at = new Date(NOW).toISOString();
  const count = (bucket, window, durationMinutes, value) => ({ bucket, window, durationMinutes, count: value, checkedAt: at, seen: false });
  const source = (provider, counts, next) => ({ status: 'unavailable', provider, scope: 'account', windows: [], unread: true, ...(counts.length ? { counts } : {}), next });
  const snapshot = ownSnapshot('Mac', NOW, value => ({ ...value,
    claudeLimits: { ...source('Claude Code', [count('claude', 'five_hour', 300, 37), count('claude', 'seven_day', 10080, 212)], 'Sign in to see this limit'), status: 'needs-auth' },
    quota: source('Codex', [], 'Install Codex to read this limit'),
    grokLimits: source('Grok', [count('grok', 'weekly', 10080, 9)], 'Open Grok Bot once to read this limit'),
    providerLimits: { gemini: source('Gemini', [count('gemini', 'weekly', 10080, 5)], 'Set up the agy CLI to read this limit') } }));
  const seen = combine([{ host: 'Mac', snapshot }], { now: NOW });
  const scope = { devices: ['Mac'], range: { unit: 'week', anchor: '2026-11-18' }, sources: ['claude', 'codex', 'grok'] };
  const limits = clean(html(createElement(Limits, { snapshot: seen, scope, now: NOW })).replace(/<!-- -->/g, ''), 'Limits');
  assert.ok(limits.includes('37<small>requests</small>') && limits.includes('212<small>requests</small>'), 'the strip');
  for (const text of ['Install Codex to read this limit', 'Set up the agy CLI to read this limit', 'Open Grok Bot once to read this limit', '9 requests on Test Mac, limit not read yet', '5 requests']) assert.ok(limits.includes(text), text);
  assert.doesNotMatch(limits, /\d+%<|% used/, 'no percent anywhere');
  assert.doesNotMatch(limits, /Unknown/, 'nothing was read, so nothing is Unknown');
  // With no log to count, each block says it was not read and what to do.
  const bare = combine([{ host: 'Mac', snapshot: ownSnapshot('Mac', NOW, value => ({ ...value, limitHistory: [], claudeLimits: source('Claude Code', [], 'No reading yet, trying again'),
    quota: source('Codex', [], 'Sign in to see this limit'), grokLimits: source('Grok', [], 'Open Grok Bot once to read this limit') })) }], { now: NOW });
  const first = html(createElement(Limits, { snapshot: bare, scope, now: NOW })).replace(/<!-- -->/g, '');
  assert.ok(first.includes('weekly limit not read yet') && first.includes('No reading yet, trying again') && first.match(/Not read yet/g).length >= 6);
  assert.doesNotMatch(first, /Unknown/);
  const block = html(createElement(R2Context, { value: { snapshot: bare, scope, now: NOW, frame: { timeZone: 'America/New_York', period: { label: 'This week' } } } },
    createElement(LimitsNow, { element: { type: 'LimitMeter', props: { engine: 'claude' } } })));
  assert.ok(block.includes('Not read yet') && block.includes('Sign in to see this limit'), 'Codex keeps its row while it is not read');
  assert.doesNotMatch(block, /Unknown/);
  const overview = (fields, options = {}) => {
    const snapshot = combine([{ host: 'Mac', snapshot: ownSnapshot('Mac', NOW, value => ({ ...value, limitHistory: [], ...fields })) }], { now: NOW, ...options });
    return html(createElement(R2Context, { value: { snapshot, scope, now: NOW, frame: { timeZone: 'America/New_York', period: { label: 'This week' } } } },
      createElement(LimitsNow, { element: { type: 'LimitMeter', props: { engine: 'claude' } } }))).replace(/<!-- -->/g, '');
  };
  // Signed out with nothing to count, the block still has a row. The Overview has no sign-in line of its own.
  const signedOut = overview({ claudeLimits: { ...source('Claude Code', [], 'Sign in to see this limit'), status: 'needs-auth' } });
  assert.match(signedOut, /Claude Code<\/span><b class="unk">Not read yet<\/b>.*Sign in to see this limit/);
  // Read before and lost, or turned off, it says that instead of nothing.
  assert.match(overview({ claudeLimits: { status: 'needs-auth', provider: 'Claude Code', scope: 'account', windows: [] } }), /Claude Code<\/span><b class="unk">Unknown<\/b>.*signed out/);
  assert.match(overview({ claudeLimits: source('Claude Code', [], 'No reading yet, trying again') }, { engines: { claude: 'off' } }), /Claude Code<\/span><b class="unk">Off<\/b>/);
  const codexOff = overview({ claudeLimits: source('Claude Code', [], 'No reading yet, trying again'), quota: source('Codex', [], 'Install Codex to read this limit') }, { engines: { codex: 'off' } });
  assert.ok(!codexOff.includes('Install Codex') && !codexOff.includes('>Codex<'), 'a limit turned off gives no advice');
  const row = extra => html(createElement(GrokRequestsRow, { vm: { total: num(3, '3', { unit: 'requests' }), days: [], weekly: null, counted: null, next: null, unread: false, absent: false, ...extra }, label: 'This week' }));
  assert.ok(row({ unread: true }).includes('weekly limit not read yet') && row({ absent: true }).includes('weekly limit not reported') && row({ counted: '5 requests on Test Mac, no current limit reading' }).includes('weekly limit Unknown') && row({ off: true, unread: true }).includes('weekly limit off') && row({}).includes('weekly limit Unknown'), 'read before and lost stays Unknown');
  const meters = html(createElement(LimitMeter, { engine: buildOverview(seen, scope, { now: NOW }).limits.find(engine => engine.engine === 'claude'), now: NOW, timeZone: 'UTC' }));
  assert.ok(meters.includes('37 requests') && meters.includes('on Test Mac, limit not read yet') && !meters.includes('%') && !meters.includes('role="meter"'));
});

test('a limit used up by estimate is flagged as an estimate', () => {
  const at = ago => new Date(NOW - ago * HOUR).toISOString();
  const flags = extra => buildOverview(combine([{ host: 'Mac', snapshot: ownSnapshot('Mac', NOW, value => ({ ...value, claudeLimits: { status: 'ok', provider: 'Claude Code', scope: 'account', checkedAt: at(0),
    windows: [{ bucket: 'claude', window: 'seven_day', durationMinutes: 10080, remainingPercent: 0, resetsAt: at(-30), checkedAt: at(0), source: 'live', ...extra }] } })) }], { now: NOW }),
  { devices: ['Mac'], range: { unit: 'week', anchor: '2026-11-18' }, sources: ['claude', 'codex', 'grok'] }, { now: NOW }).flags.map(flag => flag.text).filter(text => text.includes('used up'));
  assert.deepEqual(flags({}).map(text => text.endsWith('limit is used up')), [true]);
  assert.deepEqual(flags({ source: 'estimated', basis: '7 requests' }).map(text => text.endsWith('limit is used up, estimated')), [true]);
});

test('Limits shows the weekly limit once, with the computer it was read on, and splits it by device in points', () => {
  const vm = limitsVM({ remaining: 40, resetsAt: new Date(weekReset).toISOString(), readOn: 'Studio', checkedAt: new Date(NOW).toISOString(), state: 'ok',
    forecast: { status: 'room', ratePerHour: 0.5, leftAtReset: 11 }, forecastText: 'Claude has room', forecastResets: 'Resets Sat 5:45 AM', pastWindows: [{ start: '2026-11-06', used: 94 }, { start: '2026-10-30', used: 100 }] });
  const readings = Array.from({ length: 12 }, (_, index) => ({ at: weekReset - 168 * HOUR + index * 8 * HOUR, used: index * 5 }));
  const byDevice = devicePoints(view, vm.engines[0].windows[0], NOW, TZ);
  const markup = clean(html(createElement(LimitsBody, { vm, grok, readings, byDevice, now: NOW, timeZone: TZ })), 'Limits');
  assert.equal(markup.match(/60%<small>used<\/small>/g)?.length, 1, 'the weekly limit shows once, never summed');
  assert.ok(markup.includes('read on Studio'));
  assert.ok(markup.includes('89%') && markup.includes('at the reset'), 'the projection is the stored forecast: 11% left at the reset');
  assert.ok(markup.includes('Claude has room'), 'the stored forecast words, as the menu bar shows them');
  assert.ok(markup.includes('Ran out before the reset') && markup.includes('Lasted to the reset'));
  assert.ok(markup.includes('1<small>of the last 2</small>'));
  assert.equal(byDevice.length, 3);
  const known = byDevice.filter(device => device.points !== null);
  assert.ok(Math.abs(known.reduce((sum, device) => sum + device.points, 0) - 60) < 1e-6 || byDevice.some(device => device.points === null), 'points add up to the percent used');
});

test('a weekly limit forecast to run out reaches 100% on the chart at the run-out the headline names, not at the reset', () => {
  // The stored forecast: 60% used, runs out in about 26 hours, two days before the reset.
  const earliestAt = new Date(NOW + 26 * HOUR).toISOString(), runoutAt = new Date(NOW + 27 * HOUR).toISOString();
  const forecast = { status: 'runs-out', ratePerHour: 1.5, leftAtReset: 0, earliestAt, latestAt: new Date(NOW + 30 * HOUR).toISOString(), runoutAt };
  const vm = limitsVM({ remaining: 40, resetsAt: new Date(weekReset).toISOString(), readOn: 'Studio', checkedAt: new Date(NOW).toISOString(), state: 'ok',
    forecast, forecastText: 'Claude may run out Thu 11 AM–2 PM', forecastResets: 'Resets Fri 7 PM' });
  vm.headline = 'Claude may run out Thu 11 AM–2 PM';
  const readings = Array.from({ length: 12 }, (_, index) => ({ at: weekReset - 168 * HOUR + index * 8 * HOUR, used: index * 5 }));
  const markup = clean(html(createElement(LimitsBody, { vm, grok, readings, byDevice: [], now: NOW, timeZone: TZ })), 'Limits');
  const x = at => (1000 * (at - (weekReset - 168 * HOUR)) / (168 * HOUR)).toFixed(0);
  const projected = /<path d="(M[^"]+)" fill="none" stroke="var\(--g2\)"/.exec(markup)?.[1];
  assert.equal(projected, `M${x(NOW)},40.0 L${x(Date.parse(earliestAt))},0.0 L1000,0.0`, 'the line climbs to 100% at the start of the stated range, then stays there to the reset');
  assert.ok(markup.replace(/\u00a0/g, ' ').includes('Claude may run out Thu 11 AM–2 PM'), 'the headline is the stored forecast');
  assert.ok(markup.includes('100%</b> <span class="fa">at the reset'), 'and at the reset the limit is spent');
  // A window that lasts keeps its straight line to the stored share at the reset.
  const lasts = limitsVM({ remaining: 40, resetsAt: new Date(weekReset).toISOString(), readOn: 'Studio', checkedAt: new Date(NOW).toISOString(), state: 'ok',
    forecast: { status: 'room', ratePerHour: 0.5, leftAtReset: 11, runoutAt: null, earliestAt: null }, forecastText: 'Claude has room', forecastResets: 'Resets Fri 7 PM' });
  const straight = /<path d="(M[^"]+)" fill="none" stroke="var\(--g2\)"/.exec(html(createElement(LimitsBody, { vm: lasts, grok, readings, byDevice: [], now: NOW, timeZone: TZ })))?.[1];
  assert.equal(straight, `M${x(NOW)},40.0 L1000,11.0`);
});

test('a computer turned off is left out of the points by device, and one whose history was not read is Unknown, never 0', () => {
  const vm = limitsVM({ remaining: 40, resetsAt: new Date(weekReset).toISOString(), readOn: 'Studio', checkedAt: new Date(NOW).toISOString(), state: 'ok' });
  const window = vm.engines[0].windows[0];
  const off = devicePoints(view, window, NOW, TZ, ['Windows']);
  assert.deepEqual(off.map(device => device.host), ['Mac', 'Linux']);
  assert.ok(off.every(device => device.points !== null && device.points > 0));
  const unread = { ...view, ledgerHistory: view.ledgerHistory.map(row => row.host === 'Linux' ? { ...row, status: 'unavailable', days: [] } : row) };
  assert.ok(devicePoints(unread, window, NOW, TZ).every(device => device.points === null), 'one unread computer makes every share Unknown');
});

const tokensVM = (unit, selected, overrides = {}) => {
  const f = frame(unit, selected);
  return { frame: f,
    total: num(2_400_000_000, '2.40B', { unit: 'tokens', sumLabel: (selected ?? [1, 2]).length > 1 ? 'not deduplicated' : null,
      breakdowns: { device: [part('Studio', 2e9, '2.00B'), part('Tower', 4e8, '400.0M')], tool: [part('Claude Code', 2e9, '2.00B'), part('Codex', 4e8, '400.0M')],
        model: [part('Opus', 1.9e9, '1.90B'), part('gpt-6-astra', 4e8, '400.0M'), part('Haiku', 1e8, '100.0M')] } }),
    byKind: [part('Cache read', 2.2e9, '2.20B'), part('Cache write', 1e8, '100.0M'), part('Output', 5e7, '50.0M'), part('Input', 5e7, '50.0M')],
    spend: num(812, '$812', { unit: 'usd', breakdowns: { model: [part('Opus 5.5', 600, '$600'), part('Sonnet 4', 212, '$212')], repo: [part('lantern', 500, '$500')], kind: [part('Build', 400, '$400')] } }),
    days: f.period.dates.map(date => ({ date, tokens: num(1e8, '100.0M'), spend: num(30, '$30.00') })), agents: [], repos: [], ...overrides };
};

test('Tokens renders for every range unit, and a sum across computers sits beside its parts as not deduplicated', () => {
  for (const unit of RANGE_UNITS) {
    const vm = tokensVM(unit);
    const markup = clean(html(createElement(TokensBody, { vm, now: NOW })), `Tokens ${unit}`);
    assert.ok(markup.includes('All tokens') && markup.includes('Spend per 1M tokens'), unit);
    assert.ok(markup.includes('Studio 2.00B, Tower 400.0M. Summed across computers, not deduplicated'), unit);
    assert.ok(markup.includes('Tokens by tool') && markup.includes('Codex'), unit);
    assert.ok(markup.includes('Tokens by model') && markup.includes('gpt-6-astra'), unit);
    assert.ok(markup.includes('2.20B'), 'the cache read tile comes from the view model');
  }
});

test('Tokens shows a model with only a lower bound as at least that many tokens, not Unknown', () => {
  const vm = tokensVM('last90');
  vm.total.breakdowns.model = [{ ...part('Opus', null, 'at least 900.0M'), atLeast: 9e8 }, part('Haiku', 1e8, '100.0M')];
  const markup = html(createElement(TokensBody, { vm, now: NOW }));
  assert.ok(markup.includes('at least 900.0M'));
});

test('Tokens takes its kinds from the view model, so a kind with an unread day is Unknown, never a partial sum',()=>{
  const vm = tokensVM('week', undefined, { byKind: [part('Cache read', null, 'Unknown'), part('Cache write', null, 'Unknown'), part('Output', null, 'Unknown'), part('Input', null, 'Unknown')] });
  const markup = html(createElement(TokensBody, { vm, now: NOW }));
  assert.ok(markup.includes('a day was not read'));
  assert.ok(!markup.includes('2.20B'));
});

test('Tokens compares All tokens with the period before, and leaves out a tool list with one tool', () => {
  const vm = tokensVM('last90', ['Studio'], { total: num(2_400_000_000, '2.40B', { unit: 'tokens', deltaText: '+12% vs the 90 days before',
    breakdowns: { tool: [part('Claude Code', 2.4e9, '2.40B')], model: [part('Opus', 2.4e9, '2.40B')] } }) });
  const markup = html(createElement(TokensBody, { vm, now: NOW }));
  assert.ok(markup.includes('+12% vs the 90 days before'), 'the lead number carries its comparison');
  assert.ok(!markup.includes('Tokens by tool'), 'one tool is not a list');
  assert.ok(markup.includes('Tokens by model'));
});

test('a bar opens the range under it in Tokens, as on the Overview, and the hint has a touch form', () => {
  const opened = [];
  const at = unit => html(createElement(TokensBody, { vm: tokensVM(unit), now: NOW, open: range => opened.push(range) }));
  const ninety = clean(at('last90'), 'Tokens 90 days');
  assert.ok(ninety.includes('Open this week.'), 'a weekly bar is a button that opens its week');
  assert.ok(ninety.includes('Click a bar to open that week') && ninety.includes('Tap a bar for its numbers, tap again to open that week'));
  assert.ok(at('year').includes('Open this month.') && at('week').includes('Open this day.'));
  assert.equal(at('week').split('Open this day.').length - 1, 3, 'in a week read to Wednesday, only the three days so far open');
  const noOpen = html(createElement(TokensBody, { vm: tokensVM('last90'), now: NOW }));
  assert.ok(!noOpen.includes('Open this week.') && noOpen.includes('Tap a bar for its numbers'), 'with nothing to open, a bar only shows its numbers');
});

test('the hourly screen time chart does not open anything, and says what a tap does', () => {
  const markup = clean(html(createElement(ScreenTimeBody, { vm: screenVM('day'), spend: null, config: view.config, now: NOW, open: () => {} })), 'Screen time day');
  assert.ok(!markup.includes('<button type="button" class="col'), 'no bar is a button');
  assert.ok(markup.includes('Hover a bar for its minutes') && markup.includes('Tap a bar for its minutes'));
  const week = html(createElement(ScreenTimeBody, { vm: screenVM('week'), spend: null, config: view.config, now: NOW, open: () => {} }));
  assert.ok(week.includes('Open this day.') && week.includes('Tap a bar for its hours, tap again to open that day'));
});

test('a tap selects a bar first, a second tap opens it or clears it, and a click opens at once', () => {
  assert.equal(tapAction('mouse', null, 'a', true), 'open');
  assert.equal(tapAction('mouse', null, 'a', false), 'none');
  assert.equal(tapAction('touch', null, 'a', true), 'select');
  assert.equal(tapAction('touch', 'b', 'a', true), 'select');
  assert.equal(tapAction('touch', 'a', 'a', true), 'open');
  assert.equal(tapAction('touch', 'a', 'a', false), 'clear');
  assert.equal(tapAction('pen', 'a', 'a', true), 'open', 'only a touch selects first');
  assert.deepEqual(barHint('week', 'numbers'), { mouse: 'Click a bar to open that week', touch: 'Tap a bar for its numbers, tap again to open that week' });
  assert.deepEqual(barHint(null, 'hours'), { mouse: 'Hover a bar for its hours', touch: 'Tap a bar for its hours' });
  assert.deepEqual(['day', 'week', 'month', 'last90', 'year', 'all'].map(drillUnit), [null, 'day', 'day', 'week', 'month', 'week']);
});

test('Tokens shows Unknown for a stale computer alone today, and an empty state when nothing ran', () => {
  const stale = clean(html(createElement(TokensBody, { vm: tokensVM('day', ['Windows']), now: NOW })), 'Tokens stale');
  assert.ok(stale.includes('<b>Unknown</b>') && stale.includes('Tower has not been read since'));
  const empty = clean(html(createElement(TokensBody, { vm: tokensVM('week', ['Mac'], { total: num(0, '0', { unit: 'tokens' }) }), now: NOW })), 'Tokens empty');
  assert.ok(empty.includes('No tokens') && empty.includes('Nothing ran in Nov 16 to 22'));
});

const screenVM = (unit, selected, total = 65280) => {
  const f = frame(unit, selected);
  return { frame: f, total: num(total, '18h 8m', { unit: 'seconds', breakdowns: { category: [part('AI apps', 37862, ''), part('Browser', 27418, '')] } }),
    days: f.period.dates.map(date => ({ date, seconds: num(3600, '1h'), tracked: true })), hours: unit === 'day' ? Array.from({ length: 24 }, (_, hour) => hour * 60) : null, apps: [],
    myApps: { rules: false, only: null, rows: [], trendDates: [], trendUnit: 'day', compareLabel: null, labeledDays: 0, unlabeledDays: 0, labeledSeconds: 0, browser: { seconds: 0, matched: 0, unmatched: 0, hidden: 0, unmatchedShare: null } } };
};

test('Screen time shows my apps with their change and a bar per day, and browser time no rule matched, with no setup text', () => {
  const trendDates = ['2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18'];
  const myApps = { rules: true, only: null, compareLabel: 'vs last week', labeledDays: 6, unlabeledDays: 1, labeledSeconds: 36000, trendDates, trendUnit: 'day',
    rows: [{ label: 'Tide notes', seconds: 9000, previous: 5400, delta: 3600, days: trendDates.map((date, i) => ({ date, seconds: i === 0 ? null : i * 300 })) },
      { label: 'Lantern', seconds: 1800, previous: 2400, delta: -600, days: trendDates.map(date => ({ date, seconds: 0 })) }],
    browser: { seconds: 20000, matched: 6000, unmatched: 14000, hidden: 0, unmatchedShare: 0.7 } };
  const markup = clean(html(createElement(ScreenTimeBody, { vm: { ...screenVM('week'), myApps }, spend: null, config: view.config, now: NOW })), 'My apps');
  assert.ok(markup.includes('My apps') && markup.includes('Tide notes') && markup.includes('2h 30m'));
  assert.ok(markup.includes('+1h') && markup.includes('−10m'), 'the change on last week, both ways');
  assert.ok(markup.includes('vs last week'));
  assert.equal((markup.match(/<span class="mini">/g) ?? []).length, 2, 'a bar per day for each app');
  assert.ok(markup.includes('class="u"'), 'a day not labeled is drawn as Unknown, not zero');
  assert.ok(markup.includes('1 day not labeled'));
  assert.ok(markup.includes('Browser time') && markup.includes('Not matched') && markup.includes('70%'));
  assert.ok(markup.includes('Most of it matched none of your apps'));
  assert.ok(markup.includes('Of screen time'), 'the share says what it is a share of');
  assert.ok(markup.includes('matched to my apps, on 6 labeled days'), 'browser time says it counts the labeled days only');
  for (const setup of ['.md', 'config', 'activity.apps', 'exclude_title', 'URL watcher', 'on each run']) assert.ok(!markup.includes(setup), `no setup text on screen: ${setup}`);
  assert.ok(markup.includes('Per day') && markup.includes('By kind of app'), 'kind of app stays');
  const monthly = html(createElement(ScreenTimeBody, { vm: { ...screenVM('year'), myApps: { ...myApps, trendUnit: 'month' } }, spend: null, config: view.config, now: NOW }));
  assert.ok(monthly.includes('Per month') && monthly.includes('month of 2026-11-12'), 'a long range says what one bar covers');
  const hidden = html(createElement(ScreenTimeBody, { vm: { ...screenVM('week'), myApps: { ...myApps, browser: { ...myApps.browser, hidden: 12000 } } }, spend: null, config: view.config, now: NOW }));
  assert.ok(hidden.includes('Most of it has no page title to match.') && !hidden.includes('exclude_title'));
  const noCompare = html(createElement(ScreenTimeBody, { vm: { ...screenVM('all'), myApps: { ...myApps, compareLabel: null, rows: myApps.rows.map(row => ({ ...row, previous: null, delta: null })) } }, spend: null, config: view.config, now: NOW }));
  assert.ok(!noCompare.includes('Change'), 'no comparison, no empty Change column');
  const studio = html(createElement(ScreenTimeBody, { vm: { ...screenVM('week'), myApps: { ...myApps, only: ['Studio'] } }, spend: null, config: view.config, now: NOW }));
  assert.ok(studio.includes('Nov 16 to 22, Studio only, vs last week'), 'My apps names the computers it counts');
  assert.ok(studio.includes('matched to my apps, Studio only'), 'so does Browser time');
  const none = html(createElement(ScreenTimeBody, { vm: screenVM('week'), spend: null, config: view.config, now: NOW }));
  assert.ok(none.includes('No apps named yet.') && !none.includes('activity.apps'));
});

test('Screen time follows the settings echo: off everywhere, off on one computer, and no invented screen on and off split', () => {
  const off = view.config.map(row => ({ ...row, sources: { ...row.sources, screenTime: false } }));
  assert.ok(html(createElement(ScreenTimeBody, { vm: screenVM('week'), spend: null, config: off, now: NOW })).includes('Screen time is off'));
  assert.ok(html(createElement(ScreenTimeBody, { vm: screenVM('week', ['Linux']), spend: null, config: view.config, now: NOW })).includes('Off on Lab'));
  for (const unit of RANGE_UNITS) {
    const markup = clean(html(createElement(ScreenTimeBody, { vm: screenVM(unit), spend: num(812, '$812'), config: view.config, now: NOW })), `Screen time ${unit}`);
    assert.ok(markup.includes('18h 8m') && markup.includes('58%'), unit);
    assert.ok(markup.includes('Lab has screen time off'), unit);
    for (const invented of ['Agents and the screen', 'Screen off', 'Screen on']) assert.ok(!markup.includes(invented), invented);
  }
  const stale = html(createElement(ScreenTimeBody, { vm: screenVM('day', ['Windows']), spend: null, config: view.config, now: NOW }));
  assert.ok(stale.includes('<b>Unknown</b>') && stale.includes('Tower was last read at'));
});

test('Drift compares every computer against the hub and calls a platform difference by design', () => {
  const rows = setupRows(view.config, [], ['Mac', 'Windows', 'Linux']);
  const row = name => rows.find(item => item.setting === name);
  assert.equal(row('Screen time').state, 'design', 'Linux collects no screen time');
  assert.equal(row('Codex sessions').state, 'differs');
  assert.equal(row('Session titles').values.Linux, 'hashed away');
  assert.equal(row('Claude Code model').values.Mac, 'Unknown', 'no replies read is Unknown');
  assert.equal(row('Claude Code effort').state, 'unknown', 'a setting no computer reported is Unknown, not Same');
  assert.deepEqual(row('Codex model').values, { Mac: 'off', Windows: 'Unknown', Linux: 'off' }, 'Codex off reads off, Codex on with nothing read is Unknown');
  const markup = clean(html(createElement(DriftBody, { vm: { frame: frame(), models: [], setup: [] }, rows, reference: 'Mac', now: NOW })), 'Drift');
  assert.ok(markup.includes('Studio is the reference') && markup.includes('Differs by design') && markup.includes('Differs'));
  assert.ok(markup.includes('Tower values are from the'), 'a stale computer is named in the footer');
  // One computer read: its settings were compared with nothing, so no row says Same and the count is Unknown.
  const alone = setupRows(view.config.filter(item => item.host === 'Mac'), [], ['Mac', 'Windows', 'Linux']);
  assert.ok(alone.every(item => item.state === 'alone' || item.state === 'unknown'));
  const lonely = clean(html(createElement(DriftBody, { vm: { frame: frame(), models: [], setup: [] }, rows: alone, reference: 'Mac', now: NOW })), 'Drift alone');
  assert.ok(lonely.includes('Not compared') && lonely.includes('only Studio has been read'));
  assert.ok(!lonely.includes('every computer matches') && !lonely.includes('>Same<') && !lonely.includes('the Unknown read'));
});

test('Drift reads Claude Code model, effort and speed from replies, and leaves a computer that is off out of every count', () => {
  const driftRow = (host, model, effort, speed) => ({ host, status: 'ok', days: [{ date: '2026-11-18', models: [{ model, replies: 30,
    efforts: { [effort]: 30 }, speeds: { [speed]: 30 } }] }] });
  const echo = view.config.map(item => ({ ...item, sources: { ...item.sources, claudeCode: true, codex: false } }));
  const drift = [driftRow('Mac', 'claude-opus-5-5', 'medium', 'standard'), driftRow('Windows', 'claude-sonnet-5-5', 'high', 'fast')];
  const both = setupRows(echo, [], ['Mac', 'Windows'], { drift });
  const row = (rows, name) => rows.find(item => item.setting === name);
  assert.deepEqual(row(both, 'Claude Code model').values, { Mac: 'Opus 5.5', Windows: 'Sonnet 5.5' });
  assert.equal(row(both, 'Claude Code speed').state, 'differs');
  assert.equal(row(both, 'Codex model').values.Mac, 'off', 'a source turned off reads off, not Unknown');
  // Windows turned off on purpose: its last values stay in its column, and nothing is compared with them.
  const offRows = setupRows(echo, [], ['Mac', 'Windows', 'Linux'], { drift, off: ['Windows', 'Linux'] });
  assert.equal(row(offRows, 'Claude Code speed').state, 'alone');
  assert.equal(row(offRows, 'Claude Code model').values.Windows, 'Sonnet 5.5');
  const base = frame();
  const devices = base.devices.map(device => device.host === 'Mac' ? device : { ...device, off: true, state: 'stale', offSince: device.host === 'Windows' ? '2026-11-18' : null,
    since: '2026-11-10T12:00:00Z' });
  const markup = clean(html(createElement(DriftBody, { vm: { frame: { ...base, devices }, models: [], setup: [] }, rows: offRows, reference: 'Mac', now: NOW })), 'Drift off');
  const text = markup.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.ok(text.includes('Off (since Nov 18)'), 'the switch date is named');
  assert.ok(text.includes('Off (since Nov 10)'), 'without a switch date, the last read names the day');
  assert.ok(text.includes('of 1 on'), 'only computers that are on are counted');
  assert.ok(text.includes('Not compared') && text.includes('is on'), 'one computer on is not compared, not Unknown');
  assert.ok(!/not read/.test(text), 'an off computer is never listed as not read');
  const oldest = /Oldest read ([^]*?) ago/.exec(text)?.[1] ?? '';
  assert.ok(oldest.includes(base.devices.find(device => device.host === 'Mac').name), 'the oldest read is among computers that are on');
});

test('day, month, year and all time bucket into hours, days, months and weeks with future buckets empty', () => {
  const values = new Map(periods.all.dates.map(date => [date, 1]));
  assert.equal(dayColumns(periods.week, values, '2026-11-18').length, 7);
  assert.equal(dayColumns(periods.week, values, '2026-11-18').filter(column => column.future).length, 4);
  assert.equal(dayColumns(periods.month, values, '2026-11-18').length, 30);
  assert.equal(dayColumns(periods.year, values, '2026-11-18').length, 12);
  assert.ok(dayColumns(periods.all, values, '2026-11-18').every((column, index, list) => index === 0 || column.key > list[index - 1].key));
  values.set('2026-11-17', null);
  assert.equal(dayColumns(periods.week, values, '2026-11-18')[1].value, null, 'an Unknown day makes its bucket Unknown');
  // A date the values do not hold at all was not read, so it is Unknown too, never 0.
  values.delete('2026-11-17');
  assert.equal(dayColumns(periods.week, values, '2026-11-18')[1].value, null, 'a missing day is Unknown');
  assert.equal(dayColumns(periods.month, values, '2026-11-18').find(column => column.key === '2026-11-17').value, null);
});

test('every view renders through the real view-models for every range unit, with Unknown never drawn as 0', async () => {
  const { Limits } = await load('/app/viewer/r2/views/Limits.tsx');
  const { Tokens } = await load('/app/viewer/r2/views/Tokens.tsx');
  const { ScreenTime } = await load('/app/viewer/r2/views/ScreenTime.tsx');
  const { Drift } = await load('/app/viewer/r2/views/Drift.tsx');
  const { Settings } = await load('/app/viewer/r2/views/Settings.tsx');
  const { defaultScope } = await import('../lib/scope.mjs');
  const base = defaultScope(combined, { now: NOW });
  for (const unit of RANGE_UNITS) {
    const scope = { ...base, range: { unit, anchor: base.range.anchor } };
    for (const [name, View] of Object.entries({ Limits, Tokens, ScreenTime, Drift, Settings })) {
      const markup = clean(html(createElement(View, { snapshot: combined, scope, now: NOW })), `${name} ${unit}`);
      assert.ok(markup.includes('class="grid more"'), `${name} ${unit}`);
    }
  }
  const limits = html(createElement(Limits, { snapshot: combined, scope: base, now: NOW }));
  assert.equal(limits.match(/Claude Code weekly limit/g)?.length, 1, 'the weekly limit shows once');
  assert.ok(limits.includes('read on Studio'), 'with the computer it was read on');
  assert.ok(limits.includes('Grok') && limits.includes('36% used'));
  const settings = html(createElement(Settings, { snapshot: combined, scope: base, now: NOW }));
  for (const control of ['<input', '<button', '<select']) assert.ok(!settings.includes(control), control);
  assert.ok(/\d+ sessions? · \$\d/.test(settings) && settings.includes('job queue'), 'this week per role, with its largest row as the example, a recurring run included');
  assert.ok(settings.includes('None this week'), 'a role with no session this week says so, never $0');
});

test('every bar grows from the baseline with its height in proportion to its value, the max from the data', () => {
  // The Tokens plot at 1440 px is 176 px tall (11rem), so one plot unit is 1.76 px. Checks are within 1 px.
  const PX = 176 / PLOT.height, near = (a, b, what) => assert.ok(Math.abs(a - b) * PX <= 1, `${what}: ${a} vs ${b}`);
  const values = [5.14e9, 2.57e9, 1.285e9, 0, null, 4.0e9, 0.5e9];
  const columns = values.map((value, index) => ({ key: `w${index}`, label: `W${index}`, full: `Week ${index}`, value }));
  const markup = html(createElement(Columns, { columns, format: value => String(value), hint: '' }));
  const [plot] = barPlots(markup);
  assert.equal(plot.length, values.length, 'one column per value');
  const max = Math.max(...values.filter(value => value !== null));
  for (const [index, value] of values.entries()) {
    if (value === null) { assert.equal(plot[index].length, 0, 'an Unknown week draws no bar'); continue; }
    if (value === 0) { assert.equal(plot[index].length, 0, 'a week of 0 draws no bar'); continue; }
    const [bar] = plot[index];
    near(bar.y + bar.height, PLOT.height, `bar ${index} sits on the baseline`);
    near(bar.height, PLOT.height * value / max, `bar ${index} height`);
  }
  near(plot[0][0].height, PLOT.height, 'the largest bar fills the plot');
  near(plot[1][0].height, plot[0][0].height / 2, 'half the value is half the height');
  assert.ok(markup.includes('<rect class="unk outline"'), 'the Unknown week is a dashed outline');
  // The 5.14B week was a 30 px slab at the top of the plot. Here it reaches the full height.
  assert.ok(plot[0][0].y === 0 && plot[0][0].height === PLOT.height);
});

test('the Tokens and Screen time plots draw every bar from the baseline at every range, and a part week says its dates', async () => {
  const { Tokens } = await load('/app/viewer/r2/views/Tokens.tsx');
  const { ScreenTime } = await load('/app/viewer/r2/views/ScreenTime.tsx');
  const { defaultScope } = await import('../lib/scope.mjs');
  const base = defaultScope(combined, { now: NOW });
  let bars = 0;
  for (const unit of ['week', 'month', 'year', 'all']) for (const View of [Tokens, ScreenTime]) {
    const markup = html(createElement(View, { snapshot: combined, scope: { ...base, range: { unit, anchor: base.range.anchor } }, now: NOW }));
    for (const plot of barPlots(markup)) for (const column of plot) for (const bar of column) {
      assert.ok(Math.abs(bar.y + bar.height - PLOT.height) * 1.76 <= 1, `${unit}: a bar sits on the baseline`);
      bars++;
    }
  }
  assert.ok(bars > 50, `bars were drawn (${bars})`);
  // periods.all starts on Wednesday Jul 22: its first bucket is Jul 22 to 26, the next the week of Monday Jul 27.
  const columns = dayColumns(periods.all, new Map(periods.all.dates.map(date => [date, 1])), '2026-11-18');
  assert.deepEqual(columns.slice(0, 2).map(column => [column.label, column.full, column.partial]),
    [['Jul 22+', 'Jul 22 to 26, part of a week', true], ['Jul 27', 'Week of Jul 27', false]]);
  assert.equal(columns.filter(column => column.partial).length, 1);
});

test('All time buckets the same way on every chart: weeks from Monday, the first one marked partial', async () => {
  const { buildOverview, buildTokens, resolveBlock } = await import('../lib/view-r2.mjs');
  const { defaultScope, chartBuckets } = await import('../lib/scope.mjs');
  const { bucketDates } = await load('/app/viewer/r2/data.ts');
  const scope = { ...defaultScope(combined, { now: NOW }), range: { unit: 'all' } };
  const overview = buildOverview(combined, scope, { now: NOW }), { period } = overview.frame;
  const keys = chartBuckets(period).map(bucket => bucket.key);
  const tokensVM = buildTokens(combined, scope, { now: NOW });
  const today = period.last;
  const tokenColumns = dayColumns(period, new Map(tokensVM.days.map(day => [day.date, day.tokens.value])), today);
  const timeline = resolveBlock('Timeline', { series: 'tokens' }, combined, scope, { now: NOW });
  const spendBlock = resolveBlock('SpendLandedChart', {}, combined, scope, { now: NOW });
  assert.deepEqual(bucketDates(period), keys, 'Overview and Timeline draw the scope\'s buckets');
  assert.deepEqual(tokenColumns.map(column => column.key), keys, 'Tokens and Screen time draw them too');
  const past = keys.filter(key => key <= today);
  assert.deepEqual(overview.chart.map(point => point.date), past, 'the spend chart has a point for each bucket up to today');
  assert.deepEqual(timeline.points.map(point => point.date), past);
  assert.deepEqual([spendBlock.bucket, timeline.bucket], ['week', 'week']);
  const first = new Date(`${period.first}T12:00:00Z`).getUTCDay() !== 1;
  assert.equal(overview.chart[0].partial, first);
  assert.equal(timeline.points[0].partial, first);
  assert.equal(tokenColumns[0].partial, first);
  assert.ok(overview.chart.slice(1).every(point => !point.partial) && timeline.points.slice(1).every(point => !point.partial), 'only the first week is partial');
  // The Timeline sums each week from the days, so a week is never one day's value.
  const days = new Map(tokensVM.days.map(day => [day.date, day.tokens.value]));
  const second = chartBuckets(period)[1], sum = second.dates.reduce((total, date) => total === null || days.get(date) === null ? null : total + (days.get(date) ?? 0), 0);
  assert.equal(timeline.points[1].value.value, sum);
});
