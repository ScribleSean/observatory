import rawPrices from './price-data.mjs';

const fields = ['input', 'cachedInput', 'cacheWrite', 'output'];
// Optional: the rate for a 1-hour cache write (the four fields' cacheWrite is the 5-minute one), and what the
// fast tier multiplies every rate by.
const optional = ['cacheWrite1h', 'fastMultiplier'];

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function loadPrices(raw) {
  if (!isPlainObject(raw)) throw new Error('Prices must be a plain object');
  if (Reflect.ownKeys(raw).some(key => !['source', 'checkedOn', 'models'].includes(key))) {
    throw new Error('Prices contain an unknown field');
  }
  if (!Object.hasOwn(raw, 'source') || typeof raw.source !== 'string' || !raw.source.startsWith('https://')) {
    throw new Error('Source must start with https://');
  }
  if (!Object.hasOwn(raw, 'checkedOn') || typeof raw.checkedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.checkedOn)) {
    throw new Error('Checked date must be a valid YYYY-MM-DD date');
  }
  const date = new Date(`${raw.checkedOn}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== raw.checkedOn) {
    throw new Error('Checked date must be a valid YYYY-MM-DD date');
  }
  if (!Object.hasOwn(raw, 'models') || !isPlainObject(raw.models) || Reflect.ownKeys(raw.models).length === 0) {
    throw new Error('Models must be a non-empty plain object');
  }
  // models: each model's current price. history: its dated periods, for pricing a request on its own date.
  const models = {}, history = {};
  for (const model of Reflect.ownKeys(raw.models)) {
    if (typeof model !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(model)) {
      throw new Error('Model id is invalid');
    }
    const entry = raw.models[model];
    if (!isPlainObject(entry)) throw new Error('Model prices must be a plain object');
    if (Reflect.ownKeys(entry).some(key => !fields.includes(key) && !optional.includes(key) && key !== 'changes') || fields.some(key => !Object.hasOwn(entry, key))) {
      throw new Error('Model prices must contain the four price fields and no unknown field');
    }
    const base = priceFields(entry, [...fields, ...optional]);
    // Dated changes, oldest first. Each applies from its date (UTC) on and names only what changed, so
    // requests before it keep the price they had. Prices are only ever added forward.
    const periods = [Object.freeze({ from: null, price: Object.freeze(base) })];
    const changes = entry.changes ?? [];
    if (!Array.isArray(changes)) throw new Error('Price changes must be a list');
    for (const change of changes) {
      if (!isPlainObject(change) || !validDate(change.from) || (periods.at(-1).from !== null && change.from <= periods.at(-1).from)) {
        throw new Error('A price change needs a date after the one before it');
      }
      const changed = priceFields(change, [...fields, ...optional], { allowFrom: true });
      if (!Object.keys(changed).length) throw new Error('A price change must change a price');
      periods.push(Object.freeze({ from: change.from, price: Object.freeze({ ...periods.at(-1).price, ...changed }) }));
    }
    models[model] = periods.at(-1).price;
    history[model] = Object.freeze(periods);
  }
  const table = { source: raw.source, checkedOn: raw.checkedOn, models: Object.freeze(models) };
  Object.defineProperty(table, 'history', { value: Object.freeze(history) });
  return Object.freeze(table);
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
}

function priceFields(entry, allowed, { allowFrom = false } = {}) {
  const copy = {};
  for (const key of Reflect.ownKeys(entry)) {
    if (key === 'changes' || (allowFrom && key === 'from')) continue;
    if (!allowed.includes(key)) throw new Error('Model prices must contain the four price fields and no unknown field');
    const value = entry[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Price must be a finite non-negative number');
    copy[key] = value;
  }
  return copy;
}

/**
 * The model's price on a day, or null for a model the table does not have. `day` is a local date such as
 * "2026-12-09", so a price changes at midnight where the days are counted. A time in ms is read as its UTC date.
 */
export function priceOn(model, day, table = prices) {
  if (!Object.hasOwn(table.models, model)) return null;
  const date = typeof day === 'string' ? day : new Date(day).toISOString().slice(0, 10);
  let price = null;
  for (const period of table.history[model]) if (period.from === null || period.from <= date) price = period.price;
  return price;
}

export const prices = loadPrices(rawPrices);

