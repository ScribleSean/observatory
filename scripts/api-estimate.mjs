import { priceOn, prices } from './price-table.mjs';

export const rates = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(
  Object.entries(prices.models).map(([model, price]) => [
    model, Object.freeze([price.input, price.cachedInput, price.cacheWrite, price.output]),
  ]),
)));
// Saved daily totals, priced at the price of their date (`date`, a local "YYYY-MM-DD"), or at the current price
// with no date. A day's totals do not say which cache writes were 1-hour writes or which requests ran in the fast
// tier, so they are priced at the standard cache write and speed. The ledger prices each request and has both.
// The total is exact only when every model is priced. Otherwise usd is Unknown, usdAtLeast keeps the priced part as
// a lower bound (null when nothing was priced) and unpricedTokens counts the tokens left out (Unknown when a left
// out model's total cannot be read).
export function estimate(models, {date = null} = {}) {
  let usd = 0, coveredTokens = 0, excluded = 0, unpricedTokens = 0;
  const parts = {input:0, cached:0, cacheWrites:0, output:0};
  for (const m of models) {
    const price = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? priceOn(m.model, date) : null;
    const r = !Object.hasOwn(rates, m.model) ? null : price ? [price.input, price.cachedInput, price.cacheWrite, price.output] : rates[m.model];
    const counts = [m.inputTokens, m.cacheReadTokens, m.cacheCreationTokens, m.outputTokens];
    const total = typeof m.totalTokens === 'number' && Number.isFinite(m.totalTokens) && m.totalTokens >= 0 ? m.totalTokens : null;
    if (!r || m.inferred || total === null || counts.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0) ||
      Math.abs(counts.reduce((a,b) => a+b,0) - total) > 1) {
      excluded++;
      unpricedTokens = unpricedTokens === null || total === null ? null : unpricedTokens + total;
      continue;
    }
    usd += counts.reduce((sum,n,i) => sum+n*r[i],0) / 1e6;
    Object.keys(parts).forEach((key,i)=>{parts[key]+=counts[i]*r[i]/1e6;});
    coveredTokens += total;
  }
  const exact = coveredTokens > 0 && excluded === 0;
  return { usd: exact ? usd : null, parts: exact ? parts : null, usdAtLeast: !exact && coveredTokens ? usd : null,
    unpricedTokens, coveredTokens, excluded, checked: prices.checkedOn };
}
