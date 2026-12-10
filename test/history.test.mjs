import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,readdir,readFile,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {buildSnapshot,collect} from '../scripts/collect.mjs';
import {collectClaudeUsage} from '../scripts/read-claude-usage.mjs';
import {openTokenStore,keepTokenDays} from '../scripts/token-store.mjs';
import {combine} from '../lib/combine.mjs';
import {activityView} from '../lib/view-activity.mjs';
import {withFolder,testConfig} from './helpers.mjs';

const DAY=86400000;
const usage=(input,output)=>({input_tokens:input,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:output});
const reply=(id,timestamp,values)=>JSON.stringify({type:'assistant',timestamp,requestId:`r-${id}`,
  message:{role:'assistant',id:`m-${id}`,model:'claude-sonnet-4-20250514',usage:values,content:'synthetic'}})+'\n';
const quiet={screenTime:false,codex:false,codexLimits:false,claudeCode:true,claudeLimits:false};

async function folderBytes(folder) {
  let total=0;
  for(const entry of await readdir(folder,{withFileTypes:true})) {
    const full=path.join(folder,entry.name);
    total+=entry.isDirectory()?await folderBytes(full):(await stat(full)).size;
  }
  return total;
}

test('a day whose Claude Code logs were deleted keeps its tokens from the saved daily totals',t=>withFolder(async folder=>{
  const claude=path.join(folder,'claude'),data=path.join(folder,'data');
  await mkdir(path.join(claude,'projects','fictional'),{recursive:true});
  const old=path.join(claude,'projects','fictional','old.jsonl');
  await writeFile(old,reply('a','2026-09-20T15:00:00Z',usage(1000,200)));
  await writeFile(path.join(claude,'projects','fictional','new.jsonl'),reply('b','2026-10-20T15:00:00Z',usage(300,40)));
  const config=testConfig(data,{sources:quiet});
  const readers={claudeCode:()=>collectClaudeUsage(claude)};
  const run=async(at,keep)=>{
    const store=keep?await openTokenStore(data):null;
    try {
      const {data:snapshot}=await buildSnapshot(config,readers,{now:new Date(at),keepDays:store?(engine,days)=>keepTokenDays(store,engine,days):null});
      return Object.fromEntries(snapshot.providerTokenSources[0].days.map(day=>[day.date,day.totalTokens]));
    } finally {store?.close();}
  };
  const before=await run('2026-10-21T12:00:00Z',true);
  assert.deepEqual(before,{'2026-09-20':1200,'2026-10-20':340});
  await rm(old);
  const withoutStore=await run('2026-10-21T12:05:00Z',false);
  const withStore=await run('2026-10-21T12:05:00Z',true);
  t.diagnostic(`before deletion: ${JSON.stringify(before)}`);
  t.diagnostic(`after deletion, logs only: ${JSON.stringify(withoutStore)}`);
  t.diagnostic(`after deletion, with saved totals: ${JSON.stringify(withStore)}`);
  assert.deepEqual(withoutStore,{'2026-10-20':340});
  assert.deepEqual(withStore,before);
}));

test('a saved day is replaced only by a count at least as large, and prices follow the current table',()=>withFolder(async folder=>{
  const store=await openTokenStore(folder);
  try {
    const model=(totalTokens,apiEstimate)=>({model:'claude-sonnet-4-20250514',inputTokens:totalTokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens,requestCount:1,...(apiEstimate?{apiEstimate}:{})});
    const day=(date,totalTokens)=>({date,inputTokens:totalTokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens,requestCount:1,
      models:[model(totalTokens,{usd:999})],apiEstimate:{usd:999}});
    keepTokenDays(store,'claude',[day('2026-10-01',100),day('2026-10-02',50)]);
    const kept=keepTokenDays(store,'claude',[day('2026-10-01',40),day('2026-10-02',80)]);
    assert.deepEqual(kept.map(row=>[row.date,row.totalTokens]),[['2026-10-01',100],['2026-10-02',80]]);
    assert.ok(kept.every(row=>row.apiEstimate.usd!==999 && row.models[0].apiEstimate.usd!==999));
    assert.deepEqual(keepTokenDays(store,'codex',[]),[]);
    assert.throws(()=>keepTokenDays(store,'other',[]),/Unknown token engine/);
  } finally {store.close();}
}));

