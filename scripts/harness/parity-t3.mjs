// Read-only comparison of this computer's token counts with another usage tool's saved day summary, for the
// same days and time zone. A development check, not part of the app. Run it with the Observatory checkout as
// the folder: node scripts/harness/parity-t3.mjs [--summary <file>] [--json] [--days <n>]
// The summary is a usage-summary-cache-v1.json file whose entries hold day buckets of
// {day, provider, model, totals: {uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens}, sessions}.
// It reads Claude Code and Codex transcripts through the ledger adapters, whatever the settings file says,
// and prints counts, dates and model ids only. It writes nothing.
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {readLedgerSources} from '../sources/index.mjs';
import {memoryCache} from '../sources/parse-cache.mjs';
import {priced} from '../ledger.mjs';
import {dayKey} from '../read-projects.mjs';
import {dateFloorMs} from '../ledger-history.mjs';

const CHANNELS=['input','cacheRead','cacheWrite','output'];
const sum=values=>values.reduce((a,b)=>a+b,0);
const empty=()=>({input:0,cacheRead:0,cacheWrite:0,output:0,total:0,usd:0,unpriced:0});
const add=(into,values)=>{CHANNELS.forEach((key,index)=>{into[key]+=values[index];});into.total+=sum(values);};

/** The summary's day buckets as {provider -> day -> model -> counts}, with its window and time zone. */
export function summaryRows(raw) {
  const entry=raw?.entries?.find(item=>item?.summary?.buckets) ?? null;
  if(!entry)throw Error('The summary file holds no day buckets');
  const {summary}=entry,rows=new Map();
  for(const bucket of summary.buckets) {
    const totals=bucket.totals ?? {};
    const values=[totals.uncachedInputTokens,totals.cachedInputTokens,totals.cacheCreationTokens,totals.outputTokens].map(value=>Number.isSafeInteger(value)?value:0);
    const key=`${bucket.provider}\0${bucket.day}\0${bucket.model}`;
    const row=rows.get(key) ?? {provider:bucket.provider,day:bucket.day,model:bucket.model,...empty()};
    add(row,values);row.usd+=Number.isFinite(bucket.costUsd)?bucket.costUsd:0;rows.set(key,row);
  }
  return {timeZone:summary.timeZone,sinceDay:summary.sinceDay,untilDay:summary.untilDay,rows:[...rows.values()]};
}

/** Observatory's requests in the same shape: one row per provider, day and model, deduplicated as the ledger does. */
export function ledgerRows(tools,{timeZone,sinceDay,untilDay}) {
  const rows=new Map(),sessions=new Map();
  for(const tool of tools) {
    if(tool.status!=='ok')continue;
    for(const [session,requests] of priced(tool.sessions)) for(const request of requests) {
      const day=dayKey(request.at,timeZone);
      if(day<sinceDay || day>untilDay)continue;
      const key=`${tool.source.id}\0${day}\0${request.model}`;
      const row=rows.get(key) ?? {provider:tool.source.id,day,model:request.model,...empty()};
      add(row,request.values);
      if(request.usd===null)row.unpriced+=sum(request.values);else row.usd+=request.usd;
      rows.set(key,row);
      const own=sessions.get(tool.source.id) ?? new Set();own.add(session.id);sessions.set(tool.source.id,own);
    }
  }
  return {rows:[...rows.values()],sessions:Object.fromEntries([...sessions].map(([id,set])=>[id,set.size]))};
}

