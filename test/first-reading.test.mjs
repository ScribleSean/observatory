// A new user: no limit was ever read. Counts, what to do next, the reading setup takes and the sooner retries.
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {mkdir,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {withFolder,testConfig} from './helpers.mjs';
import {combine} from '../lib/combine.mjs';
import {glanceView} from '../lib/glance-view.mjs';
import {agentStatus} from '../lib/agent-status.mjs';
import {buildLimits,menuHeadline} from '../lib/view-r2.mjs';
import {describe} from '../scripts/status.mjs';
import {providerContext,readOtherProviders,readProvider} from '../scripts/providers/index.mjs';
import {fillWindows} from '../scripts/provider-estimate.mjs';
import {adapter as claude} from '../scripts/providers/claude.mjs';
import {adapter as codex} from '../scripts/providers/codex.mjs';
import {adapter as gemini} from '../scripts/providers/gemini.mjs';
import {adapter as grok} from '../scripts/providers/grok.mjs';
import {firstReading,nextRetry,providerLine,MAX_TRIES,RETRY_MS} from '../scripts/first-reading.mjs';
import {runTicks,tick,writeGlance} from '../scripts/tick.mjs';
import {setup} from '../scripts/setup.mjs';
import {withRunLock} from '../lib/run-lock.mjs';

const now=Date.parse('2026-11-17T21:40:00Z'),H=3600000,iso=at=>new Date(at).toISOString();
const five={bucket:'x',window:'five_hour',durationMinutes:300},week={bucket:'x',window:'weekly',durationMinutes:10080};
const platform={darwin:'mac',win32:'windows',linux:'linux'}[process.platform];
const withHome=run=>withFolder(async home=>{
  const dataFolder=path.join(home,'data');
  await mkdir(dataFolder,{mode:0o700});
  await run({home,dataFolder,context:(config={},at=now)=>providerContext({dataFolder,platform,host:'Mac',providers:{},sources:{},...config},{now:at,timeZone:'UTC',home,environment:{}})});
});
const fill=(ctx,source,options)=>fillWindows(ctx,{id:'acme',name:'Acme'},source,{expect:[five,week],events:async()=>[now-2*H,now-6*H,now-9*24*H],...options});
const read=windows=>({status:'ok',checkedAt:iso(now),windows:windows.map(([def,used])=>({...def,remainingPercent:100-used,resetsAt:iso(now+2*H),checkedAt:iso(now),source:'live'}))});

test('a window that was never read and has no published size is counted, never given a percent',()=>withHome(async({context})=>{
  const source=await fill(context(),{status:'unavailable',windows:[]});
  assert.deepEqual(source.windows,[]);
  assert.deepEqual(source.counts.map(row=>[row.window,row.count,row.seen]),[['five_hour',1,false],['weekly',2,false]]);
  assert.equal(source.next,undefined,'the count is there, and nothing is known to do about it');
  // Nothing to count: say what is happening rather than nothing.
  const empty=await fill(context(),{status:'unavailable',windows:[]},{events:async()=>null});
  assert.deepEqual([empty.counts,empty.next,empty.unread],[undefined,'No reading yet, trying again',true]);
  assert.equal((await fill(context(),{status:'needs-auth',windows:[]})).next,'Sign in to see this limit');
}));

test('a live reading replaces the count at once, and the advice with it',()=>withHome(async({context})=>{
  assert.equal((await fill(context(),{status:'needs-auth',windows:[]})).counts.length,2);
  const live=await fill(context(),read([[five,20],[week,30]]),{next:'Do something'});
  assert.deepEqual([live.windows.length,live.counts,live.next,live.unread],[2,undefined,undefined,undefined]);
  // A plan without the 5-hour window gets no count for it.
  const later=await fill(context({},now+H),{status:'unavailable',windows:[],notReported:['five_hour']});
  assert.ok(!(later.counts ?? []).some(row=>row.window==='five_hour'));
}));

test('Claude: signed out it is counted, not installed it is not set up, and a read that hangs still counts',()=>withHome(async({home,context})=>{
  const ctx=()=>context({sources:{claudeLimits:true}});
  const none={provider:'Claude Code',scope:'account',status:'unavailable',windows:[],usageCommand:'not-found'};
  assert.equal((await claude.read(ctx(),{limits:async()=>none})).status,'not-connected');
  const folder=path.join(home,'.claude','projects','one');
  await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,'a.jsonl'),[1,2,30].map((ago,index)=>JSON.stringify({type:'assistant',uuid:String(index),timestamp:iso(now-ago*H),message:{id:String(index),role:'assistant'}})).join('\n')+'\n');
  const missing=await claude.read(ctx(),{limits:async()=>none});
  assert.equal(missing.next,'Install Claude Code to read this limit');
  assert.ok(missing.counts.length===2);
  const out=await claude.read(ctx(),{limits:async()=>({...none,status:'needs-auth',usageCommand:'signed-out'})});
  assert.deepEqual([out.counts.map(row=>row.count),out.next],[[2,3],'Sign in to see this limit']);
  const hung=await claude.read(ctx(),{limits:async()=>{throw Error('Timed out');}});
  assert.deepEqual([hung.status,hung.counts.map(row=>row.count)],['unavailable',[2,3]]);
}));