test('a newer reader version replaces a saved day even when smaller, and the same version keeps the larger',()=>withFolder(async folder=>{
  const {DatabaseSync}=await import('node:sqlite');
  const day=(date,totalTokens)=>({date,inputTokens:totalTokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens,requestCount:1});
  const totals=rows=>rows.map(row=>[row.date,row.totalTokens]);
  // A store written before days carried the reader version that produced them.
  await mkdir(path.join(folder,'private-history'),{recursive:true,mode:0o700});
  const old=new DatabaseSync(path.join(folder,'private-history','tokens.sqlite'));
  old.exec(`CREATE TABLE token_days (engine TEXT NOT NULL CHECK (engine IN ('claude','codex')),
    date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    total INTEGER NOT NULL CHECK (total >= 0), day TEXT NOT NULL CHECK (length(day) <= 100000), PRIMARY KEY (engine, date)) WITHOUT ROWID`);
  old.prepare('INSERT INTO token_days VALUES (?,?,?,?)').run('codex','2026-10-01',900,JSON.stringify(day('2026-10-01',900)));
  old.close();
  const store=await openTokenStore(folder);
  // The oldest log still on disk was last written on 2026-09-01, so a later day has all its logs while the
  // folders that fed it remain.
  const oldestLogAt=Date.parse('2026-09-01T16:00:00Z');
  const fed=(date,ids,present=ids)=>({byDate:new Map([[date,new Set(ids)]]),present:new Set(present)});
  try {
    keepTokenDays(store,'codex',[day('2026-09-01',900)],{version:0,sources:fed('2026-09-01',['00000000000a'])});
    keepTokenDays(store,'codex',[day('2026-10-02',800)],{version:0,sources:fed('2026-10-02',['00000000000a','00000000000b'])});
    // A day saved before its folders were kept cannot show it has all its logs, so it keeps the larger count.
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-01',300)],{version:1,oldestLogAt,sources:fed('2026-10-01',['00000000000a'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',800]]);
    // A day an older reader over-counted heals once a newer reader reads it with all its folders.
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-02',300)],{version:1,oldestLogAt,sources:fed('2026-10-02',['00000000000a','00000000000b'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',300]]);
    // A day at the edge may have lost logs, so even a newer reader keeps its larger count.
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-09-01',100)],{version:1,oldestLogAt,sources:fed('2026-09-01',['00000000000a'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',300]]);
    // Without an edge, or with a folder that fed the day gone, no day is known to have all its logs.
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-02',100)],{version:2,sources:fed('2026-10-02',['00000000000a','00000000000b'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',300]]);
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-02',100)],{version:2,oldestLogAt,sources:fed('2026-10-02',['00000000000a'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',300]]);
    // The same reader still keeps the larger count, so a day whose logs were deleted does not shrink.
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-02',200)],{version:1,oldestLogAt,sources:fed('2026-10-02',['00000000000a','00000000000b'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',300]]);
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-02',400)],{version:1,oldestLogAt,sources:fed('2026-10-02',['00000000000a','00000000000b'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',400]]);
    // An older reader, say on a computer not yet updated, never replaces a newer reader's day.
    assert.deepEqual(totals(keepTokenDays(store,'codex',[day('2026-10-02',999)],{version:0,oldestLogAt,sources:fed('2026-10-02',['00000000000a','00000000000b'])})),
      [['2026-09-01',900],['2026-10-01',900],['2026-10-02',400]]);
    // The heal kept the row it replaced.
    assert.deepEqual(store.prepare('SELECT date,total,version FROM token_days_replaced').all().map(row=>({...row})),[{date:'2026-10-02',total:800,version:0}]);
  } finally {store.close();}
}));

