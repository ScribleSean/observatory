import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {privateFolder} from '../lib/private-folder.mjs';
import {estimate} from './api-estimate.mjs';
import {priceOn,prices} from './price-table.mjs';
import {TIME_ZONE} from '../lib/timezone.mjs';

// Claude Code deletes transcripts after 30 days by default, so each computer keeps
// its own daily token totals here for good. Only daily counts are kept, never log text.
export const ENGINES=['claude','codex'];
// The version of each engine's reader. Raise it when the reader comes to count a day differently, so a
// day an older reader over-counted is replaced by the new count even when that is smaller.
// Claude 1: a live log, a long line or uneven streamed chunks no longer drop requests.
// Codex 1: old compressed rollouts and the request ledger are counted.
export const READER_VERSIONS=Object.freeze({claude:1,codex:1});
const SCHEMA=`CREATE TABLE IF NOT EXISTS token_days (
  engine TEXT NOT NULL CHECK (engine IN ('claude','codex')),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  total INTEGER NOT NULL CHECK (total >= 0),
  day TEXT NOT NULL CHECK (length(day) <= 100000),
  PRIMARY KEY (engine, date)
) WITHOUT ROWID`;
// The last row a newer reader replaced with a smaller count, per engine and date, so a wrong heal can be undone.
const REPLACED=`CREATE TABLE IF NOT EXISTS token_days_replaced (
  engine TEXT NOT NULL CHECK (engine IN ('claude','codex')),
  date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  total INTEGER NOT NULL CHECK (total >= 0),
  day TEXT NOT NULL CHECK (length(day) <= 100000),
  version INTEGER NOT NULL,
  sources TEXT,
  replaced_at TEXT NOT NULL,
  PRIMARY KEY (engine, date)
) WITHOUT ROWID`;

export async function openTokenStore(dataFolder) {
  const folder=await privateFolder(dataFolder,'private-history');
  const db=new DatabaseSync(path.join(folder,'tokens.sqlite'));
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE;');
  db.exec(SCHEMA);
  db.exec(REPLACED);
  // A store from before days carried their reader version holds days from version 0.
  ensureColumn(db,'token_days','version INTEGER NOT NULL DEFAULT 0');
  // The hashed session files that fed a day. A day saved before they were kept has none, so it is never shrunk.
  ensureColumn(db,'token_days','sources TEXT');
  return db;
}

// Adds a column to an older store. Two processes can open one at the same moment, so the look and the change
// run in one write transaction, and a column another process added meanwhile counts as added.
export function ensureColumn(db,table,definition) {
  const name=definition.split(' ')[0];
  db.exec('BEGIN IMMEDIATE');
  try {
    if(!db.prepare(`PRAGMA table_info(${table})`).all().some(column=>column.name===name))
      try {db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);}
      catch(error) {if(!/duplicate column/i.test(error.message))throw error;}
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
}

const date=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
// Prices are applied when the days are shown, so a saved day follows the price table at its own date.
const unpriced=({apiEstimate:_day,...day})=>Array.isArray(day.models)?{...day,models:day.models.map(({apiEstimate:_model,...model})=>model)}:day;
const priced=day=>{
  if(!Array.isArray(day.models))return day;
  const on={date:date(day.date)?day.date:null};
  const models=day.models.map(model=>({...model,apiEstimate:dayEstimate([model],on)}));
  return {...day,models,apiEstimate:dayEstimate(day.models,on)};
};

const COUNTS=['inputTokens','cacheReadTokens','cacheCreationTokens','outputTokens','totalTokens'];
const PARTS=['input','cached','cacheWrites','output'];
// The rule of estimate() (scripts/api-estimate.mjs): usd is exact only when every model is priced. Otherwise
// it is Unknown, usdAtLeast keeps the priced part (null when nothing was priced) and unpricedTokens counts the
// tokens left out (Unknown when one cannot be read).
function finish({usd,parts,coveredTokens,excluded,unpricedTokens}) {
  const exact=coveredTokens>0 && excluded===0;
  return {usd:exact?usd:null,parts:exact?parts:null,usdAtLeast:!exact && coveredTokens?usd:null,
    unpricedTokens,coveredTokens,excluded,checked:prices.checkedOn};
}
// What a result priced, whether or not it was exact.
const pricedPart=result=>result.usd ?? result.usdAtLeast ?? 0;
// A model row's counts may say how much of them ran in the fast tier (`fast`, a Codex day's). That part is
// multiplied by the model's fast multiplier, as the ledger prices a fast request (scripts/ledger.mjs priceAt).
// Everything else is estimate()'s standard price.
export function modelEstimate(model,on={date:null}) {
  const fast=model.fast;
  if(fast===null || typeof fast!=='object' || !COUNTS.every(key=>Number.isSafeInteger(fast[key]) && fast[key]>=0 && fast[key]<=model[key]))
    return estimate([model],on);
  const standard=estimate([{...model,...Object.fromEntries(COUNTS.map(key=>[key,model[key]-fast[key]]))}],on);
  const quick=estimate([{model:model.model,inferred:model.inferred,...fast}],on);
  if(standard.excluded || quick.excluded)return estimate([{...model,inferred:true}],on);
  const price=(on.date?priceOn(model.model,on.date):null) ?? prices.models[model.model];
  const multiplier=price?.fastMultiplier ?? 1;
  return finish({usd:pricedPart(standard)+pricedPart(quick)*multiplier,
    parts:Object.fromEntries(PARTS.map(key=>[key,(standard.parts?.[key] ?? 0)+(quick.parts?.[key] ?? 0)*multiplier])),
    coveredTokens:standard.coveredTokens+quick.coveredTokens,excluded:0,unpricedTokens:0});
}
// estimate() for model rows that may carry a fast part, with the same rule and shape.
export function dayEstimate(models,on={date:null}) {
  const each=models.map(model=>modelEstimate(model,on));
  return finish({usd:each.reduce((sum,part)=>sum+pricedPart(part),0),
    parts:Object.fromEntries(PARTS.map(key=>[key,each.reduce((sum,part)=>sum+(part.parts?.[key] ?? 0),0)])),
    coveredTokens:each.reduce((sum,part)=>sum+part.coveredTokens,0),excluded:each.reduce((sum,part)=>sum+part.excluded,0),
    unpricedTokens:each.some(part=>part.unpricedTokens===null)?null:each.reduce((sum,part)=>sum+part.unpricedTokens,0)});
}

