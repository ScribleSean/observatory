// The ledger joined across computers, with each limit window's percent used. Shared by the Week page
// (lib/view-week.mjs) and the flags (lib/ledger-flags.mjs), so neither imports the other.
import { limitShare } from './ledger-shape.mjs';
import { SAME_RESET_MS } from './forecast.mjs';
import strings from './strings.json' with { type: 'json' };

const WEEK_MINUTES = 10080;
export const SERIES = 7;

const UNKNOWN = strings.status.unknown;
const rows = value => Array.isArray(value) ? value.filter(row => row && typeof row === 'object' && !Array.isArray(row)) : [];
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const descending = (a, b) => a === b ? 0 : a === null ? 1 : b === null ? -1 : b - a;
// Null when there is nothing to add or any part is Unknown.
const total = values => values.length === 0 || values.some(value => value === null) ? null : values.reduce((sum, value) => sum + value, 0);

/** "Opus" for a Claude model family, otherwise the id without its date stamp. */
export function modelLabel(id) {
  if (typeof id !== 'string' || !id) return UNKNOWN;
  const family = id.match(/\b(opus|sonnet|haiku|fable)\b/i)?.[1];
  if (family) return family.charAt(0).toUpperCase() + family.slice(1).toLowerCase();
  return id.replace(/-\d{8}$/, '');
}

/**
 * Every limit window with its stored forecast. The hub forecasts each window once per reading (lib/forecast.mjs,
 * called from lib/combine.mjs) and stores it as glance.forecast.windows. A snapshot from before that has no stored
 * forecast: its windows keep their reading and read as Unknown, never forecast here.
 */
export function storedWindows(combined) {
  const stored = combined?.glance?.forecast?.windows;
  if (Array.isArray(stored)) return rows(stored);
  return rows(combined?.glance?.limits).filter(row => row.windowId && !row.absent && !row.gap && !row.off).map(row => ({
    engine: row.provider, name: row.name, window: row.window, windowId: row.windowId, durationMinutes: null,
    remaining: row.remaining !== null && !row.stale ? row.remaining : null, resetsAt: row.resetsAt ?? null, status: 'unknown',
    runoutAt: null, earliestAt: null, latestAt: null, previousUsed: null, claim: null, phrase: null, resets: null, beforeReset: null }));
}

/** What the Week page needs beyond the glance: each limit window's stored forecast and every computer's ledger. */
export function weekFeed(combined) {
  return { windows: storedWindows(combined), ledger: rows(combined?.view?.ledger), off: hostsOff(combined) };
}

/** The computers the settings turn off. They use nothing now. One that is only out of reach may still be in use. */
export const hostsOff = combined => rows(combined?.devices).filter(device => device.state === 'off').map(device => device.host);

export const used = (window, period) => !window ? null : period === 'previous' ? number(window.previousUsed) : window.remaining === null ? null : 100 - window.remaining;
// The window a tool's week is measured against: the weekly one, or else the longest the engine reports.
export function weekWindow(windows, engine) {
  const own = windows.filter(window => window.engine === engine);
  return own.find(window => window.durationMinutes === WEEK_MINUTES) ?? [...own].sort((a, b) => descending(a.durationMinutes, b.durationMinutes))[0] ?? null;
}

const TASK_WORDS = { search: 'taskSearch', research: 'taskResearch', review: 'taskReview', design: 'taskDesign', build: 'taskBuild', test: 'taskTest', write: 'taskWrite' };
const fill = (text, values) => Object.entries(values).reduce((out, [key, value]) => out.replace(`{${key}}`, value), text);

/**
 * What a session is called: its title, else a short label from its title hash ("Session 3f2a") when
 * titles are off, else a label from how it ran, what it was asked and where ("Review run in cube-type"),
 * else `fallback`. Labels stay the same from one collection to the next.
 */
