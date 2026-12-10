// The dashboard contract: metrics, dims, kinds and roles agree, and the fictional fixture has
// the shape lib/r2-shape.mjs describes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LEDGER_HISTORY_SCHEMA, LEDGER_HISTORY_BUDGET } from '../lib/r2-shape.mjs';
import { ROLES, KIND_ROLES, TITLE_ALIASES } from '../lib/roles.mjs';
import { METRICS, METRIC_DIMS, DIMS } from '../lib/r2-blocks.mjs';
import { sampleR2Combined } from '../lib/sample-r2.mjs';
import { WORK_KINDS } from '../lib/ledger-shape.mjs';

const NOW = Date.parse('2026-11-18T15:00:00Z');

test('every metric names only dims the catalog knows, and every kind maps to a known role', () => {
  assert.deepEqual(Object.keys(METRIC_DIMS).sort(), [...METRICS].sort());
  for (const dims of Object.values(METRIC_DIMS)) for (const dim of dims) assert.ok(DIMS.includes(dim), dim);
  for (const [kind, role] of Object.entries(KIND_ROLES)) { assert.ok(WORK_KINDS.includes(kind), kind); assert.ok(ROLES.includes(role), role); }
  for (const role of Object.values(TITLE_ALIASES)) assert.ok(ROLES.includes(role), role);
});

test('the fixture is fictional, deterministic and shaped like lib/r2-shape.mjs', () => {
  const combined = sampleR2Combined(NOW);
  assert.deepEqual(sampleR2Combined(NOW), combined);
  const history = combined.view.ledgerHistory;
  assert.deepEqual(history.map(row => row.host), ['Mac', 'Windows', 'Linux']);
  assert.equal(new Set(history.map(row => row.firstDate)).size, 3, 'each computer starts its history on a different date');
  for (const row of history) {
    assert.equal(row.schema, LEDGER_HISTORY_SCHEMA);
    assert.ok(Buffer.byteLength(JSON.stringify(row)) <= LEDGER_HISTORY_BUDGET, `${row.host} fits the history budget`);
    for (const day of row.days) {
      assert.match(day.date, /^\d{4}-\d{2}-\d{2}$/);
      if (day.status === 'unavailable') { assert.equal(day.apiUsd, null); continue; }
      // A day with a model that has no price adds up to its priced part, and its unpriced session adds nothing.
      const listed = day.sessions.reduce((total, session) => total + (session.apiUsd ?? 0), 0);
      assert.ok(Math.abs(listed - (day.apiUsd ?? day.apiUsdAtLeast)) < 0.05, `${row.host} ${day.date} sessions add up to the day`);
      if (day.apiUsd === null) assert.ok(day.unpricedTokens > 0 && day.models.some(model => model.apiUsd === null), `${row.host} ${day.date} names its unpriced model`);
      assert.ok(day.ship.onMain <= day.ship.commits);
      for (const session of day.sessions) {
        assert.match(session.id, /^[0-9a-f]{12}$/);
        if (row.host === 'Linux') { assert.equal(session.title, null); assert.equal(session.origin, 'headless'); }
      }
    }
  }
  assert.ok(history.some(row => row.days.some(day => day.status === 'unavailable')), 'one day is Unknown');
  assert.ok(combined.devices.some(device => device.stale), 'one computer is stale');
  assert.ok(combined.view.grokLimits.requests.days.some(day => day.count === null), 'one Grok day has no count');
});