/** Deltas by provider, and the largest by day and model. Positive means Observatory counted more. */
export function compare(theirs,ours,{top=15}={}) {
  const key=row=>`${row.provider}\0${row.day}\0${row.model}`;
  const all=new Map();
  for(const row of theirs)all.set(key(row),{provider:row.provider,day:row.day,model:row.model,theirs:row.total,ours:0,theirsUsd:row.usd,oursUsd:0,unpriced:0});
  for(const row of ours) {
    const entry=all.get(key(row)) ?? {provider:row.provider,day:row.day,model:row.model,theirs:0,ours:0,theirsUsd:0,oursUsd:0,unpriced:0};
    entry.ours=row.total;entry.oursUsd=row.usd;entry.unpriced=row.unpriced;all.set(key(row),entry);
  }
  const providers=new Map();
  for(const entry of all.values()) {
    const total=providers.get(entry.provider) ?? {provider:entry.provider,theirs:0,ours:0,theirsUsd:0,oursUsd:0,unpriced:0,days:new Map()};
    total.theirs+=entry.theirs;total.ours+=entry.ours;total.theirsUsd+=entry.theirsUsd;total.oursUsd+=entry.oursUsd;total.unpriced+=entry.unpriced;
    const day=total.days.get(entry.day) ?? {theirs:0,ours:0};day.theirs+=entry.theirs;day.ours+=entry.ours;total.days.set(entry.day,day);
    providers.set(entry.provider,total);
  }
  const share=(ours,theirs)=>theirs?(ours-theirs)/theirs:ours?Infinity:0;
  return {
    providers:[...providers.values()].map(({days,...row})=>({...row,delta:row.ours-row.theirs,share:share(row.ours,row.theirs),
      daysOff:[...days].filter(([,day])=>Math.abs(share(day.ours,day.theirs))>0.005).length,days:days.size})),
    largest:[...all.values()].map(entry=>({...entry,delta:entry.ours-entry.theirs})).sort((a,b)=>Math.abs(b.delta)-Math.abs(a.delta)).slice(0,top),
  };
}

const billions=value=>`${(value/1e9).toFixed(3)}B`;
const percent=value=>Number.isFinite(value)?`${(value*100).toFixed(2)}%`:'new';

async function main() {
  const args=process.argv.slice(2);
  const at=flag=>{const index=args.indexOf(flag);return index>=0?args[index+1]:null;};
  const file=at('--summary') ?? path.join(homedir(),'.t3','userdata','usage-summary-cache-v1.json');
  const summary=summaryRows(JSON.parse(readFileSync(file,'utf8')));
  const window={timeZone:summary.timeZone,sinceDay:summary.sinceDay,untilDay:summary.untilDay};
  const days=Number(at('--days'));
  if(Number.isInteger(days) && days>0) {
    const since=new Date(`${window.untilDay}T12:00:00Z`);since.setUTCDate(since.getUTCDate()-days+1);
    window.sinceDay=since.toISOString().slice(0,10);
  }
  const started=Date.now();
  const read=await readLedgerSources({config:{sources:{claudeCode:true,codex:true}},home:homedir(),cache:memoryCache(),saveCache:false,
    since:dateFloorMs(window.sinceDay)});
  const ours=ledgerRows(read.tools,window);
  const theirs=summary.rows.filter(row=>row.day>=window.sinceDay && row.day<=window.untilDay);
  const result={window,readSeconds:Math.round((Date.now()-started)/1000),
    unavailable:read.tools.filter(tool=>tool.status!=='ok').map(tool=>({tool:tool.source.id,reason:tool.reason ?? null})),
    sessions:ours.sessions,...compare(theirs,ours.rows)};
  if(args.includes('--json')) {console.log(JSON.stringify(result,null,2));return;}
  console.log(`Window ${window.sinceDay}..${window.untilDay} in ${window.timeZone}, read in ${result.readSeconds}s`);
  for(const row of result.unavailable)console.log(`UNAVAILABLE ${row.tool} (${row.reason})`);
  for(const row of result.providers)
    console.log(`${row.provider.padEnd(12)} theirs ${billions(row.theirs)}  ours ${billions(row.ours)}  delta ${percent(row.share)}  days over 0.5%: ${row.daysOff} of ${row.days}`+
      `  cost theirs $${row.theirsUsd.toFixed(0)} ours $${row.oursUsd.toFixed(0)} (+ ${billions(row.unpriced)} unpriced)`);
  console.log('Sessions (ours):',JSON.stringify(result.sessions));
  console.log('Largest day and model deltas:');
  for(const row of result.largest)console.log(`  ${row.day} ${row.provider} ${row.model}: theirs ${row.theirs} ours ${row.ours} (${row.delta>0?'+':''}${row.delta})`);
}

if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main();