export function sessionLabel(session, fallback = strings.week.untitled) {
  const W = strings.week;
  if (typeof session?.title === 'string' && session.title.trim()) return session.title;
  if (typeof session?.titleHash === 'string' && /^[0-9a-f]{4,}$/.test(session.titleHash))
    return W.hashedTitle.replace('{hash}', session.titleHash.slice(0, 4));
  const headless = session?.origin === 'headless';
  const word = Object.hasOwn(TASK_WORDS, session?.task) ? W[TASK_WORDS[session.task]] : null;
  const repo = [...(Array.isArray(session?.shipped?.repos) ? session.shipped.repos : []), session?.repo].find(name => typeof name === 'string' && name.trim());
  if (word) return fill(W[`${headless ? 'taskRun' : 'taskSession'}${repo ? 'In' : ''}`], { task: word, repo });
  if (headless) return repo ? fill(W.headlessRunIn, { repo }) : W.headlessRun;
  if (repo) return fill(W.sessionIn, { repo });
  return fallback;
}

// When the engine's current week began, from its weekly window's reset, or null.
function weekStart(windows, engine) {
  const window = engine === null ? null : weekWindow(windows, engine);
  const reset = typeof window?.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN;
  return window?.durationMinutes === WEEK_MINUTES && Number.isFinite(reset) ? reset - WEEK_MINUTES * 60000 : null;
}
// A computer last heard from before this week began wrote its "current" period about an earlier week. That period
// says nothing about this one, so it is left out rather than added to it.
// A known week ends at the limit's reset, which can differ by a few minutes between readings. A guessed one ends when it was collected.
const endedBy = (part, at) => typeof part?.end === 'string' && Date.parse(part.end) <= at + (part.windowKnown === true ? SAME_RESET_MS : 0);
const endedBefore = (part, start) => start !== null && endedBy(part, start);
const keyed = (tool, key) => rows(tool.periods).find(part => part.key === key);
// The part of a tool's ledger that covers the engine's current week, or the week before it. On a computer last heard
// from last week, that is the period it called current. Null when the ledger covers no part of that week, undefined
// when it should and does not.
function partOf(tool, period, start) {
  if (tool.status === 'unavailable') return undefined;
  const newest = keyed(tool, 'current');
  if (!endedBefore(newest, start)) return keyed(tool, period);
  return period === 'previous' && !endedBy(newest, start - WEEK_MINUTES * 60000) ? newest : null;
}

const sessionKey = (host, tool, id) => `${host}.${tool}.${id}`;

/**
 * The ledger joined across computers for one period. Tools that spend the same engine share its limit,
 * so a session's share is measured against everything spent on that engine.
 *
 * Unknown stays Unknown. One rule for totals, shares and paces:
 * - A tool's period total is known only when every computer could be read. A computer whose ledger is
 *   unavailable could have spent on any tool, so it makes every total Unknown. A readable computer whose tool is unavailable, or lacks the period, makes that
 *   tool's total Unknown. A computer that is not connected adds nothing. Shares and paces divide by
 *   these totals, so they are Unknown too, never computed from what is left.
 * - A computer whose newest ledger ended before this week began adds nothing to this week. When the settings turn it
 *   off (feed.off), the rest is the whole. When it is only out of reach it may have spent since, so shares on its engines are of the spend that was counted, never of the week. `without` names it when the period leaves out something
 *   it ran, and `withoutOn` does so for one engine.
 * - A share is "of the week" (a part of the weekly limit's percent used) only when the engine's window
 *   is the weekly one and every period on that engine came from a real limit reading (windowKnown).
 *   Otherwise a session's share is its part of what the engine spent in the period, shareKind 'spend',
 *   and anything priced against the limit (shareOf, the per-hour pace) is Unknown.
 */