test('saved Codex tokens that ran in the fast tier are priced at the fast multiplier, read and kept',()=>withFolder(async folder=>{
  const {tokensFromSettings}=await import('../scripts/windows-snapshot.mjs');
  const profile=(speed,n)=>({date:'2026-12-01',model:'gpt-5.6',effort:'high',speed,inputTokens:n,cacheReadTokens:0,cacheCreationTokens:0,
    outputTokens:n,reasoningOutputTokens:0,totalTokens:2*n});
  const read=profiles=>tokensFromSettings({profiles:[],tools:[],tokenProfiles:profiles},'Mac').days[0];
  const standard=read([profile('standard',1e6)]).apiEstimate.usd;
  assert.ok(standard>0);
  const mixed=read([profile('standard',1e6),profile('fast',1e6)]);
  assert.equal(mixed.models.length,1,'one row per model');
  assert.equal(mixed.apiEstimate.usd,standard*3);
  assert.equal(mixed.models[0].apiEstimate.usd,standard*3);
  const store=await openTokenStore(folder);
  try {
    const [kept]=keepTokenDays(store,'codex',[mixed]);
    assert.equal(kept.apiEstimate.usd,standard*3);
    assert.equal(kept.models[0].apiEstimate.usd,standard*3);
  } finally {store.close();}
}));

test('after a reader update a day saved before its log folders were kept keeps its larger count, at the cleanup edge or not',()=>withFolder(async folder=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {utimes}=await import('node:fs/promises');
  const claude=path.join(folder,'claude'),data=path.join(folder,'data');
  await mkdir(path.join(claude,'projects','fictional'),{recursive:true});
  // Cleanup already removed an older log of 2026-09-20. The one left was last written that day.
  const edge=path.join(claude,'projects','fictional','edge.jsonl');
  await writeFile(edge,reply('a','2026-09-20T15:00:00Z',usage(1000,200)));
  await utimes(edge,new Date('2026-09-20T15:00:00Z'),new Date('2026-09-20T15:00:00Z'));
  await writeFile(path.join(claude,'projects','fictional','new.jsonl'),reply('b','2026-10-20T15:00:00Z',usage(300,40)));
  const config=testConfig(data,{sources:quiet});
  const {readClaudeRoots}=await import('../scripts/token-roots.mjs');
  const readers={claudeCode:()=>readClaudeRoots([{claudeFolder:claude}])};
  // Days an older reader saved, both larger than the logs now say.
  const saved=await openTokenStore(data);
  saved.close();
  const db=new DatabaseSync(path.join(data,'private-history','tokens.sqlite'));
  const row=(date,total)=>JSON.stringify({date,inputTokens:total,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens:total,requestCount:1});
  for(const [date,total] of [['2026-09-20',5000],['2026-10-20',9000]])
    db.prepare('INSERT INTO token_days (engine,date,total,day,version) VALUES (?,?,?,?,0)').run('claude',date,total,row(date,total));
  db.close();
  const store=await openTokenStore(data);
  try {
    const {data:snapshot}=await buildSnapshot(config,readers,{now:new Date('2026-10-21T12:00:00Z'),keepDays:(engine,days,options)=>keepTokenDays(store,engine,days,options)});
    const days=Object.fromEntries(snapshot.providerTokenSources[0].days.map(day=>[day.date,day.totalTokens]));
    // Days saved before their log folders were kept cannot show they have all their logs, so neither shrinks.
    assert.deepEqual(days,{'2026-09-20':5000,'2026-10-20':9000});
    assert.ok(!JSON.stringify(snapshot).includes('oldestLogAt'));
  } finally {store.close();}
}));

