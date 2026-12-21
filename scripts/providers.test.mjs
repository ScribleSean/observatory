import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,symlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {withFolder} from '../test/helpers.mjs';
import {loadAdapters,readOtherProviders,providerContext} from './providers/index.mjs';
import {parseUsage,usageCommand,adapter as gemini} from './providers/gemini.mjs';
import {recordedLimits,adapter as codex} from './providers/codex.mjs';
import {adapter as grok} from './providers/grok.mjs';
import {requestTimesIn} from './grok-usage.mjs';
import {estimateWindow,fillWindows} from './provider-estimate.mjs';
import {publishedLimit} from './plan-limits.mjs';
import {parseClaudeUsage} from './claude-usage-command.mjs';
import {extractClaudeLimits,claudeLimitsSource} from './claude-limits.mjs';
import {readingsFrom} from './limit-history.mjs';
import {combine} from '../lib/combine.mjs';
import {glanceView} from '../lib/glance-view.mjs';
import {agentStatus} from '../lib/agent-status.mjs';
import {describe} from './status.mjs';
import {parseConfig} from '../lib/config.mjs';
import {toolEnvironment} from '../lib/tool-env.mjs';
import {readAccountSnapshot} from './read-quota.mjs';

const now=Date.parse('2026-11-17T21:40:00Z'),H=3600000,iso=at=>new Date(at).toISOString();
const five={bucket:'x',window:'five_hour',durationMinutes:300},week={bucket:'x',window:'weekly',durationMinutes:10080};
const reading=(def,used,resetsAt,checkedAt)=>({...def,remainingPercent:100-used,resetsAt:resetsAt===null?null:iso(resetsAt),checkedAt:iso(checkedAt)});
const platform={darwin:'mac',win32:'windows',linux:'linux'}[process.platform];

const withHome=run=>withFolder(async home=>{
  const dataFolder=path.join(home,'data');
  await mkdir(dataFolder,{mode:0o700});
  await run({home,context:(config={},at=now)=>providerContext({dataFolder,platform,providers:{},...config},{now:at,timeZone:'UTC',home,environment:{}})});
});

const usage=(buckets)=>JSON.stringify({status:'SUCCESS',command:{name:'usage',data:{groups:[{name:'Gemini Models',buckets},
  {name:'Other models',buckets:[{id:'3p-weekly',window:'weekly',remaining_fraction:0.1}]}]}}});
const LIVE=usage([{id:'gemini-weekly',window:'weekly',remaining_fraction:0.7234,reset_time:iso(now+100*H)},{id:'gemini-5h',window:'5h',remaining_fraction:0.756,reset_time:iso(now+2*H)}]);

test('every file in the providers folder is an adapter, and a new one needs only its own file',async()=>{
  assert.deepEqual((await loadAdapters()).map(adapter=>[adapter.id,adapter.setting ?? null]),[['claude','claudeLimits'],['codex','codexLimits'],['gemini',null],['grok','grokLimits']]);
  await withHome(async({home,context})=>{
    const folder=path.join(home,'adapters');
    await mkdir(folder);
    await writeFile(path.join(folder,'acme.mjs'),`export const adapter={id:'acme',name:'Acme',async read(ctx) {
      const at=new Date(ctx.now).toISOString();
      return {status:'ok',checkedAt:at,windows:[{bucket:'acme',window:'monthly',durationMinutes:43200,remainingPercent:40,resetsAt:new Date(ctx.now+86400000).toISOString(),checkedAt:at,source:'live'}]};
    }};`);
    await writeFile(path.join(folder,'broken.mjs'),`export const adapter={id:'broken',name:'Broken',async read() {throw Error('no');}};`);
    const adapters=await loadAdapters(pathToFileURL(folder+path.sep));
    const providerLimits=await readOtherProviders(context(),adapters);
    assert.equal(providerLimits.broken.status,'unavailable');
    assert.equal((await readOtherProviders(context({providers:{acme:{limits:false}}}),adapters)).acme.status,'off');
    // It reaches the panel with no other change.
    const combined=combine([{host:'Mac',snapshot:{collectedAt:iso(now),timezone:'UTC',providerLimits}}],{now,generatedBy:'Mac'});
    const panel=glanceView(combined,{now,timeZone:'UTC'}).providers.find(provider=>provider.engine==='acme');
    assert.deepEqual([panel.name,panel.note,panel.windows.map(window=>[window.percent,window.resets,window.asOf])],['Acme',null,[['60%','Wed 9:45 PM',null]]]);
  });
});

