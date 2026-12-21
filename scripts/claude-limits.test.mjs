import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readFile,readdir,rm,symlink,mkdir} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {ALLOWANCE_CHANGE_POINTS,claudeConfigFile,claudeLimitsSource,cleanUsageCache,extractClaudeLimits,mergeClaudeLimits,readClaudeLimits,readUsageCache,recordClaudeLimits} from './claude-limits.mjs';



const now=Date.parse('2026-03-10T15:00:00Z'),seconds=now/1000;
const input=(five=23.5,seven=41.2)=>({session_id:'synthetic',cwd:'/synthetic/project',transcript_path:'/synthetic/transcript.jsonl',
  model:{display_name:'Synthetic'},rate_limits:{
    five_hour:{used_percentage:five,resets_at:seconds+7200},seven_day:{used_percentage:seven,resets_at:seconds+3*86400}}});
async function folder(t) {
  const root=realpathSync(await mkdtemp(path.join(tmpdir(),'observatory-claude-limits-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}


test('extraction keeps only percentages and reset times', () => {
  const record=extractClaudeLimits(input(),now);
  assert.deepEqual(record,{observedAt:seconds,windows:{
    five_hour:{usedPercentage:23.5,resetsAt:seconds+7200,observedAt:seconds},
    seven_day:{usedPercentage:41.2,resetsAt:seconds+3*86400,observedAt:seconds}}});
  assert.doesNotMatch(JSON.stringify(record),/synthetic|project|transcript/i);
});

test('missing, malformed and impossible readings are rejected', () => {
  for(const value of [null,{},{rate_limits:null},{rate_limits:{}},{rate_limits:{five_hour:{used_percentage:'23',resets_at:seconds+60}}},
    {rate_limits:{five_hour:{used_percentage:120,resets_at:seconds+60}}},{rate_limits:{five_hour:{used_percentage:-1,resets_at:seconds+60}}},
    {rate_limits:{five_hour:{used_percentage:10,resets_at:seconds-60}}},{rate_limits:{five_hour:{used_percentage:10,resets_at:seconds+30*86400}}},
    {rate_limits:{five_hour:{used_percentage:Number.NaN,resets_at:seconds+60}}}])
    assert.equal(extractClaudeLimits(value,now),null);
  const partial=extractClaudeLimits({rate_limits:{seven_day:{used_percentage:5,resets_at:seconds+60}}},now);
  assert.deepEqual(Object.keys(partial.windows),['seven_day']);
});

test('a slightly lower reading within one reset period keeps the higher one', () => {
  const first=extractClaudeLimits(input(40,10),now);
  const lower=extractClaudeLimits(input(38,12),now+60000);
  const merged=mergeClaudeLimits(first,lower,now+60000);
  assert.equal(merged.windows.five_hour.usedPercentage,40);
  assert.equal(merged.windows.five_hour.observedAt,seconds+60);
  assert.equal(merged.windows.seven_day.usedPercentage,12);
  const later=input(2,12);later.rate_limits.five_hour.resets_at=seconds+7200+18000;
  assert.equal(mergeClaudeLimits(merged,extractClaudeLimits(later,now+120000),now+120000).windows.five_hour.usedPercentage,2);
  assert.deepEqual(mergeClaudeLimits({windows:'bad'},first,now),first);
  assert.equal(mergeClaudeLimits(first,null,now).windows.five_hour.usedPercentage,40);
});

test('the snapshot source separates off, missing, current, old and reset readings', () => {
  const record=extractClaudeLimits(input(),now);
  assert.deepEqual(claudeLimitsSource(record,{enabled:false,now}),{provider:'Claude Code',scope:'account',status:'not-connected',windows:[]});
  assert.equal(claudeLimitsSource(null,{enabled:true,now}).status,'unavailable');
  const current=claudeLimitsSource(record,{enabled:true,now:now+60000});
  assert.equal(current.status,'ok');
  assert.equal(current.checkedAt,'2026-03-10T15:00:00.000Z');
  assert.deepEqual(current.windows,[
    {bucket:'claude',window:'five_hour',durationMinutes:300,checkedAt:'2026-03-10T15:00:00.000Z',remainingPercent:76.5,resetsAt:'2026-03-10T17:00:00.000Z'},
    {bucket:'claude',window:'seven_day',durationMinutes:10080,checkedAt:'2026-03-10T15:00:00.000Z',remainingPercent:58.8,resetsAt:'2026-03-13T15:00:00.000Z'}]);
  assert.equal(claudeLimitsSource(record,{enabled:true,now:now+30*60000}).status,'stale');
  const afterReset=claudeLimitsSource(record,{enabled:true,now:now+3*3600000});
  assert.deepEqual(afterReset.windows.map(window=>window.window),['seven_day']);
  assert.equal(claudeLimitsSource(record,{enabled:true,now:now+10*86400000}).status,'unavailable');
  assert.equal(claudeLimitsSource({observedAt:seconds+9999,windows:{five_hour:{usedPercentage:1,resetsAt:seconds+99999,observedAt:seconds+9999}}},{enabled:true,now}).status,'unavailable');
});

test('recording writes one small private file and reading needs the source turned on', async t => {
  const runtime=await folder(t);
  assert.equal(await recordClaudeLimits(runtime,{rate_limits:{}},now),null);
  await recordClaudeLimits(runtime,input(),now);
  assert.deepEqual(await readdir(path.join(runtime,'claude-limits')),['limits.json']);
  assert.doesNotMatch(await readFile(path.join(runtime,'claude-limits/limits.json'),'utf8'),/synthetic|project|transcript/i);
  assert.equal((await readClaudeLimits(runtime,{now})).status,'not-connected');
  const source=await readClaudeLimits(runtime,{now:now+1000,enabled:true,readUsage:async()=>({status:'unrecognized',usage:null})});
  assert.equal(source.status,'ok');
  assert.equal(source.windows.length,2);
});

test('a linked folder or file is refused', {skip:process.platform==='win32' && 'Requires POSIX file link semantics'}, async t => {
  const runtime=await folder(t),elsewhere=await folder(t);
  await symlink(elsewhere,path.join(runtime,'claude-limits'));
  await assert.rejects(recordClaudeLimits(runtime,input(),now),/Unsafe/);
});

test('reproduces the stale reading after the usage command from build 41', async t => {
  const earlier=now-40*60000;
  for(const outcome of ['read','not-found','failed','timed-out','unrecognized','throws']) {
    const runtime=await folder(t);
    const saved=await recordClaudeLimits(runtime,input(),earlier);
    const readUsage=async()=>{
      if(outcome==='throws')throw Error('synthetic private failure');
      return {status:outcome,usage:outcome==='read'?input():null};
    };
    const source=await readClaudeLimits(runtime,{now,enabled:true,readUsage});
    const expected=claudeLimitsSource(saved,{enabled:true,now});
    const checkedAt=new Date(outcome==='read'?now:earlier).toISOString();
    assert.deepEqual(source,{...expected,
      windows:expected.windows.map(window=>({...window,checkedAt})),
      status:outcome==='read'?'ok':'stale',checkedAt,
      usageCommand:outcome==='throws'?'failed':outcome});
  }
});

test('invalid usage results fail without exposing details or inventing a reading', async t => {
  const runtime=await folder(t);
  for(const result of [null,undefined,'synthetic',[],{},input(),{status:'/synthetic/private',usage:null},
    {status:'not-found',usage:input()}]) {
    assert.deepEqual(await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>result}),
      {provider:'Claude Code',scope:'account',status:'unavailable',windows:[],usageCommand:'failed'});
  }
  for(const usage of [{},'synthetic',null])assert.deepEqual(await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>({status:'read',usage})}),
    {provider:'Claude Code',scope:'account',status:'unavailable',windows:[],usageCommand:'unrecognized'});
  for(const status of ['not-found','failed','timed-out','unrecognized']) {
    assert.deepEqual(await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>({status,usage:null})}),
      {provider:'Claude Code',scope:'account',status:'unavailable',windows:[],usageCommand:status});
  }
});

