import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,readFile,rm,utimes,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {collectProjectTokens,projectName,repositoryRoot,sessionHash} from '../scripts/read-projects.mjs';
import {buildProjectTokens,cleanProjectTokens,MAX_PROJECTS,MAX_SESSIONS,MAX_SUBAGENTS} from '../scripts/project-tokens.mjs';
import {buildSnapshot,toolFolder} from '../scripts/collect.mjs';
import {combine} from '../lib/combine.mjs';
import {withFolder,testConfig,ownSnapshot} from './helpers.mjs';

const now=new Date('2026-10-21T17:00:00Z');
const timeZone='America/New_York';
const home='/Users/fixture';
const repo=`${home}/Developer/demo-app`;
const SECRETS=['PLANTED-PROMPT','PLANTED-TITLE','PLANTED-REPLY','sk-planted-key','/Users/fixture','feature-branch-x','session-main-0001','codex-thread-0001','PLANTED-INSTRUCTIONS'];

const usage=(input,output,read=0,write=0)=>({input_tokens:input,output_tokens:output,cache_read_input_tokens:read,cache_creation_input_tokens:write});
const assistant=({id,request,at,sessionId,cwd,side,model='claude-opus-5-5',tokens})=>({type:'assistant',timestamp:at,sessionId,cwd,requestId:request,
  ...(side===undefined?{}:{isSidechain:side}),message:{id,role:'assistant',model,usage:tokens,content:[{type:'text',text:'PLANTED-REPLY sk-planted-key'}]}});
const lines=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';

async function claudeFixture(folder) {
  const project=path.join(folder,'.claude','projects','-Users-fixture-Developer-demo-app');
  await mkdir(path.join(project,'session-main-0001','subagents'),{recursive:true});
  await writeFile(path.join(project,'session-main-0001.jsonl'),lines([
    {type:'custom-title',customTitle:'PLANTED-TITLE',sessionId:'session-main-0001'},
    {type:'user',timestamp:'2026-10-21T13:00:00Z',sessionId:'session-main-0001',cwd:repo,message:{role:'user',content:'PLANTED-PROMPT'}},
    assistant({id:'m0',request:'r0',at:'2026-10-21T03:00:00Z',sessionId:'session-main-0001',cwd:repo,side:false,tokens:usage(999,999)}),
    assistant({id:'m1',request:'r1',at:'2026-10-21T13:02:00Z',sessionId:'session-main-0001',cwd:repo,side:false,tokens:usage(100,50,800,50)}),
    assistant({id:'m1',request:'r1',at:'2026-10-21T13:02:01Z',sessionId:'session-main-0001',cwd:repo,side:false,tokens:usage(100,60,800,50)}),
    assistant({id:'m2',request:'r2',at:'2026-10-21T14:40:00Z',sessionId:'session-main-0001',cwd:repo,side:false,tokens:usage(10,30)}),
  ])+'{"type":"assistant","usage":');
  await writeFile(path.join(project,'session-main-0001','subagents','agent-a1.jsonl'),lines([
    assistant({id:'s1',request:'q1',at:'2026-10-21T14:00:00Z',sessionId:'session-main-0001',cwd:`${repo}/.claude/worktrees/feature-branch-x`,side:true,tokens:usage(500,500)}),
  ]));
  await writeFile(path.join(project,'session-tree-0002.jsonl'),lines([
    assistant({id:'t1',request:'u1',at:'2026-10-21T15:00:00Z',sessionId:'session-tree-0002',cwd:`${repo}/.claude/worktrees/feature-branch-x`,tokens:usage(200,100)}),
    assistant({id:'t2',request:'u2',at:'2026-10-21T15:30:00Z',sessionId:'session-tree-0002',cwd:`${home}/Developer/other-tool`,side:false,model:'claude-unpriced-9',tokens:usage(5,5)}),
  ]));
}

async function codexFixture(folder) {
  const day=path.join(folder,'.codex','sessions','2026','10','21');
  await mkdir(day,{recursive:true});
  const meta=(id,extra={})=>({type:'session_meta',timestamp:'2026-10-21T16:00:00Z',payload:{id,cwd:`${home}/Developer/.worktrees/demo-codex-task`,
    base_instructions:{text:'PLANTED-INSTRUCTIONS'},git:{branch:'feature-branch-x',repository_url:'git@github.com:fixture/demo-app.git'},...extra}});
  const turn={type:'turn_context',timestamp:'2026-10-21T16:00:01Z',payload:{model:'gpt-5.6',cwd:`${home}/Developer/.worktrees/demo-codex-task`}};
  const count=(at,total,last)=>({type:'event_msg',timestamp:at,payload:{type:'token_count',info:{total_token_usage:total,last_token_usage:last}}});
  const t=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
  await writeFile(path.join(day,'rollout-a.jsonl'),lines([meta('codex-thread-0001'),turn,
    {type:'response_item',payload:{type:'message',content:'PLANTED-PROMPT'}},
    count('2026-10-21T16:01:00Z',t(1000,600,100),t(1000,600,100)),
    count('2026-10-21T16:01:01Z',t(1000,600,100),t(1000,600,100)),
    count('2026-10-21T16:20:00Z',t(3000,2000,300),t(2000,1400,200))]));
  await writeFile(path.join(day,'rollout-b.jsonl'),lines([meta('codex-child-0002',{parent_thread_id:'codex-thread-0001'}),turn,
    count('2026-10-21T16:30:00Z',t(400,0,100),t(400,0,100))]));
}

async function fixture(folder,{claude=true,codex=true}={}) {
  if(claude)await claudeFixture(folder);
  if(codex)await codexFixture(folder);
  return collectProjectTokens({claudeFolder:claude?path.join(folder,'.claude'):null,codexFolder:codex?path.join(folder,'.codex'):null,now,timeZone,home});
}