test('Gemini reads its own windows from the usage command and leaves other models out',()=>{
  const live=parseUsage(LIVE,now);
  assert.deepEqual(live.windows.map(window=>[window.window,window.durationMinutes,window.remainingPercent,window.resetsAt]),
    [['weekly',10080,72.3,iso(now+100*H)],['five_hour',300,75.6,iso(now+2*H)]]);
  // A window that has not started has no reset, and one whose reset has passed has started over.
  const idle=parseUsage(usage([{id:'gemini-weekly',window:'weekly',remaining_fraction:1},{id:'gemini-5h',window:'5h',remaining_fraction:0.2,reset_time:iso(now-H)}]),now);
  assert.deepEqual(idle.windows.map(window=>[window.remainingPercent,window.resetsAt]),[[100,null],[100,null]]);
  for(const bad of ['','{}',usage([]),JSON.stringify({status:'ERROR'}),usage([{id:'gemini-5h',window:'5h',remaining_fraction:7}])])assert.equal(parseUsage(bad,now),null);
});

test('Gemini is not connected without its tool, counted before its first reading, live with it, and estimated from transcripts when the command fails',()=>withHome(async({home,context})=>{
  assert.equal((await gemini.read(context())).status,'not-connected');
  const cli=path.join(home,'.gemini','antigravity-cli'),logs=path.join(cli,'brain','one','.system_generated','logs'),command=path.join(home,'agy-test');
  // Installed and set up, with no session yet and a failed first read: that is not a tool that is missing.
  await mkdir(path.join(cli,'cache'),{recursive:true});
  await writeFile(path.join(cli,'cache','onboarding.json'),'{}');
  await writeFile(command,'',{mode:0o755});
  const fresh=await gemini.read(context({platform:'mac',providers:{gemini:{path:command}}}),{run:async()=>({output:null,ending:'failed'})});
  assert.deepEqual([fresh.status,fresh.unread,fresh.next,fresh.canRead],['unavailable',true,'Run agy once to check its sign-in',undefined]);
  await mkdir(logs,{recursive:true});
  const line=(at,type='PLANNER_RESPONSE')=>JSON.stringify({type,created_at:iso(at),content:'private words'})+'\n';
  await writeFile(path.join(logs,'transcript.jsonl'),line(now-2*H)+line(now-H)+line(now-H,'USER_INPUT'));
  // Never read live: its own two windows are counted. The daily limit of the Gemini CLI is another product's.
  const failing={run:async()=>({output:null,ending:'failed'})},config={platform:'mac',providers:{gemini:{path:command}}};
  const unread=await gemini.read(context({...config,providers:{gemini:{path:command,plan:'pro'}}}),failing);
  assert.deepEqual([unread.windows,unread.counts.map(row=>[row.window,row.count])],[[],[['five_hour',2],['weekly',2]]]);
  const live=await gemini.read(context(config),{run:async(file,args)=>{assert.equal(file,'/usr/bin/sandbox-exec');assert.ok(args.includes(command) && args.includes('usage'));return {output:LIVE,ending:'read'};}});
  assert.deepEqual(live.windows.map(window=>[window.window,window.source]),[['five_hour','live'],['weekly','live']]);
  // Three hours later the command fails: the 5-hour window reset an hour ago and one request came after it.
  const later=now+3*H;
  await writeFile(path.join(logs,'transcript.jsonl'),line(now-2*H)+line(now-H)+line(now+2.5*H));
  const carried=await gemini.read(context(config,later),failing);
  // The weekly reading still holds until its reset, so only the 5-hour window is estimated.
  assert.deepEqual(carried.windows.map(window=>[window.window,window.source,window.remainingPercent]),[['five_hour','estimated',87.8],['weekly','live',72.3]]);
  assert.equal(carried.windows[0].resetsAt,iso(now+7.5*H));
}));