test('a recording error reports failed without exposing the error or command details', async t => {
  const runtime=await folder(t);
  await mkdir(path.join(runtime,'claude-limits/limits.json'),{recursive:true});
  assert.deepEqual(await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>({status:'read',usage:input()})}),
    {provider:'Claude Code',scope:'account',status:'unavailable',windows:[],usageCommand:'failed'});
});

async function hardLink(t,file,second) {
  try {await fs.link(file,second);return true;}
  catch(error) {
    if(process.platform==='win32' && ['EPERM','ENOTSUP'].includes(error.code)) {t.skip(`Hard links unavailable: ${error.code}`);return false;}
    throw error;
  }
}

test('hard-linked stored limits are refused',async t=>{
  const runtime=await folder(t),directory=path.join(runtime,'claude-limits');
  await recordClaudeLimits(runtime,input(),now);
  const second=path.join(runtime,'second.json');
  if(!await hardLink(t,path.join(directory,'limits.json'),second))return;
  const options={now,enabled:true,readUsage:async()=>({status:'unrecognized',usage:null})};
  assert.deepEqual(await readClaudeLimits(runtime,options),
    {provider:'Claude Code',scope:'account',status:'unavailable',windows:[],usageCommand:'unrecognized'});
  await fs.unlink(second);
  assert.equal((await readClaudeLimits(runtime,options)).windows.length,2);
});

