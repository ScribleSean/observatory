// What the menu bar and tray apps show, worked out once per tick from the combined snapshot.
// scripts/tick.mjs writes it to public/local/glance.json. Both native apps only draw it, so the
// wording, rounding and forecast match the dashboard without a second copy in Swift and C#. The forecast and its
// words are the ones the hub stored in combined.json (glance.forecast): this file shows them and words nothing itself.
// Pure: the same snapshot, time and inputs always give the same model.
import strings from './strings.json' with { type: 'json' };
import { format } from './format.mjs';
import { percent, tenths } from './panel-data.mjs';
import { readingFresh, snapshotFresh } from './freshness.mjs';
import { LIMIT_LOW_PERCENT, LIMIT_SPENT_PERCENT, MODEL_NAME } from './glance-limits.mjs';
import { storedWindows, hostsOff, sessionLabel, sessionRates, rateText } from './ledger-join.mjs';
import { countNote, countText, currentCounts } from './limit-counts.mjs';
import { bindingWindow, lastReading, readAt, shown, shownSentence } from './forecast.mjs';

export const GLANCE_SCHEMA = 'observatory-glance/1';
export const RUNNING_SHOWN = 3;

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const rows = value => Array.isArray(value) ? value.filter(object) : [];
const time = value => { const at = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(at) ? at : null; };
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const oneDecimal = value => (Math.round(value * 10) / 10).toFixed(1);
// The same, as text: a pace that is not zero never reads 0.0.
const paceText = value => value > 0 && value < 0.1 ? tenths(value) : oneDecimal(value);

