import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {cp, mkdir, utimes, writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {promisify} from 'node:util';
import {combine} from '../lib/combine.mjs';
import {agentStatus, classifyPace, effectiveHeadroom, jobCap, MAX_SLOTS, SPEND_MARGIN, windowPace} from '../lib/agent-status.mjs';
import {countCodexJobs, describe, isCodexJobCommand, main, STALE_MARKER_MS} from '../scripts/status.mjs';
import {ownSnapshot, withFolder} from './helpers.mjs';

const now = Date.parse('2026-10-21T17:00:00Z');
const iso = at => new Date(at).toISOString();
const hour = 3600000;

function source(bucket, rows, checkedAt = now, notReported) {
  const windows = rows.map(([window, durationMinutes, remainingPercent, resetIn]) =>
    ({bucket, window, durationMinutes, remainingPercent, resetsAt: iso(checkedAt + resetIn)}));
  const history = [30, 20, 10, 0].map(ago => ({checkedAt: iso(checkedAt - ago * 60000),
    windows: rows.map(([window, durationMinutes, remainingPercent, resetIn, burn = 0]) =>
      ({bucket, window, durationMinutes, remainingPercent: remainingPercent + burn * ago / 60, resetsAt: iso(checkedAt + resetIn)}))}));
  return {status: 'ok', checkedAt: iso(checkedAt), windows, history, ...(notReported ? {notReported} : {})};
}

// A plan with no 5-hour window says so: the reader lists it in notReported.
const weeklyOnly = rows => rows.some(([window]) => window === 'five_hour') ? undefined : ['five_hour'];

function fixture({claude, codex, checkedAt = now, codexNotReported, claudeNotReported = weeklyOnly(claude)}) {
  const limits = {claude: source('claude', claude, checkedAt, claudeNotReported), codex: source('codex', codex, checkedAt, codexNotReported)};
  // The same readings in the limit history, which the one forecast reads (lib/forecast.mjs).
  const points = Object.entries(limits).flatMap(([provider, value]) => value.history.flatMap(sample => sample.windows.map(row =>
    ({p: provider, w: row.window, o: 'Mac', t: sample.checkedAt, r: row.remainingPercent, x: row.resetsAt, d: row.durationMinutes}))));
  const snapshot = ownSnapshot('Mac', checkedAt, value => ({...value,
    claudeLimits: limits.claude, quota: limits.codex, limitHistory: [{host: 'Mac', status: 'ok', points}]}));
  return combine([{host: 'Mac', snapshot}], {now: checkedAt});
}

const today = fixture({
  claude: [['five_hour', 300, 91, 4 * hour, 10], ['seven_day', 10080, 70, 48 * hour, 1]],
  codex: [['primary', 300, 0, hour], ['secondary', 10080, 55, 100 * hour]],
});

test('Codex at 0% on its 5-hour window routes every task to Claude', () => {
  const status = agentStatus(today, now);
  assert.equal(status.current, true);
  assert.equal(status.engines.codex.status, 'out');
  assert.equal(status.engines.codex.headroom, 0);
  assert.equal(status.engines.codex.windows.five_hour.pace, 'out');
  assert.equal(status.engines.claude.headroom, 70);
  // The forecast's average pace since the window opened an hour ago: 9 points used.
  assert.equal(status.engines.claude.windows.five_hour.burnPerHour, 9);
  for (const task of ['code', 'review', 'research']) {
    assert.equal(status.route[task].engine, 'claude');
    assert.match(status.route[task].reason, /codex is out for 60 min/);
  }
});

test('the engine with more effective headroom wins, and an engine out of allowance is never picked', () => {
  const both = fixture({
    claude: [['five_hour', 300, 30, hour], ['seven_day', 10080, 90, 48 * hour]],
    codex: [['primary', 300, 80, hour], ['secondary', 10080, 70, 100 * hour]],
  });
  assert.equal(agentStatus(both, now).route.code.engine, 'codex');
  const none = fixture({
    claude: [['five_hour', 300, 0, hour], ['seven_day', 10080, 90, 48 * hour]],
    codex: [['primary', 300, 0, hour], ['secondary', 10080, 40, 100 * hour]],
  });
  assert.equal(agentStatus(none, now).route.code.engine, null);
});

test('stale data gives null, never 0, and no current reading', () => {
  const later = now + 11 * 60000;
  const status = agentStatus(today, later);
  assert.equal(status.current, false);
  for (const engine of ['claude', 'codex']) {
    assert.equal(status.engines[engine].headroom, null);
    assert.equal(status.engines[engine].status, 'unknown');
    for (const window of Object.values(status.engines[engine].windows)) {
      assert.equal(window.percentLeft, null);
      assert.equal(window.burnPerHour, null);
      assert.equal(window.pace, 'unknown');
    }
  }
  assert.equal(status.route.code.engine, null);
  assert.equal(agentStatus(null, now).current, false);
});

test('pace classification boundaries', () => {
  assert.equal(classifyPace(null, 5, 60), 'unknown');
  assert.equal(classifyPace(0, 5, 60), 'out');
  assert.equal(classifyPace(50, null, 60), 'unknown');
  assert.equal(classifyPace(50, 5, null), 'unknown');
  assert.equal(classifyPace(50, 25, 120), 'slow');
  assert.equal(classifyPace(50, 24.9, 120), 'hold');
  assert.equal(classifyPace(50, (50 - SPEND_MARGIN) / 2, 120), 'spend');
  assert.equal(classifyPace(50, (50 - SPEND_MARGIN) / 2 + 0.1, 120), 'hold');
  assert.equal(classifyPace(50, 0, 120), 'spend');
});

test('JSON shape is stable and carries no personal data', () => {
  const status = agentStatus(today, now);
  const window = ['percentLeft', 'lastReading', 'estimate', 'count', 'resetsAt', 'minutesToReset', 'burnPerHour', 'pace', 'forecast'];
  assert.deepEqual(Object.keys(status), ['schema', 'generatedAt', 'current', 'engines', 'nextReturn', 'route', 'cap', 'forecast', 'devices']);
  assert.deepEqual(Object.keys(status.forecast), ['asOf', 'timeZone', 'sentence', 'stale']);
  for (const device of status.devices) assert.deepEqual(Object.keys(device), ['host', 'state', 'stateLabel', 'collectedAt']);
  assert.deepEqual(Object.keys(status.cap), ['total', 'claude', 'codex', 'codexRunning', 'reason']);
  assert.deepEqual(Object.keys(status.nextReturn.codex), ['resetsAt', 'minutesToReset']);
  assert.equal(status.schema, 1);
  assert.equal(status.generatedAt, iso(now));
  assert.deepEqual(Object.keys(status.engines), ['claude', 'codex']);
  for (const engine of ['claude', 'codex']) {
    assert.deepEqual(Object.keys(status.engines[engine]), ['status', 'headroom', 'effectiveHeadroom', 'pace', 'windows', 'forecast', 'unread', 'next']);
    assert.deepEqual(Object.keys(status.engines[engine].forecast), ['status', 'phrase', 'sentence', 'runsOutAt', 'earliestAt', 'latestAt', 'leftAtReset', 'resetsLabel', 'stale', 'asOfLabel', 'headline', 'window']);
    assert.deepEqual(Object.keys(status.engines[engine].windows), ['five_hour', 'weekly']);
    for (const item of Object.values(status.engines[engine].windows)) {
      assert.deepEqual(Object.keys(item), window);
      assert.deepEqual(Object.keys(item.forecast), ['status', 'phrase', 'sentence', 'runsOutAt', 'earliestAt', 'latestAt', 'leftAtReset', 'resetsLabel', 'stale', 'asOfLabel', 'headline']);
    }
  }
  assert.deepEqual(Object.keys(status.route), ['code', 'review', 'research']);
  for (const hint of Object.values(status.route)) assert.deepEqual(Object.keys(hint), ['engine', 'reason']);
  // Computers are named by their host id only (Mac, Windows or Linux), never by the name the user gave them.
  assert.deepEqual(status.devices.map(device => device.host), ['Mac']);
  const text = JSON.stringify({...status, devices: []});
  for (const secret of ['Test Mac', 'Mac', 'Windows', '/', '\\']) assert.equal(text.includes(secret), false, secret);
  assert.equal(JSON.stringify(status.devices).includes('Test Mac'), false);
});

test('nextReturn gives the reset of the window at 0, the later one when both are at 0', () => {
  assert.deepEqual(agentStatus(today, now).nextReturn, {codex: {resetsAt: iso(now + hour), minutesToReset: 60}});
  const both = fixture({
    claude: [['five_hour', 300, 91, 4 * hour], ['seven_day', 10080, 70, 48 * hour]],
    codex: [['primary', 300, 0, hour], ['secondary', 10080, 0, 100 * hour]],
  });
  assert.deepEqual(agentStatus(both, now).nextReturn, {codex: {resetsAt: iso(now + 100 * hour), minutesToReset: 6000}});
  const fine = fixture({
    claude: [['five_hour', 300, 91, 4 * hour], ['seven_day', 10080, 70, 48 * hour]],
    codex: [['primary', 300, 40, hour], ['secondary', 10080, 55, 100 * hour]],
  });
  assert.deepEqual(agentStatus(fine, now).nextReturn, {});
});

// Claude Ultra: no 5-hour window, weekly 96% left 151 h before reset, a burst of 1.1%/h.
// Codex has spent 2 points of a 5-hour window 20 minutes in, and is under budget on its week.
const ultra = fixture({
  claude: [['seven_day', 10080, 96, 151 * hour, 1.1]],
  codex: [['primary', 300, 98, 280 * 60000], ['secondary', 10080, 74, 98 * hour, 3.2]],
});

test('with no 5-hour window, the weekly window decides and Claude is no longer unknown', () => {
  const status = agentStatus(ultra, now);
  const claude = status.engines.claude;
  assert.equal(claude.windows.five_hour.percentLeft, null);
  assert.equal(claude.status, 'ok');
  assert.equal(claude.headroom, 96);
  assert.equal(claude.effectiveHeadroom, 100);
  assert.equal(claude.pace, 'spend');
  assert.equal(status.engines.codex.status, 'ok');
  // A missing weekly reading still means unknown.
  const noWeekly = fixture({claude: [['five_hour', 300, 80, hour]], codex: [['primary', 300, 76, hour], ['secondary', 10080, 74, 98 * hour]]});
  assert.equal(agentStatus(noWeekly, now).engines.claude.status, 'unknown');
  // A 5-hour window that was reported but went stale is unknown, not absent.
  const staleShort = fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: [['primary', 300, 0, hour], ['secondary', 10080, 100, 98 * hour]]});
  const staleView = structuredClone(staleShort);
  for (const row of staleView.glance.limits) if (row.provider === 'codex' && row.window === '5-hour') row.checkedAt = iso(now - 11 * 60000);
  const staleStatus = agentStatus(staleView, now);
  assert.equal(staleStatus.engines.codex.windows.five_hour.percentLeft, null);
  assert.equal(staleStatus.engines.codex.status, 'unknown');
});