test('merged windows publish their own observation times', () => {
  const first = extractClaudeLimits(input(), now - 30 * 60000);
  const partial = input();
  delete partial.rate_limits.seven_day;
  const merged = mergeClaudeLimits(first, extractClaudeLimits(partial, now), now);
  const source = claudeLimitsSource(merged, { enabled: true, now });
  assert.equal(source.status, 'ok');
  assert.equal(source.checkedAt, new Date(now).toISOString());
  assert.deepEqual(source.windows.map(row => row.checkedAt),
    [new Date(now).toISOString(), new Date(now - 30 * 60000).toISOString()]);
});

test('a usage read that leaves out the 5-hour window says it is not reported and drops the older reading', async t => {
  const runtime=await folder(t);
  await recordClaudeLimits(runtime,input(),now-20*60000);
  const weekOnly={rate_limits:{seven_day:{used_percentage:50,resets_at:seconds+3*86400}},notReported:['five_hour']};
  const source=await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>({status:'read',usage:weekOnly})});
  assert.equal(source.status,'ok');
  assert.deepEqual(source.notReported,['five_hour']);
  assert.deepEqual(source.windows.map(window=>window.window),['seven_day']);
  const saved=JSON.parse(await readFile(path.join(runtime,'claude-limits','limits.json'),'utf8'));
  assert.deepEqual(saved.notReported,{names:['five_hour'],observedAt:seconds});
  // A later reading of the window brings it back.
  const later=await readClaudeLimits(runtime,{now:now+60000,enabled:true,readUsage:async()=>({status:'read',usage:{...input(),notReported:[]}})});
  assert.equal(later.notReported,undefined);
  assert.deepEqual(later.windows.map(window=>window.window),['five_hour','seven_day']);
  // A statusline reading without the list keeps the other names.
  assert.deepEqual(mergeClaudeLimits({...saved},extractClaudeLimits({rate_limits:{seven_day:{used_percentage:51,resets_at:seconds+3*86400}}},now+60000),now+60000).notReported,
    {names:['five_hour'],observedAt:seconds});
});

test('a not-reported list goes stale with the reading and refuses unknown names', () => {
  const stored={observedAt:seconds,windows:{seven_day:{usedPercentage:18,resetsAt:seconds+3*86400,observedAt:seconds}},notReported:{names:['five_hour'],observedAt:seconds}};
  assert.deepEqual(claudeLimitsSource(stored,{enabled:true,now}).notReported,['five_hour']);
  assert.equal(claudeLimitsSource(stored,{enabled:true,now:now+3*3600000}).notReported,undefined);
  for(const names of [['five_hour','other'],'five_hour',[1]])
    assert.equal(claudeLimitsSource({...stored,notReported:{names,observedAt:seconds}},{enabled:true,now}).notReported,undefined);
  assert.equal(extractClaudeLimits({rate_limits:{seven_day:{used_percentage:1,resets_at:seconds+60}},notReported:['bogus']},now).notReported,undefined);
});

test('signed out of Claude Code reads as needs sign-in unless a current reading exists', async t => {
  const runtime=await folder(t);
  const signedOut=async()=>({status:'signed-out',usage:null});
  assert.deepEqual(await readClaudeLimits(runtime,{now,enabled:true,readUsage:signedOut}),
    {provider:'Claude Code',scope:'account',status:'needs-auth',windows:[],usageCommand:'signed-out'});
  await recordClaudeLimits(runtime,input(),now-40*60000);
  assert.equal((await readClaudeLimits(runtime,{now,enabled:true,readUsage:signedOut})).status,'needs-auth');
  await recordClaudeLimits(runtime,input(),now-60000);
  assert.equal((await readClaudeLimits(runtime,{now,enabled:true,readUsage:signedOut})).status,'ok');
});

