// Grok requests per day and its weekly limit when a reading is cached. Requests are never added to
// dollars or tokens. A day with no count read is drawn hollow and reads Unknown, never 0.
import type { GrokRequestsVM } from '../../../../lib/view-r2.mjs';
import { NOT_REPORTED, labelled } from './LimitMeter';
import { BarPlot, NOT_READ, UNKNOWN, dayClock, plural, weekday } from '../views/parts';
import '../views/more.css';

// Requests per day on the shared bar plot: each bar its count over the busiest day, from the baseline. A day with
// no count read is a hollow outline the plot's full height, never a bar of 0.
function Spark({ days, none, tall = false }: { days: GrokRequestsVM['days']; none: string; tall?: boolean }) {
  return (
    <BarPlot className={tall ? 'spark tall' : 'spark'} unknownHeight={100} unknownLabel={false} columns={days.map(day => ({
      key: day.date, segments: day.value === null ? null : [{ value: day.value, className: 'grey' }],
      title: `${weekday(day.date, true)}: ${day.value === null ? none === UNKNOWN ? 'Unknown, not read' : none : plural(day.value, 'request')}`,
    }))} />
  );
}

/** What a missing count says: a new user, with no limit read and no request ever counted, has nothing Unknown yet. */
export const noCount = (vm: GrokRequestsVM) => vm.unread && vm.days.every(day => day.value === null) ? NOT_READ : UNKNOWN;

/** "36% used", or "36% used, estimated". */
export const weeklyUsed = (weekly: { remaining: number | null; basis?: string }) =>
  `${Math.round(100 - weekly.remaining!)}% used${weekly.basis === undefined ? '' : `, ${labelled(weekly, null)}`}`;

/** "weekly limit 36% used", or why it has no number: never read, not reported, or read before and Unknown now. */
export const weeklyLine = (vm: GrokRequestsVM) => `weekly limit ${vm.weekly && vm.weekly.remaining !== null ? weeklyUsed(vm.weekly)
  : (vm.off ? 'Off' : vm.absent ? NOT_REPORTED : vm.unread ? NOT_READ : '').toLowerCase() || UNKNOWN}`;

/** "36% used · Resets Sat 10 AM" with the stored reset label, or the count or words that stand in for it. */
export function weeklyText({ weekly, counted, unread, absent, off }: GrokRequestsVM, timeZone: string, now: number) {
  if (!weekly && counted) return counted;
  if (!weekly || weekly.remaining === null) return off ? 'Off' : absent ? NOT_REPORTED : unread ? NOT_READ : `${UNKNOWN}, no current reading`;
  const resets = weekly.resets ?? (weekly.resetsAt ? `Resets ${dayClock(weekly.resetsAt, timeZone, now)}` : null);
  return `${weeklyUsed(weekly)}${resets ? ` · ${resets}` : ''}`;
}

/** The compact row in a limits block: the period's count, a bar per day and the weekly limit. */
export function GrokRequestsRow({ vm, label }: { vm: GrokRequestsVM; label: string }) {
  const total = vm.total.value;
  return (
    <div className="lim">
      <div className="h"><span>Grok requests</span><span>{label}</span></div>
      <div className="h" style={{ marginTop: 2 }}>
        {total === null ? <b className="unk">{noCount(vm)}</b> : <b>{total.toLocaleString('en-US')}<small>{total === 1 ? 'request' : 'requests'}</small></b>}
        <span>{total === null && vm.total.atLeast ? vm.total.atLeast.text : weeklyLine(vm)}</span>
      </div>
      <Spark days={vm.days} none={noCount(vm)} />
    </div>
  );
}

/** The Grok block on the Limits view: the last days as bars, then the facts under them. */
export function GrokRequests({ vm, timeZone, today, now }: { vm: GrokRequestsVM; timeZone: string; today: string; now: number }) {
  const week = vm.days.slice(-7), weekUnknown = week.some(day => day.value === null);
  // zero-ok: shown only when no day of the week is Unknown
  const weekTotal = week.reduce((sum, day) => sum + (day.value ?? 0), 0);
  // zero-ok: picks the largest day, never shown as a value
  const peak = week.reduce<{ date: string; value: number | null } | null>((best, day) => !best || (day.value ?? 0) > (best.value ?? 0) ? day : best, null);
  const none = noCount(vm);
  const yesterday = vm.days.filter(day => day.date < today).at(-1);
  return (
    <section className="blk s4" aria-label="Grok requests">
      <div className="bh"><h3>Grok</h3><span className="fa">requests per day, last {vm.days.length} days</span></div>
      <div className="bb">
        <Spark days={vm.days} none={none} tall />
        <div className="kv" style={{ marginTop: 'var(--sp-3)' }}>
          <span>Last 7 days</span>
          <span>{weekUnknown ? none === UNKNOWN ? `${UNKNOWN}, a day was not read` : none : `${plural(weekTotal, 'request')}${peak && peak.value ? `, peak ${peak.value} on ${weekday(peak.date, true)}` : ''}`}</span>
          <span>Yesterday</span>
          <span>{!yesterday || yesterday.value === null ? none : plural(yesterday.value, 'request')}</span>
          <span>Weekly limit</span>
          <span>{weeklyText(vm, timeZone, now)}</span>
          {vm.next && <><span>To read it</span><span>{vm.next}</span></>}
          {vm.weekly?.basis && <><span>Estimated from</span><span>{vm.weekly.basis}</span></>}
        </div>
      </div>
    </section>
  );
}