test('review and research prefer Claude when it has as much effective headroom; code stays on Codex', () => {
  const status = agentStatus(ultra, now);
  assert.equal(status.route.code.engine, 'codex');
  assert.equal(status.route.review.engine, 'claude');
  assert.equal(status.route.research.engine, 'claude');
  assert.match(status.route.review.reason, /claude has 100% effective headroom, codex has \d+%/);
  // Claude behind its budget loses review to a Codex with more room.
  const tight = fixture({
    claude: [['seven_day', 10080, 20, 151 * hour]],
    codex: [['primary', 300, 98, 280 * 60000], ['secondary', 10080, 74, 98 * hour]],
  });
  assert.equal(agentStatus(tight, now).route.review.engine, 'codex');
});

test('code moves to Claude when every Codex slot is busy or Codex is low', () => {
  const busy = agentStatus(ultra, now, {codexRunning: MAX_SLOTS.codex});
  assert.equal(busy.route.code.engine, 'claude');
  assert.match(busy.route.code.reason, /all \d+ Codex slots busy/);
  assert.equal(agentStatus(ultra, now, {codexRunning: 1}).route.code.engine, 'codex');
  const low = fixture({
    claude: [['seven_day', 10080, 96, 151 * hour]],
    codex: [['primary', 300, 5, 280 * 60000], ['secondary', 10080, 74, 98 * hour]],
  });
  const lowStatus = agentStatus(low, now);
  assert.equal(lowStatus.route.code.engine, 'claude');
  assert.match(lowStatus.route.code.reason, /codex is low/);
});