/**
 * @typedef {object} GlanceModel
 * @property {string} schema
 * @property {string | null} updatedAt       The combined snapshot's time.
 * @property {string} updated                "Updated 1:40 PM".
 * @property {boolean} collecting            Nothing has been read yet: no forecast, no limit and no sessions. The apps show "Collecting".
 * @property {boolean} stale                 The combined snapshot was already old when this was made.
 * @property {{percent:number|null, ring:number|null, showPercent:boolean, text:string|null}} bar
 * @property {{engine:string|null, text:string, tone:string, used:string, resets:string|null, fraction:number|null}} headline
 * @property {GlanceLimit[]} limits          Every other window present, any engine.
 * @property {GlanceProvider[]} providers    Every provider (Claude, Codex, Grok, Gemini), each window it has, and which one binds.
 * @property {GlanceRunning | null} running  Null when no computer reported its sessions.
 * @property {{count:number, subject:string|null, text:string} | null} flag
 * @property {GlanceIcon} icon               The menu bar and tray icon (lib/glance-icon.mjs).
 * @property {GlanceSignIn | null} signIn    Claude Code reads signed out. Null otherwise.
 *
 * @typedef {object} GlanceSignIn
 * @property {boolean} here                  Signed out on this computer: the panel offers its Sign in to Claude button,
 *                                           which runs scripts/claude-sign-in.mjs. Elsewhere it only says where.
 * @property {string} text                   "Claude Code is signed out on this computer, so its limits cannot be read."
 * @property {string} button                 "Sign in to Claude".
 * @property {string} running                "Signing in…", the button while a sign-in runs.
 * @property {string} command                The terminal command, for when the button cannot finish.
 *
 * @typedef {object} GlanceIcon
 * @property {'on-pace' | 'over-pace' | 'stale' | 'off'} state  The star the tube points at: dot, bar, hollow dot, nothing.
 * @property {number | null} fraction        Share used of the limit closest to running out, 0 to 1. Stale keeps the last value.
 * @property {string} text                   Beside the icon on macOS: "60%", "4:25 AM" or "Off".
 * @property {string} tip                    Leads the tooltip: "Claude 5-hour: 60% used, on pace", "Last read 4:25 AM" or "Off".
 * @property {{fraction:number|null, text:string, tip:string} | null} stale  What the apps show instead once this file
 *                                           is older than a snapshot may be (lib/freshness.mjs). Null when off.
 * @property {boolean} accent                The accent variant (settings `glance.accent`), else a template image.
 * @property {GlanceReadout[]} readout       The one limit beside the icon: the window closest to running out across every
 *                                           provider (bindingWindow in lib/forecast.mjs). Empty when off or signed out.
 *
 * @typedef {object} GlanceReadout
 * @property {string} id                     "binding".
 * @property {string} engine                 "claude".
 * @property {string} windowId               "five_hour".
 * @property {string} provider               "Claude", drawn over the window in the menu bar.
 * @property {string} label                  "Claude 5-hour".
 * @property {string} short                  "5h" or "week", for the menu bar.
 * @property {number | null} percent         Share used, 0 to 100, or null when Unknown.
 * @property {string} text                   "53%" or "Unknown".
 * @property {'out' | 'low' | 'normal' | 'muted'} tone  Muted is an old reading: its last value, drawn dimmed.
 *
 * @typedef {object} GlanceLimit
 * @property {string} engine
 * @property {string} name                   "Codex weekly".
 * @property {number | null} fraction        Share used, 0 to 1.
 * @property {string} percent                "19%", "37 requests", "Not read yet", "Unknown" or "Off".
 * @property {string | null} asOf            "as of Tue 9:50 AM" when the value is an old reading, else null.
 * @property {string | null} resets          "Mon 6 PM".
 * @property {string | null} readout         The icon readout id ("binding") when this row repeats its number.
 * @property {'out' | 'low' | 'normal' | 'muted'} tone
 *
 * @typedef {object} GlanceProvider
 * @property {string} engine                 "claude", "codex", "grok" or "gemini".
 * @property {string} name                   "Claude".
 * @property {string | null} note            Why there are no windows, in one short phrase ("Off in settings", "Not set up").
 * @property {string | null} binding         The id of the window that runs out first at the current pace, or null.
 * @property {GlanceWindow[]} windows
 *
 * @typedef {object} GlanceWindow
 * @property {string} id                     "five_hour", "seven_day" or "model:fable".
 * @property {string} window                 "5-hour", "Weekly" or "Fable weekly".
 * @property {number | null} fraction        Share used, 0 to 1.
 * @property {string} percent                "40%", "37 requests", "Not read yet", "Unknown" or "Off".
 * @property {string | null} resets          "Wed 11:45 AM".
 * @property {string | null} asOf           When an old reading was read, or "estimated".
 * @property {string} [basis]                What an estimate is based on.
 * @property {'out' | 'low' | 'normal' | 'muted'} tone
 * @property {boolean} binding               This is the provider's binding window.
 *
 * @typedef {object} GlanceRunning
 * @property {string} title                  "Running now".
 * @property {number} count
 * @property {number | null} ratePerHour     Percent of the limit per hour, all running sessions.
 * @property {string} summary                "9 sessions, 1.3% per hour".
 * @property {{title:string, machine:string, ratePerHour:number|null, rate:string}[]} sessions  The fastest few.
 */

// Each computer's newest ledger row. The collector stores them on the merged view; older shapes are read too.
function ledgerRows(combined) {
  const found = [...rows(combined?.view?.ledger), ...rows(combined?.ledger),
    ...Object.values(object(combined?.snapshots) ? combined.snapshots : {}).flatMap(snapshot => rows(snapshot?.ledger))];
  const newest = new Map();
  for (const row of found) {
    if (typeof row.host !== 'string') continue;
    const kept = newest.get(row.host);
    if (!kept || (time(row.collectedAt) ?? -Infinity) > (time(kept.collectedAt) ?? -Infinity)) newest.set(row.host, row);
  }
  return [...newest.values()];
}

function machineName(combined, host) {
  const device = rows(combined?.devices).find(row => row.host === host);
  return typeof device?.name === 'string' && device.name.trim() ? device.name.trim() : host;
}

