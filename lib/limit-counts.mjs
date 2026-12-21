// The use counted for a limit window nobody could read or measure: requests, never a percent. A count is no limit row,
// so nothing that ranks, forecasts or leads with limits ever sees one. lib/combine.mjs stores them as glance.counts.
import strings from './strings.json' with { type: 'json' };
import { format } from './format.mjs';
import { snapshotFresh } from './freshness.mjs';

const C = strings.counts;

/** The stored counts that still speak for the present, one provider's or every one. */
export const currentCounts = (combined, now, provider = null) => (Array.isArray(combined?.glance?.counts) ? combined.glance.counts : [])
  .filter(row => (provider === null || row.provider === provider) && snapshotFresh(Date.parse(row.checkedAt), now));

/** "37 requests". */
export const countText = row => row.count === 1 ? C.one : format(C.many, { count: row.count });

/** "on this computer, limit not read yet". `here` is the computer that shows it, and `names` maps the others. */
export function countNote(row, { here = null, names = {} } = {}) {
  const [host] = row.hosts;
  const where = row.hosts.length > 1 ? format(C.several, { count: row.hosts.length }) : host === here ? C.here : format(C.elsewhere, { name: names?.[host] ?? host });
  return format(row.seen ? C.seen : C.unread, { where });
}