test('job cap follows pace: Claude spending gives more than the old fixed 6', () => {
  const cap = agentStatus(ultra, now, {codexRunning: 2}).cap;
  assert.equal(cap.claude, MAX_SLOTS.claude);
  assert.ok(cap.codex >= 1 && cap.codex <= MAX_SLOTS.codex);
  assert.equal(cap.total, cap.claude + cap.codex);
  assert.ok(cap.total > 6);
  assert.equal(cap.codexRunning, 2);
  // Out of allowance gives 0 slots; stale readings give 1 each.
  assert.equal(agentStatus(today, now).cap.codex, 0);
  assert.deepEqual([agentStatus(null, now).cap.claude, agentStatus(null, now).cap.codex], [1, 1]);
  // Behind budget and burning toward 0 gives one slot.
  const slow = fixture({claude: [['seven_day', 10080, 10, 151 * hour, 2]], codex: [['primary', 300, 0, hour], ['secondary', 10080, 50, 98 * hour]]});
  assert.equal(agentStatus(slow, now).cap.claude, 1);
});

test('straight-line pace and time-adjusted headroom', () => {
  assert.equal(windowPace(96, 1.1, 151 * 60, 10080), 'spend');
  assert.equal(windowPace(50, 25, 120, 300), 'slow');
  assert.equal(windowPace(30, 25, 120, 300), 'slow');
  assert.equal(windowPace(30, null, 280, 300), 'hold');
  assert.equal(windowPace(50, null, 150, 300), 'spend');
  assert.equal(windowPace(30, 5, 150, 300), 'hold');
  assert.equal(windowPace(30, 0, 150, 300), 'spend');
  assert.equal(windowPace(30, null, null, 300), 'unknown');
  assert.equal(windowPace(0, 0, 280, 300), 'out');
  assert.equal(windowPace(null, 1, 280, 300), 'unknown');
  assert.equal(effectiveHeadroom(96, 151 * 60, 10080), 100);
  assert.equal(effectiveHeadroom(40, 100 * 60, 10080), 67);
  assert.equal(effectiveHeadroom(0, 60, 300), 0);
  assert.equal(effectiveHeadroom(null, 60, 300), null);
  assert.equal(effectiveHeadroom(55, null, 300), 55);
  assert.equal(effectiveHeadroom(55, 0, 300), 55);
  assert.equal(effectiveHeadroom(10, 150, 300), 20);
  assert.equal(effectiveHeadroom(0.4, 300, 300), 1);
});