test('folder names map to their repository, worktrees included, and nothing else of the path is kept',()=>{
  assert.equal(projectName(`${repo}/.claude/worktrees/feature-branch-x`,home),'demo-app');
  assert.equal(projectName(`${repo}/.claude/worktrees/a/.claude/worktrees/feature-branch-x`,home),'demo-app','the outermost worktree folder decides');
  assert.equal(projectName(`${home}/Developer/.worktrees/demo-codex-task`,home,{repository:'https://github.com/fixture/demo-app.git'}),'demo-app');
  assert.equal(projectName('C:\\Users\\fixture\\Developer\\demo-app\\.claude\\worktrees\\x',''),'demo-app');
  assert.equal(projectName('/private/tmp/claude-501/scratchpad',home),'temp');
  assert.equal(projectName(home,home),'~');
  assert.equal(projectName('relative/demo',home),null);
  assert.equal(projectName(undefined,home),null);
});

test('a branch-named worktree folder never becomes a project name',()=>{
  assert.equal(projectName(`${home}/Developer/.worktrees/demo-codex-task`,home),'Developer','the folder above worktrees, not the branch folder');
  assert.equal(projectName(`${repo}/worktrees/feature-branch-x`,home),'demo-app');
  assert.equal(projectName(`${home}/.codex/worktrees/ab12/demo-app`,home),'demo-app');
  assert.equal(projectName(`${home}/.codex/worktrees/ab12`,home),null);
  assert.equal(projectName(`${home}/conductor/workspaces/demo-app/feature-branch-x`,home),'demo-app');
  assert.equal(projectName(`${home}/Developer/demo-app-fix-login`,home,{branch:'fixture/fix-login'}),'demo-app');
  assert.equal(projectName(`${home}/Developer/fix-login`,home,{branch:'fix-login'}),null);
  assert.equal(projectName(`${home}/Developer/observatory`,home,{branch:'obs'}),'observatory','only a whole trailing branch name is removed');
});

test('the user name never becomes a project name, on either platform',()=>{
  assert.equal(projectName(`${home}/.claude/worktrees/x`,home),'~');
  assert.equal(projectName('/Users',home),null,'a folder above home is left out');
  assert.equal(projectName('\\\\?\\C:\\Users\\Fixture\\.claude\\worktrees\\x','C:/Users/fixture/'),'~');
  assert.equal(projectName('C:/Users/Fixture','C:\\Users\\fixture'),'~');
  assert.equal(projectName('C:\\Users','C:\\Users\\fixture'),null);
});

test('today by project: sessions, subagent share, worktrees, and no paths, prompts or titles',async()=>withFolder(async folder=>{
  const raw=await fixture(folder);
  const row=buildProjectTokens(raw,'Mac',now);
  const text=JSON.stringify(row);
  for(const secret of SECRETS)assert.ok(!text.includes(secret),secret);
  assert.equal(row.status,'ok');
  assert.equal(row.date,'2026-10-21');
  assert.deepEqual(row.providers,['claude','codex']);
  const demo=row.projects.find(project=>project.name==='demo-app');
  assert.equal(row.projects[0],demo,'largest project first');
  const main=demo.sessions.find(session=>session.id===sessionHash('claude','session-main-0001'));
  assert.equal(main.totalTokens,2050);
  assert.equal(main.subagentTokens,1000);
  assert.equal(main.start,'2026-10-21T13:02:00.000Z');
  assert.equal(main.end,'2026-10-21T14:40:00.000Z');
  const tree=demo.sessions.find(session=>session.id===sessionHash('claude','session-tree-0002'));
  assert.equal(tree.totalTokens,300);
  assert.equal(tree.subagentTokens,null,'no marker is Unknown, not zero');
  const codex=demo.sessions.find(session=>session.provider==='codex');
  assert.equal(codex.id,sessionHash('codex','codex-thread-0001'));
  assert.equal(codex.totalTokens,3800);
  assert.equal(codex.subagentTokens,500);
  assert.equal(demo.subagentTokens,null,'a project with one Unknown session has an Unknown subagent total');
  assert.equal(demo.totalTokens,2050+300+3800);
  assert.ok(demo.usd>0);
  const other=row.projects.find(project=>project.name==='other-tool');
  assert.equal(other.usd,null,'an unpriced model is Unknown cost, not free');
}));

test('a failed provider makes the whole day Unknown rather than a smaller number',async()=>withFolder(async folder=>{
  await claudeFixture(folder);
  const raw=await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),codexFolder:path.join(folder,'missing'),now,timeZone,home});
  assert.equal(raw.providers.codex.status,'unavailable');
  const row=buildProjectTokens(raw,'Mac',now);
  assert.equal(row.status,'unavailable');
}));

test('a day with no requests is no records, which is the only zero',async()=>withFolder(async folder=>{
  await mkdir(path.join(folder,'.claude','projects'),{recursive:true});
  const row=buildProjectTokens(await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home}),'Mac',now);
  assert.equal(row.status,'ok');
  assert.deepEqual(row.projects,[]);
}));

test('rows are capped, and the rest of the projects keep their tokens',()=>{
  const session=(index,tokens)=>({provider:'claude',id:sessionHash('claude',String(index)),start:now.toISOString(),end:now.toISOString(),subagentTokens:0,
    models:[{model:'claude-opus-5-5',inputTokens:tokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens:tokens}]});
  const sessions=[];
  for(let index=0;index<MAX_PROJECTS+5;index++)sessions.push({...session(index,1000-index),project:`p${index}`});
  for(let index=0;index<MAX_SESSIONS+3;index++)sessions.push({...session(100+index,5000),project:'big'});
  const row=buildProjectTokens({date:'2026-10-21',timeZone,providers:{claude:{status:'ok',sessions}}},'Mac',now);
  assert.equal(row.projects.length,MAX_PROJECTS);
  assert.equal(row.projects[0].name,'big');
  assert.equal(row.projects[0].sessions.length,MAX_SESSIONS);
  assert.equal(row.projects[0].sessionCount,MAX_SESSIONS+3);
  assert.equal(row.projects[0].totalTokens,5000*(MAX_SESSIONS+3));
  assert.equal(row.other.sessionCount,6);
  assert.equal(row.other.totalTokens,[19,20,21,22,23,24].reduce((total,index)=>total+1000-index,0));
});

