import { priceOn, prices } from './price-table.mjs';

export const rates = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(
  Object.entries(prices.models).map(([model, price]) => [
    model, Object.freeze([price.input, price.cachedInput, price.cacheWrite, price.output]),
  ]),
)));
// Saved daily totals, priced at the price of their date (`date`, a local "YYYY-MM-DD"), or at the current price
// with no date. A day's totals do not say which cache writes were 1-hour writes or which requests ran in the fast
// tier, so they are priced at the standard cache write and speed. The ledger prices each request and has both.
export function estimate(models, {date = null} = {}) {
  let usd = 0, coveredTokens = 0, excluded = 0;
  const parts = {input:0, cached:0, cacheWrites:0, output:0};
  for (const m of models) {
    const price = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) ? priceOn(m.model, date) : null;
    const r = !Object.hasOwn(rates, m.model) ? null : price ? [price.input, price.cachedInput, price.cacheWrite, price.output] : rates[m.model];
    const counts = [m.inputTokens, m.cacheReadTokens, m.cacheCreationTokens, m.outputTokens];
    if (!r || m.inferred || typeof m.totalTokens !== 'number' || !Number.isFinite(m.totalTokens) || m.totalTokens < 0 || counts.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0) ||
      Math.abs(counts.reduce((a,b) => a+b,0) - m.totalTokens) > 1) { excluded++; continue; }
    usd += counts.reduce((total,n,i) => total+n*r[i],0) / 1e6;
    Object.keys(parts).forEach((key,i)=>{parts[key]+=counts[i]*r[i]/1e6;});
    coveredTokens += m.totalTokens;
  }
  return { usd: coveredTokens ? usd : null, parts:coveredTokens?parts:null, coveredTokens, excluded, checked: prices.checkedOn };
}