test('ties go to Claude for review and research; code needs a Codex that lasts', () => {
  const tie = fixture({claude: [['seven_day', 10080, 50, 84 * hour]], codex: [['primary', 300, 50, 150 * 60000], ['secondary', 10080, 90, 84 * hour]]});
  const status = agentStatus(tie, now);
  assert.equal(status.engines.claude.effectiveHeadroom, status.engines.codex.effectiveHeadroom);
  assert.equal(status.route.review.engine, 'claude');
  assert.equal(status.route.research.engine, 'claude');
  assert.equal(status.route.code.engine, 'codex');
  // Code needs a Codex that lasts. A 5-hour window at 10% with half of it to go is at the 20% effective margin,
  // and the stored forecast says it runs out before the reset, so Codex reads low and code goes to Claude.
  const edge = fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: [['primary', 300, 10, 150 * 60000], ['secondary', 10080, 90, 84 * hour]]});
  const low = agentStatus(edge, now);
  assert.equal(low.engines.codex.effectiveHeadroom, SPEND_MARGIN);
  assert.equal(low.engines.codex.pace, 'slow');
  assert.equal(low.route.code.engine, 'claude');
  assert.match(low.route.code.reason, /codex is low/);
  // With Claude out, a busy or low Codex still gets the work.
  const claudeOut = fixture({claude: [['seven_day', 10080, 0, 151 * hour]], codex: [['primary', 300, 5, 150 * 60000], ['secondary', 10080, 90, 84 * hour]]});
  const out = agentStatus(claudeOut, now, {codexRunning: 99});
  for (const task of ['code', 'review', 'research']) assert.equal(out.route[task].engine, 'codex');
});

test('a holding engine gets slots in proportion to its effective headroom, at least 1', () => {
  // Codex 5-hour 45% left with half the window to go, its burst cooling to 5%/h: the stored forecast says it lasts,
  // but with under 20 points left at the reset.
  const hold = fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: [['primary', 300, 45, 150 * 60000, 5], ['secondary', 10080, 90, 84 * hour]]});
  const status = agentStatus(hold, now);
  const codex = status.engines.codex;
  assert.equal(codex.pace, 'hold');
  assert.equal(codex.windows.five_hour.forecast.status, 'room');
  assert.ok(codex.windows.five_hour.forecast.leftAtReset < SPEND_MARGIN);
  assert.equal(codex.effectiveHeadroom, 90);
  assert.equal(status.cap.codex, Math.ceil(MAX_SLOTS.codex * 0.9));
  assert.match(status.cap.reason, new RegExp(`codex pace hold, 90% effective gives ${status.cap.codex}`));
  const busy = agentStatus(hold, now, {codexRunning: status.cap.codex});
  assert.equal(busy.route.code.engine, 'claude');
  assert.match(busy.route.code.reason, new RegExp(`all ${status.cap.codex} Codex slots busy`));
  assert.equal(status.cap.codexRunning, null);
  const thin = fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: [['primary', 300, 2, 150 * 60000, 0.1], ['secondary', 10080, 90, 84 * hour]]});
  assert.equal(agentStatus(thin, now).cap.codex, 1);
});

test('stale Codex job markers do not count as busy', async () => {
  await withFolder(async folder => {
    await writeFile(path.join(folder, 'a.running'), 'x');
    await writeFile(path.join(folder, 'b.running'), 'x');
    await writeFile(path.join(folder, 'c.md'), 'x');
    const old = (Date.now() - STALE_MARKER_MS - 60000) / 1000;
    await utimes(path.join(folder, 'b.running'), old, old);
    assert.deepEqual(await countCodexJobs(folder), {running: 1, byAge: 1});
    assert.equal(await countCodexJobs(path.join(folder, 'missing')), null);
  });
});