test('settings decide which logs are read for today by project',async()=>{
  const asked=[];
  const readers={projects:async sources=>{asked.push(sources);return {date:'2026-10-21',providers:{}};}};
  const off=await buildSnapshot(testConfig('/unused',{sources:{screenTime:false,codex:false,codexLimits:false,claudeCode:false,claudeLimits:false}}),readers,{now});
  assert.equal(asked.length,0);
  assert.equal(off.data.projectTokens[0].status,'not-connected');
  await buildSnapshot(testConfig('/unused',{sources:{screenTime:false,codex:true,codexLimits:false,claudeCode:false,claudeLimits:false}}),
    {...readers,codex:async()=>{throw Error('off in this test');}},{now});
  assert.deepEqual(asked,[{claude:false,codex:true}]);
});

test('combine checks a pulled row like a local read and keeps computers apart',async()=>withFolder(async folder=>{
  const row=buildProjectTokens(await fixture(folder),'Mac',now);
  const planted={...row,cwd:'/Users/fixture/Developer/demo-app',projects:row.projects.map(project=>({...project,path:'/Users/fixture',title:'PLANTED-TITLE'}))};
  const pc={host:'Windows',status:'ok',checkedAt:now.toISOString(),date:'2026-10-21',providers:['claude'],
    projects:[{name:'demo-app',totalTokens:10,subagentTokens:0,usd:null,sessionCount:1,sessions:[{id:'not-a-hash',provider:'claude'}]}],other:null};
  const combined=combine([
    {host:'Mac',snapshot:ownSnapshot('Mac',now.getTime(),snapshot=>({...snapshot,timezone:timeZone,projectTokens:[planted]}))},
    {host:'Windows',snapshot:ownSnapshot('Windows',now.getTime(),snapshot=>({...snapshot,timezone:timeZone,projectTokens:[pc]}))},
  ],{now:now.getTime()});
  const text=JSON.stringify(combined);
  for(const secret of SECRETS)assert.ok(!text.includes(secret),secret);
  assert.deepEqual(combined.view.projectTokens.map(row=>[row.host,row.status]),[['Mac','ok'],['Windows','unavailable']]);
  assert.throws(()=>cleanProjectTokens({...row,projects:[{...row.projects[0],totalTokens:1}]}),/Invalid project tokens/);
}));

test('CODEX_HOME is used when it is absolute, like CLAUDE_CONFIG_DIR',()=>{
  assert.equal(toolFolder('CODEX_HOME','.codex',{CODEX_HOME:'/fixture/codex-home'}),'/fixture/codex-home');
  assert.equal(toolFolder('CODEX_HOME','.codex',{}),path.join(homedir(),'.codex'));
  assert.throws(()=>toolFolder('CODEX_HOME','.codex',{CODEX_HOME:'relative/codex'}),/must be absolute/);
});

test('a reading from the future is refused',async()=>withFolder(async folder=>{
  const row=buildProjectTokens(await fixture(folder),'Mac',now);
  assert.throws(()=>cleanProjectTokens({...row,checkedAt:new Date(Date.now()+6*60000).toISOString()}),/Invalid project tokens/);
  assert.equal(cleanProjectTokens({...row,checkedAt:new Date(Date.now()+60000).toISOString()}).status,'ok');
}));

test('only a malformed usage line dated today makes the day Unknown',async()=>withFolder(async folder=>{
  const project=path.join(folder,'.claude','projects','p');
  await mkdir(project,{recursive:true});
  const good=assistant({id:'g1',request:'g',at:'2026-10-21T13:00:00Z',sessionId:'s',cwd:repo,side:false,tokens:usage(10,10)});
  const huge={type:'user',timestamp:'2026-10-21T13:00:00Z',message:{content:'x'.repeat(4096)+' "assistant" "usage" '+'y'.repeat(200000)+'PLANTED-PROMPT'}};
  const old={...assistant({id:'o1',request:'o',at:'2026-10-20T13:00:00Z',sessionId:'s',cwd:repo,side:false,tokens:usage(10,10)})};
  old.message.usage.input_tokens=-5;
  await writeFile(path.join(project,'a.jsonl'),lines([good,huge,old]));
  const read=()=>collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home,limits:{maxLineBytes:100000}});
  const first=await read();
  assert.equal(first.providers.claude.status,'ok','a long line without usage markers at its ends and a bad line from yesterday are skipped');
  assert.equal(first.providers.claude.sessions[0].models[0].totalTokens,20);
  const bad={...assistant({id:'b1',request:'b',at:'2026-10-21T14:00:00Z',sessionId:'s',cwd:repo,side:false,tokens:usage(10,10)})};
  bad.message.usage.output_tokens='many';
  await writeFile(path.join(project,'b.jsonl'),lines([bad]));
  assert.equal((await read()).providers.claude.status,'unavailable');
}));

test('Claude requests count once per message id, and lines without one are dropped',async()=>withFolder(async folder=>{
  const project=path.join(folder,'.claude','projects','p');
  await mkdir(project,{recursive:true});
  const line=(id,request,input)=>assistant({id,request,at:'2026-10-21T13:00:00Z',sessionId:'s',cwd:repo,side:false,tokens:usage(input,0)});
  const anonymous=line('x','r9',1000);
  delete anonymous.message.id;
  await writeFile(path.join(project,'a.jsonl'),lines([line('m1','r1',10),line('m1','r2',30),anonymous]));
  const raw=await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home});
  assert.equal(raw.providers.claude.sessions[0].models[0].totalTokens,30);
}));