test('Codex: with neither a folder nor a client it is not set up, and each missing piece has its own advice',()=>withHome(async({home,context})=>{
  const options={quota:async()=>({status:'unavailable',provider:'Codex',windows:[]}),find:async()=>{throw Error('none');}};
  assert.equal((await codex.read(context(),options)).status,'not-connected');
  await mkdir(path.join(home,'.codex'));
  assert.equal((await codex.read(context(),options)).next,'Install Codex to read this limit');
  assert.equal((await codex.read(context(),{...options,find:async()=>'/codex'})).next,'No reading yet, trying again');
}));

test('Grok and Gemini say only what is true for how they are set up',()=>withHome(async({home,context})=>{
  const appFolder=path.join(home,'grok-app'),requestLog=path.join(home,'requests.jsonl');
  assert.equal((await grok.read(context({grok:{appFolder}}))).status,'not-connected','the app was never installed');
  await writeFile(requestLog,`${JSON.stringify({at:iso(now-H)})}\n`);
  const logged=await grok.read(context({grok:{requestLog}}));
  assert.deepEqual([logged.next,logged.counts.map(row=>row.count)],['Set grok.appFolder to read this limit',[1]]);
  await mkdir(appFolder);
  assert.equal((await grok.read(context({grok:{appFolder}}))).next,'Open Grok Bot once to read this limit');
  const logs=path.join(home,'.gemini','antigravity-cli','brain','one','.system_generated','logs');
  await mkdir(logs,{recursive:true});
  const source=await gemini.read(context({platform:'windows'}));
  assert.equal(source.next,'This limit is read on a Mac only');
  assert.deepEqual([source.windows,source.counts.map(row=>row.window)],[[],['five_hour','weekly']],'no size is published, and there is no daily window');
}));

const countRow=(window,durationMinutes,count,bucket='claude')=>({bucket,window,durationMinutes,count,checkedAt:iso(now),seen:false});
const out={status:'needs-auth',provider:'Claude Code',scope:'account',windows:[],unread:true,counts:[countRow('five_hour',300,37),countRow('seven_day',10080,212)],next:'Sign in to see this limit'};
const snap=(host,fields)=>({host,name:host==='Mac'?'Desk Mac':'Desk PC',snapshot:{collectedAt:iso(now),timezone:'UTC',...fields}});
const join=(...devices)=>combine(devices,{now,generatedBy:'Mac'});
const shownOn=(combined,host='Mac')=>glanceView(combined,{now,timeZone:'UTC',settings:{host}});

test('the panel, the tray, the agent status and the text show the count with no percent, and nothing leads with it',()=>{
  const combined=join(snap('Mac',{claudeLimits:out}));
  const glance=shownOn(combined),row=glance.providers.find(provider=>provider.engine==='claude');
  assert.equal(row.note,'Sign in to see this limit');
  assert.equal(row.binding,null);
  assert.deepEqual(row.windows.map(window=>[window.percent,window.fraction,window.resets,window.asOf]),
    [['37 requests',null,null,'on this computer, limit not read yet'],['212 requests',null,null,'on this computer, limit not read yet']]);
  assert.ok(glance.limits.some(limit=>limit.percent==='37 requests' && limit.fraction===null));
  assert.ok(glance.limits.some(limit=>limit.percent==='Not read yet' && limit.asOf==='Sign in to see this limit'));
  assert.equal(glance.icon.fraction,null);
  assert.deepEqual([glance.headline.used,glance.headline.unread,combined.glance.title],['No limit read yet',true,'No limit read yet']);
  for(const lead of [glance.icon.text,glance.headline,combined.glance.title])assert.doesNotMatch(String(lead),/request|\d+%/);
  assert.ok(!(combined.glance.forecast?.windows ?? []).some(window=>window.engine==='claude'));
  assert.ok(combined.glance.lines.some(line=>line.includes('37 requests on this computer, limit not read yet')));
  const status=agentStatus(combined,now),window=status.engines.claude.windows.five_hour;
  assert.deepEqual([window.percentLeft,window.count.requests,window.count.computers],[null,37,['Mac']]);
  assert.deepEqual([status.engines.claude.status,status.engines.claude.headroom,status.current],['unknown',null,false]);
  assert.match(describe(status),/37 requests on this computer, limit not read yet.*Sign in to see this limit\./);
});