function fakeRun(args) {
  let at = now;
  const sleeps = [], output = [];
  const result = main(args, {read: async () => today, clock: () => at, running: async () => null,
    sleep: async ms => { sleeps.push(ms); at += ms; }, write: text => output.push(text), fail: text => output.push(text)});
  return result.then(code => ({code, at, sleeps, output: output.join('')}));
}

test('--wait sleeps until the reset, even after the 0% reading goes stale, then exits 0', async () => {
  const result = await fakeRun(['--wait', 'codex']);
  assert.equal(result.code, 0);
  assert.equal(result.at, now + hour);
  assert.deepEqual(result.sleeps, [hour]);
  assert.notEqual(JSON.parse(result.output).engines.codex.status, 'out');
});

test('--wait returns at once when the engine is not out, and exits 4 on timeout', async () => {
  const ready = await fakeRun(['--wait', 'claude']);
  assert.deepEqual([ready.code, ready.sleeps], [0, []]);
  const late = await fakeRun(['--wait', 'codex', '--timeout', '5']);
  assert.equal(late.code, 4);
  assert.equal(late.at, now + 5 * 60000);
  assert.equal(JSON.parse(late.output).engines.codex.status, 'out');
});

test('--wait exits 2 on a bad engine or timeout', async () => {
  for (const args of [['--wait', 'gemini'], ['--wait'], ['--wait', 'codex', '--timeout', '0'], ['--wait', 'codex', '--timeout', 'soon']]) {
    const result = await fakeRun(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.deepEqual(result.sleeps, []);
  }
});

test('status runs with plain node and no node_modules, exits 0 with a current reading and 3 without one', {skip: !['darwin', 'win32'].includes(process.platform) && 'settings load on macOS and Windows only'}, async () => {
  await withFolder(async folder => {
    const local = path.join(folder, 'public', 'local');
    await mkdir(local, {recursive: true});
    const config = path.join(folder, 'observatory.config.json');
    await writeFile(config, JSON.stringify({dataFolder: folder}));
    const repo = fileURLToPath(new URL('..', import.meta.url));
    const bare = path.join(folder, 'bare');
    for (const entry of ['lib', 'scripts', 'package.json']) await cp(path.join(repo, entry), path.join(bare, entry), {recursive: true});
    const run = args => promisify(execFile)(process.execPath, ['scripts/status.mjs', ...args],
      {cwd: bare, env: {...process.env, OBSERVATORY_CONFIG: config, NODE_PATH: ''}}).then(result => ({code: 0, ...result}), error => error);
    const missing = await run(['--json']);
    assert.equal(missing.code, 3);
    assert.equal(JSON.parse(missing.stdout).engines.claude.headroom, null);
    const fresh = fixture({
      claude: [['five_hour', 300, 91, 4 * hour, 10], ['seven_day', 10080, 70, 48 * hour, 1]],
      codex: [['primary', 300, 0, hour], ['secondary', 10080, 55, 100 * hour]], checkedAt: Date.now()});
    await writeFile(path.join(local, 'combined.json'), JSON.stringify(fresh));
    const ok = await run(['--json']);
    assert.equal(ok.code, 0);
    assert.equal(JSON.parse(ok.stdout).route.code.engine, 'claude');
    const human = await run([]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, /Route code: Claude/);
    assert.match(human.stdout, /Route review, research: Claude/);
    assert.match(human.stdout, /Job cap: \d+ \(Claude \d+, Codex 0/);
    assert.match(human.stdout, /Codex back at \d\d:\d\d/);
    const waited = await run(['--wait', 'claude', '--timeout', '1']);
    assert.equal(waited.code, 0);
    assert.equal(JSON.parse(waited.stdout).engines.claude.status, 'ok');
  });
});

test('a window with no number is unknown unless the reading marks it absent', () => {
  const claude = [['seven_day', 10080, 96, 151 * hour]];
  // Codex left out its 5-hour window without saying it has none: a gap row, not an absent window.
  const gap = agentStatus(fixture({claude, codex: [['secondary', 10080, 90, 84 * hour]]}), now);
  assert.equal(gap.engines.codex.status, 'unknown');
  assert.equal(gap.cap.codex, 1);
  // A 5-hour window whose reset has passed has no number until the next reading.
  const pending = agentStatus(fixture({claude, codex: [['primary', 300, 40, -60000], ['secondary', 10080, 90, 84 * hour]]}), now);
  assert.equal(pending.engines.codex.status, 'unknown');
  assert.equal(pending.cap.codex, 1);
  // Only the explicit marker makes the weekly window decide alone.
  const absent = agentStatus(fixture({claude, codex: [['secondary', 10080, 90, 84 * hour]], codexNotReported: ['five_hour']}), now);
  assert.equal(absent.engines.codex.status, 'ok');
  assert.equal(absent.engines.claude.status, 'ok');
  // The plain report says an absent window is none, and keeps Unknown for a gap.
  assert.match(describe(absent), /^Codex: 5-hour none \| weekly 10% used/m);
  assert.match(describe(gap), /^Codex: 5-hour Unknown \| weekly/m);
});

test('only a codex-job wrapper process counts as a live job', () => {
  for (const line of [
    '/bin/bash -p /Users/x/.local/bin/codex-job beeline --task /tmp/t.md',
    '/bin/bash -p /Users/x/.local/bin/codex-job-on ubuntu observatory --task t.md',
    '/Users/x/.local/bin/codex-job beeline --task t.md',
    'codex-job-on ubuntu observatory',
    'bash /home/x/.local/bin/codex-job observatory --read',
  ]) assert.equal(isCodexJobCommand(line), true, line);
  for (const line of [
    'tail -f /Users/x/.local/state/codex-jobs/20261107-101010-beeline-123.md',
    '-zsh',
    '/bin/zsh -c cat /Users/x/.local/bin/codex-job',
    'vim /Users/x/.local/bin/codex-job',
    'grep codex-job notes.md',
    '/bin/bash -p /Users/x/.local/bin/codex-jobs-cleanup',
    '',
  ]) assert.equal(isCodexJobCommand(line), false, line);
});

test('a slow 5-hour window is never promoted to spend, and spend needs at least the margin left', () => {
  // 60% left, 150 min to reset, burning 40%/h: under the straight line but empty in 90 min.
  assert.equal(windowPace(60, 40, 150, 300), 'slow');
  // A weekly window under its straight line spends through a one-hour burst.
  assert.equal(windowPace(90, 4, 149 * 60, 10080), 'spend');
  assert.equal(windowPace(10, 4, 10, 10080), 'hold');
  assert.equal(windowPace(2, null, 100, 10080), 'hold');
  assert.equal(windowPace(2, 0, 100, 10080), 'hold');
  assert.equal(windowPace(SPEND_MARGIN, null, 100, 10080), 'spend');
  const burning = fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: [['primary', 300, 60, 150 * 60000, 40], ['secondary', 10080, 90, 84 * hour]]});
  const status = agentStatus(burning, now);
  assert.equal(status.engines.codex.pace, 'slow');
  assert.equal(status.cap.codex, 1);
});