test('an estimate says what it is based on and never passes 100%',()=>{
  const last=reading(week,20,now-H,now-20*H),make=(events,extra={})=>estimateWindow({id:'none',name:'Tool',def:week,last,measured:last,events,now,...extra});
  assert.deepEqual([make([]).remainingPercent,make([]).basis],[100,'no Tool use recorded on this computer since the last live reading or reset']);
  const one=now-60*H;
  assert.equal(make([one,now-1000]).remainingPercent,80);
  assert.equal(make([one,...Array(9).fill(now-1000)]).remainingPercent,0);
  // Logs that cannot be counted: the pace before the last reading.
  assert.match(make(null).basis,/average pace/);
  assert.equal(estimateWindow({id:'none',name:'Tool',def:week,last:null,measured:null,events:[one],now}),null,'nothing measures it, so nothing is made up');
  // A 5-hour window starts with the first use after a reset.
  const short=reading(five,10,now-8*H,now-9*H);
  const next=estimateWindow({id:'none',name:'Tool',def:five,last:short,measured:short,events:[now-10*H,now-7*H,now-H],now});
  assert.deepEqual([next.remainingPercent,next.resetsAt],[90,iso(now+4*H)]);
  assert.deepEqual(publishedLimit('codex',300,{detected:'plus'}),{limit:15,plan:'plus',assumed:false});
  assert.equal(publishedLimit('codex',300).assumed,true);
  assert.equal(publishedLimit('grok',10080),null);
  for(const minutes of [300,1440,10080])assert.equal(publishedLimit('gemini',minutes,{configured:'pro'}),null);
});

test('a live window is never replaced, and a window the plan lacks is not made up',()=>withHome(async({context})=>{
  const source={status:'ok',checkedAt:iso(now),notReported:['five_hour'],windows:[reading(week,30,now+H,now)]};
  const filled=await fillWindows(context(),{id:'tool',name:'Tool'},source,{expect:[five,week],events:async()=>[]});
  assert.deepEqual(filled.windows.map(window=>[window.window,window.source]),[['weekly','live']]);
  const signedOut={status:'needs-auth',windows:[]};
  assert.equal(await fillWindows(context(),{id:'tool',name:'Tool'},signedOut,{expect:[five],events:async()=>[]}),signedOut);
}));

test('Codex uses the client, then the limits its own log recorded',()=>withHome(async({home,context})=>{
  const line=JSON.stringify({timestamp:iso(now-H),type:'event_msg',payload:{type:'token_count',rate_limits:{limit_id:'codex',
    primary:{used_percent:12,window_minutes:300,resets_at:(now+H)/1000},secondary:{used_percent:40,window_minutes:10080,resets_at:(now+50*H)/1000}}}});
  assert.deepEqual(recordedLimits(line).windows.map(window=>[window.window,window.remainingPercent]),[['primary',88],['secondary',60]]);
  assert.equal(recordedLimits('{"payload":{}}'),null);
  const folder=path.join(home,'.codex','sessions','2026');
  await mkdir(folder,{recursive:true});
  await writeFile(path.join(folder,'rollout-2026-11-17T20-00-00-a.jsonl'),`${line}\n`);
  const down=async()=>({status:'unavailable',provider:'Codex',scope:'account',windows:[]});
  const recorded=await codex.read(context(),{quota:down});
  assert.deepEqual([recorded.status,recorded.windows.map(window=>[window.window,window.source,window.remainingPercent])],['stale',[['primary','live',88],['secondary','live',60]]]);
  const live=await codex.read(context(),{quota:async()=>({status:'ok',checkedAt:iso(now),windows:[{bucket:'codex',window:'primary',durationMinutes:300,remainingPercent:50,resetsAt:iso(now+H)}]})});
  assert.deepEqual(live.windows.map(window=>[window.window,window.source,window.remainingPercent]),[['primary','live',50],['secondary','live',60]]);
}));