export function joined(summary, period = 'current') {
  const feed = summary?.week ?? {};
  const windows = rows(feed.windows);
  const tools = new Map(), sessions = [], others = [], days = new Map();
  const off = new Set(Array.isArray(feed.off) ? feed.off : []), without = new Map(), behind = new Set();
  let hasPrevious = false;
  const ledger = rows(feed.ledger);
  const missing = ledger.some(row => row.status !== 'ok' && row.status !== 'not-connected');
  for (const row of ledger.filter(row => row.status === 'ok')) for (const tool of rows(row.tools)) {
    const id = String(tool.tool);
    const engineId = tool.limitEngine ?? null, start = weekStart(windows, engineId);
    if (partOf(tool, 'previous', start)) hasPrevious = true;
    if (tool.status !== 'unavailable' && endedBefore(keyed(tool, 'current'), start) && !off.has(row.host)) behind.add(engineId);
    const part = partOf(tool, period, start);
    if (part === null) {
      if (!off.has(row.host)) without.set(engineId, (without.get(engineId) ?? new Set()).add(row.host));
      continue;
    }
    const entry = tools.get(id) ?? { id, name: typeof tool.name === 'string' && tool.name ? tool.name : id, engine: engineId, usd: [], count: [], start: null, end: null, windowKnown: true };
    tools.set(id, entry);
    if (!part) { entry.usd.push(null); entry.count.push(null); continue; }
    entry.usd.push(number(part.apiUsd));
    entry.count.push(number(part.sessionCount));
    if (part.windowKnown !== true) entry.windowKnown = false;
    entry.start ??= part.start ?? null;
    if (typeof part.end === 'string' && (entry.end === null || Date.parse(part.end) > Date.parse(entry.end))) entry.end = part.end;
    for (const session of rows(part.sessions)) sessions.push({ ...session, host: row.host, tool: id, key: sessionKey(row.host, id, session.id) });
    if (part.other && typeof part.other === 'object') others.push({ ...part.other, tool: id });
    for (const day of rows(part.days)) {
      if (typeof day.date !== 'string') continue;
      const sum = days.get(day.date) ?? { date: day.date, usd: [], onMain: [] };
      sum.usd.push(number(day.apiUsd));
      sum.onMain.push(number(day.onMain));
      days.set(day.date, sum);
    }
  }
  const engines = new Map();
  for (const tool of tools.values()) {
    tool.usd = missing ? null : total(tool.usd);
    tool.count = missing ? null : total(tool.count);
    if (tool.engine === null) continue;
    const engine = engines.get(tool.engine) ?? { usd: [], window: weekWindow(windows, tool.engine), windowKnown: true };
    engine.usd.push(tool.usd);
    if (!tool.windowKnown || behind.has(tool.engine)) engine.windowKnown = false;
    engines.set(tool.engine, engine);
  }
  for (const engine of engines.values()) {
    engine.usd = total(engine.usd);
    engine.used = used(engine.window, period);
    engine.shareKind = engine.windowKnown && engine.window?.durationMinutes === WEEK_MINUTES ? 'week' : 'spend';
  }
  const engineOf = tool => engines.get(tools.get(tool)?.engine) ?? null;
  // A part of the weekly limit, or Unknown when the window is not a real weekly one.
  const shareOf = (tool, amount) => { const engine = engineOf(tool); return engine?.shareKind === 'week' ? limitShare(amount, engine.usd, engine.used) : null; };
  // A part of what the tool spent in the period.
  const spendShare = (tool, amount) => { const total = tools.get(tool)?.usd; return number(amount) !== null && number(total) ? 100 * amount / total : null; };
  // What a session's share is of: 'week' or 'spend'. A tool with no limit engine has no share to show.
  const shareKindOf = tool => engineOf(tool)?.shareKind ?? 'spend';
  const sessionShare = (tool, amount) => {
    const engine = engineOf(tool);
    if (!engine) return null;
    if (engine.shareKind === 'week') return shareOf(tool, amount);
    return number(amount) !== null && number(engine.usd) ? 100 * amount / engine.usd : null;
  };
  for (const session of sessions) { session.share = sessionShare(session.tool, number(session.apiUsd)); session.shareKind = shareKindOf(session.tool); }
  for (const other of others) { other.share = sessionShare(other.tool, number(other.apiUsd)); other.shareKind = shareKindOf(other.tool); }
  sessions.sort((a, b) => descending(a.share, b.share) || descending(number(a.apiUsd), number(b.apiUsd)) || (a.key < b.key ? -1 : 1));
  // One colour per model, the same everywhere on the page: the model that cost most first.
  const spend = new Map();
  for (const session of sessions) for (const model of rows(session.models)) {
    const label = modelLabel(model.model);
    spend.set(label, (spend.get(label) ?? 0) + (number(model.apiUsd) ?? 0)); // zero-ok: ranks colours, never shown
  }
  const order = [...spend].sort((a, b) => b[1] - a[1]).map(([label]) => label);
  const series = label => { const index = order.indexOf(label); return (index < 0 ? order.length : index) % SERIES; };
  return { windows, hasPrevious, without: [...new Set([...without.values()].flatMap(hosts => [...hosts]))], withoutOn: engine => [...without.get(engine) ?? []], tools: [...tools.values()], engines, sessions, others, shareOf, spendShare, shareKindOf, series,
    days: [...days.values()].sort((a, b) => a.date < b.date ? -1 : 1).map(day => ({ date: day.date, usd: total(day.usd), onMain: total(day.onMain) })) };
}