function running(combined, now, titles) {
  const ledger = ledgerRows(combined).filter(row => row.status === 'ok' && snapshotFresh(time(row.collectedAt), now));
  if (!ledger.length) return null;
  const rateOf = sessionRates({ windows: storedWindows(combined), ledger: ledgerRows(combined), off: hostsOff(combined) });
  const live = ledger.flatMap(row => rows(row.tools).flatMap(tool => {
    const period = rows(tool.periods).find(entry => entry.key === 'current');
    return rows(period?.sessions).filter(session => session.running === true).map(session => ({
      // The same name the Week page gives it: its title, its title hash with titles off ("Session 3f2a"), or how it
      // ran ("Review run in cube-type").
      title: sessionLabel(titles ? session : { titleHash: session.titleHash, origin: session.origin, task: session.task, shipped: session.shipped, repo: session.repo }),
      machine: machineName(combined, row.host),
      pace: rateOf(session, String(tool.tool)),
    }));
  }));
  const fastest = [...live].sort((a, b) => (b.pace.percent ?? -1) - (a.pace.percent ?? -1) || (b.pace.usd ?? -1) - (a.pace.usd ?? -1)).slice(0, RUNNING_SHOWN);
  // One session with no percent leaves the total out rather than too small.
  const total = live.length && live.every(session => session.pace.percent !== null)
    ? live.reduce((sum, session) => sum + session.pace.percent, 0) : null;
  const about = live.some(session => session.pace.estimated);
  const count = live.length === 1 ? strings.glance.oneSession : format(strings.glance.sessions, { count: live.length });
  return {
    title: strings.glance.running,
    count: live.length,
    ratePerHour: total === null ? null : Number(oneDecimal(total)),
    summary: !live.length ? strings.glance.noneRunning : total === null ? count : format(about ? strings.glance.perHourAbout : strings.glance.perHour, { sessions: count, rate: paceText(total) }),
    sessions: fastest.map(({ pace, ...session }) => ({ ...session,
      ratePerHour: pace.percent === null ? null : Number(oneDecimal(pace.percent)), rate: rateText(pace) })),
  };
}

// The menu bar and tray icon: the tube is the share used of the one limit closest to running out, across every
// provider (the lead, from bindingWindow), and the star is the state, by the dashboard's rules. With no lead (no current
// forecast) it follows the Claude weekly limit, the last known value, or its estimate, which always says it is one. Used is the Limits view's number (lastReading).
// The pace is the stored forecast's verdict for that window, only while it is current: room is on pace, runs-out or
// out is over pace. A window too new to forecast (early) is never over pace: it shows the dot, and the tip says it is too early. With no current verdict (none
// stored, none for this window, or an old one) the pace is Unknown and the icon is stale, as is an old reading or an
// old snapshot, which keep their last value. Signed out of Claude Code: the stale shape with no reading, "Sign in" and how
// to, whatever the other providers read, since the Claude limits could be the closest.
// Off: the Claude limit is off or hidden.
// The computer whose Claude Code is signed out, by its name.
const signedOutOn = combined => {
  const host = combined?.view?.claudeLimits?.observedOn;
  const name = typeof host === 'string' ? combined?.view?.deviceNames?.[host] ?? host : null;
  return typeof name === 'string' && name.trim() ? name.trim() : strings.glance.thisComputer;
};