test('Grok carries its weekly reading past the reset with the requests since, and shows no 5-hour window',()=>withHome(async({home,context})=>{
  const app=path.join(home,'app'),cache=path.join(app,'sand-client-persistence'),log=path.join(home,'requests.jsonl');
  await mkdir(cache,{recursive:true});
  const bits=[...Buffer.from('account.weekly-usage.cache')].map(byte=>byte.toString(2).padStart(8,'0')).join('');
  const name=bits.match(/.{1,5}/g).map(part=>'abcdefghijklmnopqrstuvwxyz234567'[parseInt(part.padEnd(5,'0'),2)]).join('');
  const readAt=now-60*H,reset=now-10*H;
  await writeFile(path.join(cache,`${name}.blob`),JSON.stringify({schemaVersion:3,value:{kind:'present',expiresAtMs:readAt+24*H,reading:{readAtMs:readAt,usage:{percentUsed:20,nextResetMs:reset,hasNonZeroIncludedLimit:true}}}}));
  await writeFile(log,[now-100*H,now-90*H,now-5*H].map(at=>JSON.stringify({at:iso(at)})).join('\n'));
  const source=await grok.read(context({grok:{appFolder:app,requestLog:log}}));
  assert.deepEqual(source.windows.map(window=>[window.window,window.source,window.remainingPercent,window.resetsAt]),[['weekly','estimated',90,iso(reset+168*H)]]);
  assert.ok(source.requests.days.length>0);
  assert.equal((await grok.read(context({grok:{}}))).status,'not-connected');
}));

test('a Claude window nobody has used yet reads 0%, not Unknown',()=>{
  const envelope={is_error:false,num_turns:0,total_cost_usd:0,local_command:'usage',result:'Current session: 0% used\nCurrent week (all models): 46% used · resets Nov 20 at 5pm (UTC)\n'};
  const parsed=parseClaudeUsage(envelope,now);
  assert.deepEqual(parsed.rate_limits.five_hour,{used_percentage:0,resets_at:null});
  const claudeLimits=claudeLimitsSource(extractClaudeLimits(parsed,now),{enabled:true,now});
  assert.deepEqual(claudeLimits.windows.map(window=>[window.window,window.remainingPercent]),[['five_hour',100],['seven_day',54]]);
  const combined=combine([{host:'Mac',snapshot:{collectedAt:iso(now),timezone:'UTC',claudeLimits}}],{now,generatedBy:'Mac'});
  const [panel]=glanceView(combined,{now,timeZone:'UTC'}).providers;
  assert.deepEqual(panel.windows.map(window=>[window.window,window.percent]),[['5-hour','0%'],['Weekly','46%']]);
  assert.equal(panel.binding,'seven_day');
  assert.equal(agentStatus(combined,now).engines.claude.windows.five_hour.pace,'spend');
  // It could have started since, so an old one is not kept.
  assert.deepEqual(claudeLimitsSource(extractClaudeLimits(parsed,now),{enabled:true,now:now+H}).windows.map(window=>window.window),['seven_day']);
});

test('an estimate is labelled and leads nothing: not the icon, the history or the agent status',()=>{
  const estimated={...reading({...five,bucket:'claude'},97,now+H,now),source:'estimated',basis:'9 requests'};
  const claudeLimits={status:'ok',checkedAt:iso(now),windows:[estimated,{...reading({...week,bucket:'claude',window:'seven_day'},30,now+50*H,now),source:'live'}]};
  assert.deepEqual(readingsFrom(claudeLimits,{provider:'claude',observer:'Mac',source:'live'}).map(row=>row.window),['seven_day']);
  const only={status:'ok',provider:'Gemini',checkedAt:iso(now),windows:[{...estimated,bucket:'gemini'}]};
  const combined=combine([{host:'Mac',snapshot:{collectedAt:iso(now),timezone:'UTC',claudeLimits,providerLimits:{gemini:only}}}],{now,generatedBy:'Mac',sources:{codexLimits:false}});
  const view=glanceView(combined,{now,timeZone:'UTC'}),[claude,,,gem]=view.providers;
  assert.deepEqual([claude.windows[0].percent,claude.windows[0].asOf,claude.windows[0].basis,claude.windows[0].tone],['97%','estimated','9 requests','muted']);
  assert.equal(view.icon.readout[0].windowId,'seven_day');
  assert.deepEqual([gem.note,gem.binding,gem.windows[0].percent],[null,null,'97%']);
  assert.match(combined.glance.forecast.sentence,/Gemini is at about 97% by estimate/);
  assert.equal(agentStatus(combined,now).engines.claude.windows.five_hour.percentLeft,null);
});

