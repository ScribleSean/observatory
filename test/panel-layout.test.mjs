// The menu bar panel (macOS, glance/mac/Glance.swift) and the tray panel (Windows, glance/windows/Glance.cs) as each
// app lays it out. The app is compiled into a temporary folder and run with `--layout`, which writes where each named
// part of the panel landed. For each glance below, at three text sizes, no two parts may overlap, no part may leave the
// panel and no part that has text or a bar may be laid out with no width. A value drawn over its bar is how the panel once broke ("54%, as of Tue 9:50 AM" on the weekly
// bar), so the long and old values are here on purpose. Other systems have no panel, so the test skips there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const run = promisify(execFile);
const csc = process.platform === 'win32' ? path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe') : null;
const has = command => spawnSync('/usr/bin/which', [command], { encoding: 'utf8' }).status === 0;
const skip = process.platform === 'darwin' ? (!has('swiftc') ? 'swiftc is missing (install the Xcode command line tools)' : false)
  : process.platform === 'win32' ? (spawnSync(csc, ['/help'], { encoding: 'utf8' }).status === 0 ? false : 'the C# compiler built into Windows was not found')
  : 'the panels exist only on macOS and Windows';

const NOW = '2026-11-25T01:08:30Z';
const SCALES = [1, 1.5, 2];
const base = {
  schema: 'observatory-glance/1', updatedAt: '2026-11-25T01:08:00Z', updated: 'Updated 8:08 PM', collecting: false, stale: false,
  bar: { percent: null, ring: null, showPercent: false, text: null },
  icon: { state: 'stale', fraction: 0.54, text: 'Tue 9:50 AM', tip: 'Last read Tue 9:50 AM', stale: null, accent: false }, signIn: null,
  running: { title: 'Running now', count: 2, ratePerHour: null, summary: '2 sessions', sessions: [
    { title: 'Planner: weekly review', machine: 'Studio Mac', ratePerHour: null, rate: 'Unknown' },
    { title: 'Runner: job queue', machine: 'Studio Mac', ratePerHour: 0.4, rate: '0.4%/h' }] },
  flag: { count: 1, subject: 'Planner: weekly review', text: 'fanned out to 51 subagents and took 30% of the week. Nothing landed on main.' },
};
const win = (id, window, percent, fraction, resets, binding = false, extra = {}) => ({ id, window, fraction, percent, resets, asOf: null, tone: fraction === null ? 'muted' : 'normal', binding, ...extra });
const limit = (engine, name, percent, fraction, resets, extra = {}) => ({ engine, name, fraction, percent, resets, tone: fraction === null ? 'muted' : 'normal', asOf: null, ...extra });

