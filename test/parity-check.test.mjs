import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {combine} from '../lib/combine.mjs';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {ownSnapshot} from './helpers.mjs';
import {openTokenStore,keepTokenDays} from '../scripts/token-store.mjs';
import {openHistory,recordReadings} from '../scripts/limit-history.mjs';

const run=promisify(execFile);
// A port nothing listens on, so the dashboard check is skipped whatever else runs on this machine.
const closedPort=await new Promise((resolve,reject)=>{
  const server=createServer().once('error',reject).listen(0,'127.0.0.1',()=>{const {port}=server.address();server.close(()=>resolve(port));});
});
const script=path.resolve('scripts/harness/parity-check.mjs');
const now=Date.now();

async function check(folder,mutate=()=>{},{prepare=async()=>{},args=[]}={}) {
  const data=path.join(folder,'data'),local=path.join(data,'public','local');
  await mkdir(local,{recursive:true});
  const mac=ownSnapshot('Mac',now),pc=ownSnapshot('Windows',now);
  await writeFile(path.join(local,'usage.json'),JSON.stringify(mac));
  const combined=combine([{host:'Mac',snapshot:mac},{host:'Windows',snapshot:pc}],{now,generatedBy:'Mac'});
  mutate(combined);
  await writeFile(path.join(local,'combined.json'),JSON.stringify(combined));
  const file=path.join(folder,'observatory.config.json');
  await writeFile(file,JSON.stringify({dataFolder:data,sources:{screenTime:true,codex:true,codexLimits:true,claudeCode:true,claudeLimits:true},dashboard:{port:closedPort}}));
  await prepare(data);
  const snapshotOf=async()=>JSON.stringify([(await readdir(data,{recursive:true})).sort(),await Promise.all(['private-history/tokens.sqlite','private-limits/history.sqlite'].map(file=>readFile(path.join(data,file),'base64').catch(()=>null))),await readFile(path.join(local,'combined.json'),'utf8'),await readFile(path.join(local,'usage.json'),'utf8')]);
  const before=await snapshotOf();
  let out,code=0;
  try {out=(await run(process.execPath,['--no-warnings',script,'--json',...args],{env:{...process.env,OBSERVATORY_CONFIG:file,PARITY_CHECK_AS_MAC:'1'}})).stdout;}
  catch(error) {out=error.stdout;code=error.code;}
  assert.equal(await snapshotOf(),before,'the check added, removed or changed a file');
  return {code,results:Object.fromEntries(JSON.parse(out).results.map(row=>[row.id,row]))};
}
// The check runs here as the Mac, so a Windows temporary folder cannot be its data folder.
const macOnly=process.platform==='win32' && 'the check runs as the Mac, whose settings take POSIX paths';
const withTemp=async action=>{const folder=await mkdtemp(path.join(tmpdir(),'observatory-parity-'));try {return await action(folder);}finally {await rm(folder,{recursive:true,force:true});}};

test('the parity check passes on synthetic two-computer data and changes nothing',{skip:macOnly},()=>withTemp(async folder=>{
  const {code,results}=await check(folder);
  for(const id of ['own snapshot usage.json','combined view lists both computers','both computers fresh','Both sum labeled and equal to its parts','sources on as on the Mac'])
    assert.equal(results[id]?.status,'PASS',`${id}: ${results[id]?.detail}`);
  assert.equal(results['tray app, Start menu entry, login entry'].status,'SKIP');
  assert.equal(code,0);
}));

test('the parity check fails when the Both sum loses its label',{skip:macOnly},()=>withTemp(async folder=>{
  const {code,results}=await check(folder,combined=>{combined.glance.both.label='total';});
  assert.match(results['Both sum labeled and equal to its parts'].detail,/label is "total"/);
  assert.equal(code,1);
}));