test('both Codex folders share one file budget',async()=>withFolder(async folder=>{
  for(const root of ['sessions','archived_sessions']) {
    await mkdir(path.join(folder,'.codex',root),{recursive:true});
    for(const name of ['a','b','c'])await writeFile(path.join(folder,'.codex',root,`${name}.jsonl`),'\n');
  }
  const read=maxFiles=>collectProjectTokens({codexFolder:path.join(folder,'.codex'),now,timeZone,home,limits:{maxFiles}});
  assert.equal((await read(6)).providers.codex.status,'ok');
  assert.equal((await read(5)).providers.codex.status,'unavailable');
}));

test('a pulled row is priced locally and must add up when every session is listed',async()=>withFolder(async folder=>{
  const row=buildProjectTokens(await fixture(folder),'Mac',now);
  const demo=row.projects[0];
  const cheap={...row,projects:[{...demo,usd:demo.usd,sessions:demo.sessions.map(session=>({...session,usd:0}))},...row.projects.slice(1)]};
  assert.deepEqual(cleanProjectTokens(cheap).projects[0].sessions.map(session=>session.usd),demo.sessions.map(session=>session.usd));
  assert.throws(()=>cleanProjectTokens({...row,projects:[{...demo,usd:demo.usd+1},...row.projects.slice(1)]}),/Invalid project tokens/);
  assert.throws(()=>cleanProjectTokens({...row,projects:[{...demo,subagentTokens:0},...row.projects.slice(1)]}),/Invalid project tokens/);
}));

test('a subagent file belongs to the session folder it sits in, whatever id its events carry',async()=>withFolder(async folder=>{
  const project=path.join(folder,'.claude','projects','p');
  await mkdir(path.join(project,'session-main-0001','subagents'),{recursive:true});
  await writeFile(path.join(project,'session-main-0001.jsonl'),lines([assistant({id:'p1',request:'p',at:'2026-10-21T13:00:00Z',sessionId:'session-main-0001',cwd:repo,side:false,tokens:usage(60,40)})]));
  await writeFile(path.join(project,'session-main-0001','subagents','agent-b.jsonl'),
    lines([assistant({id:'c1',request:'c',at:'2026-10-21T13:05:00Z',sessionId:'session-other-0009',cwd:repo,tokens:usage(200,100)})]));
  const sessions=(await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home})).providers.claude.sessions;
  assert.equal(sessions.length,1);
  assert.equal(sessions[0].id,sessionHash('claude','session-main-0001'));
  assert.equal(sessions[0].subagentTokens,300);
}));

test('a usage line from today with an unreadable counted field makes the day Unknown',async()=>withFolder(async folder=>{
  const project=path.join(folder,'.claude','projects','p');
  await mkdir(project,{recursive:true});
  const line=assistant({id:'m1',request:'r',at:'2026-10-21T13:00:00Z',sessionId:'s',cwd:repo,side:false,tokens:usage(10,10)});
  // A missing cache count reads as 0 (a request with no prompt caching), but one that is there and not a count is unreadable.
  line.message.usage.cache_creation_input_tokens='many';
  await writeFile(path.join(project,'a.jsonl'),lines([line]));
  assert.equal((await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home})).providers.claude.status,'unavailable');
}));

test('the row date must be a real calendar date',async()=>withFolder(async folder=>{
  const row=buildProjectTokens(await fixture(folder),'Mac',now);
  assert.throws(()=>cleanProjectTokens({...row,date:'2026-02-30'}),/Invalid project tokens/);
}));

test('a Codex turn whose running total moved without its own usage is Unknown, not zero',async()=>withFolder(async folder=>{
  const root=path.join(folder,'.codex','sessions');
  await mkdir(root,{recursive:true});
  const events=[
    {type:'session_meta',timestamp:'2026-10-21T16:00:00Z',payload:{id:'codex-missing-last',cwd:`${home}/Developer/demo-app`}},
    {type:'event_msg',timestamp:'2026-10-21T16:01:00Z',payload:{type:'token_count',info:{total_token_usage:{input_tokens:100,cached_input_tokens:0,output_tokens:20,reasoning_output_tokens:0,total_tokens:120}}}},
  ];
  await writeFile(path.join(root,'a.jsonl'),events.map(event=>JSON.stringify(event)).join('\n')+'\n');
  const result=await collectProjectTokens({codexFolder:path.join(folder,'.codex'),now,timeZone,home});
  assert.equal(result.providers.codex.status,'unavailable');
}));

test('a Codex turn in a folder with no safe name is not given the previous project',async()=>withFolder(async folder=>{
  const root=path.join(folder,'.codex','sessions');
  await mkdir(root,{recursive:true});
  const usageAt=(at,total,last)=>({type:'event_msg',timestamp:at,payload:{type:'token_count',info:{total_token_usage:total,last_token_usage:last}}});
  const t=n=>({input_tokens:n,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:n});
  const events=[
    {type:'session_meta',timestamp:'2026-10-21T16:00:00Z',payload:{id:'codex-moves',cwd:`${home}/Developer/demo-app`}},
    {type:'turn_context',timestamp:'2026-10-21T16:00:01Z',payload:{cwd:`${home}/Developer/demo-app`,model:'gpt-5.5'}},
    usageAt('2026-10-21T16:01:00Z',t(100),t(100)),
    {type:'turn_context',timestamp:'2026-10-21T16:02:00Z',payload:{cwd:'/',model:'gpt-5.5'}},
    usageAt('2026-10-21T16:03:00Z',t(220),t(120)),
  ];
  await writeFile(path.join(root,'a.jsonl'),events.map(event=>JSON.stringify(event)).join('\n')+'\n');
  const result=await collectProjectTokens({codexFolder:path.join(folder,'.codex'),now,timeZone,home});
  const total=project=>result.providers.codex.sessions.filter(row=>row.project===project)
    .reduce((sum,row)=>sum+row.models.reduce((inner,model)=>inner+model.totalTokens,0),0);
  assert.equal(total('demo-app'),100,'only the first turn is demo-app');
  assert.equal(total(null),120,'the turn in the unnamed folder has no project');
}));