test('the dashboard gets the count as a count',()=>{
  const combined=join(snap('Mac',{claudeLimits:out,grokLimits:{status:'unavailable',provider:'Grok',windows:[],unread:true,counts:[countRow('weekly',10080,9,'grok')],next:'Open Grok Bot once to read this limit'}}));
  const vm=buildLimits(combined,{devices:['Mac'],range:{unit:'week',anchor:'2026-11-17'},sources:['claude','codex','grok']},{now}),engine=vm.engines.find(row=>row.engine==='claude');
  assert.deepEqual(engine.windows.map(window=>[window.state,window.remaining,window.count.text]),[['count',null,'37 requests'],['count',null,'212 requests']]);
  assert.match(engine.windows[0].count.note,/^on .+, limit not read yet$/);
  assert.equal(engine.next,'Sign in to see this limit');
});

test('across computers a reading or an estimate beats a count, and two counts say they are two',()=>{
  const window=(source,used)=>({bucket:'claude',window:'five_hour',durationMinutes:300,remainingPercent:100-used,resetsAt:iso(now+2*H),checkedAt:iso(now),source,...(source==='estimated'?{basis:'3 requests'}:{})});
  for(const kind of ['live','estimated']) {
    const known={status:'ok',provider:'Claude Code',scope:'account',checkedAt:iso(now),windows:[window(kind,40)]};
    for(const devices of [[snap('Mac',{claudeLimits:out}),snap('Windows',{claudeLimits:known})],[snap('Windows',{claudeLimits:known}),snap('Mac',{claudeLimits:out})]]) {
      const combined=join(...devices);
      assert.equal(combined.view.claudeLimits.windows[0].remainingPercent,60,kind);
      assert.deepEqual(combined.glance.counts,[],'the other computer\'s count adds no row');
    }
  }
  const both=join(snap('Mac',{claudeLimits:out}),snap('Windows',{claudeLimits:{...out,counts:[countRow('five_hour',300,3)]}}));
  const rows=shownOn(both).providers.find(provider=>provider.engine==='claude').windows;
  assert.deepEqual(rows.map(row=>[row.percent,row.asOf]),[['40 requests','on 2 computers, limit not read yet'],['212 requests','on this computer, limit not read yet']]);
  // The hub shows a spoke's count under the spoke's name.
  const spoke=join(snap('Mac',{}),snap('Windows',{claudeLimits:out}));
  assert.match(shownOn(spoke).providers.find(provider=>provider.engine==='claude').windows[0].asOf,/^on (?!this computer).+, limit not read yet$/);
});

const stubs=[
  {id:'live',name:'Live',read:async()=>read([[five,20]])},
  {id:'out',name:'Out',read:async()=>({status:'needs-auth',windows:[],counts:[countRow('five_hour',300,4)],next:'Sign in to see this limit'})},
  {id:'gone',name:'Gone',read:async()=>({status:'not-connected',windows:[]})},
  {id:'off',name:'Off',read:async()=>{throw Error('must not be read');}},
  {id:'bad',name:'Bad',read:async()=>{throw Error('no');}},
];
test('the first reading says one plain line for each provider, and stops at its deadline',()=>withHome(async({dataFolder})=>{
  const config={...testConfig(dataFolder),providers:{off:{limits:false}}};
  const lines=await firstReading(config,{adapters:stubs,now});
  assert.deepEqual(lines,['Live: read live, 5-hour 20% used','Out: counted, 5-hour 4 requests on this computer, limit not read yet. Sign in to see this limit',
    'Gone: not set up on this computer','Off: off in the settings','Bad: No reading yet, trying again']);
  const slow=await firstReading(config,{adapters:[stubs[0],{id:'slow',name:'Slow',read:()=>new Promise(()=>{})}],now,deadlineMs:50});
  assert.deepEqual(slow,[lines[0],'Slow: still reading, it shows once Observatory has run']);
  // A tick that is running already keeps the lock, and no provider is read a second time.
  await withRunLock(path.join(dataFolder,'.runtime','tick.lock'),async()=>{
    const busy=await firstReading(config,{adapters:[{id:'x',name:'X',read:async()=>assert.fail('read twice')}],now});
    assert.match(busy.join(),/reading right now/);
  });
  assert.equal(providerLine('A',{status:'ok',windows:[{...week,remainingPercent:40,source:'estimated'}]},'Mac'),'A: estimated, weekly about 60% used');
}));