test('a day with an unpriced model has an Unknown price, a lower bound and the tokens left out, read and kept',()=>withFolder(async folder=>{
  const {dayEstimate,modelEstimate}=await import('../scripts/token-store.mjs');
  const {estimate}=await import('../scripts/api-estimate.mjs');
  const {tokensFromSettings}=await import('../scripts/windows-snapshot.mjs');
  const row=(model,n,extra={})=>({model,inputTokens:n,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:n,totalTokens:2*n,...extra});
  const on={date:'2026-12-01'};
  const priced=estimate([row('gpt-5.6',1e6)],on).usd;
  assert.ok(priced>0);
  const expected={usd:null,parts:null,usdAtLeast:priced,unpricedTokens:2e6,coveredTokens:2e6,excluded:1};
  const pick=value=>Object.fromEntries(Object.keys(expected).map(key=>[key,value[key]]));
  // The same rule as estimate() itself.
  assert.deepEqual(pick(estimate([row('gpt-5.6',1e6),row('codex-auto-review',1e6)],on)),expected);
  assert.deepEqual(pick(dayEstimate([row('gpt-5.6',1e6),row('codex-auto-review',1e6)],on)),expected);
  // A fast part is still priced at the multiplier, and the unpriced model still makes the day Unknown.
  const fast=row('gpt-5.6',1e6,{fast:row('gpt-5.6',5e5)});
  assert.deepEqual(pick(modelEstimate(fast,on)),{usd:priced*1.5,parts:modelEstimate(fast,on).parts,usdAtLeast:null,unpricedTokens:0,coveredTokens:2e6,excluded:0});
  assert.deepEqual(pick(dayEstimate([fast,row('codex-auto-review',1e6)],on)),{...expected,usdAtLeast:priced*1.5});
  assert.deepEqual(pick(modelEstimate(row('codex-auto-review',1e6,{fast:row('codex-auto-review',5e5)}),on)),
    {usd:null,parts:null,usdAtLeast:null,unpricedTokens:2e6,coveredTokens:0,excluded:1});
  // The Codex token row on every host, and a saved day when it is shown.
  const profile=(model,n)=>({date:'2026-12-01',model,effort:'high',speed:'standard',inputTokens:n,cacheReadTokens:0,cacheCreationTokens:0,
    outputTokens:n,reasoningOutputTokens:0,totalTokens:2*n});
  const day=tokensFromSettings({profiles:[],tools:[],tokenProfiles:[profile('gpt-5.6',1e6),profile('codex-auto-review',1e6)]},'Mac').days[0];
  assert.deepEqual(pick(day.apiEstimate),expected);
  const store=await openTokenStore(folder);
  try {
    const [kept]=keepTokenDays(store,'codex',[day]);
    assert.deepEqual(pick(kept.apiEstimate),expected);
  } finally {store.close();}
}));