test('the parity check fails when the Both sum stops matching its parts',{skip:macOnly},()=>withTemp(async folder=>{
  const {code,results}=await check(folder,combined=>{combined.glance.both.tokens+=1;});
  assert.match(results['Both sum labeled and equal to its parts'].detail,/is not the sum/);
  assert.equal(code,1);
}));

test('the parity check fails when combined.json is old',{skip:macOnly},()=>withTemp(async folder=>{
  const old=new Date(now-3*86400000).toISOString();
  const {code,results}=await check(folder,combined=>{combined.generatedAt=old;});
  assert.equal(results['both computers fresh'].status,'FAIL');
  assert.equal(code,1);
}));

const dayAgo=days=>new Date(now-days*86400000).toISOString().slice(0,10);
const saveDays=dates=>async data=>{
  const db=await openTokenStore(data);
  try {keepTokenDays(db,'claude',dates.map(date=>({date,totalTokens:1200})));}
  finally {db.close();}
};

test('saved daily totals that reach past 30 days pass, and the store is left as it was',{skip:macOnly},()=>withTemp(async folder=>{
  const {results}=await check(folder,undefined,{prepare:saveDays([dayAgo(40),dayAgo(1)])});
  assert.equal(results['daily token history kept'].status,'PASS',results['daily token history kept'].detail);
  assert.match(results['daily token history kept'].detail,/claude 2 days/);
}));

test('saved daily totals younger than 30 days cannot prove anything yet, so they are skipped',{skip:macOnly},()=>withTemp(async folder=>{
  const {code,results}=await check(folder,undefined,{prepare:saveDays([dayAgo(3),dayAgo(1)])});
  assert.equal(results['daily token history kept'].status,'SKIP');
  assert.equal(code,0);
}));

test('no saved totals yet is a skip, and a store that cannot be read is a failure',{skip:macOnly},()=>withTemp(async folder=>{
  assert.equal((await check(path.join(folder,'none'))).results['daily token history kept'].status,'SKIP');
  const broken=async data=>{
    await mkdir(path.join(data,'private-history'),{recursive:true});
    await writeFile(path.join(data,'private-history','tokens.sqlite'),'not a database');
  };
  const {code,results}=await check(path.join(folder,'broken'),undefined,{prepare:broken});
  assert.equal(results['daily token history kept'].status,'FAIL');
  assert.equal(code,1);
}));

test('limit history counts its readings and tells imported older history apart',{skip:macOnly},()=>withTemp(async folder=>{
  const reading=(observedAt,source)=>({provider:'claude',window:'weekly',observedAt,observer:'Mac',remaining:60,resetsAt:null,durationMinutes:null,source});
  const save=readings=>async data=>{
    const db=await openHistory(data);
    try {recordReadings(db,readings);}
    finally {db.close();}
  };
  const live=await check(path.join(folder,'live'),undefined,{prepare:save([reading(now-3600000,'collector')])});
  assert.equal(live.results['limit history kept'].status,'PASS');
  assert.match(live.results['limit history kept'].detail,/1 readings .* 0 from older history/);
  assert.equal(live.results['older history imported'].status,'SKIP');
  const imported=await check(path.join(folder,'imported'),undefined,{prepare:save([reading(now-3600000,'collector'),reading(now-90*86400000,'snapshot 2026-08-01'),reading(now-80*86400000,'codex archive')])});
  assert.match(imported.results['limit history kept'].detail,/3 readings .* 2 from older history/);
  assert.equal(imported.results['older history imported'].status,'PASS');
  const empty=await check(path.join(folder,'empty'),undefined,{prepare:save([])});
  assert.equal(empty.results['limit history kept'].status,'FAIL');
}));

test('--expect compares the checkout with the commit it is given',()=>withTemp(async folder=>{
  const head=(await run('git',['rev-parse','HEAD'])).stdout.trim();
  assert.equal((await check(path.join(folder,'same'),undefined,{args:['--expect',head.slice(0,7)]})).results.revision.status,'PASS');
  const other=await check(path.join(folder,'other'),undefined,{args:['--expect','0000000']});
  assert.equal(other.results.revision.status,'FAIL');
  assert.equal(other.code,1);
}));