test('a subfolder of a repository is that repository, not a project of its own',async()=>withFolder(async folder=>{
  const own=path.join(folder,'home');
  const root=path.join(own,'Developer','notes-repo');
  await mkdir(path.join(root,'.git'),{recursive:true});
  await mkdir(path.join(root,'decisions','old'),{recursive:true});
  await mkdir(path.join(own,'Developer','loose','sub'),{recursive:true});
  await writeFile(path.join(own,'.git'),'gitdir: elsewhere\n');
  assert.equal(repositoryRoot(path.join(root,'decisions','old'),own),root);
  assert.equal(repositoryRoot(root,own),root);
  assert.equal(repositoryRoot(path.join(own,'Developer','loose','sub'),own),null,'a repository at home does not swallow every folder');
  assert.equal(repositoryRoot(path.join(root,'gone','deeper'),own),root,'a removed subfolder still finds its repository');
  assert.equal(repositoryRoot('relative/path',own),null);
}));

test('project names that differ only in case are one project, named by its largest spelling',()=>{
  const session=(index,tokens,project)=>({provider:'claude',id:sessionHash('claude',String(index)),start:now.toISOString(),end:now.toISOString(),subagentTokens:0,project,
    models:[{model:'claude-opus-5-5',inputTokens:tokens,cacheReadTokens:0,cacheCreationTokens:0,outputTokens:0,totalTokens:tokens}]});
  const row=buildProjectTokens({date:'2026-10-21',timeZone,providers:{claude:{status:'ok',
    sessions:[session(1,100,'Beeline'),session(2,300,'beeline'),session(3,50,'BEELINE'),session(4,10,'other')]}}},'Mac',now);
  assert.deepEqual(row.projects.map(project=>[project.name,project.totalTokens,project.sessionCount]),[['beeline',450,3],['other',10,1]]);
});

test('a session whose folder changes case stays one session in one project',async()=>withFolder(async folder=>{
  const project=path.join(folder,'.claude','projects','p');
  await mkdir(project,{recursive:true});
  const line=(id,cwd,input)=>assistant({id,request:id,at:'2026-10-21T13:00:00Z',sessionId:'s',cwd,side:false,tokens:usage(input,0)});
  await writeFile(path.join(project,'a.jsonl'),lines([line('m1',`${home}/Developer/Beeline`,10),line('m2',`${home}/Developer/beeline`,30)]));
  const row=buildProjectTokens(await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home}),'Mac',now);
  assert.equal(row.status,'ok');
  assert.deepEqual(row.projects.map(item=>[item.name,item.totalTokens,item.sessionCount]),[['Beeline',40,1]]);
}));

