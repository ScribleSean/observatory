import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import rawPrices from './price-data.mjs';
import { loadPrices, priceOn, prices } from './price-table.mjs';

const entry = () => ({ input: 1, cachedInput: 0, cacheWrite: 2, output: 3 });
const fixture = () => ({ source: 'https://example.com/prices', checkedOn: '2026-10-14', models: { synthetic: entry() } });

// The shipped data with each model's dated changes applied: the current price.
const current = raw => ({ ...raw, models: Object.fromEntries(Object.entries(raw.models).map(([model, { changes = [], ...base }]) =>
  [model, changes.reduce((price, { from: _from, ...changed }) => ({ ...price, ...changed }), base)])) });

test('accepts the shipped price data', () => {
  assert.deepEqual(loadPrices(rawPrices), current(rawPrices));
  assert.deepEqual(prices, current(rawPrices));
});

const invalidCases = [
  ['null root', () => null],
  ['primitive root', () => 'prices'],
  ['array root', () => []],
  ['class root', () => new (class Prices {})()],
  ['custom root prototype', () => Object.create({})],
  ['unknown top-level key', value => ({ ...value, extra: true })],
  ['symbol top-level key', value => ({ ...value, [Symbol()]: true })],
  ['missing source', value => { delete value.source; return value; }],
  ['non-string source', value => ({ ...value, source: 1 })],
  ['non-https source', value => ({ ...value, source: 'http://example.com' })],
  ['missing date', value => { delete value.checkedOn; return value; }],
  ['non-string date', value => ({ ...value, checkedOn: 1 })],
  ['bad date format', value => ({ ...value, checkedOn: '2026-2-01' })],
  ['impossible date', value => ({ ...value, checkedOn: '2026-02-30' })],
  ['non-leap date', value => ({ ...value, checkedOn: '1900-02-29' })],
  ['missing models', value => { delete value.models; return value; }],
  ['null models', value => ({ ...value, models: null })],
  ['empty models', value => ({ ...value, models: {} })],
  ['array models', value => ({ ...value, models: [] })],
  ['class models', value => ({ ...value, models: new (class Models {})() })],
  ['empty model id', value => ({ ...value, models: { '': entry() } })],
  ['model id with slash', value => ({ ...value, models: { 'synthetic/model': entry() } })],
  ['uppercase model id', value => ({ ...value, models: { Synthetic: entry() } })],
  ['symbol model id', value => ({ ...value, models: { [Symbol()]: entry() } })],
  ['null model entry', value => ({ ...value, models: { synthetic: null } })],
  ['array model entry', value => ({ ...value, models: { synthetic: [] } })],
  ['class model entry', value => ({ ...value, models: { synthetic: new (class Entry {})() } })],
  ['unknown model field', value => { value.models.synthetic.extra = 0; return value; }],
  ['symbol model field', value => { value.models.synthetic[Symbol()] = 0; return value; }],
  ...['input', 'cachedInput', 'cacheWrite', 'output'].map(field => [
    `missing ${field}`, value => { delete value.models.synthetic[field]; return value; },
  ]),
  ...[NaN, Infinity, -Infinity, -1, '1', null, undefined].map(price => [
    `invalid price ${String(price)}`, value => { value.models.synthetic.input = price; return value; },
  ]),
];
for (const [name, invalid] of invalidCases) {
  test(`rejects ${String(name)}`, () => {
    assert.throws(() => loadPrices(invalid(fixture())), Error);
  });
}

test('accepts null prototypes and leap dates and freezes an independent copy', () => {
  const raw = Object.assign(Object.create(null), fixture(), { checkedOn: '2000-02-29' });
  raw.models = Object.assign(Object.create(null), { synthetic: Object.assign(Object.create(null), entry()) });
  const loaded = loadPrices(raw);
  assert.ok(Object.isFrozen(loaded));
  assert.ok(Object.isFrozen(loaded.models));
  assert.ok(Object.isFrozen(loaded.models.synthetic));
  assert.notEqual(loaded, raw);
  assert.notEqual(loaded.models, raw.models);
  assert.notEqual(loaded.models.synthetic, raw.models.synthetic);
  raw.models.synthetic.input = 9;
  assert.equal(loaded.models.synthetic.input, 1);
  assert.equal(loaded.models.synthetic.cachedInput, 0);
  assert.throws(() => { loaded.models.synthetic.input = 8; }, TypeError);
});