const claudeOnly=(windows,at=now)=>combine([{host:'Mac',snapshot:{collectedAt:iso(at),timezone:'UTC',claudeLimits:{status:'ok',checkedAt:iso(at),windows}}}],
  {now:at,generatedBy:'Mac',sources:{codexLimits:false}});
const guess=(def,used,resetsAt,at=now)=>({...reading({...def,bucket:'claude'},used,resetsAt,at),source:'estimated',basis:'9 requests'});

test('with nothing but an estimate, the icon, the headline and the title show it and say it is one',()=>{
  const combined=claudeOnly([guess({...week,window:'seven_day'},60,now+50*H)]),view=glanceView(combined,{now,timeZone:'UTC'});
  assert.deepEqual([combined.glance.lowest,combined.glance.title],[null,'~40%'],'the title counts what is left');
  assert.deepEqual([view.icon.state,view.icon.fraction,view.icon.text],['stale',0.6,'~60%']);
  assert.match(view.icon.tip,/^Claude weekly: about 60% used, estimated Tue 9:40.PM$/);
  assert.deepEqual(view.icon.stale,{fraction:0.6,text:'~60%',tip:view.icon.tip});
  assert.deepEqual(view.icon.readout.map(row=>[row.label,row.text,row.tone]),[['Claude weekly, estimated','~60%','muted']]);
  assert.equal(view.headline.used,'about 60% of the week used, estimated');
  assert.deepEqual(view.bar,{percent:null,ring:null,showPercent:false,text:null});
  // A real last reading of another window comes before the estimate, with its date.
  const older=claudeOnly([reading({...five,bucket:'claude'},35,now+H,now-H),guess({...week,window:'seven_day'},60,now+50*H)]);
  const dated=glanceView(older,{now,timeZone:'UTC'});
  assert.deepEqual([dated.icon.text,dated.icon.readout[0].label,dated.headline.used],['35%','Claude 5-hour','35% of the 5-hour limit used, as of Tue 8:40 PM']);
});

test('the agent status gives an estimate its own field and never calls it a last reading',()=>{
  const combined=claudeOnly([guess(five,97,now+H),guess({...week,window:'seven_day'},60,now+50*H)]),status=agentStatus(combined,now);
  const {weekly}=status.engines.claude.windows;
  assert.deepEqual([weekly.percentLeft,weekly.lastReading,weekly.estimate],[null,null,{percentLeft:40,basis:'9 requests'}]);
  assert.deepEqual([status.current,status.engines.claude.status,status.engines.claude.headroom],[false,'unknown',null]);
  assert.match(describe(status),/^Claude: 5-hour about 97% used, estimated \| weekly about 60% used, estimated$/m);
});

test('a 5-hour window whose logs cannot be counted is estimated from the average pace, never as unused',()=>{
  const last=reading(five,30,now-H,now-2*H),make=(at,entry=last)=>estimateWindow({id:'none',name:'Tool',def:five,last:entry,measured:last,events:null,now:at});
  // 30% in the four hours before the reading is 7.5% an hour, and the window reset an hour ago.
  const next=make(now);
  assert.deepEqual([next.remainingPercent,next.resetsAt,next.basis],[92.5,null,'the average pace before the last live reading']);
  assert.ok(make(now-H).remainingPercent<100,'at the reset itself it does not claim nothing was used');
  assert.equal(estimateWindow({id:'none',name:'Tool',def:five,last,measured:null,events:null,now}),null);
  // An unused window read by a clock 30 seconds ahead is not hours of use.
  assert.ok(make(now,{...reading(five,0,now,now+30000),resetsAt:null}).remainingPercent>=99.9);
});