test('a newer reader shrinks a day only while every session file that fed it remains, and keeps the row it replaced',()=>withFolder(async folder=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {utimes}=await import('node:fs/promises');
  const {readClaudeRoots}=await import('../scripts/token-roots.mjs');
  const claude=path.join(folder,'claude'),data=path.join(folder,'data');
  const write=async(project,name,body,mtime=null)=>{
    const file=path.join(claude,'projects',project,name);
    await mkdir(path.dirname(file),{recursive:true});
    await writeFile(file,body);
    if(mtime)await utimes(file,new Date(mtime),new Date(mtime));
  };
  // The oldest log on disk sets the cleanup edge at 2026-10-01. Both days below are after it.
  await write('old','ancient.jsonl',reply('z','2026-10-01T15:00:00Z',usage(1,1)),'2026-10-01T15:00:00Z');
  await write('alpha','one.jsonl',reply('a','2026-10-15T15:00:00Z',usage(100,0))+reply('c','2026-10-20T15:00:00Z',usage(500,0)));
  await write('alpha','two.jsonl',reply('b','2026-10-15T16:00:00Z',usage(50,0)));
  const config=testConfig(data,{sources:quiet});
  const readers={claudeCode:()=>readClaudeRoots([{claudeFolder:claude}])};
  const run=async version=>{
    const store=await openTokenStore(data);
    try {
      const {data:snapshot}=await buildSnapshot(config,readers,{now:new Date('2026-10-21T12:00:00Z'),
        keepDays:(engine,days,options)=>keepTokenDays(store,engine,days,{...options,version})});
      return Object.fromEntries(snapshot.providerTokenSources[0].days.map(day=>[day.date,day.totalTokens]));
    } finally {store.close();}
  };
  assert.deepEqual(await run(0),{'2026-10-01':2,'2026-10-15':150,'2026-10-20':500});
  // One session file deleted out of order, in a folder that is still there: its day is after the edge, but it
  // no longer has all its logs.
  await rm(path.join(claude,'projects','alpha','two.jsonl'));
  // A newer reader counts less on a day whose only file is still there.
  await write('alpha','one.jsonl',reply('a','2026-10-15T15:00:00Z',usage(100,0))+reply('c','2026-10-20T15:00:00Z',usage(300,0)));
  assert.deepEqual(await run(1),{'2026-10-01':2,'2026-10-15':150,'2026-10-20':300});
  const db=new DatabaseSync(path.join(data,'private-history','tokens.sqlite'));
  try {
    const replaced=db.prepare('SELECT engine,date,total,version FROM token_days_replaced ORDER BY date').all().map(row=>({...row}));
    assert.deepEqual(replaced,[{engine:'claude',date:'2026-10-20',total:500,version:0}]);
    const text=db.prepare('SELECT group_concat(sources) AS text FROM token_days').get().text;
    assert.ok(text && !text.includes('alpha') && !text.includes('one.jsonl'),'files are kept only as hashes');
  } finally {db.close();}
}));

test('a day fed by more session files than a row can list never shrinks',()=>withFolder(async folder=>{
  const {SOURCES_CAP}=await import('../scripts/token-store.mjs');
  assert.ok(Number.isSafeInteger(SOURCES_CAP) && SOURCES_CAP>0);
  const day=(date,totalTokens)=>({date,inputTokens:totalTokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens,requestCount:1});
  const ids=Array.from({length:SOURCES_CAP+1},(_,index)=>index.toString(16).padStart(12,'0'));
  const fed=(date,list)=>({byDate:new Map([[date,new Set(list)]]),present:new Set(list)});
  const oldestLogAt=Date.parse('2026-09-01T16:00:00Z');
  const store=await openTokenStore(folder);
  try {
    keepTokenDays(store,'codex',[day('2026-10-02',800)],{version:0,sources:fed('2026-10-02',ids)});
    assert.equal(store.prepare('SELECT sources FROM token_days').get().sources,null,'the list is Unknown past the cap');
    // Every file is still there, but the row cannot show it, so the larger count stays.
    assert.deepEqual(keepTokenDays(store,'codex',[day('2026-10-02',300)],{version:1,oldestLogAt,sources:fed('2026-10-02',ids)}).map(row=>row.totalTokens),[800]);
    // At the cap the list is kept, compactly, and the day heals.
    keepTokenDays(store,'codex',[day('2026-10-03',800)],{version:0,sources:fed('2026-10-03',ids.slice(1))});
    const saved=store.prepare("SELECT sources,length(sources) AS size FROM token_days WHERE date='2026-10-03'").get();
    assert.ok(saved.sources!==null && saved.size<=13*SOURCES_CAP,'ids are stored compactly');
    assert.deepEqual(keepTokenDays(store,'codex',[day('2026-10-03',300)],{version:1,oldestLogAt,sources:fed('2026-10-03',ids.slice(1))}).map(row=>row.totalTokens),[800,300]);
  } finally {store.close();}
}));