// Every glance is fictional. Each is a state the panel has to draw without anything drawn over anything else.
const GLANCES = {
  // The panel as it broke: no current reading, and the old value with its date as one long text, as glance.json
  // carried it before the date had its own field. An app must still draw an older file.
  'an old value and its date as one long text': { ...base,
    headline: { engine: null, text: 'Claude has no current reading. Grok has 1 request today.', tone: 'unknown', used: 'Used: Unknown', resets: null, fraction: null },
    limits: [limit('claude', 'Claude 5-hour', 'Unknown', null, null), limit('claude', 'Claude weekly', '54%, as of Tue 9:50 AM', 0.54, 'Fri 5 PM', { tone: 'muted' })] },
  // The same moment as glance.json says it now: the headline keeps the weekly limit's last value, and an old row's date
  // is apart from its value.
  'an old weekly reading and no 5-hour reading': { ...base,
    headline: { engine: null, text: 'Claude has no current reading. Grok has 1 request today.', tone: 'unknown', used: '54% of the week used, as of Tue 9:50 AM', resets: 'Resets Fri 5 PM', fraction: 0.54 },
    limits: [limit('claude', 'Claude 5-hour', 'Unknown', null, null), limit('codex', 'Codex weekly', '19%', 0.19, 'Mon 6 PM', { tone: 'muted', asOf: 'as of Nov 18, 4:26 AM' })] },
  // A read under way: nothing current anywhere yet.
  'a read under way with nothing current': { ...base, running: null, flag: null,
    headline: { engine: null, text: 'Unknown', tone: 'unknown', used: 'Used: Unknown', resets: null, fraction: null },
    limits: [limit('claude', 'Claude 5-hour', 'Unknown', null, null), limit('codex', 'Codex 5-hour', 'Unknown', null, null), limit('codex', 'Codex weekly', 'Off', null, null)] },
  // Long words everywhere.
  'long names and values': { ...base,
    headline: { engine: 'claude', text: 'Claude may run out Wed 3–7 PM, before it resets Fri 11:45 AM. Codex has room until it resets.', tone: 'runs-out', used: '100% of the 5-hour limit used, as of Nov 18, 11:59 PM', resets: 'Resets Nov 30, 11:45 PM', fraction: 1 },
    bar: { percent: 100, ring: 1, showPercent: true, text: '100%' },
    limits: [limit('claude', 'Claude Code weekly, all models together', '100%', 1, 'Nov 30, 11:45 PM', { tone: 'out' }),
      limit('codex', 'Codex monthly allowance on the second computer', 'Unknown', null, 'Dec 1, 12 AM', { asOf: 'as of Nov 18, 11:59 PM' })],
    running: { title: 'Running now', count: 12, ratePerHour: 12.4, summary: '12 sessions, 12.4% per hour', sessions: [
      { title: 'Builder: a very long session title that cannot fit on one line of the panel', machine: 'Second computer', ratePerHour: 9.9, rate: '9.9%/h' }] },
    updated: 'Updated 12:08 PM' },
  // The readout leads the panel: the week, one model's week and the 5-hour window, the last two low. The model's row
  // says nothing its number does not, so the list leaves it out. The 5-hour row has a reset of its own, which goes
  // under its number.
  'three numbers lead the panel': { ...base,
    icon: { ...base.icon, state: 'over-pace', text: '53%', tip: '53% used', readout: [
      { id: 'week', label: 'Week', short: 'W', percent: 53, text: '53%', tone: 'normal' },
      { id: 'model:fable', label: 'Fable', short: 'F', percent: 100, text: '100%', tone: 'out' },
      { id: 'session', label: '5h', short: '5h', percent: 88, text: '88%', tone: 'low' }] },
    headline: { engine: 'claude', text: 'Claude weekly has room to the reset.', tone: 'room', used: '53% of the week used', resets: 'Resets Fri 5 PM', fraction: 0.53 },
    limits: [limit('claude', 'Claude Fable weekly', '100%', 1, 'Fri 5 PM', { tone: 'out', readout: 'model:fable' }), limit('claude', 'Claude 5-hour', '88%', 0.88, '4:10 PM', { tone: 'low', readout: 'session' }),
      limit('codex', 'Codex 5-hour', '12%', 0.12, '3:30 PM')] },
  // A reading with no number, and a model row that keeps its place in the list because its value is an old one.
  'a number of the readout is Unknown': { ...base,
    icon: { ...base.icon, readout: [
      { id: 'week', label: 'Week', short: 'W', percent: 54, text: '54%', tone: 'muted' },
      { id: 'model:fable', label: 'Fable', short: 'F', percent: null, text: 'Unknown', tone: 'muted' }] },
    headline: { engine: null, text: 'Claude has no current reading.', tone: 'unknown', used: '54% of the week used, as of Tue 9:50 AM', resets: 'Resets Fri 5 PM', fraction: 0.54 },
    limits: [limit('claude', 'Claude Fable weekly', '61%', 0.61, 'Fri 5 PM', { tone: 'muted', asOf: 'as of Tue 9:50 AM', readout: 'model:fable' })] },
  // Every provider and every window, each binding window marked, and plain notes where there is no limit data. The one
  // limit closest to running out leads.
  'every provider and its binding window': { ...base,
    icon: { ...base.icon, state: 'over-pace', fraction: 0.4, text: '40%', tip: 'Claude 5-hour: 40% used, over pace', readout: [
      { id: 'binding', engine: 'claude', provider: 'Claude', label: 'Claude 5-hour', short: '5h', percent: 40, text: '40%', tone: 'normal' }] },
    headline: { engine: 'claude', text: 'Claude runs out Wed 9:30 AM at this pace', tone: 'runs-out', used: '40% of the 5-hour limit used', resets: 'Resets Wed 11:45 AM', fraction: 0.4 },
    limits: [limit('claude', 'Claude weekly', '45%', 0.45, 'Fri 5 PM')],
    providers: [
      { engine: 'claude', name: 'Claude', note: null, binding: 'five_hour', windows: [
        win('five_hour', '5-hour', '40%', 0.4, 'Wed 11:45 AM', true), win('seven_day', 'Weekly', '45%', 0.45, 'Fri 5 PM'),
        win('model:fable', 'Fable weekly', '88%', 0.88, 'Fri 5 PM', false, { tone: 'low' })] },
      { engine: 'codex', name: 'Codex', note: null, binding: 'secondary', windows: [
        win('primary', '5-hour', 'Unknown', null, null, false, { tone: 'muted' }), win('secondary', 'Weekly', '19%', 0.19, 'Mon 6 PM', true, { tone: 'muted', asOf: 'as of Nov 18, 4:26 AM' })] },
      { engine: 'grok', name: 'Grok', note: null, binding: null, windows: [win('weekly', 'Weekly', '23%', 0.23, 'Tue 5:30 PM', false, { tone: 'muted', asOf: 'estimated', basis: '4 requests on this computer' })] },
      { engine: 'gemini', name: 'Gemini', note: null, binding: 'weekly', windows: [
        win('five_hour', '5-hour', '24%', 0.24, 'Wed 12:15 PM'), win('weekly', 'Weekly', '28%', 0.28, 'Sun 9 AM', true)] }] },
  // A dated reading. The same words as a note, which is never cut, give the width they need (checked below).
  'an old reading says when it was read, in full': { ...base, limits: [],
    headline: { engine: 'claude', text: 'Claude has room', tone: 'room', used: '40% of the 5-hour limit used', resets: 'Resets Wed 11:45 AM', fraction: 0.4 },
    providers: [
      { engine: 'claude', name: 'Claude', note: null, binding: 'five_hour', windows: [win('five_hour', '5-hour', '100%', 1, 'Wed 11:45 AM', true), win('seven_day', 'Weekly', '45%', 0.45, 'Fri 5 PM')] },
      { engine: 'grok', name: 'Grok', note: null, binding: 'weekly', windows: [win('weekly', 'Weekly', '23%', 0.23, 'Tue 5:30 PM', true, { tone: 'muted', asOf: 'as of Sun 10:21 PM' })] },
      { engine: 'gemini', name: 'Gemini', note: 'as of Sun 10:21 PM', binding: null, windows: [] }] },
  // A new user: counts of use, and what to do about a limit that was never read.
  'nothing was read yet': { ...base, running: null, flag: null,
    headline: { engine: null, text: 'Claude is signed out.', tone: 'unknown', used: 'No limit read yet', resets: null, fraction: null, unread: true },
    limits: [limit('claude', 'Claude weekly', '1212 requests', null, null, { asOf: 'on this computer, no current limit reading' }), limit('grok', 'Grok', 'Not read yet', null, null, { asOf: 'Open Grok Bot once to read this limit' })],
    providers: [
      { engine: 'claude', name: 'Claude', note: 'Install Claude Code to read this limit', binding: null, windows: [
        win('five_hour', '5-hour', '37 requests', null, null, false, { asOf: 'on this computer, limit not read yet' }), win('seven_day', 'Weekly', '1212 requests', null, null, false, { asOf: 'on this computer, no current limit reading' })] },
      { engine: 'codex', name: 'Codex', note: 'No reading yet, trying again', binding: null, windows: [] },
      { engine: 'grok', name: 'Grok', note: 'Open Grok Bot once to read this limit', binding: null, windows: [] },
      { engine: 'gemini', name: 'Gemini', note: 'Set up the agy CLI to read this limit', binding: null, windows: [] }] },
  'no provider has limit data': { ...base, running: null, flag: null,
    headline: { engine: null, text: 'Claude is signed out. Grok has 4 requests today.', tone: 'unknown', used: 'Used: Unknown', resets: null, fraction: null },
    limits: [],
    providers: [
      { engine: 'claude', name: 'Claude', note: 'Signed out', binding: null, windows: [] },
      { engine: 'codex', name: 'Codex', note: 'Off in settings', binding: null, windows: [] },
      { engine: 'grok', name: 'Grok', note: 'No recent reading  ·  4 requests today', binding: null, windows: [] },
      { engine: 'gemini', name: 'Gemini', note: 'Not set up', binding: null, windows: [] }] },
};