test('the Grok request log is read as safely for an estimate as for its count',()=>withHome(async({home})=>{
  const file=name=>path.join(home,name),line=at=>JSON.stringify({at:iso(at)})+'\n';
  await writeFile(file('good'),line(now-3*H)+'not json\n'+line(now-H));
  assert.deepEqual(await requestTimesIn(file('good'),now-2*H),[now-H]);
  await writeFile(file('empty'),'');
  assert.deepEqual(await requestTimesIn(file('empty'),now-2*H),[]);
  await writeFile(file('wrong'),'{"ts":"2026-11-17T10:00:00Z"}\n');
  assert.equal(await requestTimesIn(file('wrong'),now-2*H),null,'lines with no times are not zero requests');
  assert.equal(await requestTimesIn(home,now-2*H),null,'a folder is not a log');
  // Only the end of a very large log is read: enough when it reaches back far enough, else no count.
  await writeFile(file('large'),line(now-9*H)+(' '.repeat(1023)+'\n').repeat(5000)+line(now-3*H)+line(now-H));
  assert.deepEqual(await requestTimesIn(file('large'),now-2*H),[now-H]);
  assert.equal(await requestTimesIn(file('large'),now-8*H),null);
  // The provider goes through the same reader: a log in the wrong format estimates nothing from it.
  const wrong=await grok.read(providerContext({dataFolder:home,platform,providers:{},grok:{requestLog:file('wrong')}},{now,timeZone:'UTC',home,environment:{}}));
  assert.deepEqual(wrong.windows,[]);
}));

test('a linked Grok request log is not followed',{skip:process.platform==='win32'?'making a link needs extra rights on Windows':false},()=>withHome(async({home})=>{
  await writeFile(path.join(home,'log'),JSON.stringify({at:iso(now-H)})+'\n');
  await symlink(path.join(home,'log'),path.join(home,'link'));
  assert.equal(await requestTimesIn(path.join(home,'link'),now-2*H),null);
}));

test('provider settings are checked',()=>{
  const options={platform:'darwin',environment:{}};
  assert.deepEqual(parseConfig({providers:{gemini:{limits:false,plan:'ultra'}}},options).providers,{gemini:{limits:false,plan:'ultra'}});
  for(const providers of [[],{Gemini:{}},{gemini:{token:'x'}},{gemini:{limits:'no'}},{gemini:{path:'agy'}},{gemini:{plan:'../x'}}])
    assert.throws(()=>parseConfig({providers},options));
});

test('a tool gets a short fixed environment and nothing secret from the shell',async()=>{
  const secret={EXAMPLE_API_KEY:'secret-value',GITHUB_TOKEN:'secret-value',AWS_SECRET_ACCESS_KEY:'secret-value',HTTPS_PROXY:'http://user:secret-value@proxy.test'};
  const posix={HOME:'/home/test',PATH:'/usr/bin',LANG:'en_US.UTF-8',SSL_CERT_FILE:'/not/there.pem',...secret};
  assert.deepEqual(toolEnvironment(null,{source:posix,platform:'linux'}),{HOME:'/home/test',PATH:'/usr/bin',LANG:'en_US.UTF-8'});
  assert.deepEqual(toolEnvironment(null,{source:{USERPROFILE:'C:/test',Path:'C:/bin',CODEX_HOME:'C:/codex',...secret},platform:'win32',also:['CODEX_HOME']}),
    {USERPROFILE:'C:/test',Path:'C:/bin',CODEX_HOME:'C:/codex'});
  const start=usageCommand('/opt/agy',null,posix);
  assert.equal(JSON.stringify(start).includes('secret-value'),false);
  // The command only asks for usage, with no prompt, and may not open a browser.
  assert.deepEqual(start.args.slice(-3),['usage','--output-format','json']);
  assert.ok(start.args[1].includes('(deny process-exec* (literal "/usr/bin/open")') && start.args[1].includes('(deny lsopen)'));
  // The Codex client is started the same way.
  process.env.OBSERVATORY_TEST_TOKEN='secret-value';
  try {
    let given=null;
    await assert.rejects(readAccountSnapshot('/opt/codex','0'.repeat(64),{spawnProcess:(file,args,options)=>{given=options.env;throw Error('stopped');}}));
    assert.ok(given && !JSON.stringify(given).includes('secret-value'));
  } finally {delete process.env.OBSERVATORY_TEST_TOKEN;}
});

test('Gemini runs its command only on a Mac',()=>withHome(async({home,context})=>{
  const cli=path.join(home,'.gemini','antigravity-cli'),command=path.join(home,'agy-test');
  await mkdir(path.join(cli,'cache'),{recursive:true});
  await writeFile(path.join(cli,'cache','onboarding.json'),'{}');
  await writeFile(command,'',{mode:0o755});
  for(const other of ['windows','linux'])
    assert.equal((await gemini.read(context({platform:other,providers:{gemini:{path:command}}}),{run:async()=>{throw Error('started');}})).status,'not-connected');
}));