test('a day whose saved file list is empty never shrinks',()=>withFolder(async folder=>{
  const day=(date,totalTokens)=>({date,inputTokens:totalTokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens,requestCount:1});
  const oldestLogAt=Date.parse('2026-09-01T16:00:00Z');
  const present={byDate:new Map(),present:new Set(['00000000000a'])};
  const store=await openTokenStore(folder);
  try {
    // A day read with no session files listed for it keeps no list, never an empty one.
    keepTokenDays(store,'codex',[day('2026-10-02',800)],{version:0,sources:present});
    assert.equal(store.prepare("SELECT sources FROM token_days WHERE date='2026-10-02'").get().sources,null);
    // An empty list already saved is treated the same: nothing shows the files are all still there.
    store.prepare("INSERT OR REPLACE INTO token_days (engine,date,total,day,version,sources) VALUES ('codex','2026-10-03',800,?,0,'')")
      .run(JSON.stringify(day('2026-10-03',800)));
    assert.deepEqual(keepTokenDays(store,'codex',[day('2026-10-02',300),day('2026-10-03',300)],{version:1,oldestLogAt,sources:present}).map(row=>row.totalTokens),[800,800]);
  } finally {store.close();}
}));

test('opening an old store adds its new columns once, even when several processes open it at the same moment',()=>withFolder(async folder=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const store=await import('../scripts/token-store.mjs');
  assert.equal(typeof store.ensureColumn,'function');
  const oldStore=async name=>{
    const data=path.join(folder,name);
    await mkdir(path.join(data,'private-history'),{recursive:true,mode:0o700});
    const db=new DatabaseSync(path.join(data,'private-history','tokens.sqlite'));
    db.exec(`CREATE TABLE token_days (engine TEXT NOT NULL CHECK (engine IN ('claude','codex')),
      date TEXT NOT NULL CHECK (date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
      total INTEGER NOT NULL CHECK (total >= 0), day TEXT NOT NULL CHECK (length(day) <= 100000), PRIMARY KEY (engine, date)) WITHOUT ROWID`);
    return {data,db};
  };
  // Another process added the column between this one's look and its change.
  const {db}=await oldStore('one');
  try {
    store.ensureColumn(db,'token_days','version INTEGER NOT NULL DEFAULT 0');
    store.ensureColumn(db,'token_days','version INTEGER NOT NULL DEFAULT 0');
    assert.equal(db.prepare('PRAGMA table_info(token_days)').all().filter(column=>column.name==='version').length,1);
  } finally {db.close();}
  const {data,db:closing}=await oldStore('many');
  closing.close();
  const opener=`import {openTokenStore} from ${JSON.stringify(new URL('../scripts/token-store.mjs',import.meta.url).href)};
    const db=await openTokenStore(process.argv[1]);db.close();`;
  const run=promisify(execFile);
  await Promise.all(Array.from({length:6},()=>run(process.execPath,['--input-type=module','-e',opener,data])));
  const opened=await openTokenStore(data);
  try {assert.deepEqual(opened.prepare('PRAGMA table_info(token_days)').all().map(column=>column.name).slice(-2),['version','sources']);}
  finally {opened.close();}
}));

test('a saved day is priced at the price of its date, so a later price change does not reach back',()=>withFolder(async folder=>{
  const store=await openTokenStore(folder);
  try {
    const day=date=>({date,inputTokens:1e6,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:1e6,totalTokens:2e6,requestCount:1,
      models:[{model:'gpt-5.6',inputTokens:1e6,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:1e6,totalTokens:2e6,requestCount:1}]});
    const kept=keepTokenDays(store,'codex',[day('2026-12-01'),day('2026-12-10')]);
    assert.deepEqual(kept.map(row=>[row.date,row.apiEstimate.usd]),[['2026-12-01',24],['2026-12-10',35]]);
  } finally {store.close();}
}));