// The rule of PanelState.folded in Glance.swift: a row is left out of the list when it names a readout entry (its
// "readout" id from lib/glance-view.mjs) that shows the same value, and it has no date of its own.
const folded = (glance, row) => (glance.icon.readout ?? []).some(reading => row.readout === reading.id && !row.asOf && row.percent === reading.text);

// Parts of one row: "limit.0.name" belongs to "limit.0", "footer.open" to "footer", "used" and "resets" to the head line.
const group = name => /^(limit|session)\.\d+\./.test(name) ? name.split('.').slice(0, 2).join('.')
  : ['used', 'resets'].includes(name) ? 'head' : name.split('.')[0];
const overlap = (a, b) => Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));

test('no part of the panel is drawn over another or outside it, at any text size', { skip, timeout: 600000 }, async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'observatory-panel-'));
  try {
    const app = path.join(folder, process.platform === 'win32' ? 'Glance.exe' : 'Glance');
    if (process.platform === 'darwin')
      await run('/usr/bin/xcrun', ['swiftc', '-Onone', '-swift-version', '5', path.join(root, 'glance', 'mac', 'Glance.swift'), '-o', app], { timeout: 480000 });
    else
      await run(csc, ['/nologo', '/target:winexe', `/out:${app}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll', path.join(root, 'glance', 'windows', 'Glance.cs')], { timeout: 480000 });
    const problems = [];
    for (const [name, glance] of Object.entries(GLANCES)) {
      const input = path.join(folder, 'glance.json');
      await writeFile(input, JSON.stringify(glance));
      for (const scale of SCALES) {
        const output = path.join(folder, 'layout.json');
        await rm(output, { force: true });
        await run(app, ['--layout', input, output, NOW, '--text-scale', String(scale)], { timeout: 60000 });
        const { width, height, frames } = JSON.parse(await readFile(output, 'utf8'));
        const at = `${name}, text x${scale}`;
        // The parts the panel always has: a missing one means the layout was not measured, which must not pass.
        // The Mac panel leads with the readout and lists every limit the readout does not already give. The Windows
        // panel lists every limit.
        const mac = process.platform === 'darwin';
        // With providers, the Mac panel lists them in place of the limits.
        const providers = mac ? glance.providers ?? [] : [];
        const needed = ['headline', 'used', 'footer.open', 'footer.updated',
          ...(providers.length ? [] : glance.limits.flatMap((row, index) => mac && folded(glance, row) ? [] : ['name', 'bar', 'value'].map(part => `limit.${index}.${part}`))),
          ...providers.flatMap(provider => [`provider.${provider.engine}.name`, ...(provider.note ? [`provider.${provider.engine}.note`] : []),
            ...provider.windows.flatMap((_, index) => ['name', 'bar', 'value'].map(part => `window.${provider.engine}.${index}.${part}`))]),
          ...(mac ? (glance.icon.readout ?? []).flatMap((_, index) => ['label', 'value', 'bar'].map(part => `readout.${index}.${part}`)) : [])];
        // The headline has a bar unless no limit was ever read. The Mac panel leads with the readout in its place.
        if (!(mac && glance.icon.readout?.length) && Boolean(frames['head.bar']) === (glance.headline.unread === true)) problems.push(`${at}: the headline bar is ${frames['head.bar'] ? 'drawn' : 'missing'}`);
        for (const part of needed) if (!frames[part]) problems.push(`${at}: ${part} was not laid out`);
        if (mac && !providers.length) glance.limits.forEach((row, index) => { if (folded(glance, row) && frames[`limit.${index}.name`]) problems.push(`${at}: limit.${index} is in the readout and in the list`); });
        for (const [part, box] of Object.entries(frames)) {
          if (box[0] < -0.5 || box[0] + box[2] > width + 0.5 || box[1] < -0.5 || box[1] + box[3] > height + 0.5)
            problems.push(`${at}: ${part} leaves the panel (${box.map(Math.round)} in ${width} by ${height})`);
          if (/\.(name|bar|value|asOf|label|foot)$|^(headline|used)$/.test(part) && !(box[2] > 0.5 && box[3] > 0.5)) problems.push(`${at}: ${part} has no size`);
          if (part.endsWith('.bar') && box[2] < 12) problems.push(`${at}: ${part} is ${box[2]} wide`);
        }
        // The date is set at 11.5 points and a note at 12, so a date cut short is well under the note's width.
        const dated = frames['window.grok.0.asOf'], full = frames['provider.gemini.note'];
        if (mac && name.startsWith('an old reading') && !(dated?.[2] >= full[2] * 0.93)) problems.push(`${at}: the date is cut to ${dated?.[2]} of ${full[2]}`);
        const parts = Object.entries(frames);
        for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
          const [a, boxA] = parts[i], [b, boxB] = parts[j];
          // Any two parts, in one row or across rows and sections: a section drawn too short shows here too.
          if (overlap(boxA, boxB) > 0.5) problems.push(`${at}: ${a} and ${b} overlap${group(a) === group(b) ? '' : ' (different rows)'}`);
        }
      }
    }
    assert.deepEqual(problems, []);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