// The shape Codex 0.166 writes for a fork of a thread with legacy history: the
// fork's own session_meta, then a copy of the parent's session_meta and every
// parent line, all stamped with the time of the fork. A paginated fork points
// at its parent with history_base instead and copies nothing. Resuming a thread
// appends to its own file.
test('a forked Codex thread does not count the turns it copied from its parent',async()=>withFolder(async folder=>{
  const parentId='0199aaaa-0000-7000-8000-000000000001',forkId='0199aaaa-0000-7000-8000-000000000002',pagedId='0199aaaa-0000-7000-8000-000000000003';
  const cwd=`${home}/Developer/demo-app`;
  const t=(input,output)=>({input_tokens:input,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
  const at=(timestamp,type,payload)=>({timestamp,type,payload});
  const meta=(timestamp,id,extra={})=>at(timestamp,'session_meta',{id,session_id:id,timestamp,cwd,originator:'fixture',source:'exec',history_mode:'legacy',...extra});
  const turn=(timestamp,id)=>at(timestamp,'turn_context',{turn_id:id,cwd,model:'gpt-5.5'});
  const tokens=(timestamp,total,last)=>at(timestamp,'event_msg',{type:'token_count',info:{total_token_usage:total,last_token_usage:last}});
  const parentLines=[meta('2026-10-20T23:00:00.000Z',parentId),turn('2026-10-20T23:00:01.000Z','turn-1'),
    tokens('2026-10-20T23:05:00.000Z',t(1000,100),t(1000,100)),turn('2026-10-21T13:00:00.000Z','turn-2'),
    tokens('2026-10-21T13:05:00.000Z',t(3000,300),t(2000,200))];
  const copied=parentLines.map(line=>({...line,timestamp:'2026-10-21T15:00:00.002Z'}));
  const forkLines=[meta('2026-10-21T15:00:00.000Z',forkId,{forked_from_id:parentId}),...copied,
    at('2026-10-21T15:00:00.003Z','event_msg',{type:'thread_settings_applied'}),turn('2026-10-21T15:01:00.000Z','turn-3'),
    tokens('2026-10-21T15:02:00.000Z',t(3500,350),t(500,50))];
  const pagedLines=[meta('2026-10-21T16:00:00.000Z',pagedId,{forked_from_id:parentId,history_mode:'paginated',
    history_base:{thread_id:parentId,end_ordinal_exclusive:5,end_byte_offset:900}}),turn('2026-10-21T16:01:00.000Z','turn-4'),
    tokens('2026-10-21T16:02:00.000Z',t(3070,7),t(70,7))];
  const write=async(day,stamp,id,rows)=>{
    const dir=path.join(folder,'.codex','sessions','2026','10',day);
    await mkdir(dir,{recursive:true});
    const file=path.join(dir,`rollout-2026-10-${day}T${stamp}-${id}.jsonl`);
    await writeFile(file,lines(rows));
    return file;
  };
  const parentFile=await write('20','19-00-00',parentId,parentLines);
  await write('21','11-00-00',forkId,forkLines);
  await write('21','12-00-00',pagedId,pagedLines);
  const read=async()=>{
    const result=await collectProjectTokens({codexFolder:path.join(folder,'.codex'),now,timeZone,home});
    if(result.providers.codex.status!=='ok')return result.providers.codex.status;
    return Object.fromEntries(result.providers.codex.sessions.map(row=>[row.id,row.models.reduce((sum,model)=>sum+model.totalTokens,0)]));
  };
  const expected={[sessionHash('codex',parentId)]:2200,[sessionHash('codex',forkId)]:550,[sessionHash('codex',pagedId)]:77};
  assert.deepEqual(await read(),expected,'each turn once, in the thread that ran it');
  await utimes(parentFile,new Date('2026-10-15T00:00:00Z'),new Date('2026-10-15T00:00:00Z'));
  assert.deepEqual(await read(),{[sessionHash('codex',forkId)]:550,[sessionHash('codex',pagedId)]:77});
  await rm(parentFile);
  assert.equal(await read(),'unavailable');
}));

test('the preview and demo serve the fictional round 2 fixture, with today\'s project tokens',async()=>withFolder(async folder=>{
  const file=path.join(folder,'combined.json');
  execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/preview.mjs',import.meta.url))],{env:{...process.env,PREVIEW_OUT:file},stdio:'ignore'});
  const combined=JSON.parse(await readFile(file,'utf8'));
  assert.equal(combined.demo,true);
  assert.deepEqual(combined.devices.map(device=>device.name),['Studio','Tower','Lab']);
  assert.deepEqual(combined.view.ledgerHistory.map(row=>[row.host,row.status]),[['Mac','ok'],['Windows','ok'],['Linux','ok']]);
  assert.deepEqual(combined.view.projectTokens.map(row=>[row.host,row.status]),[['Mac','ok']]);
}));

test('combine cleans sample project tokens against its own clock, not the wall clock',()=>{
  const later=Date.parse('2031-03-04T12:00:00Z');
  const combined=combine([{host:'Mac',snapshot:ownSnapshot('Mac',later)},{host:'Windows',snapshot:ownSnapshot('Windows',later)}],{now:later});
  assert.deepEqual(combined.view.projectTokens.map(row=>[row.host,row.status]),[['Mac','ok'],['Windows','ok']]);
});

// "Where it went": today's largest sessions and the subagents inside each.
async function subagentFixture(folder,agents=3) {
  const project=path.join(folder,'.claude','projects','p');
  await mkdir(path.join(project,'session-main-0001','subagents'),{recursive:true});
  const main={sessionId:'session-main-0001',cwd:repo};
  await writeFile(path.join(project,'session-main-0001.jsonl'),lines([
    assistant({id:'m1',request:'r1',at:'2026-10-21T13:00:00Z',...main,side:false,tokens:usage(100,100)}),
    // Older logs keep a subagent's turns in the session file, with or without its id.
    {...assistant({id:'m2',request:'r2',at:'2026-10-21T13:05:00Z',...main,side:true,tokens:usage(30,30)}),agentId:'agent-inline'},
    assistant({id:'m3',request:'r3',at:'2026-10-21T13:06:00Z',...main,side:true,tokens:usage(5,5)}),
  ]));
  // A subagent's own file is agent-<id>.jsonl, and its turns carry that id and the parent's session id.
  const turn=(id,tokens,at='2026-10-21T13:10:00Z')=>assistant({id,request:id,at,sessionId:'session-main-0001',cwd:repo,side:true,tokens:usage(tokens,0)});
  for(let index=0;index<agents;index++)await writeFile(path.join(project,'session-main-0001','subagents',`agent-file-${index}.jsonl`),lines([
    {...turn(`a${index}`,1000*(index+1)),agentId:`file-${index}`},
    // A turn streamed twice counts once.
    {...turn(`a${index}`,1000*(index+1),'2026-10-21T13:10:01Z'),agentId:`file-${index}`},
    // A turn without the id is still this file's subagent.
    turn(`b${index}`,7),
  ]));
}

test('each subagent of a session is ranked by tokens under a hash, in Claude Code and Codex',async()=>withFolder(async folder=>{
  await subagentFixture(folder);
  await codexFixture(folder);
  const raw=await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),codexFolder:path.join(folder,'.codex'),now,timeZone,home});
  const row=buildProjectTokens(raw,'Mac',now);
  const text=JSON.stringify(row);
  for(const secret of [...SECRETS,'file-0','agent-inline','codex-child-0002'])assert.ok(!text.includes(secret),secret);
  const sessions=row.projects.flatMap(project=>project.sessions);
  const claude=sessions.find(session=>session.provider==='claude');
  assert.equal(claude.totalTokens,200+60+10+6021);
  assert.equal(claude.subagentTokens,60+10+6021);
  assert.deepEqual(claude.subagents,[['file-2',3007],['file-1',2007],['file-0',1007],['agent-inline',60]]
    .map(([name,totalTokens])=>({id:sessionHash('claude',name),totalTokens})));
  assert.equal(claude.subagentCount,4,'the turns that name no agent are in the total only');
  const codex=sessions.find(session=>session.provider==='codex');
  assert.deepEqual(codex.subagents,[{id:sessionHash('codex','codex-child-0002'),totalTokens:500}]);
  assert.equal(codex.subagentCount,1);
  assert.deepEqual(cleanProjectTokens(row),row,'a built row passes the same check as a pulled one');
}));

test('only the largest subagents are kept, with the count of all of them',async()=>withFolder(async folder=>{
  await subagentFixture(folder,MAX_SUBAGENTS+2);
  const row=buildProjectTokens(await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home}),'Mac',now);
  const [session]=row.projects[0].sessions;
  assert.equal(session.subagents.length,MAX_SUBAGENTS);
  assert.equal(session.subagents[0].totalTokens,1000*(MAX_SUBAGENTS+2)+7);
  assert.equal(session.subagentCount,MAX_SUBAGENTS+3);
}));

test('a session with an Unknown subagent split lists no subagents',async()=>withFolder(async folder=>{
  const row=buildProjectTokens(await fixture(folder),'Mac',now);
  const tree=row.projects.flatMap(project=>project.sessions).find(session=>session.id===sessionHash('claude','session-tree-0002') && session.subagentTokens===null);
  assert.deepEqual([tree.subagents,tree.subagentCount],[[],null]);
  const main=row.projects[0].sessions.find(session=>session.id===sessionHash('claude','session-main-0001'));
  assert.deepEqual(main.subagents,[{id:sessionHash('claude','a1'),totalTokens:1000}],'named by its file when no turn carries the id');
}));