const at=index=>new Date(Date.parse('2025-10-01T21:00:00Z')+index*7*DAY);
const dateOf=time=>new Intl.DateTimeFormat('en-CA',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}).format(time);
const counts=n=>({inputTokens:n,cacheReadTokens:20*n,cacheCreationTokens:2*n,outputTokens:3*n});
const total=n=>26*n;
function claudeRaw(now) {
  const days=[];
  // Claude Code keeps 30 days of transcripts, so each run sees only the last 30 days.
  for(let back=29;back>=0;back--) {
    const date=dateOf(new Date(now-back*DAY));
    const models=[['claude-opus-4-1-20250805',900],['claude-sonnet-4-20250514',400]].map(([model,n])=>({model,...counts(n),totalTokens:total(n),requestCount:5}));
    const hours=Array(24).fill(0);hours[14]=total(900);hours[15]=total(400);
    days.push({date,...counts(1300),totalTokens:total(1300),requestCount:10,models,hours});
  }
  return {provider:'claude-code',status:'ok',days};
}
function codexRaw(now) {
  const rows=[];
  for(let back=29;back>=0;back--) {
    const date=dateOf(new Date(now-back*DAY));
    for(const [model,n] of [['gpt-5.1-codex',700],['gpt-5.1-codex-mini',200]])
      rows.push({date,model,effort:'high',speed:'standard',...counts(n),reasoningOutputTokens:n,totalTokens:total(n)});
  }
  return {profiles:rows,tools:[],tokenProfiles:rows};
}
function screenRaw(now) {
  const start=new Date(now-7*DAY).toISOString(),end=new Date(now).toISOString();
  const intervals=[];
  for(let back=6;back>=0;back--) {
    const day=dateOf(new Date(now-back*DAY));
    intervals.push({start:`${day}T13:00:00.000Z`,end:`${day}T17:00:00.000Z`,category:'Editors',app:'VS Code'},
      {start:`${day}T17:00:00.000Z`,end:`${day}T19:00:00.000Z`,category:'Browser',app:'Safari'});
  }
  return {start,end,intervals,trackingIntervals:intervals.map(({start,end})=>({start,end}))};
}

test('a year of simulated daily history keeps the data folder under 2 MB and drops nothing',{timeout:120000},t=>withFolder(async folder=>{
  const config=testConfig(folder,{sources:{screenTime:true,codex:true,codexLimits:false,claudeCode:true,claudeLimits:false}});
  const weeks=53;
  for(let index=0;index<weeks;index++) {
    const now=at(index).getTime();
    await collect(config,{now:()=>at(index),readers:{
      screenTime:async()=>screenRaw(now),
      codex:async()=>codexRaw(now),
      claudeCode:async()=>claudeRaw(now),
    }});
  }
  const snapshot=JSON.parse(await readFile(path.join(folder,'public','local','usage.json'),'utf8'));
  const first=dateOf(new Date(at(0).getTime()-29*DAY)),last=dateOf(at(weeks-1));
  const span=Math.round((Date.parse(last)-Date.parse(first))/DAY)+1;
  const claude=snapshot.providerTokenSources[0].days,codex=snapshot.tokens[0].days;
  const screen=snapshot.activityHistory.find(row=>row.host==='Mac').days;
  const bytes=await folderBytes(folder);
  t.diagnostic(`${weeks} weekly runs, ${first} to ${last}: Claude Code ${claude.length} days, Codex ${codex.length} days, screen time ${screen.length} days`);
  t.diagnostic(`data folder ${bytes} bytes (${(bytes/1048576).toFixed(2)} MB)`);
  assert.equal(claude.length,span);
  assert.equal(codex.length,span);
  assert.equal(claude[0].date,first);
  assert.ok(claude.every(day=>day.totalTokens===total(1300)));
  assert.ok(screen.length>=weeks*7);
  assert.ok(bytes<2*1048576,`${bytes} bytes`);
  const combined=combine([{host:'Mac',snapshot}],{now:at(weeks-1).getTime()});
  const seconds=screen.reduce((sum,day)=>sum+day.seconds,0);
  assert.ok(seconds>=weeks*7*6*3600);
  assert.equal(activityView(combined.view,{host:'Mac',period:'all',now:at(weeks-1).getTime()}).total,seconds);
}));
