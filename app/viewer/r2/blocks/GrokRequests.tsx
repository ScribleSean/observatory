// Grok requests per day and its weekly limit when a reading is cached. Requests are never added to
// dollars or tokens. A day with no count read is drawn hollow and reads Unknown, never 0.
import type { GrokRequestsVM } from '../../../../lib/view-r2.mjs';
import { labelled } from './LimitMeter';
import { BarPlot, UNKNOWN, dayClock, plural, weekday } from '../views/parts';
import '../views/more.css';

// Requests per day on the shared bar plot: each bar its count over the busiest day, from the baseline. A day with
// no count read is a hollow outline the plot's full height, never a bar of 0.
function Spark({ days, tall = false }: { days: GrokRequestsVM['days']; tall?: boolean }) {
  return (
    <BarPlot className={tall ? 'spark tall' : 'spark'} unknownHeight={100} unknownLabel={false} columns={days.map(day => ({
      key: day.date, segments: day.value === null ? null : [{ value: day.value, className: 'grey' }],
      title: `${weekday(day.date, true)}: ${day.value === null ? 'Unknown, not read' : plural(day.value, 'request')}`,
    }))} />
  );
}

/** "36% used", or "36% used, estimated". */
export const weeklyUsed = (weekly: { remaining: number | null; basis?: string }) =>
  `${Math.round(100 - weekly.remaining!)}% used${weekly.basis === undefined ? '' : `, ${labelled(weekly, null)}`}`;

/** "36% used · Resets Sat 10 AM" with the stored reset label, or Unknown until the app caches a reading. */
export function weeklyText(weekly: GrokRequestsVM['weekly'], timeZone: string, now: number, counted: string | null = null) {
  if (!weekly && counted) return counted;
  if (!weekly || weekly.remaining === null) return 'Unknown until the app caches it';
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
        {total === null ? <b className="unk">{UNKNOWN}</b> : <b>{total.toLocaleString('en-US')}<small>{total === 1 ? 'request' : 'requests'}</small></b>}
        <span>{total === null && vm.total.atLeast ? vm.total.atLeast.text : vm.weekly && vm.weekly.remaining !== null ? `weekly limit ${weeklyUsed(vm.weekly)}` : vm.counted ? 'weekly limit not read yet' : 'weekly limit Unknown'}</span>
      </div>
      <Spark days={vm.days} />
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
  const yesterday = vm.days.filter(day => day.date < today).at(-1);
  return (
    <section className="blk s4" aria-label="Grok requests">
      <div className="bh"><h3>Grok</h3><span className="fa">requests per day, last {vm.days.length} days</span></div>
      <div className="bb">
        <Spark days={vm.days} tall />
        <div className="kv" style={{ marginTop: 'var(--sp-3)' }}>
          <span>Last 7 days</span>
          <span>{weekUnknown ? `${UNKNOWN}, a day was not read` : `${plural(weekTotal, 'request')}${peak && peak.value ? `, peak ${peak.value} on ${weekday(peak.date, true)}` : ''}`}</span>
          <span>Yesterday</span>
          <span>{!yesterday || yesterday.value === null ? UNKNOWN : plural(yesterday.value, 'request')}</span>
          <span>Weekly limit</span>
          <span>{weeklyText(vm.weekly, timeZone, now, vm.counted)}</span>
          {vm.next && <><span>To read it</span><span>{vm.next}</span></>}
          {vm.weekly?.basis && <><span>Estimated from</span><span>{vm.weekly.basis}</span></>}
        </div>
      </div>
    </section>
  );
}