const zlib=(await import('node:zlib')).default;
const zstd=typeof zlib.zstdCompressSync==='function';
async function compressAll(folder) {
  const {readdir}=await import('node:fs/promises');
  for(const entry of await readdir(folder,{recursive:true,withFileTypes:true})) {
    if(!entry.isFile() || !entry.name.endsWith('.jsonl'))continue;
    const file=path.join(entry.parentPath,entry.name);
    await writeFile(`${file}.zst`,zlib.zstdCompressSync(await readFile(file)));
    await rm(file);
  }
}
async function forkedPair(folder) {
  const parentId='0199dddd-0000-7000-8000-000000000001',forkId='0199dddd-0000-7000-8000-000000000002';
  const cwd=`${home}/Developer/demo-app`;
  const t=(input,output)=>({input_tokens:input,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
  const at=(timestamp,type,payload)=>({timestamp,type,payload});
  const meta=(timestamp,id,extra={})=>at(timestamp,'session_meta',{id,cwd,history_mode:'legacy',...extra});
  const tokens=(timestamp,total,last)=>at(timestamp,'event_msg',{type:'token_count',info:{total_token_usage:total,last_token_usage:last}});
  const parentLines=[meta('2026-10-21T13:00:00.000Z',parentId),at('2026-10-21T13:00:01.000Z','turn_context',{cwd,model:'gpt-5.5'}),
    tokens('2026-10-21T13:05:00.000Z',t(3000,300),t(2000,200))];
  const dir=path.join(folder,'.codex','archived_sessions');
  await mkdir(dir,{recursive:true});
  const parentFile=path.join(dir,`rollout-2026-10-21T09-00-00-${parentId}.jsonl`);
  await writeFile(parentFile,lines(parentLines));
  await writeFile(path.join(dir,`rollout-2026-10-21T11-00-00-${forkId}.jsonl`),lines([meta('2026-10-21T15:00:00.000Z',forkId,{forked_from_id:parentId}),
    ...parentLines.map(line=>({...line,timestamp:'2026-10-21T15:00:00.002Z'})),tokens('2026-10-21T15:02:00.000Z',t(3500,350),t(500,50))]));
  return parentFile;
}

test('compressed .jsonl.zst logs read the same as plain ones, and a fork finds its compressed parent',{skip:!zstd && 'this Node has no zstd'},async()=>withFolder(async folder=>{
  const parentFile=await forkedPair(folder);
  const plain=await fixture(folder);
  assert.equal(plain.providers.claude.status,'ok');
  assert.equal(plain.providers.codex.status,'ok');
  await compressAll(folder);
  assert.deepEqual(await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),codexFolder:path.join(folder,'.codex'),now,timeZone,home}),plain);
  // An old parent is read only for the turns its fork copied, found by the thread id in its file name.
  await utimes(`${parentFile}.zst`,new Date('2026-10-15T00:00:00Z'),new Date('2026-10-15T00:00:00Z'));
  const codex=(await collectProjectTokens({codexFolder:path.join(folder,'.codex'),now,timeZone,home})).providers.codex;
  assert.equal(codex.status,'ok');
  assert.equal(codex.sessions.find(row=>row.id===sessionHash('codex','0199dddd-0000-7000-8000-000000000002')).models[0].totalTokens,550);
}));

test('without zstd in Node a compressed log makes the day Unknown, not smaller',{skip:!zstd && 'this Node has no zstd'},async()=>withFolder(async folder=>{
  await fixture(folder);
  await compressAll(folder);
  const saved=Object.getOwnPropertyDescriptor(zlib,'createZstdDecompress');
  Object.defineProperty(zlib,'createZstdDecompress',{...saved,value:undefined});
  try {
    const raw=await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),codexFolder:path.join(folder,'.codex'),now,timeZone,home});
    assert.deepEqual([raw.providers.claude.status,raw.providers.codex.status],['unavailable','unavailable']);
  } finally {Object.defineProperty(zlib,'createZstdDecompress',saved);}
}));

test('pulled subagent rows are checked, and a row from an older version still passes',async()=>withFolder(async folder=>{
  await subagentFixture(folder);
  const row=buildProjectTokens(await collectProjectTokens({claudeFolder:path.join(folder,'.claude'),now,timeZone,home}),'Mac',now);
  const withSession=change=>({...row,projects:[{...row.projects[0],sessions:[change(row.projects[0].sessions[0])]}]});
  const [agent]=row.projects[0].sessions[0].subagents;
  for(const [name,change] of Object.entries({
    'a name instead of a hash':session=>({...session,subagents:[{...agent,id:'file-2'}]}),
    'more tokens than the session spent in subagents':session=>({...session,subagents:[{...agent,totalTokens:session.subagentTokens+1}]}),
    'the same subagent twice':session=>({...session,subagents:[agent,agent]}),
    'a count below the list':session=>({...session,subagentCount:1}),
    'too many rows':session=>({...session,subagents:Array.from({length:MAX_SUBAGENTS+1},(_,index)=>({id:`${index}`.padStart(10,'0'),totalTokens:1}))}),
    'subagents under an Unknown split':session=>({...session,subagentTokens:null}),
  }))assert.throws(()=>cleanProjectTokens(withSession(change)),/Invalid project tokens/,name);
  const planted=cleanProjectTokens(withSession(session=>({...session,subagents:session.subagents.map(item=>({...item,name:'PLANTED-TITLE',prompt:'PLANTED-PROMPT'}))})));
  assert.ok(!JSON.stringify(planted).includes('PLANTED'));
  // A computer on an older version sends neither field: its subagents are Unknown, not none.
  const old=cleanProjectTokens(withSession(session=>Object.fromEntries(Object.entries(session).filter(([key])=>!['subagents','subagentCount'].includes(key)))));
  assert.deepEqual([old.projects[0].sessions[0].subagents,old.projects[0].sessions[0].subagentCount],[[],null]);
}));