test('a computer whose tokens are unknown makes Both unknown, and a number there fails',{skip:macOnly},()=>withTemp(async folder=>{
  const unknown=combined=>{combined.glance.today[1].tokens=null;combined.glance.both.tokens=null;};
  assert.equal((await check(path.join(folder,'unknown'),unknown)).results['Both sum labeled and equal to its parts'].status,'PASS');
  const wrong=await check(path.join(folder,'wrong'),combined=>{combined.glance.today[1].tokens=null;});
  assert.match(wrong.results['Both sum labeled and equal to its parts'].detail,/is not the sum/);
  const one=await check(path.join(folder,'one'),combined=>{combined.glance.today.pop();});
  assert.match(one.results['Both sum labeled and equal to its parts'].detail,/1 per-computer rows/);
}));

test('one computer in the combined file, or an old own snapshot, fails',{skip:macOnly},()=>withTemp(async folder=>{
  const alone=await check(path.join(folder,'alone'),combined=>{combined.devices.pop();});
  assert.equal(alone.results['combined view lists both computers'].status,'FAIL');
  const stale=await check(path.join(folder,'stale'),combined=>{combined.devices[1].collectedAt=new Date(now-3*3600000).toISOString();});
  assert.match(stale.results['both computers fresh'].detail,/Windows/);
}));

const zlib=(await import('node:zlib')).default;
test('the raw token counter reads compressed .jsonl.zst logs the same as plain ones',{skip:typeof zlib.zstdCompressSync!=='function' && 'this Node has no zstd'},()=>withTemp(async home=>{
  const at=new Date(now-3600000).toISOString();
  const claude=path.join(home,'.claude','projects','fixture'),codex=path.join(home,'.codex','sessions','2026','12','01');
  await mkdir(claude,{recursive:true});await mkdir(codex,{recursive:true});
  const usage={input_tokens:10,cache_read_input_tokens:200,cache_creation_input_tokens:30,output_tokens:4};
  const total=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,output_tokens:output,total_tokens:input+output});
  const files={[path.join(claude,'session.jsonl')]:[{type:'assistant',timestamp:at,requestId:'r1',message:{id:'m1',usage}}],
    [path.join(codex,'rollout-2026-12-01T10-00-00-0199eeee-0000-7000-8000-000000000001.jsonl')]:[
      {type:'event_msg',timestamp:at,payload:{type:'token_count',info:{total_token_usage:total(100,60,10)}}},
      {type:'event_msg',timestamp:at,payload:{type:'token_count',info:{total_token_usage:total(300,200,30)}}}]};
  for(const [file,rows] of Object.entries(files))await writeFile(file,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const {CODEX_HOME:_,...env}=process.env;
  const count=async()=>JSON.parse((await run(process.execPath,[path.resolve('scripts/harness/raw-tokens.mjs'),'UTC','8',new Date(now).toISOString(),home],{env})).stdout);
  const plain=await count();
  assert.ok(Object.keys(plain.claude).length && Object.keys(plain.codex).length);
  for(const file of Object.keys(files)) {
    await writeFile(`${file}.zst`,zlib.zstdCompressSync(await readFile(file)));
    await rm(file);
  }
  assert.deepEqual(await count(),plain);
}));

test('the raw token counter splits a log into lines without making it one string',async()=>{
  const {splitLines}=await import('../scripts/harness/raw-tokens.mjs');
  assert.equal(typeof splitLines,'function');
  const buffer=Buffer.from('{"a":1}\n\n{"b":"é"}\nlast');
  // A decompressed log over about 512 MB cannot become one string, so the whole buffer must never be converted.
  buffer.toString=()=>{throw Object.assign(Error('Cannot create a string that long'),{code:'ERR_STRING_TOO_LONG'});};
  assert.deepEqual([...splitLines(buffer)],['{"a":1}','','{"b":"é"}','last']);
  assert.deepEqual([...splitLines(Buffer.from('one\n'))],['one','']);
});