test('an earlier 5-hour reading does not come back once a read has left the window out', async t => {
  const runtime=await folder(t);
  await recordClaudeLimits(runtime,input(),now-20*60000);
  await recordClaudeLimits(runtime,{rate_limits:{seven_day:{used_percentage:50,resets_at:seconds+3*86400}},notReported:['five_hour']},now);
  const saved=JSON.parse(await readFile(path.join(runtime,'claude-limits','limits.json'),'utf8'));
  assert.equal(saved.windows.five_hour,undefined);
  const later=claudeLimitsSource(saved,{enabled:true,now:now+30*60000});
  assert.deepEqual(later.windows.map(window=>window.window),['seven_day']);
});

// A plan that changes in the middle of a reset period (fictional readings).
test('a plan change inside one reset period replaces the reading instead of keeping the higher one', async t => {
  const week=seconds+3*86400;
  const weekOnly=used=>({rate_limits:{seven_day:{used_percentage:used,resets_at:week}},notReported:['five_hour']});
  const both=(session,used)=>({rate_limits:{five_hour:{used_percentage:session,resets_at:seconds+4*3600},seven_day:{used_percentage:used,resets_at:week}},notReported:[]});
  const runtime=await folder(t);
  const read=(usage,at)=>readClaudeLimits(runtime,{now:at,enabled:true,readUsage:async()=>({status:'read',usage})});
  const shape=source=>source.windows.map(window=>[window.window,window.remainingPercent]);
  // A plan with no 5-hour limit, a week 12% used.
  let source=await read(weekOnly(12),now);
  assert.deepEqual([shape(source),source.notReported],[[['seven_day',88]],['five_hour']]);
  // A smaller plan starts: the same week now reads 70% used and a 5-hour limit appears.
  source=await read(both(3,70),now+300000);
  assert.deepEqual([shape(source),source.notReported],[[['five_hour',97],['seven_day',30]],undefined]);
  // A larger plan starts: the same week falls to 9% used and the 5-hour limit goes away again.
  source=await read(weekOnly(9),now+600000);
  assert.deepEqual([shape(source),source.notReported],[[['seven_day',91]],['five_hour']]);
  assert.equal(source.status,'ok');
  // A small change of allowance shows too.
  source=await read(weekOnly(9-ALLOWANCE_CHANGE_POINTS),now+900000);
  assert.deepEqual(shape(source),[['seven_day',91+ALLOWANCE_CHANGE_POINTS]]);
  // A reading a point lower is rounding: the higher one stays.
  source=await read(weekOnly(9-ALLOWANCE_CHANGE_POINTS-1),now+1200000);
  assert.deepEqual(shape(source),[['seven_day',91+ALLOWANCE_CHANGE_POINTS]]);
});

test('a model line is kept beside the windows, replaced by the next read and served while its reset is ahead', async t => {
  const runtime=await folder(t);
  const week={five_hour:{used_percentage:10,resets_at:seconds+3600},seven_day:{used_percentage:53,resets_at:seconds+3*86400}};
  const fable={name:'Fable',used_percentage:67,resets_at:seconds+3*86400};
  await recordClaudeLimits(runtime,{rate_limits:week,models:[fable,{name:'bad(name)',used_percentage:1,resets_at:seconds+60},{name:'Late',used_percentage:1,resets_at:seconds-1}]},now);
  const stored=JSON.parse(await readFile(path.join(runtime,'claude-limits','limits.json'),'utf8'));
  assert.deepEqual(stored.models,[{name:'Fable',usedPercentage:67,resetsAt:seconds+3*86400,observedAt:seconds}]);
  const source=claudeLimitsSource(stored,{enabled:true,now});
  assert.deepEqual(source.models,[{name:'Fable',usedPercent:67,resetsAt:new Date((seconds+3*86400)*1000).toISOString(),checkedAt:new Date(now).toISOString()}]);
  // A status line reading has no model list and keeps the stored one. A read with an empty list ends it.
  await recordClaudeLimits(runtime,{rate_limits:week},now+60000);
  assert.equal(claudeLimitsSource(JSON.parse(await readFile(path.join(runtime,'claude-limits','limits.json'),'utf8')),{enabled:true,now:now+60000}).models[0].name,'Fable');
  await recordClaudeLimits(runtime,{rate_limits:week,models:[]},now+120000);
  assert.equal(claudeLimitsSource(JSON.parse(await readFile(path.join(runtime,'claude-limits','limits.json'),'utf8')),{enabled:true,now:now+120000}).models,undefined);
  // Past its reset a model line is not served.
  assert.equal(claudeLimitsSource({...stored,windows:{seven_day:{usedPercentage:1,resetsAt:seconds+7*86400,observedAt:seconds}}},{enabled:true,now:(seconds+3*86400+1)*1000}).models,undefined);
});