const localDate=new Intl.DateTimeFormat('en-CA',{timeZone:TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit'});
// A day read now replaces the saved one unless it counts fewer tokens, which happens once some of that
// day's logs are deleted. A newer reader may still replace it with a smaller count, so a day an older reader
// over-counted heals, but only when that day has all of its logs:
// - it is after the date of the oldest log still on disk (oldestLogAt, in ms), since a tool's cleanup deletes
//   the oldest logs first, and
// - every session file that fed it is still there (sources: byDate, the hashed files that fed each date, and
//   present, those on disk now), since a file, a folder or a whole root can go out of order.
// A day's file ids are kept comma separated. A day fed by more than SOURCES_CAP files, or by none that were listed,
// keeps no list, so it never shrinks. The cap keeps the row small.
// The row a heal replaces is kept in token_days_replaced. An older reader never replaces a newer one's day.
// Returns every saved day for the engine, oldest first.
// The most session files a saved day lists, 12 hex characters each (scripts/token-roots.mjs), about 52 kB.
export const SOURCES_CAP=4000;
const FILE_ID=/^[0-9a-f]{12}$/;

export function keepTokenDays(db,engine,days,{version=READER_VERSIONS[engine],oldestLogAt=null,sources=null}={}) {
  if(!ENGINES.includes(engine))throw Error('Unknown token engine');
  const saved=db.prepare('SELECT total,version,day,sources FROM token_days WHERE engine=? AND date=?');
  const write=db.prepare('INSERT OR REPLACE INTO token_days (engine,date,total,day,version,sources) VALUES (?,?,?,?,?,?)');
  const keep=db.prepare('INSERT OR REPLACE INTO token_days_replaced (engine,date,total,day,version,sources,replaced_at) VALUES (?,?,?,?,?,?,?)');
  const edge=Number.isFinite(oldestLogAt)?localDate.format(new Date(oldestLogAt)):null;
  const fileIds=text=>{
    // An empty list shows nothing about which files fed the day, so it counts as no list.
    const list=text===''?[]:text.split(',');
    return list.length>0 && list.length<=SOURCES_CAP && list.every(id=>FILE_ID.test(id))?list:null;
  };
  const fed=date=>sources?.byDate?.get(date) ?? new Set();
  const present=sources?.present ?? null;
  db.exec('BEGIN');
  try {
    for(const day of days) {
      if(!date(day?.date) || !Number.isSafeInteger(day.totalTokens) || day.totalTokens<0)continue;
      const prior=saved.get(engine,day.date);
      if(prior && prior.version>version)continue;
      const before=prior && typeof prior.sources==='string'?fileIds(prior.sources):null;
      if(prior && prior.total>day.totalTokens) {
        const whole=prior.version<version && edge!==null && day.date>edge && before!==null && present!==null && before.every(id=>present.has(id));
        if(!whole)continue;
        keep.run(engine,day.date,prior.total,prior.day,prior.version,prior.sources,new Date().toISOString());
      }
      // The files that fed the day so far stay with it. Unknown files, now or before, or too many, leave it unknown.
      const known=present===null || (prior && before===null)?null:[...new Set([...(before ?? []),...fed(day.date)])];
      const after=known===null || known.length===0 || known.length>SOURCES_CAP || !known.every(id=>FILE_ID.test(id))?null:known.sort((a,b)=>a.localeCompare(b)).join(',');
      write.run(engine,day.date,day.totalTokens,JSON.stringify(unpriced(day)),version,after);
    }
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  return db.prepare('SELECT day FROM token_days WHERE engine=? ORDER BY date').all(engine).map(row=>priced(JSON.parse(row.day)));
}