function iconOf(forecast, row, { stale, updatedAt, now, timeZone, accent, signedOutOn, signedOutHere, name, unread }) {
  const off = { state: 'off', fraction: null, text: strings.glance.off, tip: strings.glance.off, stale: null, accent };
  const claude = rows(forecast.engines).find(entry => entry.engine === 'claude');
  // Signed out of Claude Code, any limit could be the closest: the icon asks to sign in first.
  if (claude?.off === 'signed-out') return { state: 'stale', fraction: null, text: strings.glance.signIn, tip: signedOutHere ? strings.glance.signInTip : format(strings.glance.signInTipElsewhere, { name: signedOutOn }), stale: null, accent };
  const engine = row ? rows(forecast.engines).find(entry => entry.engine === row.provider) : null;
  // No limit was ever read (never true with every limit off): that is what the icon says, never Off or Unknown.
  if (!row && unread)
    return { state: 'stale', fraction: null, text: strings.counts.notRead, tip: strings.counts.icon, stale: null, accent };
  // Claude is on and its limits were read before, but none has a number now: Unknown, never Off.
  if (!row && claude && claude.status !== 'off') return { state: 'stale', fraction: null, text: strings.status.unknown, tip: strings.glance.noRecentReading, stale: null, accent };
  if (!engine || engine.status === 'off' || !row || row.off) return off;
  const named = tip => format(strings.glance.iconTipNamed, { name: name(row), tip });
  // When the shown value was read, worded as every surface words it ("Wed 4:25 AM"). A time ahead of now is not a read.
  const read = [row.checkedAt, updatedAt].find(iso => time(iso) !== null && time(iso) <= now) ?? null;
  const when = readAt(read, { now, timeZone });
  const reading = lastReading(row, now, timeZone);
  const used = reading === null ? null : Math.round(100 - reading.remaining);
  // An estimate is never a reading: the dimmed stale shape, "~60%", and a tip that says it is an estimate.
  if (row.estimated && used !== null) {
    const about = { fraction: used / 100, text: format(strings.glance.approx, { percent: percent(used) }), tip: named(format(strings.glance.iconEstimated, { percent: percent(used), time: when })) };
    return { state: 'stale', ...about, stale: about, accent };
  }
  // An old reading still shows its number, dimmed by the stale shape. The tip says when it was read.
  const old = { fraction: used === null ? null : used / 100, text: used === null ? when : percent(used), tip: format(strings.glance.iconStale, { time: when }) };
  if (stale || used === null || reading.asOf) return { state: 'stale', ...old, stale: old, accent };
  const window = typeof forecast.asOf === 'string' ? rows(forecast.windows).find(record => record.engine === row.provider && record.windowId === row.windowId) : null;
  const said = window ? shown(forecast, window, now) : null;
  const over = ['runs-out', 'out'].includes(window?.status);
  const early = window?.status === 'early';
  const pace = !said || said.stale || !(over || early || window.status === 'room') ? strings.glance.paceUnknown
    : over ? strings.glance.overPace : early ? strings.forecast.tooEarly : strings.glance.onPace;
  const tip = named(format(early ? strings.glance.iconTipEarly : strings.glance.iconTip, { percent: percent(used), pace }));
  if (pace === strings.glance.paceUnknown) return { state: 'stale', fraction: used / 100, text: percent(used), tip, stale: old, accent };
  return { state: over ? 'over-pace' : 'on-pace', fraction: used / 100, text: percent(used), tip, stale: old, accent };
}

// Whether the computer whose Claude Code is signed out is this one (settings.host), which has the panel and its button.
const signedOutHere = (combined, host) => typeof host === 'string' && combined?.view?.claudeLimits?.observedOn === host;

// Signed out of Claude Code: on this computer (settings.host) the panel offers to sign in. On another computer it says which.
function signInOf(combined, forecast, host) {
  const engine = rows(forecast.engines).find(row => row.engine === 'claude');
  if (engine?.off !== 'signed-out') return null;
  const here = signedOutHere(combined, host);
  const S = strings.claudeSignIn;
  return { here, text: here ? S.here : format(S.elsewhere, { name: signedOutOn(combined) }), button: S.button, running: S.running, command: S.command };
}

// The top flag from lib/ledger-flags.mjs, passed in by the caller. Each flag is {text, subject?}, most important first.
function topFlag(flags) {
  const list = rows(flags).filter(flag => typeof flag.text === 'string' && flag.text.trim());
  if (!list.length) return null;
  const { text, subject } = list[0];
  const named = typeof subject === 'string' && subject.trim() ? subject.trim() : null;
  const rest = named && text.startsWith(named) ? text.slice(named.length).trimStart() : text;
  return { count: list.length, subject: named, text: rest };
}

// Off or signed out: no numbers beside the icon.
const withReadout = (icon, readout, signedOut) => ({ ...icon, readout: icon.state === 'off' || signedOut ? [] : readout });

const toneOf = (remaining, old) => old ? 'muted' : remaining <= LIMIT_SPENT_PERCENT ? 'out' : remaining <= LIMIT_LOW_PERCENT ? 'low' : 'normal';