const codexTotals=async folder=>{
  const result=await collectProjectTokens({codexFolder:path.join(folder,'.codex'),now,timeZone,home,limits:{maxLineBytes:1000}});
  if(result.providers.codex.status!=='ok')return result.providers.codex.status;
  return Object.fromEntries(result.providers.codex.sessions.map(row=>[row.id,row.models.reduce((sum,model)=>sum+model.totalTokens,0)]));
};
const t=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
const codexAt=(timestamp,type,payload)=>({timestamp,type,payload});

test('the Codex request ledger wins over running totals from where it starts and counts a compaction request',async()=>withFolder(async folder=>{
  const parentId='0199eeee-0000-7000-8000-000000000001',forkId='0199eeee-0000-7000-8000-000000000002';
  const cwd=`${home}/Developer/demo-app`;
  const tokens=(timestamp,total,last)=>codexAt(timestamp,'event_msg',{type:'token_count',info:{total_token_usage:total,last_token_usage:last}});
  const record=(timestamp,id,usage)=>codexAt(timestamp,'token_usage_record',{thread_id:parentId,turn_id:'t',response_id:id,usage});
  const dir=path.join(folder,'.codex','sessions','2026','10','21');
  await mkdir(dir,{recursive:true});
  await writeFile(path.join(dir,`rollout-2026-10-21T09-00-00-${parentId}.jsonl`),lines([
    codexAt('2026-10-21T13:00:00.000Z','session_meta',{id:parentId,cwd}),codexAt('2026-10-21T13:00:01.000Z','turn_context',{cwd,model:'gpt-5.5'}),
    // Running totals only, before the ledger starts.
    tokens('2026-10-21T13:05:00.000Z',t(1000,800,50),t(1000,800,50)),
    // From here every request has a record, and its snapshot is not counted again.
    record('2026-10-21T13:10:00.000Z','resp-1',t(500,300,30)),tokens('2026-10-21T13:10:00.000Z',t(1500,1100,80),t(500,300,30)),
    // A compaction request the running totals never show.
    record('2026-10-21T13:20:00.000Z','resp-2',t(4000,0,200))]));
  await writeFile(path.join(dir,`rollout-2026-10-21T10-00-00-${forkId}.jsonl`),lines([
    codexAt('2026-10-21T14:00:00.000Z','session_meta',{id:forkId,cwd,forked_from_id:parentId}),codexAt('2026-10-21T14:00:01.000Z','turn_context',{cwd,model:'gpt-5.5'}),
    record('2026-10-21T13:10:00.000Z','resp-1',t(500,300,30)),record('2026-10-21T14:05:00.000Z','resp-3',t(100,0,10))]));
  assert.deepEqual(await codexTotals(folder),{[sessionHash('codex',parentId)]:1050+530+4200,[sessionHash('codex',forkId)]:110});
}));

test('a Codex line over the line cap is skipped, not parsed, plain or compressed',async()=>withFolder(async folder=>{
  const id='0199ffff-0000-7000-8000-000000000001';
  const cwd=`${home}/Developer/demo-app`;
  const dir=path.join(folder,'.codex','sessions','2026','10','21');
  await mkdir(dir,{recursive:true});
  const long={...codexAt('2026-10-21T13:10:00.000Z','event_msg',{type:'token_count',info:{total_token_usage:t(3000,0,300),last_token_usage:t(2000,0,200)}}),note:'x'.repeat(2000)};
  await writeFile(path.join(dir,`rollout-2026-10-21T09-00-00-${id}.jsonl`),lines([
    codexAt('2026-10-21T13:00:00.000Z','session_meta',{id,cwd}),codexAt('2026-10-21T13:00:01.000Z','turn_context',{cwd,model:'gpt-5.5'}),
    codexAt('2026-10-21T13:05:00.000Z','event_msg',{type:'token_count',info:{total_token_usage:t(1000,0,100),last_token_usage:t(1000,0,100)}}),long]));
  assert.deepEqual(await codexTotals(folder),{[sessionHash('codex',id)]:1100});
  if(!zstd)return;
  await compressAll(folder);
  assert.deepEqual(await codexTotals(folder),{[sessionHash('codex',id)]:1100});
}));

test('a Codex running total from the turn of the first ledger record is that request, even when logged a moment before it',async()=>withFolder(async folder=>{
  const id='0199eeee-0000-7000-8000-000000000003';
  const cwd=`${home}/Developer/demo-app`;
  const tokens=(timestamp,total,last)=>codexAt(timestamp,'event_msg',{type:'token_count',info:{total_token_usage:total,last_token_usage:last}});
  const turn=(timestamp,turnId)=>codexAt(timestamp,'turn_context',{cwd,model:'gpt-5.5',turn_id:turnId});
  const dir=path.join(folder,'.codex','sessions','2026','10','21');
  await mkdir(dir,{recursive:true});
  await writeFile(path.join(dir,`rollout-2026-10-21T09-00-00-${id}.jsonl`),lines([
    codexAt('2026-10-21T13:00:00.000Z','session_meta',{id,cwd}),
    turn('2026-10-21T13:00:01.000Z','turn-a'),tokens('2026-10-21T13:05:00.000Z',t(1000,800,50),t(1000,800,50)),
    // The first record's own turn wrote its running total a second before the record.
    turn('2026-10-21T13:09:00.000Z','turn-b'),tokens('2026-10-21T13:09:59.000Z',t(1500,1100,80),t(500,300,30)),
    codexAt('2026-10-21T13:10:00.000Z','token_usage_record',{thread_id:id,turn_id:'turn-b',response_id:'resp-1',usage:t(500,300,30)})]));
  assert.deepEqual(await codexTotals(folder),{[sessionHash('codex',id)]:1050+530});
}));