// Claude Code's config file keeps the usage it last fetched. These are the fields the cache reader looks at.
const cachedConfig=({five=38,seven=15,fetchedAt=now,account='synthetic-account'}={})=>({oauthAccount:{accountUuid:'synthetic-account',emailAddress:'synthetic@example.invalid'},
  cachedUsageUtilization:{fetchedAtMs:fetchedAt,accountUuid:account,utilization:{
    five_hour:{utilization:Math.round(five),utilization_precise:five,resets_at:new Date((seconds+7200)*1000).toISOString()},
    seven_day:{utilization:Math.round(seven),utilization_precise:seven,resets_at:new Date((seconds+3*86400)*1000).toISOString()},
    seven_day_opus:null}}});

test('the cached usage keeps only the two windows, their resets and the fetch time', () => {
  assert.deepEqual(cleanUsageCache(cachedConfig({five:47.4,fetchedAt:now-60000}),now),{fetchedAt:now-60000,rate_limits:{
    five_hour:{used_percentage:47.4,resets_at:seconds+7200},seven_day:{used_percentage:15,resets_at:seconds+3*86400}}});
  assert.equal(cleanUsageCache(cachedConfig({account:'other-account'}),now),null);
  assert.equal(cleanUsageCache(cachedConfig({fetchedAt:now+3600000}),now),null);
  assert.equal(cleanUsageCache({},now),null);
  assert.equal(claudeConfigFile({HOME:'/synthetic/home'}),path.join('/synthetic/home','.claude.json'));
  assert.equal(claudeConfigFile({HOME:'/synthetic/home',CLAUDE_CONFIG_DIR:'/synthetic/config'}),path.join('/synthetic/config','.claude.json'));
});

// Dec 20: the usage command printed Claude Code's cached 38% at 21:42 and Observatory published it as read at 21:42,
// while the account was at 47%. The printed number is as old as the cache, and a newer cache read wins.
test('reproduces the 5-hour reading published as new while it was an old cached copy', async t => {
  const runtime=await folder(t);
  const fetched=now-50*60000;
  const printed={status:'read',usage:{rate_limits:{five_hour:{used_percentage:38,resets_at:seconds+7200},seven_day:{used_percentage:15,resets_at:seconds+3*86400}},notReported:[],models:[]}};
  const old=await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>printed,readCache:async()=>cleanUsageCache(cachedConfig({fetchedAt:fetched}),now)});
  assert.equal(old.status,'stale');
  assert.equal(old.checkedAt,new Date(fetched).toISOString());
  // A minute later another Claude Code process fetched 47% while the command was still printing the old copy.
  const later=now+60000;
  const fresh=await readClaudeLimits(runtime,{now:later,enabled:true,readUsage:async()=>printed,
    readCache:async()=>cleanUsageCache(cachedConfig({five:47,fetchedAt:later+2000}),later)});
  assert.equal(fresh.status,'ok');
  assert.equal(fresh.windows.find(window=>window.window==='five_hour').remainingPercent,53);
  // Read just now, then: never stamped later than the read that found it.
  assert.equal(fresh.checkedAt,new Date(later).toISOString());
});

test('a reading taken earlier never replaces a later one, and a command that fails still gets the cached copy', async t => {
  const runtime=await folder(t);
  await recordClaudeLimits(runtime,input(47,16),now,now);
  const merged=await recordClaudeLimits(runtime,input(38,15),now,now-10*60000);
  assert.equal(merged.windows.five_hour.usedPercentage,47);
  const source=await readClaudeLimits(runtime,{now:now+60000,enabled:true,readUsage:async()=>({status:'timed-out',usage:null}),
    readCache:async()=>cleanUsageCache(cachedConfig({five:52,seven:17,fetchedAt:now+30000}),now+60000)});
  assert.equal(source.windows.find(window=>window.window==='five_hour').remainingPercent,48);
  assert.equal(source.usageCommand,'timed-out');
});