test('code leaves a slow Codex even with effective headroom to spare', () => {
  const burning = fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: [['primary', 300, 60, 150 * 60000, 40], ['secondary', 10080, 90, 84 * hour]]});
  const status = agentStatus(burning, now);
  assert.ok(status.engines.codex.effectiveHeadroom >= SPEND_MARGIN);
  assert.equal(status.route.code.engine, 'claude');
  assert.match(status.route.code.reason, /codex is low/);
});

test('a Codex job marker with a live PID counts however old it is; a dead PID never counts', async () => {
  await withFolder(async folder => {
    const old = (Date.now() - STALE_MARKER_MS - 60000) / 1000;
    const marker = async (name, aged) => {
      await writeFile(path.join(folder, name), 'repo\tdarwin\t1\n');
      if (aged) await utimes(path.join(folder, name), old, old);
    };
    await marker('20261107-111654-beeline-111.running', true);
    await marker('20261107-111655-observatory-on-ubuntu-222.running', false);
    await marker('20261107-111656-beeline-333.running', false);
    const alive = async pid => pid === 111 ? true : pid === 222 ? false : null;
    assert.deepEqual(await countCodexJobs(folder, Date.now(), {alive}), {running: 2, byAge: 1});
  });
});

test('the report says when Codex jobs were counted by marker age alone', async () => {
  const output = [];
  await main([], {read: async () => ultra, clock: () => now, running: async () => ({running: 2, byAge: 1}),
    write: text => output.push(text), fail: () => {}});
  assert.match(output.join(''), /2 Codex running, 1 by marker age only/);
  const json = [];
  await main(['--json'], {read: async () => ultra, clock: () => now, running: async () => ({running: 2, byAge: 1}),
    write: text => json.push(text), fail: () => {}});
  const status = JSON.parse(json.join(''));
  assert.equal(status.cap.codexRunning, 2);
  assert.match(status.cap.reason, /1 Codex job counted by marker age only/);
});

// Pro plan (from 2026-11-15): the 5-hour window is back and is usually the one that binds.
const proCodex = [['primary', 300, 80, hour], ['secondary', 10080, 60, 100 * hour]];
const numbersOnly = value => JSON.stringify(value, (key, item) => {
  if (typeof item === 'number' && !Number.isFinite(item)) throw Error(`${key} is ${item}`);
  return item;
});