async function runSetup(options) {
  const lines=[],before={config:process.env.OBSERVATORY_CONFIG,claude:process.env.CLAUDE_CONFIG_DIR};
  await withFolder(async folder=>{
    process.env.OBSERVATORY_CONFIG=path.join(folder,'observatory.config.json');
    process.env.CLAUDE_CONFIG_DIR=folder;
    try {
      const example=JSON.parse(readFileSync(new URL('../observatory.config.example.json',import.meta.url),'utf8'));
      if(!options.dryRun)await writeFile(process.env.OBSERVATORY_CONFIG,JSON.stringify({...example,dataFolder:path.join(folder,'data')}));
      await setup({login:false,platform:'linux',log:line=>lines.push(line),runDoctor:async()=>{},...options});
      if(options.dryRun)assert.deepEqual(await readdir(folder),[]);
    } finally {
      for(const [key,value] of [['OBSERVATORY_CONFIG',before.config],['CLAUDE_CONFIG_DIR',before.claude]])if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
  });
  return lines.join('\n');
}
test('setup prints the first reading, a failure does not fail it, and a dry run only says it would',{skip:process.platform==='win32'?'Linux paths need a POSIX computer':false},async()=>{
  const good=await runSetup({readFirst:async()=>['Claude: read live, 5-hour 20% used']});
  assert.match(good,/Claude: read live, 5-hour 20% used[\s\S]*Done\./);
  const bad=await runSetup({readFirst:async()=>{throw Error('no');}});
  assert.match(bad,/Not read yet[\s\S]*Done\./);
  assert.match(await runSetup({dryRun:true,readFirst:async()=>assert.fail('a dry run read')}),/would take a first reading/);
});
test('the first reading comes before the app starts, on every platform',()=>{
  const source=readFileSync(new URL('../scripts/setup.mjs',import.meta.url),'utf8'),body=source.slice(source.indexOf('export async function setup('));
  const at=body.indexOf('await takeFirstReading(');
  assert.ok(at>body.indexOf('await installMacApp(') && at<body.indexOf("act('start the menu bar app"));
  assert.ok(at<body.indexOf('start the tray app now'));
});

test('a provider never read live is tried again sooner, a few times, never before its own next attempt',()=>withHome(async({dataFolder})=>{
  const config=testConfig(dataFolder),waiting={providerLimits:{acme:{status:'unavailable',windows:[]}}};
  // The provider's own wait is longer than a minute, so it decides.
  const held={providerLimits:{acme:{status:'unavailable',windows:[],nextAttemptAt:iso(now+3*60000)}}};
  assert.equal(await nextRetry(config,held,{now}),iso(now+3*60000));
  for(let left=MAX_TRIES-1;left>0;left--)assert.equal(await nextRetry(config,waiting,{now}),iso(now+RETRY_MS));
  assert.equal(await nextRetry(config,waiting,{now}),null,'back to the usual time');
  for(const status of ['needs-auth','not-connected','off','unsupported'])
    assert.equal(await nextRetry(config,{providerLimits:{other:{status,windows:[]}}},{now}),null,status);
  assert.equal(await nextRetry(config,{providerLimits:{far:{status:'unavailable',windows:[],nextAttemptAt:iso(now+10*60000)}}},{now}),null,'the usual tick comes first');
}));
test('a provider that was read once is not retried sooner',()=>withHome(async({dataFolder,context})=>{
  await fill(context(),read([[five,20]]));
  assert.equal(await nextRetry(testConfig(dataFolder),{providerLimits:{acme:{status:'unavailable',windows:[]}}},{now}),null);
}));
test('the tick hands the time to the apps, and waits for it itself on Linux only',()=>withHome(async({dataFolder})=>{
  const config={...testConfig(dataFolder),role:'spoke'},retryAt=iso(now+RETRY_MS),combined=join(snap('Mac',{}));
  const done=await tick(config,{collectStep:async()=>({}),spokeStep:async()=>combined,retryStep:async()=>retryAt,archiveStep:async()=>0,eventsStep:async()=>0,checkStep:async()=>null});
  assert.equal(done.value.retryAt,retryAt);
  const file=path.join(dataFolder,'public','local','glance.json');
  assert.equal(JSON.parse(readFileSync(file,'utf8')).retryAt,retryAt);
  await writeGlance(config,combined,{now,flags:async()=>[]});
  assert.ok(existsSync(file) && !('retryAt' in JSON.parse(readFileSync(file,'utf8'))));
  for(const [on,runs] of [['linux',1+MAX_TRIES],['mac',1]]) {
    let count=0;const waits=[];
    await runTicks({platform:on},async()=>{count++;return {value:{retryAt}};},{sleep:async ms=>waits.push(ms),now:()=>now});
    assert.equal(count,runs,on);
    assert.ok(waits.every(ms=>ms===RETRY_MS));
  }
}));
test('with Claude on and its reading lost, the icon says Unknown and never Off',()=>{
  const icon=shownOn(join(snap('Mac',{claudeLimits:{...out,status:'unavailable',unread:false,next:undefined}}))).icon;
  assert.deepEqual([icon.state,icon.fraction,icon.text],['stale',null,'Unknown'],'read before, so it is not a first run');
});
test('both apps run one tick when the retry time has passed, and draw no bar for a count',()=>{
  const read=file=>readFileSync(new URL(`../glance/${file}`,import.meta.url),'utf8');
  const mac=read('mac/Glance.swift'),windows=read('windows/Glance.cs');
  assert.match(mac,/state\.retryAt = date\(json\["retryAt"\]\)/);
  assert.match(mac,/retry <= Date\(\), tickStarted < retry \{ runTick\(\) \}/);
  assert.equal(mac.match(/\.opacity\(window\.counted \? 0 : 1\)/g)?.length,2);
  assert.match(windows,/RetryAt = Date\(Get\(json, "retryAt"\)\)/);
  assert.match(windows,/retry\.Value <= DateTime\.UtcNow && tickStarted < retry\.Value\) RunTick\(\);/);
  assert.match(windows,/if \(!row\.Counted\) Bar\(/);
});

// Every string of a value, so no surface can hide the word in a field nobody thought of.
const words=value=>typeof value==='string'?[value]:value && typeof value==='object'?Object.values(value).flatMap(words):[];
const says=value=>words(value).filter(text=>/unknown/i.test(text));
const never=(provider,status,extra)=>({status,provider,scope:'account',windows:[],unread:true,...extra});
const newUsers={
  'signed out':{claudeLimits:out,quota:never('Codex','needs-auth',{next:'Sign in to see this limit'})},
  'waiting for a first read':{claudeLimits:never('Claude Code','unavailable',{next:'No reading yet, trying again'}),quota:never('Codex','unavailable'),
    grokLimits:never('Grok','unavailable',{next:'Open Grok Bot once to read this limit'}),providerLimits:{gemini:never('Gemini','unavailable',{next:'Set up the agy CLI to read this limit'})}},
  'with nothing installed':{},
};
test('while nothing was ever read, no surface says Unknown about a limit and the panel has no headline bar',()=>{
  for(const [user,fields] of Object.entries(newUsers)) {
    const combined=join(snap('Mac',fields)),glance=shownOn(combined);
    assert.equal(combined.glance.unread,true,user);
    assert.deepEqual([glance.headline.used,glance.headline.fraction,glance.headline.unread],['No limit read yet',null,true],user);
    if(user!=='signed out')assert.deepEqual([glance.icon.state,glance.icon.text,glance.icon.tip,glance.icon.readout],['stale','Not read yet','No limit read yet',[]],user);
    assert.deepEqual(says([glance.headline.text,glance.headline.used,glance.icon,glance.limits,glance.providers,glance.bar,combined.glance.title]),[],user);
    // The Today lines are about computers and spend, where Unknown keeps its meaning.
    const lines=combined.glance.lines;
    assert.deepEqual(says(lines.slice(0,lines.indexOf('Today'))),[],user);
    const status=agentStatus(combined,now);
    assert.deepEqual([status.engines.claude.unread,status.engines.codex.unread],[true,true],user);
    assert.doesNotMatch(describe(status),/unknown/i,user);
    assert.deepEqual(says([...Object.values(status.engines).map(engine=>engine.forecast.headline),...Object.values(status.engines.claude.windows).map(window=>window.forecast.headline)]),[],user);
  }
  // A first run, before anything was combined.
  const first=glanceView(null,{now,timeZone:'UTC'});
  assert.deepEqual([first.icon.text,first.icon.tip,first.headline.used],['Not read yet','No limit read yet','No limit read yet']);
});
test('a limit that was read before and then lost is not called unread, on this computer or another',()=>{
  const old={status:'stale',provider:'Claude Code',scope:'account',checkedAt:iso(now-2*H),windows:[{bucket:'claude',window:'seven_day',durationMinutes:10080,remainingPercent:40,resetsAt:iso(now+50*H),checkedAt:iso(now-2*H),source:'live'}]};
  const dated=join(snap('Mac',{claudeLimits:old}));
  assert.equal(dated.glance.unread,undefined);
  assert.match(shownOn(dated).headline.used,/^60% of the week used, as of /);
  const lost={status:'unavailable',provider:'Claude Code',scope:'account',windows:[]};
  // A computer that could not be read may have a reading, so nothing is claimed for it.
  const away=combine([snap('Mac',{claudeLimits:never('Claude Code','unavailable')}),{host:'Windows',error:'offline'}],{now});
  for(const combined of [away,join(snap('Mac',{claudeLimits:lost})),join(snap('Mac',{claudeLimits:never('Claude Code','unavailable')}),snap('Windows',{claudeLimits:lost})),
    join(snap('Mac',{claudeLimits:never('Claude Code','unavailable'),limitHistory:[{host:'Mac',status:'ok',checkedAt:iso(now),points:[{p:'claude',w:'seven_day',o:'Mac',t:iso(now-30*H),r:40,x:iso(now-H),d:10080}]}]}))]) {
    assert.equal(combined.view.claudeLimits.unread,undefined);
    assert.equal(shownOn(combined).headline.used,'Used: Unknown');
  }
});
test('an adapter that fails is not read yet until its first reading, and Unknown after it',()=>withHome(async({context})=>{
  const broken={id:'acme',name:'Acme',read:async()=>{throw Error('no');}};
  const read1=(await readOtherProviders(context(),[broken])).acme;
  assert.deepEqual([read1.status,read1.unread,read1.next],['unavailable',true,'No reading yet, trying again']);
  const hurt=new Proxy(context(),{get:(own,key)=>{if(key==='home')throw Error('no');return own[key];}});
  assert.deepEqual(await readProvider('claude',hurt),{provider:'Claude',scope:'account',status:'unavailable',windows:[],unread:true,next:'No reading yet, trying again'});
  await fill(context(),read([[five,20]]));
  assert.equal((await readOtherProviders(context(),[broken])).acme.unread,undefined);
}));
test('both apps leave out the headline bar and have words of their own before the first glance',()=>{
  const read=file=>readFileSync(new URL(`../glance/${file}`,import.meta.url),'utf8');
  const mac=read('mac/Glance.swift'),windows=read('windows/Glance.cs');
  assert.match(mac,/if !state\.unread \|\| state\.fraction != nil \{ bar\(/);
  assert.match(windows,/if \(!s\.Unread \|\| s\.Fraction\.HasValue\)\s*\{\s*var headBar/);
  for(const source of [mac,windows]) {assert.match(source,/"Not read yet"/);assert.match(source,/"No limit read yet"/);}
});

// The states several computers can be in, through every surface at once.
const surfaces=combined=>{
  const glance=shownOn(combined),status=agentStatus(combined,now);
  const engines=buildLimits(combined,{devices:['Mac'],range:{unit:'week',anchor:'2026-11-17'},sources:['claude','codex','grok']},{now}).engines;
  return {glance:[glance.headline.used,glance.icon.text,glance.icon.tip,glance.providers.find(row=>row.engine==='claude'),glance.limits.filter(row=>row.engine==='claude')],lines:combined.glance.lines.filter(line=>/^ {2}Claude/.test(line)),
    status:[describe(status).split('\n').filter(line=>/^claude/i.test(line)),status.engines.claude.next,Object.values(status.engines.claude.windows).map(window=>window.count?.label)],dashboard:engines.filter(row=>row.engine==='claude').map(row=>[row.windows,row.next,row.unread])};
};
const lostCount=(count=5)=>({status:'unavailable',provider:'Claude Code',scope:'account',windows:[],counts:[{...countRow('five_hour',300,count),seen:true}]});
const trying=count=>never('Claude Code','unavailable',{next:'No reading yet, trying again',...(count?{counts:[countRow('five_hour',300,count)]}:{})});
const point=(p,w,d)=>({limitHistory:[{host:'Mac',status:'ok',checkedAt:iso(now),points:[{p,w,o:'Mac',t:iso(now-3*H),r:40,x:iso(now-H),d}]}]});
test('a limit any computer has read, or may have read, is never called unread on any surface',()=>{
  const older={status:'unavailable',provider:'Claude Code',scope:'account',windows:[]};
  const cases={
    'one computer, in the history':[snap('Mac',{claudeLimits:trying(3),...point('claude','five_hour',300)})],
    'one computer, read once then lost':[snap('Mac',{claudeLimits:lostCount()})],
    'two up, the second read it':[snap('Mac',{claudeLimits:trying(3)}),snap('Windows',{claudeLimits:lostCount()})],
    'two up, the first read it':[snap('Mac',{claudeLimits:lostCount()}),snap('Windows',{claudeLimits:trying(3)})],
    'one on an older version':[snap('Mac',{claudeLimits:trying(3)}),snap('Windows',{claudeLimits:older})],
    'one on an older version, no count':[snap('Mac',{claudeLimits:trying()}),snap('Windows',{claudeLimits:older})],
    'one never received':[snap('Mac',{claudeLimits:trying(3)}),{host:'Windows',error:'offline'}],
    'one never received, no count':[snap('Mac',{claudeLimits:trying()}),{host:'Windows',error:'offline'}],
  };
  for(const [name,devices] of Object.entries(cases)) {
    const combined=join(...devices),said=words(surfaces(combined)).filter(text=>/not read yet|no limit read yet|trying again/i.test(text));
    assert.deepEqual(said,[],name);
    assert.deepEqual([combined.view.claudeLimits.unread,combined.view.claudeLimits.next,combined.glance.unread],[undefined,undefined,undefined],name);
    if(!name.includes('no count'))assert.ok(words(surfaces(combined)).some(text=>/no current limit reading/.test(text)),name);
  }
  // Two that never read it say so on every surface, whether the second one is up or its last snapshot is old.
  const old=snap('Windows',{claudeLimits:trying(4)});old.snapshot.collectedAt=iso(now-3*H);
  for(const [second,text] of [[snap('Windows',{claudeLimits:trying(4)}),/^7 requests on 2 computers, limit not read yet/],[old,/^3 requests on this computer, limit not read yet/]]) {
    const combined=join(snap('Mac',{claudeLimits:trying(3)}),second);
    assert.equal(combined.glance.unread,true);
    assert.deepEqual(says(Object.values(surfaces(combined))),[]);
    assert.match(agentStatus(combined,now).engines.claude.windows.five_hour.count.label,text);
  }
});
test('the advice is from the computer closest to a reading, in either order',()=>{
  const both=(first,second)=>[[first,second],[second,first]];
  const signedOut=never('Claude Code','needs-auth',{next:'Sign in to see this limit'});
  const missing=never('Claude Code','unavailable',{canRead:false,next:'Install Claude Code to read this limit',counts:[countRow('five_hour',300,12)]});
  for(const devices of [...both(snap('Mac',{claudeLimits:signedOut}),snap('Windows',{claudeLimits:missing})),...both(snap('Mac',{claudeLimits:signedOut}),snap('Windows',{claudeLimits:{...missing,next:undefined}}))]) {
    const {claudeLimits}=join(...devices).view;
    assert.deepEqual([claudeLimits.status,claudeLimits.observedOn,claudeLimits.next,claudeLimits.counts[0].count,'canRead' in claudeLimits],['needs-auth','Mac','Sign in to see this limit',12,false]);
  }
  const agy=never('Gemini','unavailable',{next:'Run agy once to check its sign-in'});
  const windows=never('Gemini','unavailable',{canRead:false,next:'This limit is read on a Mac only',counts:[countRow('weekly',10080,8,'gemini')]});
  for(const devices of both(snap('Mac',{providerLimits:{gemini:agy}}),snap('Windows',{providerLimits:{gemini:windows}}))) {
    const source=join(...devices).view.providerLimits.gemini;
    assert.deepEqual([source.observedOn,source.next,source.counts[0].hosts],['Mac','Run agy once to check its sign-in',['Windows']]);
  }
  // A computer whose snapshot is old does not speak for one that is up.
  const old=snap('Windows',{claudeLimits:trying()});old.snapshot.collectedAt=iso(now-3*H);
  for(const devices of both(old,snap('Mac',{claudeLimits:missing}))) {
    const source=join(...devices).view.claudeLimits;
    assert.deepEqual([source.observedOn,source.next],['Mac','Install Claude Code to read this limit']);
  }
  // The closest computer has a count and nothing to advise. Advice for one further from a reading does not stand in,
  // whether that one is up, has an old snapshot or is switched off.
  const counted=never('Claude Code','unavailable',{counts:[countRow('five_hour',300,3)]}),mac=snap('Mac',{claudeLimits:counted});
  const stale=snap('Windows',{claudeLimits:trying()});stale.snapshot.collectedAt=iso(now-3*H);
  for(const [name,second] of [['up',snap('Windows',{claudeLimits:missing})],['stale',stale],['off',{...snap('Windows',{claudeLimits:trying()}),off:true}]])for(const devices of both(mac,second)) {
    const source=join(...devices).view.claudeLimits;
    assert.deepEqual([source.observedOn,source.unread,source.next],['Mac',true,undefined],name);
  }
  // No computer has the tool at all.
  const gone=join(snap('Mac',{claudeLimits:{status:'not-connected',windows:[]}}),snap('Windows',{claudeLimits:{status:'not-connected',windows:[]}})).view.claudeLimits;
  assert.deepEqual([gone.status,gone.unread,gone.next],['not-connected',true,undefined]);
});
test('a limit turned off in the settings gives no advice, and with every limit off nothing waits for a reading',()=>{
  const codex=never('Codex','unavailable',{next:'Install Codex to read this limit'});
  const one=combine([snap('Mac',{claudeLimits:trying(),quota:codex})],{now,generatedBy:'Mac',engines:{codex:'off'}});
  assert.deepEqual([one.view.quota.next,one.view.claudeLimits.next,one.glance.unread],[undefined,'No reading yet, trying again',true]);
  const engine=buildLimits(one,{devices:['Mac'],range:{unit:'week',anchor:'2026-11-17'},sources:['claude','codex']},{now}).engines.find(row=>row.engine==='codex');
  assert.deepEqual([engine.next,engine.off],[null,true]);
  for(const options of [{sources:{claudeLimits:false,codexLimits:false,grokLimits:false}},{engines:{claude:'off',codex:'off',grok:'off'}}]) {
    const combined=combine([snap('Mac',{claudeLimits:trying(),quota:codex,providerLimits:{gemini:{status:'off',provider:'Gemini',windows:[]}}})],{now,generatedBy:'Mac',...options}),glance=shownOn(combined);
    if(options.sources)assert.deepEqual([glance.headline.text,menuHeadline(combined,now)],['Off','Off']);
    assert.deepEqual([combined.glance.title,combined.glance.unread,glance.headline.used,glance.headline.unread,glance.icon.state,glance.icon.text],['Off',undefined,'Off',true,'off','Off']);
    assert.deepEqual(words([glance.headline,glance.icon,glance.providers,glance.limits,combined.glance.title]).filter(text=>/not read yet|no limit read|unknown|trying/i.test(text)).filter(text=>text!==glance.headline.tone),[]);
  }
});
test('only a provider the next run can try uses up a sooner try',()=>withHome(async({dataFolder})=>{
  const config=testConfig(dataFolder),none={status:'unavailable',windows:[]};
  const pair={providerLimits:{soon:none,later:{...none,nextAttemptAt:iso(now+2*60000)}}};
  for(let time=0;time<MAX_TRIES;time++)assert.equal(await nextRetry(config,pair,{now}),iso(now+RETRY_MS));
  // `later` was never tried, so it has every one of its tries left.
  for(let time=0;time<MAX_TRIES;time++)assert.equal(await nextRetry(config,pair,{now}),iso(now+2*60000));
  assert.equal(await nextRetry(config,pair,{now}),null);
}));
test('a provider this computer cannot read live is not tried again sooner',()=>withHome(async({home,context})=>{
  const requestLog=path.join(home,'requests.jsonl');
  await writeFile(requestLog,`${JSON.stringify({at:iso(now-H)})}\n`);
  await mkdir(path.join(home,'.gemini','antigravity-cli','brain'),{recursive:true});
  const ctx=context({platform:'windows',grok:{requestLog}});
  const data={grokLimits:await grok.read(ctx),providerLimits:{gemini:await gemini.read(ctx)}};
  assert.deepEqual([data.grokLimits.canRead,data.providerLimits.gemini.canRead],[false,false]);
  assert.equal(await nextRetry(ctx.config,data,{now}),null);
  assert.equal(await nextRetry(ctx.config,{grokLimits:{status:'ok',windows:[],notReported:['weekly']}},{now}),null,'the app said there is no such limit');
}));
