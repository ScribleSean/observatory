// One engine's limit windows as meter rows: used, a tick at the share of the window gone, the projection
// at the reset and the computer the reading came from. An account limit is never summed across computers.
import type { LimitWindowVM, LimitsVM } from '../../../../lib/view-r2.mjs';
import { claimedRunout } from '../../../../lib/forecast.mjs';
import { NOT_READ, UNKNOWN, clock, dayClock, wholeTimes } from '../views/parts';
import '../views/more.css';

export type Engine = LimitsVM['engines'][number];
type Forecast = { status?: string; leftAtReset?: number | null; runoutAt?: string | null; earliestAt?: string | null } | null;

const MINUTE = 60000;
/** The window's length in minutes, from its label: "weekly", "5 hour", "30 day". */
export function windowMinutes(window: Pick<LimitWindowVM, 'label' | 'windowId'>) {
  const text = `${window.label} ${window.windowId}`.toLowerCase();
  if (/week|seven_day|secondary/.test(text)) return 10080;
  const hours = /(\d+)\s*h(ou)?r?/.exec(text), days = /(\d+)\s*d(ay)?/.exec(text);
  if (/five_hour|primary/.test(text)) return 300;
  if (hours) return Number(hours[1]) * 60;
  if (days) return Number(days[1]) * 1440;
  return null;
}

/** What the window looks like now: percent used, share of the window gone and the projection at the reset. */
export function windowNow(window: LimitWindowVM, now: number) {
  const used = window.remaining === null ? null : Math.max(0, Math.min(100, 100 - window.remaining));
  const minutes = windowMinutes(window), reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  const length = minutes ? minutes * MINUTE : null;
  const gone = length && Number.isFinite(reset) ? Math.max(0, Math.min(1, 1 - (reset - now) / length)) : null;
  // The projection is the stored forecast's share left at the reset (lib/forecast.mjs), never a second forecast.
  const forecast = window.forecast as Forecast;
  const projected = used === null || !forecast ? null : forecast.status === 'out' || forecast.status === 'runs-out' ? 100
    : typeof forecast.leftAtReset === 'number' ? Math.max(0, Math.min(100, 100 - forecast.leftAtReset)) : null;
  // When the stored forecast says the limit runs out, the time its headline names, so a chart reaches 100% there.
  const runoutAt = used === null || !forecast ? null : claimedRunout(forecast);
  return { used, gone, length, reset: Number.isFinite(reset) ? reset : null, projected, runoutAt, runsOut: forecast?.status === 'runs-out' || forecast?.status === 'out' };
}

const pct = (value: number) => `${Math.round(value)}%`;
/** A limit's words with "estimated" first when its number is an estimate, so no surface shows one as a reading. */
export const labelled = (window: { basis?: string } | null | undefined, text: string | null | undefined) =>
  [window?.basis !== undefined ? 'estimated' : null, text].filter(Boolean).join(', ');
export const NOT_REPORTED = 'Not reported';

function Row({ name, window, now, timeZone, unread }: { name: string; window: LimitWindowVM; now: number; timeZone: string; unread: boolean }) {
  const state = windowNow(window, now);
  const title = `${name} ${window.label}`;
  // A window the provider left out of its latest reading reads Not reported and nothing else.
  if (window.state === 'absent') return <div className="lim"><div className="h"><span>{title}</span><b className="unk">{NOT_REPORTED}</b></div></div>;
  // Use counted for a limit nobody could read: no percent and no bar.
  if (window.count) {
    return (
      <div className="lim">
        <div className="h"><span>{title}</span><b className="mu">{window.count.text}</b></div>
        <div className="f"><span>{window.count.note}</span></div>
      </div>
    );
  }
  const estimated = window.basis !== undefined;
  const basis = estimated && window.basis ? <div className="f"><span>From {window.basis}</span></div> : null;
  // An old reading keeps its last value with when it was read, as on every other surface. Pace is never judged on it.
  if (window.state === 'stale' && state.used !== null && window.asOf) {
    return (
      <div className="lim">
        <div className="h"><span>{title}</span><span>{window.forecastResets ?? ''}</span></div>
        <div className="h" style={{ marginTop: 2 }}><b className="mu">{pct(state.used)}<small>used</small></b><span>{labelled(window, window.asOf)}</span></div>
        <div className="meter"><i style={{ width: `${state.used}%`, opacity: 0.5 }} /></div>
        {basis}
      </div>
    );
  }
  if (state.used === null || window.state === 'stale' || window.state === 'off') {
    const why = window.state === 'off' ? window.offText ?? 'Turned off in observatory.config.json'
      : window.checkedAt ? `Not in the ${clock(window.checkedAt, timeZone, now)} read` : 'Not reported by the app yet';
    return (
      <div className="lim">
        <div className="h"><span>{title}</span><b className="unk">{window.state === 'off' ? 'Off' : unread ? NOT_READ : UNKNOWN}</b></div>
        <div className="f"><span>{why}</span></div>
      </div>
    );
  }
  const spent = state.used >= 100 || window.state === 'spent';
  // The stored forecast's words, exactly as the menu bar shows them (lib/forecast.mjs shown()).
  const idle = state.used === 0 && !state.reset;
  const pace = !estimated && window.forecastText && wholeTimes(window.forecastText);
  return (
    <div className="lim">
      <div className="h"><span>{title}</span><span>{window.forecastResets ?? (state.reset ? `Resets ${dayClock(state.reset, timeZone, now)}` : idle ? 'Starts with the next use' : 'No reset given')}</span></div>
      <div className="h" style={{ marginTop: 2 }}>
        <b className={spent ? 'acc' : undefined}>{pct(state.used)}<small>used</small></b>
        {estimated && <span className="pace">estimated</span>}
        {pace && <span className={state.runsOut ? 'pace acc' : 'pace'}>{pace}</span>}
      </div>
      <div className="meter">
        <i style={{ width: `${state.used}%`, ...(spent ? { background: 'var(--accent)' } : {}) }} />
        {state.gone !== null && <u style={{ left: `${100 * state.gone}%` }} title={`${pct(100 * state.gone)} of the window has passed`} />}
      </div>
      {basis}
      <div className="f">
        <span>{state.gone !== null ? `${pct(100 * state.gone)} of the ${window.label === 'weekly' ? 'week' : 'window'} gone` : `${estimated ? 'Estimated' : 'Read'} on ${window.readOn ?? UNKNOWN}`}</span>
        <span>{state.projected !== null ? `about ${pct(state.projected)} at the reset` : window.readOn ? `${estimated ? 'estimated' : 'read'} on ${window.readOn} at ${clock(window.checkedAt, timeZone, now)}` : ''}</span>
      </div>
    </div>
  );
}

/** Every window of one engine, or only `windowId`. One with no window says why, and what to do about a limit never read. */
export function LimitMeter({ engine, windowId = null, now, timeZone }: { engine: Engine; windowId?: string | null; now: number; timeZone: string }) {
  const windows = engine.windows.filter(window => windowId === null || window.windowId === windowId);
  const line = windowId !== null ? null : engine.next ?? (windows.length ? null : engine.headline);
  return (
    <>
      {windows.map(window => <Row key={window.windowId} name={engine.name} window={window} now={now} timeZone={timeZone} unread={engine.unread} />)}
      {line && <div className="lim">{!windows.length && <div className="h"><span>{engine.name}</span><b className="unk">{engine.off ? 'Off' : engine.unread ? NOT_READ : UNKNOWN}</b></div>}<div className="f"><span>{line}</span></div></div>}
    </>
  );
}