test('an older reading neither drops nor brings back a window a newer read left out, and keeps the newer list', () => {
  const at=offset=>now+offset*60000;
  const reading=(offset,{five=true,notReported,models}={})=>{
    const raw=input();
    if(!five)delete raw.rate_limits.five_hour;
    return extractClaudeLimits({...raw,...(notReported?{notReported}:{}),...(models?{models}:{})},at(offset),at(offset));
  };
  // A newer read left the 5-hour window out; an older reading of it arrives later and must not bring it back.
  const newer=reading(10,{five:false,notReported:['five_hour']});
  const older=reading(0);
  const merged=mergeClaudeLimits(newer,older,at(11));
  assert.equal(merged.windows.five_hour,undefined);
  assert.deepEqual(merged.notReported,{names:['five_hour'],observedAt:at(10)/1000});
  // An older read that left it out does not drop a newer reading of it.
  const kept=mergeClaudeLimits(reading(10),reading(0,{five:false,notReported:['five_hour']}),at(11));
  assert.equal(kept.windows.five_hour.observedAt,at(10)/1000);
  assert.deepEqual(kept.notReported?.names ?? [],[]);
  // Model lines are replaced only by a read at least as new.
  const model=(offset,used)=>[{name:'Fable',used_percentage:used,resets_at:seconds+3*86400,observedAt:at(offset)/1000}];
  const withModels=reading(10,{models:model(10,60)});
  assert.equal(mergeClaudeLimits(withModels,reading(0,{models:model(0,40)}),at(11)).models[0].usedPercentage,60);
  assert.equal(mergeClaudeLimits(withModels,reading(12,{models:model(12,70)}),at(13)).models[0].usedPercentage,70);
});

test('the cached copy is refused for another account or when signed out, and a relative config folder names no file', () => {
  const signedOut=cachedConfig();
  delete signedOut.oauthAccount;
  assert.equal(cleanUsageCache(signedOut,now),null);
  const unnamed=cachedConfig();
  delete unnamed.cachedUsageUtilization.accountUuid;
  assert.notEqual(cleanUsageCache(unnamed,now),null);
  assert.equal(claudeConfigFile({HOME:'/synthetic/home',CLAUDE_CONFIG_DIR:'relative/config'}),null);
  assert.equal(claudeConfigFile({HOME:'/synthetic/home',CLAUDE_CONFIG_DIR:''}),path.join('/synthetic/home','.claude.json'));
});

test('the command reading is dated by the copy it printed, before or after the command ran', async t => {
  const runtime=await folder(t);
  const printed={status:'read',usage:{rate_limits:{five_hour:{used_percentage:38,resets_at:seconds+7200},seven_day:{used_percentage:15,resets_at:seconds+3*86400}},notReported:[],models:[]}};
  // Before the command the copy said 38% (fetched long ago); it printed that, then another process fetched 47%.
  const copies=[cleanUsageCache(cachedConfig({fetchedAt:now-50*60000}),now),cleanUsageCache(cachedConfig({five:47,fetchedAt:now}),now)];
  const source=await readClaudeLimits(runtime,{now,enabled:true,readUsage:async()=>printed,readCache:async()=>copies.shift()});
  assert.equal(source.windows.find(window=>window.window==='five_hour').remainingPercent,53);
  const stored=JSON.parse(await readFile(path.join(runtime,'claude-limits','limits.json'),'utf8'));
  assert.equal(stored.windows.five_hour.observedAt,seconds);
});

test('the Claude Code config file is read whole and refused once over the limit', async t => {
  const root=await folder(t);
  const home=path.join(root,'home');
  await mkdir(home);
  await fs.writeFile(path.join(home,'.claude.json'),JSON.stringify({...cachedConfig({fetchedAt:now-1000}),padding:'x'.repeat(100000)}));
  assert.equal((await readUsageCache({HOME:home},now)).fetchedAt,now-1000);
  assert.equal(await readUsageCache({HOME:path.join(root,'missing')},now),null);
});
