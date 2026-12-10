import test from 'node:test';
import assert from 'node:assert/strict';
import { estimate, rates } from './api-estimate.mjs';
import { prices } from './price-table.mjs';
const model = { model:'gpt-6-astra',inputTokens:1000000,cacheReadTokens:1000000,cacheCreationTokens:0,outputTokens:1000000,totalTokens:3000000,inferred:false };
test('scenario keeps uncached, cached and output rates separate', () => assert.equal(estimate([model]).usd,61));
test('unknown and inferred models stay excluded', () => {
  assert.equal(estimate([{...model,inferred:true}]).usd,null);
  assert.equal(estimate([{...model,model:'unknown'}]).excluded,1);
});
test('inconsistent totals cannot be estimated', () => assert.equal(estimate([{...model,totalTokens:2}]).usd,null));

test('rates match the shared price table and are immutable', () => {
  assert.deepEqual(Object.keys(rates), Object.keys(prices.models));
  assert.equal(Object.getPrototypeOf(rates), null);
  assert.ok(Object.isFrozen(rates));
  for (const [id, price] of Object.entries(prices.models)) {
    assert.deepEqual(rates[id], [price.input, price.cachedInput, price.cacheWrite, price.output]);
    assert.ok(Object.isFrozen(rates[id]));
  }
});

test('checked date comes from the shared price table', () => {
  assert.equal(estimate([model]).checked, prices.checkedOn);
});

const claudeModel = {
  model: 'claude-opus-5-5',
  inputTokens: 1000000,
  cacheReadTokens: 1000000,
  cacheCreationTokens: 1000000,
  outputTokens: 1000000,
  totalTokens: 4000000,
  inferred: false,
};
const unpricedModel = { ...claudeModel, model: 'claude-sonnet-4-20250514' };

test('Claude pricing includes all four token classes', () => {
  const price = prices.models[claudeModel.model];
  const result = estimate([claudeModel]);
  assert.equal(result.usd, price.input + price.cachedInput + price.cacheWrite + price.output);
  assert.equal(result.parts.cacheWrites, price.cacheWrite);
});

test('an absent Claude model stays unpriced rather than zero', () => {
  const result = estimate([unpricedModel]);
  assert.equal(result.usd, null);
  assert.notEqual(result.usd, 0);
  assert.equal(result.parts, null);
  assert.equal(result.coveredTokens, 0);
  assert.equal(result.excluded, 1);
});

test('a total with an unpriced model is Unknown, with the priced part as a lower bound and the unpriced tokens counted', () => {
  const price = prices.models[claudeModel.model];
  const result = estimate([claudeModel, unpricedModel]);
  assert.equal(result.usd, null, 'leaving the unpriced model out would understate the total');
  assert.equal(result.parts, null);
  assert.equal(result.usdAtLeast, price.input + price.cachedInput + price.cacheWrite + price.output);
  assert.equal(result.unpricedTokens, unpricedModel.totalTokens);
  assert.equal(result.coveredTokens, claudeModel.totalTokens);
  assert.equal(result.excluded, 1);
});

test('a fully priced total is exact and has no lower bound or unpriced tokens', () => {
  const result = estimate([claudeModel]);
  assert.notEqual(result.usd, null);
  assert.equal(result.usdAtLeast, null);
  assert.equal(result.unpricedTokens, 0);
});

test('nothing priced leaves no lower bound, and an unpriced model with no readable total leaves its token count Unknown', () => {
  const result = estimate([unpricedModel]);
  assert.equal(result.usdAtLeast, null);
  assert.equal(result.unpricedTokens, unpricedModel.totalTokens);
  const unreadable = estimate([claudeModel, { ...unpricedModel, totalTokens: null }]);
  assert.equal(unreadable.usd, null);
  assert.notEqual(unreadable.usdAtLeast, null);
  assert.equal(unreadable.unpricedTokens, null);
});

test('prototype property names are excluded', () => {
  for (const name of ['__proto__', 'constructor']) {
    const result = estimate([{ ...model, model: name }]);
    assert.equal(result.usd, null);
    assert.equal(result.parts, null);
    assert.equal(result.coveredTokens, 0);
    assert.equal(result.excluded, 1);
  }
});

test('Codex daybreak models have a public API price', () => {
  const row = { model: 'gpt-daybreak-blue-latest', inferred: false, inputTokens: 1e6, cacheReadTokens: 1e6, cacheCreationTokens: 0, outputTokens: 1e6, totalTokens: 3e6 };
  // The current price (it changed on 2026-12-10, scripts/price-data.mjs).
  assert.equal(estimate([row]).usd, 5 + 0.5 + 30);
  assert.equal(estimate([{ ...row, model: 'gpt-daybreak-red-latest' }]).usd, 12.5 + 1.25 + 75);
});

test('Claude Opus 4.8 has a public API price, and a model with no public price makes the total Unknown', () => {
  const row = { model: 'claude-opus-4-8', inferred: false, inputTokens: 1e6, cacheReadTokens: 1e6, cacheCreationTokens: 1e6, outputTokens: 1e6, totalTokens: 4e6 };
  assert.equal(estimate([row]).usd, 5 + 0.5 + 6.25 + 25);
  const partial = estimate([row, { ...row, model: 'codex-auto-review' }]);
  assert.equal(partial.usd, null);
  assert.equal(partial.usdAtLeast, 5 + 0.5 + 6.25 + 25);
  assert.equal(partial.unpricedTokens, 4e6);
  assert.equal(partial.coveredTokens, 4e6);
  assert.equal(partial.excluded, 1);
});

test('a saved day is priced at the price of its own date, so a later price change does not reach back', () => {
  const row = { model: 'gpt-5.6', inferred: false, inputTokens: 1e6, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1e6, totalTokens: 2e6 };
  assert.equal(estimate([row], { date: '2026-12-01' }).usd, 4 + 20, 'before the change');
  assert.equal(estimate([row], { date: '2026-12-10' }).usd, 5 + 30, 'from the day of the change');
  assert.equal(estimate([row]).usd, 5 + 30, 'with no date, the current price');
});