const HOUR_MS = 3600000;

/**
 * How fast a running session uses its limit. Every running session gets a rate, by the first of these that works:
 * 1. Its spend per hour as a share of the week, from the same join the Week page draws.
 * 2. The same, estimated: from the computers that could be read, when one could not or is out of reach since last week, or when the
 *    week's dates are a guess.
 * 3. Its spend per hour in dollars at API prices, when no limit reading says what a dollar is worth.
 * 4. An even part of the limit's own measured pace, estimated, when its models have no price.
 * A session with no recent spend yet uses its average since it began, which is an estimate too.
 * @param {{windows:any[], ledger:any[], off?:string[]}} feed
 * @returns {(session: any, tool: string) => {percent: number | null, usd: number | null, estimated: boolean}}
 */
export function sessionRates(feed) {
  const strict = joined({ week: feed });
  const readable = joined({ week: { windows: feed.windows, ledger: rows(feed.ledger).filter(row => row.status === 'ok') } });
  const spent = new Map(), running = new Map();
  for (const row of rows(feed.ledger).filter(row => row.status === 'ok')) for (const tool of rows(row.tools)) {
    const part = rows(tool.periods).find(entry => entry.key === 'current'), engine = tool.limitEngine ?? null;
    if (!part || engine === null || endedBefore(part, weekStart(readable.windows, engine))) continue;
    const usd = number(part.apiUsd) ?? total(rows(part.sessions).map(session => number(session.apiUsd)).filter(value => value !== null));
    if (usd !== null) spent.set(engine, (spent.get(engine) ?? 0) + usd); // zero-ok: starts a running sum
    running.set(engine, (running.get(engine) ?? 0) + rows(part.sessions).filter(session => session.running === true).length); // zero-ok: starts a count
  }
  return (session, tool) => {
    const recent = number(session.ratePerHour);
    const began = Date.parse(session.startedAt), last = Date.parse(session.lastActiveAt);
    const average = number(session.apiUsd) === null || !(last >= began) ? null : session.apiUsd / Math.max((last - began) / HOUR_MS, 0.5);
    const usd = recent ?? average;
    const exact = strict.shareOf(tool, recent);
    if (exact !== null) return { percent: exact, usd, estimated: false };
    const engine = readable.tools.find(entry => entry.id === tool)?.engine ?? null;
    const window = engine === null ? null : weekWindow(readable.windows, engine);
    const share = window?.durationMinutes === WEEK_MINUTES ? limitShare(usd, spent.get(engine), used(window, 'current')) : null;
    if (share !== null) return { percent: share, usd, estimated: true };
    if (usd !== null) return { percent: null, usd, estimated: recent === null };
    const pace = number(window?.ratePerHour), count = running.get(engine);
    return { percent: pace !== null && count > 0 ? pace / count : null, usd: null, estimated: true };
  };
}

/** A session's rate as text: "0.4%/h", "0.4%/h est.", "$3.20/h", or that nothing has been counted yet. */
export function rateText({ percent, usd, estimated }) {
  const R = strings.rates;
  const text = percent !== null ? fill(R.percent, { value: percent > 0 && percent < 0.1 ? '<0.1' : percent.toFixed(1) })
    : usd !== null ? fill(R.usd, { value: usd.toFixed(2) }) : null;
  return text === null ? R.none : estimated ? fill(R.estimated, { rate: text }) : text;
}