test('Pro: a 5-hour window near its limit sets Claude pace, headroom and cap', () => {
  // 12% left with 2 h to go, 88 points spent in 3 h: runs out first. The weekly window has plenty.
  const status = agentStatus(fixture({claude: [['five_hour', 300, 12, 2 * hour, 20], ['seven_day', 10080, 80, 96 * hour, 1]], codex: proCodex}), now, {codexRunning: 0});
  const claude = status.engines.claude;
  assert.deepEqual([claude.status, claude.headroom, claude.effectiveHeadroom, claude.pace], ['ok', 12, 30, 'slow']);
  assert.deepEqual([claude.windows.five_hour.percentLeft, claude.windows.five_hour.minutesToReset, claude.windows.five_hour.burnPerHour], [12, 120, 29.3]);
  assert.equal(claude.windows.weekly.pace, 'spend');
  assert.equal(status.cap.claude, 1);
  assert.match(describe(status), /^Claude: 5-hour 88% used, Resets (Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{1,2}(:\d\d)? (AM|PM), 29.3%\/h, slow \| weekly 20% used/m);
  // 45% left with half the window to go, cooling to 5%/h: lasts with under 20 left, so hold, with slots from the 5-hour headroom.
  const holding = agentStatus(fixture({claude: [['five_hour', 300, 45, 150 * 60000, 5], ['seven_day', 10080, 80, 96 * hour, 1]], codex: proCodex}), now);
  assert.deepEqual([holding.engines.claude.pace, holding.engines.claude.effectiveHeadroom], ['hold', 90]);
  assert.equal(holding.cap.claude, Math.ceil(MAX_SLOTS.claude * 90 / 100));
});

test('Pro: a spent 5-hour window puts Claude out until that window resets', () => {
  const status = agentStatus(fixture({claude: [['five_hour', 300, 0, 2 * hour], ['seven_day', 10080, 80, 96 * hour]], codex: proCodex}), now);
  assert.deepEqual([status.engines.claude.status, status.engines.claude.headroom, status.cap.claude], ['out', 0, 0]);
  assert.deepEqual(status.nextReturn.claude, {resetsAt: iso(now + 2 * hour), minutesToReset: 120});
  assert.equal(status.route.review.engine, 'codex');
  assert.match(status.route.review.reason, /claude is out for 120 min/);
});

test('Pro: a reading with only a 5-hour window, weekly marked not reported, is judged on the 5-hour window', () => {
  const status = agentStatus(fixture({claude: [['five_hour', 300, 50, 2 * hour, 5]], claudeNotReported: ['seven_day'], codex: proCodex}), now);
  const claude = status.engines.claude;
  assert.equal(claude.status, 'ok');
  assert.equal(claude.headroom, 50);
  assert.equal(claude.effectiveHeadroom, 100);
  assert.equal(claude.windows.weekly.percentLeft, null);
  assert.ok(status.cap.claude > 1);
  assert.match(describe(status), /^Claude: 5-hour 50% used.* \| weekly none$/m);
  // Both windows marked not reported leaves nothing to judge on.
  const none = fixture({claude: [['five_hour', 300, 50, 2 * hour]], claudeNotReported: ['seven_day'], codex: proCodex});
  for (const row of none.glance.limits) if (row.provider === 'claude' && row.window === '5-hour') { delete row.remaining; row.absent = 'Not reported'; }
  assert.equal(agentStatus(none, now).engines.claude.status, 'unknown');
});

test('Pro: missing fields on the 5-hour window never give NaN or drop the window', () => {
  const claude = [['five_hour', 300, 50, 2 * hour, 5], ['seven_day', 10080, 80, 96 * hour]];
  // Fields go missing in the reading itself, before combine builds the dashboard rows.
  const strip = field => {
    const snapshot = ownSnapshot('Mac', now, value => {
      const limits = source('claude', claude, now);
      for (const rows of [limits.windows, ...limits.history.map(sample => sample.windows)])
        for (const row of rows) if (row.window === 'five_hour') delete row[field];
      return {...value, claudeLimits: limits, quota: source('codex', proCodex, now)};
    });
    return combine([{host: 'Mac', snapshot}], {now});
  };
  // No window length: the window id still says which window it is.
  const noLength = agentStatus(strip('durationMinutes'), now);
  assert.equal(noLength.engines.claude.status, 'ok');
  assert.equal(noLength.engines.claude.windows.five_hour.percentLeft, 50);
  assert.equal(noLength.engines.claude.windows.five_hour.minutesToReset, 120);
  // No reset time: the number stays, pace and reset are unknown, nothing is NaN.
  const noReset = agentStatus(strip('resetsAt'), now);
  assert.equal(noReset.engines.claude.windows.five_hour.percentLeft, 50);
  assert.equal(noReset.engines.claude.windows.five_hour.minutesToReset, null);
  assert.equal(noReset.engines.claude.windows.five_hour.pace, 'unknown');
  // No percentage: Unknown, never 0.
  const noNumber = agentStatus(strip('remainingPercent'), now);
  assert.equal(noNumber.engines.claude.windows.five_hour.percentLeft, null);
  assert.equal(noNumber.engines.claude.status, 'unknown');
  for (const status of [noLength, noReset, noNumber]) {
    numbersOnly(status);
    assert.doesNotMatch(describe(status), /NaN|undefined|Infinity/);
  }
});

test('Ultra to Pro: once the 5-hour window is reported again it counts', () => {
  const ultraDay = agentStatus(fixture({claude: [['seven_day', 10080, 96, 151 * hour]], codex: proCodex}), now);
  assert.equal(ultraDay.engines.claude.windows.five_hour.percentLeft, null);
  const proDay = agentStatus(fixture({claude: [['five_hour', 300, 10, 3 * hour, 30], ['seven_day', 10080, 96, 151 * hour]], codex: proCodex}), now);
  assert.equal(proDay.engines.claude.windows.five_hour.percentLeft, 10);
  assert.equal(proDay.engines.claude.headroom, 10);
  assert.equal(proDay.engines.claude.pace, 'slow');
});

// The evidence: 97% left under an hour after the weekly reset gave cap.claude 1 and "may run out Sat 11 PM to Sun 2 PM".
test('regression: a weekly window under an hour old, 97% left, is pace early with the default cap', () => {
  const minutes = 10080, resetIn = minutes * 60000 - 48 * 60000;
  const status = agentStatus(fixture({claude: [['seven_day', minutes, 97, resetIn, 4]], codex: [['primary', 300, 80, 3 * hour], ['secondary', 10080, 60, 100 * hour]]}), now);
  const claude = status.engines.claude;
  assert.equal(claude.windows.weekly.forecast.status, 'early');
  assert.equal(claude.windows.weekly.forecast.phrase, 'Too early to forecast');
  assert.equal(claude.windows.weekly.forecast.runsOutAt, null);
  assert.equal(claude.windows.weekly.burnPerHour, null);
  assert.equal(claude.windows.weekly.pace, 'early');
  assert.equal(claude.pace, 'early');
  assert.equal(status.cap.claude, MAX_SLOTS.claude);
  assert.match(status.cap.reason, /claude pace early/);
  assert.match(describe(status), /weekly 3% used, .*, early/);
});

test('an early window never hides a real limit on the other window', () => {
  const week = 10080 * 60000;
  // The 5-hour window has been running hot for four hours: its own forecast decides the cap.
  const status = agentStatus(fixture({claude: [['five_hour', 300, 15, hour, 20], ['seven_day', 10080, 92, week - 2 * hour]], codex: [['primary', 300, 80, 3 * hour], ['secondary', 10080, 60, 100 * hour]]}), now);
  assert.equal(status.engines.claude.windows.weekly.pace, 'early');
  assert.notEqual(status.engines.claude.windows.five_hour.pace, 'spend');
  assert.notEqual(status.engines.claude.pace, 'early');
  assert.ok(status.cap.claude < MAX_SLOTS.claude);
  // windowPace: early is early only with a current reading and a reset time.
  assert.equal(windowPace(97, null, 10000, 10080, {status: 'early'}), 'early');
  assert.equal(windowPace(97, null, null, 10080, {status: 'early'}), 'unknown');
});

// The recorded case the reviews found: 94% used 3.2% into a Codex week read "Too early to forecast" with the full cap.
test('a runaway burn early in the week is slow, with a cut cap, not early', () => {
  const minutes = 10080, resetIn = minutes * 60000 * (1 - 0.032);
  const status = agentStatus(fixture({claude: [['seven_day', minutes, 80, 100 * hour]], codex: [['primary', 300, 80, 3 * hour], ['secondary', minutes, 6, resetIn, 20]]}), now);
  const codex = status.engines.codex;
  assert.equal(codex.windows.weekly.forecast.status, 'runs-out');
  assert.equal(codex.windows.weekly.pace, 'slow');
  assert.equal(status.cap.codex, 1);
});

test('an early engine below the spend margin or a quarter left is never given the full cap', () => {
  const engine = (headroom, effectiveHeadroom) => ({status: 'ok', pace: 'early', headroom, effectiveHeadroom});
  const codex = {status: 'ok', pace: 'spend', headroom: 80, effectiveHeadroom: 100};
  assert.equal(jobCap({claude: engine(97, 100), codex}).claude, MAX_SLOTS.claude);
  // 25% left: treated as hold, the most times effectiveHeadroom / 100.
  assert.equal(jobCap({claude: engine(25, 26), codex}).claude, Math.ceil(MAX_SLOTS.claude * 0.26));
  assert.equal(jobCap({claude: engine(6, 6), codex}).claude, 1);
});