test('the raw token counter counts the Codex request ledger from where it starts, compaction included',()=>withTemp(async home=>{
  const at=offset=>new Date(now-3600000+offset*1000).toISOString();
  const codex=path.join(home,'.codex','sessions','2026','12','01');
  await mkdir(codex,{recursive:true});
  const counts=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
  const snapshot=(offset,total,last)=>({type:'event_msg',timestamp:at(offset),payload:{type:'token_count',info:{total_token_usage:counts(...total),last_token_usage:counts(...last)}}});
  const record=(offset,id,values)=>({type:'token_usage_record',timestamp:at(offset),payload:{thread_id:'t',turn_id:'t',response_id:id,usage:counts(...values)}});
  const write=(name,rows)=>writeFile(path.join(codex,name),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  await write('rollout-2026-12-01T10-00-00-0199eeee-0000-7000-8000-000000000001.jsonl',[
    // Running totals only, before the ledger starts.
    snapshot(1,[1000,800,50],[1000,800,50]),
    // From here every request has a record, and its snapshot is not counted again.
    record(2,'resp-1',[500,300,30]),snapshot(2,[1500,1100,80],[500,300,30]),
    // A compaction request the running totals never show.
    record(3,'resp-2',[4000,0,200])]);
  // A fork that repeats a parent's record counts it once.
  await write('rollout-2026-12-01T10-01-00-0199eeee-0000-7000-8000-000000000002.jsonl',[record(2,'resp-1',[500,300,30]),record(4,'resp-3',[100,0,10])]);
  const {CODEX_HOME:_,...env}=process.env;
  const result=JSON.parse((await run(process.execPath,[path.resolve('scripts/harness/raw-tokens.mjs'),'UTC','8',new Date(now).toISOString(),home],{env})).stdout);
  const days=Object.values(result.codex);
  assert.equal(days.reduce((n,day)=>n+day.total,0),1050+530+4200+110);
  assert.equal(days.reduce((n,day)=>n+day.cacheRead,0),800+300);
}));

test('the raw token counter counts a running total from the turn of the first ledger record once, even when logged before it',()=>withTemp(async home=>{
  const at=offset=>new Date(now-3600000+offset*1000).toISOString();
  const codex=path.join(home,'.codex','sessions','2026','12','01');
  await mkdir(codex,{recursive:true});
  const counts=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
  const snapshot=(offset,total,last)=>({type:'event_msg',timestamp:at(offset),payload:{type:'token_count',info:{total_token_usage:counts(...total),last_token_usage:counts(...last)}}});
  const turn=(offset,turnId)=>({type:'turn_context',timestamp:at(offset),payload:{turn_id:turnId,model:'gpt-5.5'}});
  const rows=[turn(0,'turn-a'),snapshot(1,[1000,800,50],[1000,800,50]),
    // The first record's own turn wrote its running total a second before the record.
    turn(2,'turn-b'),snapshot(3,[1500,1100,80],[500,300,30]),
    {type:'token_usage_record',timestamp:at(4),payload:{thread_id:'t',turn_id:'turn-b',response_id:'resp-1',usage:counts(500,300,30)}}];
  await writeFile(path.join(codex,'rollout-2026-12-01T10-00-00-0199eeee-0000-7000-8000-000000000003.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const {CODEX_HOME:_,...env}=process.env;
  const result=JSON.parse((await run(process.execPath,[path.resolve('scripts/harness/raw-tokens.mjs'),'UTC','8',new Date(now).toISOString(),home],{env})).stdout);
  assert.equal(Object.values(result.codex).reduce((n,day)=>n+day.total,0),1050+530);
}));