// Each model family's own weekly limit (Claude Code's "Current week (Fable)" line), from the newest Claude reading.
// These stay out of the forecast: they share the all-models window's reset, and the forecast keys windows by their id.
function modelLimits(combined, now, timeZone) {
  const source = combined?.view?.claudeLimits;
  if (!object(source) || !['ok', 'stale'].includes(source.status)) return [];
  const ids = new Set();
  return rows(source.models).filter(model => typeof model.name === 'string' && MODEL_NAME.test(model.name) && amount(model.usedPercent) !== null &&
    model.usedPercent <= 100 && time(model.resetsAt) > now && time(model.checkedAt) !== null && time(model.checkedAt) <= now).map(model => {
    const fresh = readingFresh(time(model.checkedAt), now);
    // A unique id, so names that differ only by punctuation ("Opus 4.5", "Opus-4.5") never share one.
    const base = `model:${model.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    return { id, name: model.name.trim(), used: Math.round(model.usedPercent), resetsAt: model.resetsAt,
      asOf: fresh ? null : format(strings.formats.asOf, { time: readAt(model.checkedAt, { now, timeZone }) }) };
  });
}

// "5h" for a 5-hour window and "week" for the weekly one, to sit under the provider's name in the menu bar.
export function windowShort(window) {
  if (window === strings.formats.weekly) return strings.glance.shortWeek;
  const hours = /^(\d+(?:\.\d+)?)-hour$/.exec(String(window));
  return hours ? format(strings.glance.shortHours, { value: hours[1] }) : String(window);
}

// The one number beside the icon: the limit the icon follows, named by its provider and window.
function readoutOf(row, name, { now, timeZone, stale }) {
  if (!row || row.off) return [];
  const reading = lastReading(row, now, timeZone);
  const used = reading === null ? null : Math.round(100 - reading.remaining);
  const estimated = row.estimated && used !== null;
  return [{ id: 'binding', engine: row.provider, windowId: row.windowId, provider: name(row, false), label: estimated ? `${name(row)}, ${strings.status.estimated}` : name(row), short: windowShort(row.window),
    percent: used, text: estimated ? format(strings.glance.approx, { percent: percent(used) }) : percent(used),
    tone: used === null || estimated ? 'muted' : toneOf(reading.remaining, stale || reading.asOf !== null) }];
}

// These providers always have a place in the panel. Any other appears once its adapter reads a limit.
const PROVIDERS = [['claude', 'Claude', 'claudeLimits'], ['codex', 'Codex', 'quota'], ['grok', 'Grok', 'grokLimits'], ['gemini', 'Gemini', null]];
const OFF_NOTES = { off: strings.glance.offInSettings, 'signed-out': strings.glance.signedOut, 'no-plan': strings.glance.noPlan, 'no-reading': strings.glance.noRecentReading };
// What to do about a limit that was never read, while the provider is on.
const adviceOf = (source, record, off) => !off && typeof source?.next === 'string' && !(record?.status === 'off' && record.off !== 'signed-out') ? source.next : null;
const capital = text => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Each provider's windows, each with its percent used and reset, and the binding one: the window that runs out first
 * at the current pace (bindingWindow in lib/forecast.mjs), from the stored forecast while its reset is ahead. A provider
 * with no window says why in one short phrase: a choice in the settings, a sign-in, or a tool that is not set up here.
 * An estimated window says so on the line an old reading's date uses, with what it is based on. A counted one
 * (lib/limit-counts.mjs) shows its requests with no bar, and says there which computer they are from.
 */
export function providersOf(combined, forecast, limitRows, models, { now, timeZone, stale, resetsOf, weekRow, counts = [] }) {
  const view = object(combined?.view) ? combined.view : {};
  const sourcesOff = Array.isArray(view.sourcesOff) ? view.sourcesOff : [];
  const engines = rows(forecast.engines);
  const stored = typeof forecast.asOf === 'string' ? rows(forecast.windows) : [];
  const others = object(view.providerLimits) ? view.providerLimits : {};
  const listed = [...PROVIDERS, ...Object.entries(others).filter(([id, source]) => !PROVIDERS.some(([engine]) => engine === id) && (rows(source?.windows).length || rows(source?.counts).length || source?.next))
    .map(([id, source]) => [id, typeof source.provider === 'string' ? source.provider : id, null])];
  return listed.map(([engine, fallback, key]) => {
    const record = engines.find(row => row.engine === engine);
    const name = typeof record?.name === 'string' ? record.name : fallback;
    const own = limitRows.filter(row => row.provider === engine);
    const current = stale ? [] : stored.filter(window => window.engine === engine && (time(window.resetsAt) === null || time(window.resetsAt) > now) &&
      own.some(row => row.windowId === window.windowId && !row.off));
    const binding = bindingWindow(current)?.windowId ?? null;
    const windows = own.map(row => {
      const reading = row.off || stale ? null : lastReading(row, now, timeZone);
      const used = reading === null ? null : Math.round(100 - reading.remaining);
      return { id: row.windowId || row.window, window: capital(row.window), fraction: used === null ? null : used / 100,
        percent: row.off ? strings.glance.off : row.unread && used === null ? strings.counts.notRead : percent(used), resets: resetsOf(row), asOf: row.estimated && reading ? strings.status.estimated : reading?.asOf ?? null,
        ...(row.estimated && row.basis ? { basis: row.basis } : {}),
        tone: used === null || reading.asOf || row.estimated ? 'muted' : row.spent ? 'out' : row.low ? 'low' : 'normal',
        binding: binding !== null && row.windowId === binding };
    });
    // Each model family's own weekly limit sits under Claude. It shares the weekly reset, so it is never the binding one.
    if (engine === 'claude' && !stale) windows.push(...models.map(model => ({ id: model.id, window: format(strings.glance.modelWindow, { model: model.name }),
      fraction: model.used / 100, percent: percent(model.used),
      resets: weekRow && Math.abs((time(weekRow.resetsAt) ?? NaN) - time(model.resetsAt)) <= 120000 ? resetsOf(weekRow) : null,
      asOf: model.asOf, tone: model.asOf ? 'muted' : toneOf(100 - model.used, false), binding: false })));
    const source = key ? view[key] : others[engine];
    for (const row of counts.filter(row => row.provider === engine)) windows[row.durationMinutes <= 300 ? 'unshift' : 'push'](
      { id: row.windowId, window: capital(row.window), fraction: null, percent: row.text, resets: null, asOf: row.note, tone: 'muted', binding: false });
    const advice = adviceOf(source, record, sourcesOff.includes(engine));
    const note = advice ?? (windows.length ? null
      : sourcesOff.includes(engine) || source?.status === 'off' ? strings.glance.offInSettings
      : record?.status === 'off' ? OFF_NOTES[record.off] ?? strings.glance.offInSettings
      : !object(source) || source.status === 'not-connected' ? strings.glance.notSetUp
      : [strings.glance.noRecentReading, typeof record?.detail === 'string' ? record.detail : null].filter(Boolean).join(strings.formats.separator));
    return { engine, name, note, binding, windows };
  });
}

/**
 * @param {any} combined the object scripts/hub.mjs writes to combined.json
 * @param {{now:number, timeZone:string, flags?:{text:string, subject?:string}[]|null, settings?:{titles?:boolean, accent?:boolean, host?:string}}} options
 * @returns {GlanceModel}
 */
export function glanceView(combined, { now, timeZone, flags = null, settings = {} }) {
  const glance = object(combined?.glance) ? combined.glance : {};
  const forecast = object(glance.forecast) ? glance.forecast : {};
  const engines = rows(forecast.engines);
  const names = new Map(engines.map(engine => [engine.engine, engine.name]));
  // A provider row with no window is a source that is not set up, and an absent one is a limit the provider does not have.
  const limitRows = rows(glance.limits).filter(row => typeof row.provider === 'string' && row.window && !row.absent);
  const updatedAt = typeof combined?.generatedAt === 'string' ? combined.generatedAt : null;
  const stale = !snapshotFresh(time(updatedAt), now);

  // The stored words, as lib/forecast.mjs shown() gives them now: dated once old, Unknown past the reset or when none were stored.
  const stored = typeof forecast.asOf === 'string';
  // `unread`: no limit was ever read on any computer (lib/combine.mjs). A first run has no combined reading at all.
  // `limitsOff`: every limit that is set up is turned off.
  const unread = !object(combined?.glance) || glance.unread === true, limitsOff = glance.limitsOff === true;
  const sentence = shownSentence(forecast, now) || (limitsOff ? strings.glance.off : unread ? strings.counts.icon : strings.status.unknown);
  const windows = stored ? rows(forecast.windows) : [];
  // A row's stored reset words, while its reset is still ahead.
  const resetsOf = row => row.off || !(time(row.resetsAt) > now) ? null : windows.find(window => window.engine === row.provider && window.windowId === row.windowId)?.resetsWhen ?? null;
  const headResets = row => { const when = resetsOf(row); return when === null ? null : format(strings.forecast.resets, { time: when }); };
  const models = modelLimits(combined, now, timeZone);
  const weekRow = limitRows.find(row => row.provider === 'claude' && row.window === strings.formats.weekly && !row.off);
  // An old snapshot lists no model rows.
  const modelRows = (stale ? [] : models).map(model => ({
    readout: null,
    engine: 'claude',
    name: format(strings.glance.modelWeekly, { engine: names.get('claude') ?? strings.providers.claudeCode, model: model.name }),
    fraction: model.used / 100,
    percent: percent(model.used),
    asOf: model.asOf,
    // The all-models reset words, when this model resets with it.
    resets: weekRow && Math.abs((time(weekRow.resetsAt) ?? NaN) - time(model.resetsAt)) <= 120000 ? resetsOf(weekRow) : null,
    tone: model.asOf ? 'muted' : toneOf(100 - model.used, false),
  }));
  const counts = (stale ? [] : currentCounts(combined, now)).map(row => ({ ...row, text: countText(row),
    note: countNote(row, { here: settings.host, names: combined.view?.deviceNames }) }));
  const providers = providersOf(combined, forecast, limitRows, models, { now, timeZone, stale, resetsOf, weekRow, counts });
  // The icon follows the one window closest to running out across every provider.
  const leads = providers.map(provider => provider.binding === null ? null
    : windows.find(window => window.engine === provider.engine && window.windowId === provider.binding)).filter(Boolean);
  const leadWindow = bindingWindow(leads);
  const iconRow = leadWindow ? limitRows.find(row => row.provider === leadWindow.engine && row.windowId === leadWindow.windowId) ?? null : null;
  // The headline speaks for the same window the icon follows (the binding one across every provider), so its number,
  // used line, reset and words never disagree with the icon. With no binding window it falls back to the stored lead
  // engine (forecast.scarce), as before.
  const lead = leadWindow ?? engines.find(engine => engine.engine === forecast.scarce?.engine) ?? null;
  const leadEngine = leadWindow ? leadWindow.engine : lead?.engine ?? null;
  // With no forecast to lead (no current reading), the headline still says the last known value: the Claude weekly
  // row the icon follows, dated, so the headline, its bar, the rows and the icon never disagree. When that row is only
  // an estimate, another Claude window's real last reading comes first, and the estimate shows, labelled, only without one.
  const claudeRows = limitRows.filter(row => row.provider === 'claude' && !row.off && !row.unread), claudeWeek = claudeRows.find(row => row.window === strings.formats.weekly) ?? null;
  const shownRow = iconRow ?? (claudeWeek?.estimated ? claudeRows.find(row => !row.estimated && lastReading(row, now, timeZone) !== null) : null) ?? claudeWeek;
  const fallback = () => !stale && shownRow && lastReading(shownRow, now, timeZone) !== null ? shownRow : null;
  const headRow = iconRow ?? (lead ? limitRows.find(row => row.provider === lead.engine && row.window === lead.window) ?? null : fallback());
  // An old snapshot shows no number at all. Within a current one, an old reading shows its last value and when it was read.
  const headReading = headRow && !stale ? lastReading(headRow, now, timeZone) : null;
  const headUsed = headReading === null ? null : Math.round(100 - headReading.remaining);
  const headEstimated = headUsed !== null && headRow.estimated === true;
  const said = lead ? shown(forecast, lead, now) : null;
  const headline = {
    engine: leadEngine,
    text: said ? said.headline : sentence,
    tone: lead ? String(lead.status) : 'unknown',
    used: headUsed === null ? limitsOff ? strings.glance.off : unread ? strings.counts.icon : strings.glance.usedUnknown
      : format(headRow.window === strings.formats.weekly ? strings.glance.weekUsed : strings.glance.windowUsed, { percent: headEstimated ? format(strings.glance.about, { percent: percent(headUsed) }) : percent(headUsed), window: headRow.window }) +
        (headEstimated ? `, ${strings.status.estimated}` : headReading.asOf ? `, ${headReading.asOf}` : ''),
    resets: headRow && !headRow.off ? said?.resets ?? headResets(headRow) : null,
    fraction: headUsed === null ? null : headUsed / 100,
    // The apps draw no bar here: no limit was ever read, or none is on.
    ...((unread || limitsOff) && headUsed === null ? { unread: true } : {}),
  };
  // The bar shows the percent used only while a limit is forecast to run out before it resets.
  const showPercent = !stale && headUsed !== null && !headReading.asOf && ['runs-out', 'out'].includes(headline.tone);
  // It carries no label, so it never holds an estimate.
  const bar = { percent: stale || headEstimated ? null : headUsed, ring: stale || headEstimated ? null : headline.fraction, showPercent, text: showPercent ? percent(headUsed) : null };

  const limits = [...modelRows, ...limitRows.filter(row => row !== headRow).map(row => {
    const reading = row.off || stale ? null : lastReading(row, now, timeZone);
    const used = reading === null ? null : Math.round(100 - reading.remaining);
    return {
      // Kept for older apps, which fold a row into the readout by this id. The readout is now one limit, and the Mac
      // panel lists the providers instead of these rows.
      readout: null,
      engine: row.provider,
      name: `${names.get(row.provider) ?? row.name} ${row.window}`,
      fraction: used === null ? null : used / 100,
      percent: row.off ? strings.glance.off : row.unread && used === null ? strings.counts.notRead : percent(used),
      // "as of Tue 9:50 AM" when the value is an old reading. The apps draw it on its own line under the row.
      asOf: row.estimated && reading ? strings.status.estimated : reading?.asOf ?? null,
      resets: resetsOf(row),
      tone: used === null || reading.asOf || row.estimated ? 'muted' : row.spent ? 'out' : row.low ? 'low' : 'normal',
    };
  }), ...providers.flatMap(provider => {
    // The tray lists limits, not providers, so a count is a row there and so is what to do about a limit not read yet.
    const row = (name, percent, asOf) => ({ readout: null, engine: provider.engine, name, fraction: null, percent, asOf, resets: null, tone: 'muted' });
    const source = combined?.view?.[PROVIDERS.find(([engine]) => engine === provider.engine)?.[2]] ?? combined?.view?.providerLimits?.[provider.engine];
    return [...counts.filter(count => count.provider === provider.engine).map(count => row(`${provider.name} ${count.window}`, count.text, count.note)),
      ...(provider.note !== null && provider.note === source?.next ? [row(provider.name, strings.counts.notRead, provider.note)] : [])];
  })];

  const nameOf = (row, withWindow = true) => {
    const provider = names.get(row.provider) ?? PROVIDERS.find(([engine]) => engine === row.provider)?.[1] ?? row.name;
    return withWindow ? `${provider} ${row.window}` : provider;
  };
  const live = running(combined, now, settings.titles !== false);
  const collecting = engines.length === 0 && limitRows.length === 0 && live === null;
  const clock = updatedAt === null ? null : new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(time(updatedAt));
  return {
    schema: GLANCE_SCHEMA,
    updatedAt,
    updated: clock === null ? strings.status.updatedUnknown : format(strings.glance.updatedAt, { time: clock }),
    collecting,
    stale,
    bar,
    headline,
    limits,
    running: live,
    flag: topFlag(flags),
    providers,
    icon: withReadout(iconOf(forecast, shownRow, { stale, updatedAt, now, timeZone, unread, accent: settings.accent === true, signedOutOn: signedOutOn(combined), signedOutHere: signedOutHere(combined, settings.host), name: nameOf }),
      readoutOf(shownRow, nameOf, { now, timeZone, stale }), engines.find(engine => engine.engine === 'claude')?.off === 'signed-out'),
    signIn: signInOf(combined, forecast, settings.host),
  };
}