test('all fixture models are priced or deliberately unpriced', () => {
  const deliberatelyUnpriced = new Set([
    'claude-sonnet-4-20250514',
    'claude-sonnet-4',
    'claude-opus-4-1-20250805',
  ]);
  const scripts = new URL('./', import.meta.url);
  const names = new Set();
  for (const file of fs.readdirSync(scripts).filter(name => name.endsWith('.test.mjs'))) {
    const text = fs.readFileSync(new URL(file, scripts), 'utf8');
    for (const match of text.matchAll(/\b(?:gpt-[0-9][a-z0-9.-]*|claude-(?:opus|sonnet|haiku|fable)-[a-z0-9.-]*)/g)) {
      names.add(match[0].replace(/[-.]+$/, ''));
    }
  }
  const missing = [...names].filter(name => !Object.hasOwn(prices.models, name) && !deliberatelyUnpriced.has(name)).sort((a, b) => a.localeCompare(b));
  assert.deepEqual(missing, [], `Unpriced fixture models: ${missing.join(', ')}`);
});

test('a model may give a 1-hour cache write rate and a fast multiplier, and the ledger prices them', async () => {
  const {priced} = await import('./ledger.mjs');
  const base = {key: 'a', at: 0, model: 'claude-opus-5-5', values: [1_000_000, 0, 1_000_000, 0], agent: null};
  const price = request => [...priced([{id: 's', first: 0, requests: [request]}]).values()][0][0].usd;
  // Opus 5.5: $4 input, $5 a 5-minute write, $8 a 1-hour write, fast at 2x.
  assert.equal(price(base), 9);
  assert.equal(price({...base, cacheWrite1h: 1_000_000}), 12);
  assert.equal(price({...base, cacheWrite1h: 1_000_000, speed: 'fast'}), 24);
  assert.throws(() => loadPrices({source: 'https://example.com', checkedOn: '2026-01-01', models: {m: {input: 1, cachedInput: 1, cacheWrite: 1, output: 1, fastMultiplier: -1}}}));
  assert.equal(loadPrices({source: 'https://example.com', checkedOn: '2026-01-01', models: {m: {input: 1, cachedInput: 1, cacheWrite: 1, output: 1, cacheWrite1h: 2}}}).models.m.cacheWrite1h, 2);
});

test('a dated price change applies from its date on, and requests before it keep the old price', async () => {
  const table = loadPrices({source: 'https://example.com', checkedOn: '2026-12-10', models: {m: {input: 4, cachedInput: 0, cacheWrite: 0, output: 20,
    changes: [{from: '2026-12-10', input: 5, output: 30}]}}});
  assert.deepEqual([table.models.m.input, table.models.m.output], [5, 30], 'the current price is the latest');
  assert.deepEqual(table.history.m.map(period => [period.from, period.price.input]), [[null, 4], ['2026-12-10', 5]]);
  for (const bad of [[{from: '2026-12-10'}], [{from: 'soon', input: 1}], [{from: '2026-12-10', input: 1}, {from: '2026-12-01', input: 2}], [{from: '2026-12-10', input: -1}]])
    assert.throws(() => loadPrices({source: 'https://example.com', checkedOn: '2026-12-10', models: {m: {input: 4, cachedInput: 0, cacheWrite: 0, output: 20, changes: bad}}}));
  const {priced} = await import('./ledger.mjs');
  const request = at => ({key: `k${at}`, at, model: 'gpt-5.6', values: [1_000_000, 0, 0, 1_000_000], agent: null});
  const price = at => [...priced([{id: 's', first: 0, requests: [request(at)]}]).values()][0][0].usd;
  assert.equal(price(Date.parse('2026-12-01T12:00:00Z')), 24);
  assert.equal(price(Date.parse('2026-12-11T12:00:00Z')), 35);
  // A price changes at midnight in the dashboard's time zone, the day a request is counted on.
  const local = at => [...priced([{id: 's', first: 0, requests: [request(at)]}], 'America/New_York').values()][0][0].usd;
  assert.equal(local(Date.parse('2026-12-10T03:00:00Z')), 24, '10 PM on Dec 9 in New York is still Dec 9');
  assert.equal(local(Date.parse('2026-12-10T06:00:00Z')), 35);
  assert.equal(priceOn('gpt-5.6', '2026-12-09').input, 4, 'a day can be given as a date');
});
