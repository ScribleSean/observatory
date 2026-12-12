import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,appendFile,readFile,rm} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import path from 'node:path';
import {withFolder} from './helpers.mjs';
import {claudeAssistant,claudeResult,claudePrompt,claudeTitle,writeClaude,appendEvents,codexToken,writeCodex,jsonl,iso} from './ledger-fixtures.mjs';
import {readLedgerSources,claude,codex,SOURCES} from '../scripts/sources/index.mjs';
import {memoryCache,openParseCache} from '../scripts/sources/parse-cache.mjs';
import {readLines} from '../scripts/sources/jsonl.mjs';
import {walkFiles} from '../scripts/sources/common.mjs';
import {readCodexSessions} from '../scripts/sources/codex.mjs';
import {utimes,rename} from 'node:fs/promises';
import {shellWrites,patchFiles,toolCategory} from '../scripts/sources/activity.mjs';

const T=Date.parse('2026-11-10T15:00:00Z');
const MIN=60000;
const byJson=(a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b));
const config={sources:{claudeCode:true,codex:true}};
const read=(home,cache=memoryCache())=>readLedgerSources({config,home,env:{},since:T-30*86400000,platform:'linux',cache});
const claudeOf=result=>result.tools.find(tool=>tool.source.id==='claude');
const codexOf=result=>result.tools.find(tool=>tool.source.id==='codex');

test('every adapter has the registry shape, so a new tool is one file',()=>{
  for(const source of SOURCES) {
    assert.match(source.id,/^[a-z][a-z0-9-]*$/);
    assert.equal(typeof source.name,'string');
    assert.ok(source.limitEngine===null || typeof source.limitEngine==='string');
    for(const key of ['folder','weeklyReset','readSessions'])assert.equal(typeof source[key],'function',`${source.id}.${key}`);
    assert.ok(source.modelFamily instanceof RegExp);
  }
});

test('Claude: a streamed request counts once at its largest, subagents carry their kind, and writes find the repository',async()=>{
  await withFolder(async home=>{
    const repo=path.join(home,'code','garden');
    await mkdir(path.join(repo,'.git'),{recursive:true});
    const cwd=repo;
    await writeClaude(home,'-code-garden','s1',[
      claudeTitle('Plant the seed rows'),
      claudePrompt({at:T,cwd}),
      claudeAssistant({id:'m1',at:T+MIN,cwd,usage:[10,100,5,2]}),
      claudeAssistant({id:'m1',at:T+MIN,cwd,usage:[10,100,5,20],tools:[['t1','Edit',{file_path:path.join(repo,'src','rows.js'),old_string:'a',new_string:'b'}]]}),
      claudeResult({at:T+2*MIN,cwd,results:[['t1',false]]}),
      claudeAssistant({id:'m2',at:T+3*MIN,cwd,stop:'end_turn',tools:[['t2','Read',{file_path:path.join(home,'elsewhere','notes.md')}]]}),
    ],{subagents:[{id:'a1',meta:{agentType:'Explore',description:'Find the soil settings'},
      events:[claudeAssistant({id:'m3',at:T+2*MIN,cwd,model:'claude-haiku-5-5',agentId:'a1'})]}]});
    const result=await read(home);
    const [session]=claudeOf(result).sessions;
    assert.equal(session.id,'s1');
    assert.equal(session.title,'Plant the seed rows');
    const m1=session.requests.find(request=>request.key==='m1');
    assert.deepEqual(m1.values,[10,100,5,20]);
    assert.equal(session.requests.length,3);
    assert.deepEqual(session.agents,[{key:'a1',kind:'search'}]);
    assert.equal(session.requests.find(request=>request.key==='m3').agent,'a1');
    // The edit is a write in the repository. Reading another folder is not.
    assert.deepEqual([...new Set(session.writes.map(write=>write.repo))],[realpathSync.native(repo)]);
    assert.equal(session.live.stop,'end_turn');
    assert.deepEqual(session.typed,[T]);
  });
});

test('Claude: consecutive failures of one call with the same input make a retry run with its tool category',async()=>{
  await withFolder(async home=>{
    const cwd=path.join(home,'code','garden');
    const call=index=>claudeAssistant({id:`m${index}`,at:T+index*MIN,cwd,tools:[[`t${index}`,'Bash',{command:'cat missing.txt'}]]});
    const events=[];
    for(let index=1;index<=4;index++)events.push(call(index),claudeResult({at:T+index*MIN+1000,cwd,results:[[`t${index}`,true]]}));
    events.push(claudeAssistant({id:'m9',at:T+9*MIN,cwd,tools:[['t9','Bash',{command:'ls'}]]}),claudeResult({at:T+9*MIN+1000,cwd,results:[['t9',false]]}));
    await writeClaude(home,'-code-garden','s2',events);
    const [session]=claudeOf(await read(home)).sessions;
    assert.deepEqual(session.runs.map(run=>[run.count,run.category]),[[4,'Shell']]);
  });
});

test('Claude: a request copied into a fork is one request, and a rate limit is noted',async()=>{
  await withFolder(async home=>{
    const cwd=path.join(home,'code','garden');
    await writeClaude(home,'-code-garden','parent',[claudeAssistant({id:'shared',at:T,cwd})]);
    await writeClaude(home,'-code-garden','fork',[claudeAssistant({id:'shared',at:T,cwd}),
      claudeAssistant({id:'limit',at:T+MIN,cwd,usage:[0,0,0,0],model:'<synthetic>',error:'rate_limit'}),
      claudeAssistant({id:'own',at:T+2*MIN,cwd})]);
    const sessions=claudeOf(await read(home)).sessions;
    const keys=sessions.flatMap(session=>session.requests.map(request=>request.key)).sort(byJson);
    // Both files hold it. The adapters return both copies and the ledger keeps one (see ledger-build tests).
    assert.deepEqual(keys,['own','shared','shared']);
    assert.deepEqual(sessions.find(session=>session.id==='fork').rateLimits,[T+MIN]);
  });
});

test('Codex: token turns, a subagent thread under its parent, a patch write and the thread name',async()=>{
  await withFolder(async home=>{
    const repo=path.join(home,'code','orchard');
    await mkdir(path.join(repo,'.git'),{recursive:true});
    const parent='11111111-1111-4111-8111-111111111111',child='22222222-2222-4222-8222-222222222222';
    await writeCodex(home,parent,[
      {type:'session_meta',timestamp:iso(T),payload:{id:parent,cwd:repo,source:'cli'}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:repo}},
      {type:'event_msg',timestamp:iso(T),payload:{type:'user_message',message:'Prune the trees'}},
      {type:'response_item',timestamp:iso(T+MIN),payload:{type:'custom_tool_call',name:'apply_patch',call_id:'c1',input:'*** Begin Patch\n*** Update File: src/trees.js\n@@\n-a\n+b\n*** End Patch'}},
      {type:'response_item',timestamp:iso(T+MIN),payload:{type:'custom_tool_call_output',call_id:'c1',output:'Success'}},
      codexToken(T+MIN,[1000,800,50],[1000,800,50]),
      codexToken(T+2*MIN,[1500,1100,80],[500,300,30]),
      {type:'event_msg',timestamp:iso(T+2*MIN),payload:{type:'task_complete'}},
    ]);
    await writeCodex(home,child,[
      {type:'session_meta',timestamp:iso(T+MIN),payload:{id:child,parent_thread_id:parent,cwd:repo,agent_role:'reviewer'}},
      {type:'turn_context',timestamp:iso(T+MIN),payload:{model:'gpt-6-luna',cwd:repo}},
      codexToken(T+90000,[200,0,20],[200,0,20]),
    ]);
    await writeFile(path.join(home,'.codex','session_index.jsonl'),jsonl([{id:parent,thread_name:'Prune the orchard',updated_at:iso(T)}]));
    const [session]=codexOf(await read(home)).sessions;
    assert.equal(session.id,parent);
    assert.equal(session.title,'Prune the orchard');
    assert.deepEqual(session.requests.map(request=>[request.model,request.values,request.agent]).sort(byJson),[
      ['gpt-6-luna',[200,0,0,20],child],['gpt-6-sol',[200,800,0,50],null],['gpt-6-sol',[200,300,0,30],null]].sort(byJson));
    assert.deepEqual(session.agents,[{key:child,kind:'review'}]);
    assert.deepEqual([...new Set(session.writes.map(write=>write.repo))],[realpathSync.native(repo)]);
    assert.equal(session.live.stop,'end_turn');
    assert.equal(session.rateLimits,null,'Codex limit hits are not read, so auto-resume stays Unknown');
  });
});

test('the parse cache skips unchanged files, resumes appended ones and rereads replaced ones',async()=>{
  await withFolder(async home=>{
    const cwd=path.join(home,'code','garden');
    const file=await writeClaude(home,'-code-garden','s3',[claudeAssistant({id:'m1',at:T,cwd})]);
    const cache=memoryCache(1);
    await read(home,cache);
    assert.deepEqual(cache.stats(),{hits:0,resumed:0,read:1});
    await read(home,cache);
    assert.deepEqual(cache.stats(),{hits:1,resumed:0,read:1});
    await appendEvents(file,[claudeAssistant({id:'m2',at:T+MIN,cwd})]);
    const grown=claudeOf(await read(home,cache)).sessions[0];
    assert.equal(cache.stats().resumed,1);
    assert.deepEqual(grown.requests.map(request=>request.key).sort(byJson),['m1','m2']);
    await writeFile(file,jsonl([claudeAssistant({id:'m9',at:T,cwd})]));
    const replaced=claudeOf(await read(home,cache)).sessions[0];
    assert.deepEqual(replaced.requests.map(request=>request.key),['m9']);
  });
});

test('the parse cache survives a save and drops files no longer seen',async()=>{
  await withFolder(async folder=>{
    const file=path.join(folder,'cache.json');
    const first=await openParseCache(file,'v1');
    first.store('/a.jsonl',{size:10,mtimeMs:5,offset:10,state:{n:1}});
    first.store('/b.jsonl',{size:10,mtimeMs:5,offset:10,state:{n:2}});
    await first.save();
    const second=await openParseCache(file,'v1');
    assert.equal(second.lookup('/a.jsonl',{size:10,mtimeMs:5}).state.n,1);
    await second.save();
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file,'utf8')).files),['/a.jsonl']);
    const other=await openParseCache(file,'v2');
    assert.equal(other.lookup('/a.jsonl',{size:10,mtimeMs:5}),null,'a new state version starts over');
  });
});

test('the parse cache keeps a file another collection read while the file still exists, and drops it once it is gone',async()=>{
  await withFolder(async folder=>{
    const file=path.join(folder,'cache.json');
    const a=path.join(folder,'a.jsonl'),b=path.join(folder,'b.jsonl');
    await writeFile(a,'{}\n');await writeFile(b,'{}\n');
    // A backfill spread over two collections: the first read a, the second stopped early after reading b.
    const first=await openParseCache(file,'v1');
    first.store(a,{size:3,mtimeMs:5,offset:3,state:{n:1}});
    await first.save();
    const second=await openParseCache(file,'v1');
    second.store(b,{size:3,mtimeMs:5,offset:3,state:{n:2}});
    await second.save();
    const third=await openParseCache(file,'v1');
    assert.equal(third.lookup(a,{size:3,mtimeMs:5}).state.n,1,'what the first collection read is not read again');
    await rm(b);
    await third.save();
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file,'utf8')).files),[a]);
  });
});

test('the parse cache forgets a file no collection has used for a month, without checking that it exists',async()=>{
  await withFolder(async folder=>{
    const {parseCache}=await import('../scripts/sources/parse-cache.mjs');
    const day=24*60*60*1000,start=Date.parse('2026-12-01T00:00:00Z');
    const a=path.join(folder,'a.jsonl'),b=path.join(folder,'b.jsonl');
    await writeFile(a,'{}\n');await writeFile(b,'{}\n');
    const first=parseCache(null,'v1',{now:start});
    first.store(a,{size:3,mtimeMs:5,offset:3,state:{n:1}});
    first.store(b,{size:3,mtimeMs:5,offset:3,state:{n:2}});
    // A collection two weeks later uses only b. Both stay, since a was used recently and still exists.
    const second=parseCache(first.toJSON(),'v1',{now:start+14*day});
    second.lookup(b,{size:3,mtimeMs:5});
    assert.deepEqual(Object.keys(second.toJSON().files),[a,b]);
    // Past a month without use, a falls away although it still exists, and b stays.
    const third=parseCache(second.toJSON(),'v1',{now:start+35*day});
    const saved=third.toJSON();
    assert.deepEqual(Object.keys(saved.files),[b]);
    // A cache saved before entries were dated keeps them for a month from now.
    const legacy=parseCache({version:'v1',files:{[a]:{size:3,mtimeMs:5,offset:3,state:{n:1}}}},'v1',{now:start});
    assert.deepEqual(Object.keys(legacy.toJSON().files),[a]);
    assert.deepEqual(Object.keys(parseCache(legacy.toJSON(),'v1',{now:start+31*day}).toJSON().files),[]);
  });
});

test('a line still being written is left for the next read',async()=>{
  await withFolder(async folder=>{
    const file=path.join(folder,'log.jsonl');
    await writeFile(file,'{"n":1}\n{"n":2');
    const seen=[];
    const first=await readLines(file,{},event=>seen.push(event.n));
    assert.deepEqual(seen,[1]);
    assert.equal(first.offset,8);
    await appendFile(file,'}\n{"n":3}\n');
    await readLines(file,{offset:first.offset},event=>seen.push(event.n));
    assert.deepEqual(seen,[1,2,3]);
  });
});

test('shell commands count as writes only when they write',()=>{
  // On Windows a path that starts with / sits on the current drive, so the expected folders resolve too.
  const at=folder=>path.resolve(folder);
  const home=at('/home/fern'),cwd=at('/home/fern/code/garden');
  assert.deepEqual(shellWrites('git status && git log --oneline | head',cwd,home).dirs,[]);
  assert.deepEqual(shellWrites('cd ~/code/orchard && git commit -am "Prune; then water" 2>&1 | tail -2',cwd,home).dirs,[at('/home/fern/code/orchard')]);
  assert.deepEqual(shellWrites('git -C /home/fern/code/pond push',cwd,home).dirs,[at('/home/fern/code/pond')]);
  assert.deepEqual(shellWrites('echo hi > notes/today.md',cwd,home).dirs,[at('/home/fern/code/garden/notes')]);
  assert.deepEqual(shellWrites("cat > /home/fern/code/pond/a.md <<'EOF'\ngit commit -m nope\nEOF",cwd,home).dirs,[at('/home/fern/code/pond')]);
  assert.deepEqual(shellWrites('ls 2>/dev/null >&2',cwd,home).dirs,[]);
  assert.deepEqual(shellWrites('echo hi > /dev/null',cwd,home).dirs,[],'the null device is not a folder');
  assert.deepEqual(shellWrites('git checkout -b feature/rows',cwd,home).branches,[{dir:cwd,name:'feature/rows'}]);
  assert.deepEqual(patchFiles('*** Begin Patch\n*** Add File: a/b.js\n*** Update File: c.md\n*** End Patch'),['a/b.js','c.md']);
  assert.deepEqual(['Bash','Edit','WebSearch','mcp__browser__click','Read'].map(toolCategory),['Shell','File edits','Research','Browser','Other tools']);
});

test('tool folders come from the environment or the home folder',()=>{
  assert.equal(claude.folder({},'/home/fern'),path.join('/home/fern','.claude'));
  assert.equal(claude.folder({CLAUDE_CONFIG_DIR:'/opt/claude'},'/home/fern'),'/opt/claude');
  assert.equal(codex.folder({CODEX_HOME:'relative'},'/home/fern'),null);
});

test('old Codex rollouts never count toward the file cap, so a long history does not stop the read',async()=>{
  await withFolder(async home=>{
    const old=new Date(T-90*86400000);
    for(let index=0;index<5;index++) {
      const thread=`3333333${index}-3333-4333-8333-333333333333`;
      const file=await writeCodex(home,thread,[{type:'session_meta',timestamp:iso(T-90*86400000),payload:{id:thread,cwd:home}}],{day:`2026/08/1${index}`});
      await utimes(file,old,old);
    }
    const recent='44444444-4444-4444-8444-444444444444';
    await writeCodex(home,recent,[
      {type:'session_meta',timestamp:iso(T),payload:{id:recent,cwd:home}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:home}},
      codexToken(T+MIN,[100,0,10],[100,0,10])]);
    const older=[];
    const found=await walkFiles(path.join(home,'.codex','sessions'),{since:T-86400000,maxFiles:2,match:name=>name.endsWith('.jsonl'),older});
    assert.equal(found.length,1);
    assert.equal(older.length,5,'old files are listed apart, uncounted');
    const sessions=await readCodexSessions(path.join(home,'.codex'),{since:T-86400000,cache:memoryCache(),home,platform:'linux',maxFiles:2});
    assert.deepEqual(sessions.map(session=>session.id),[recent]);
    await assert.rejects(walkFiles(path.join(home,'.codex','sessions'),{since:0,maxFiles:2,match:name=>name.endsWith('.jsonl')}),/Too many/,'the cap still holds inside the window');
  });
});

test('the parse cache rereads a file rewritten to start the same way, or swapped in with the same size and time',async()=>{
  await withFolder(async home=>{
    const cwd=path.join(home,'code','garden');
    const first=claudeAssistant({id:'m1',at:T,cwd});
    assert.ok(JSON.stringify(first).length>256,'the shared first line is longer than the old 256-byte check');
    const file=await writeClaude(home,'-code-garden','s4',[first,claudeAssistant({id:'m2',at:T+MIN,cwd})]);
    const cache=memoryCache(1);
    await read(home,cache);
    // A resumed session rewritten in place: the same first line, then different and longer lines.
    await writeFile(file,jsonl([first,claudeAssistant({id:'m3',at:T+2*MIN,cwd,usage:[10,100,5,2000000]}),claudeAssistant({id:'m4',at:T+3*MIN,cwd})]));
    const rewritten=claudeOf(await read(home,cache)).sessions[0];
    assert.deepEqual(rewritten.requests.map(request=>request.key).sort(),['m1','m3','m4']);
    // A file put in its place with the same size and time but different contents.
    const fixed=new Date(T);
    await utimes(file,fixed,fixed);
    await read(home,cache);
    const swap=`${file}.new`;
    await writeFile(swap,(await readFile(file,'utf8')).replace('"m4"','"m9"'));
    await utimes(swap,fixed,fixed);
    await rename(swap,file);
    const swapped=claudeOf(await read(home,cache)).sessions[0];
    assert.deepEqual(swapped.requests.map(request=>request.key).sort(),['m1','m3','m9']);
  });
});

test('a last line without a newline is read once the file has stopped changing',async()=>{
  await withFolder(async home=>{
    const cwd=path.join(home,'code','garden');
    const file=await writeClaude(home,'-code-garden','s5',[claudeAssistant({id:'m1',at:T,cwd})]);
    await appendFile(file,JSON.stringify(claudeAssistant({id:'m2',at:T+MIN,cwd})));
    const cache=memoryCache(1);
    // Just written: the last line may still be growing, so it waits.
    const busy=claudeOf(await read(home,cache)).sessions[0];
    assert.deepEqual(busy.requests.map(request=>request.key),['m1']);
    // Quiet for a while: the last line is whole, so it counts.
    const quiet=new Date(Date.now()-60000);
    await utimes(file,quiet,quiet);
    const done=claudeOf(await read(home,cache)).sessions[0];
    assert.deepEqual(done.requests.map(request=>request.key).sort(),['m1','m2']);
    const seen=[];
    await readLines(file,{final:true},event=>seen.push(event.message.id));
    assert.deepEqual(seen,['m1','m2']);
    const partial=path.join(home,'partial.jsonl');
    await writeFile(partial,'{"n":1}\n{"n":2');
    const result=await readLines(partial,{final:true},()=>{});
    assert.equal(result.offset,8,'a last line that is not whole JSON is never taken');
  });
});

test('Claude: a headless run without a title keeps its origin and the kind of its first prompt, never the prompt',async()=>{
  await withFolder(async home=>{
    const repo=path.join(home,'code','garden');
    await mkdir(path.join(repo,'.git'),{recursive:true});
    const user=(at,content,extra={})=>({type:'user',timestamp:iso(at),cwd:repo,entrypoint:'sdk-cli',message:{role:'user',content},...extra});
    await writeClaude(home,'-code-garden','headless',[
      user(T,'<command-name>/clear</command-name>'),
      user(T+1,'You are a helper',{isMeta:true}),
      user(T+2,[{type:'text',text:'<system-reminder>ignore</system-reminder>'},{type:'text',text:'Review the watering schedule for mistakes'}]),
      user(T+3,'Plant the new rows'),
      claudeAssistant({id:'h1',at:T+MIN,cwd:repo}),
    ]);
    await writeClaude(home,'-code-garden','desktop',[
      {...user(T,'Fix the gate'),entrypoint:'claude-desktop'},
      claudeAssistant({id:'d1',at:T+MIN,cwd:repo}),
    ]);
    await writeClaude(home,'-code-garden','unknown',[
      {type:'user',timestamp:iso(T),cwd:repo,message:{role:'user',content:[{type:'tool_result',tool_use_id:'x',content:'ok'}]}},
      claudeAssistant({id:'u1',at:T+MIN,cwd:repo}),
    ]);
    const sessions=new Map(claudeOf(await read(home)).sessions.map(session=>[session.id,session]));
    assert.equal(sessions.get('headless').title,null);
    assert.deepEqual([sessions.get('headless').origin,sessions.get('headless').task],['headless','review']);
    assert.deepEqual([sessions.get('desktop').origin,sessions.get('desktop').task],['interactive','build']);
    assert.deepEqual([sessions.get('unknown').origin,sessions.get('unknown').task],[null,null]);
    assert.ok(!JSON.stringify([...sessions.values()]).includes('watering schedule'),'no prompt text in a record');
    assert.equal(sessions.get('headless').gitRepo,realpathSync.native(repo),'a git repository is resolved');
  });
});

test('Claude: a session in a folder that is not a git repository has no repository',async()=>{
  await withFolder(async home=>{
    const folder=path.join(home,'Documents','letters');
    await mkdir(folder,{recursive:true});
    await writeClaude(home,'-Documents-letters','plain',[
      {type:'user',timestamp:iso(T),cwd:folder,message:{role:'user',content:'Sort these'}},
      claudeAssistant({id:'p1',at:T+MIN,cwd:folder}),
    ]);
    const session=claudeOf(await read(home)).sessions.find(item=>item.id==='plain');
    assert.equal(session.gitRepo,null);
  });
});

test('Codex: an exec run is headless and its first prompt is kept only as a kind',async()=>{
  await withFolder(async home=>{
    const repo=path.join(home,'code','cube');
    await mkdir(path.join(repo,'.git'),{recursive:true});
    const exec='33333333-3333-4333-8333-333333333333',chat='44444444-4444-4444-8444-444444444444';
    await writeCodex(home,exec,[
      {type:'session_meta',timestamp:iso(T),payload:{id:exec,cwd:repo,source:'exec',originator:'codex_exec'}},
      {type:'response_item',timestamp:iso(T),payload:{type:'message',role:'user',content:[{type:'input_text',text:'# AGENTS.md instructions for cube'}]}},
      {type:'event_msg',timestamp:iso(T),payload:{type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'# AGENTS.md instructions for cube'}]}}},
      {type:'event_msg',timestamp:iso(T),payload:{type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'Review the scoring module for bugs'}]}}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:repo}},
      codexToken(T+MIN,[1000,800,50],[1000,800,50]),
    ]);
    await writeCodex(home,chat,[
      {type:'session_meta',timestamp:iso(T),payload:{id:chat,cwd:repo,source:'cli',originator:'codex_cli_rs'}},
      {type:'event_msg',timestamp:iso(T),payload:{type:'user_message',message:'Fix the timer'}},
      codexToken(T+MIN,[500,100,20],[500,100,20]),
    ]);
    const sessions=new Map(codexOf(await read(home)).sessions.map(session=>[session.id,session]));
    assert.deepEqual([sessions.get(exec).origin,sessions.get(exec).task],['headless','review']);
    assert.deepEqual([sessions.get(chat).origin,sessions.get(chat).task],['interactive','build']);
    assert.ok(!JSON.stringify([...sessions.values()]).includes('scoring module'));
  });
});

test('a backfill read has a higher file cap than the usual window, so a long Codex history can finish',async()=>{
  const asked=[];
  const stub={...codex,folder:()=>'/fictional/codex',readSessions:async(_folder,options)=>{asked.push(options.maxFiles);return [];}};
  const config={sources:{codex:true}};
  await readLedgerSources({config,home:'/fictional',cache:memoryCache(),saveCache:false,since:{codex:0},sources:[stub]});
  await readLedgerSources({config,home:'/fictional',cache:memoryCache(),saveCache:false,since:Date.parse('2026-11-01T00:00:00Z'),sources:[stub]});
  assert.deepEqual(asked,[200000,20000]);
});

test('Claude: a request with no prompt caching may leave out its cache counts, and they read as 0, not Unknown',async()=>{
  await withFolder(async home=>{
    const plain=claudeAssistant({id:'m1',at:T,cwd:home,usage:[500,0,0,120]});
    delete plain.message.usage.cache_read_input_tokens;delete plain.message.usage.cache_creation_input_tokens;
    await writeClaude(home,'-code-plain','s1',[claudePrompt({at:T,cwd:home}),plain]);
    const [session]=claudeOf(await read(home)).sessions;
    assert.equal(session.unknownTokens,false);
    assert.deepEqual(session.requests.find(request=>request.key==='m1').values,[500,0,0,120]);
  });
});

const zstd=typeof (await import('node:zlib')).zstdCompressSync==='function';
const compress=async file=>{
  const {zstdCompressSync}=await import('node:zlib');
  const {rm}=await import('node:fs/promises');
  await writeFile(`${file}.zst`,zstdCompressSync(await readFile(file)));
  await rm(file);
  return `${file}.zst`;
};

test('Codex and Claude: a compressed .jsonl.zst transcript reads the same as the plain one, and an archived copy counts once',{skip:!zstd && 'this Node has no zstd'},async()=>{
  await withFolder(async home=>{
    const thread='33333333-3333-4333-8333-333333333333';
    const events=[
      {type:'session_meta',timestamp:iso(T),payload:{id:thread,cwd:home,source:'cli'}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:home}},
      codexToken(T+MIN,[1000,800,50],[1000,800,50]),
      codexToken(T+2*MIN,[1500,1100,80],[500,300,30]),
    ];
    const plainHome=path.join(home,'plain'),zstHome=path.join(home,'zst');
    await writeCodex(plainHome,thread,events);
    const file=await compress(await writeCodex(zstHome,thread,events));
    // Codex moves a finished rollout to archived_sessions. A copy left in both places counts once.
    const archived=path.join(zstHome,'.codex','archived_sessions',path.basename(file));
    await mkdir(path.dirname(archived),{recursive:true});
    await writeFile(archived,await readFile(file));
    await writeClaude(plainHome,'-code-z','cz',[claudePrompt({at:T,cwd:home}),claudeAssistant({id:'z1',at:T+MIN,cwd:home})],
      {subagents:[{id:'a9',meta:{agentType:'Explore',description:'Look'},events:[claudeAssistant({id:'z2',at:T+MIN,cwd:home,agentId:'a9'})]}]});
    await writeClaude(zstHome,'-code-z','cz',[claudePrompt({at:T,cwd:home}),claudeAssistant({id:'z1',at:T+MIN,cwd:home})],
      {subagents:[{id:'a9',meta:{agentType:'Explore',description:'Look'},events:[claudeAssistant({id:'z2',at:T+MIN,cwd:home,agentId:'a9'})]}]});
    await compress(path.join(zstHome,'.claude','projects','-code-z','cz.jsonl'));
    const shape=result=>result.tools.map(tool=>tool.sessions.map(session=>[session.id,session.unknownTokens,
      session.requests.map(request=>[request.model,request.values,request.agent]).sort(byJson)]));
    const plain=await read(plainHome),zst=await read(zstHome);
    assert.deepEqual(shape(zst),shape(plain));
    assert.equal(claudeOf(zst).sessions.length,1,'a compressed main transcript and its subagents stay one session');
    assert.equal(codexOf(zst).sessions[0].requests.length,2);
  });
});

test('a compressed transcript larger than the cap makes its tool Unknown, not smaller',{skip:!zstd && 'this Node has no zstd'},async()=>{
  const {readLines}=await import('../scripts/sources/jsonl.mjs');
  await withFolder(async home=>{
    const file=await compress(await writeCodex(home,'44444444-4444-4444-8444-444444444444',[codexToken(T,[1,0,1],[1,0,1])]));
    await assert.rejects(readLines(file,{maxBytes:10},()=>{}),error=>error.reason==='too-large');
    let seen=0;
    await readLines(file,{},()=>seen++);
    assert.equal(seen,1);
  });
});

test('Codex: the request ledger wins over running totals from where it starts, counts compaction spend, keeps the tier through other settings, and a fork copy counts once',async()=>{
  await withFolder(async home=>{
    const parent='55555555-5555-4555-8555-555555555555',child='66666666-6666-4666-8666-666666666666';
    const usage=([input,cached,output])=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
    const record=(at,id,counts)=>({type:'token_usage_record',timestamp:iso(at),payload:{thread_id:parent,turn_id:'t',response_id:id,usage:usage(counts)}});
    const settings=(at,tier)=>({type:'event_msg',timestamp:iso(at),payload:{type:'thread_settings_applied',thread_id:parent,thread_settings:{model:'gpt-6-sol',service_tier:tier}}});
    await writeCodex(home,parent,[
      {type:'session_meta',timestamp:iso(T),payload:{id:parent,cwd:home,source:'cli'}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:home}},
      // An older turn with running totals only.
      codexToken(T+MIN,[1000,800,50],[1000,800,50]),
      settings(T+2*MIN,'priority'),
      // From here the ledger has every request. Its token_count snapshots are not counted again.
      record(T+3*MIN,'resp-1',[500,300,30]),
      codexToken(T+3*MIN,[1500,1100,80],[500,300,30]),
      // A settings change that does not name a tier leaves the tier as it was.
      {type:'event_msg',timestamp:iso(T+3*MIN+1000),payload:{type:'thread_settings_applied',thread_id:parent,thread_settings:{model:'gpt-6-sol',reasoning_effort:'high'}}},
      // A compaction request the running totals never show.
      record(T+4*MIN,'resp-2',[4000,0,200]),
    ]);
    await writeCodex(home,child,[
      {type:'session_meta',timestamp:iso(T+5*MIN),payload:{id:child,cwd:home,forked_from_id:parent}},
      {type:'session_meta',timestamp:iso(T),payload:{id:parent,cwd:home}},
      {type:'turn_context',timestamp:iso(T+5*MIN),payload:{model:'gpt-6-sol',cwd:home}},
      record(T+3*MIN,'resp-1',[500,300,30]),
      record(T+6*MIN,'resp-3',[100,0,10]),
    ]);
    const tools=(await read(home)).tools;
    const codexTool=tools.find(tool=>tool.source.id==='codex');
    const all=codexTool.sessions.flatMap(session=>session.requests);
    const {priced}=await import('../scripts/ledger.mjs');
    const kept=[...priced(codexTool.sessions).values()].flat();
    assert.deepEqual(kept.map(request=>request.values).sort(byJson),[[200,800,0,50],[200,300,0,30],[4000,0,0,200],[100,0,0,10]].sort(byJson));
    assert.ok(all.length>=4);
    assert.equal(kept.find(request=>request.values[0]===4000).speed,'fast','priority is the fast tier');
    assert.equal(kept.find(request=>request.values[1]===800).speed,null,'before the tier was set');
  });
});

test('Claude: 1-hour cache writes and the fast tier are read, and a 1-hour count above the write total is unreadable',async()=>{
  await withFolder(async home=>{
    const event=(id,usage)=>{const line=claudeAssistant({id,at:T+MIN,cwd:home,usage:[10,100,1000,20]});Object.assign(line.message.usage,usage);return line;};
    await writeClaude(home,'-code-hour','s1',[claudePrompt({at:T,cwd:home}),
      event('h1',{cache_creation:{ephemeral_5m_input_tokens:400,ephemeral_1h_input_tokens:600},speed:'fast'}),
      event('h2',{}),
    ]);
    await writeClaude(home,'-code-bad','s2',[claudePrompt({at:T,cwd:home}),event('h3',{cache_creation:{ephemeral_1h_input_tokens:5000}})]);
    const sessions=claudeOf(await read(home)).sessions;
    const requests=sessions.find(session=>session.id==='s1').requests;
    const h1=requests.find(request=>request.key==='h1'),h2=requests.find(request=>request.key==='h2');
    assert.deepEqual([h1.cacheWrite1h,h1.speed],[600,'fast']);
    assert.deepEqual([h2.cacheWrite1h,h2.speed],[0,null]);
    assert.equal(sessions.find(session=>session.id==='s2').unknownTokens,true);
  });
});

test('a last line without a newline is read on a later collection even when the file did not change again',async()=>{
  const {parseWithCache}=await import('../scripts/sources/common.mjs');
  const {stat}=await import('node:fs/promises');
  await withFolder(async home=>{
    const file=path.join(home,'tail.jsonl');
    await writeFile(file,'{"n":1}\n{"n":2}');
    const status=await stat(file),info={size:status.size,mtimeMs:status.mtimeMs,ino:status.ino};
    const cache=memoryCache(1);
    const parse=now=>parseWithCache(file,info,{cache,fresh:()=>({seen:[]}),keep:[],each:(state,event)=>state.seen.push(event.n),now});
    assert.deepEqual((await parse(status.mtimeMs+1000)).seen,[1],'just written: the last line waits');
    assert.deepEqual((await parse(status.mtimeMs+60000)).seen,[1,2],'quiet now: the same file is read past where it stopped');
    assert.deepEqual((await parse(status.mtimeMs+120000)).seen,[1,2],'and then it is not read again');
  });
});

test('a line over the cap is never parsed, even when it ends in the chunk that takes it over',{skip:!zstd&&'this Node has no zstd'},async()=>{
  const {zstdCompressSync}=await import('node:zlib');
  await withFolder(async folder=>{
    const long=JSON.stringify({n:2,pad:'x'.repeat(2000)});
    const text=[JSON.stringify({n:1}),long,JSON.stringify({n:3}),JSON.stringify({n:4,pad:'y'.repeat(3000)})].join('\n');
    const plain=path.join(folder,'a.jsonl'),packed=path.join(folder,'b.jsonl.zst');
    await writeFile(plain,`${text}\n`);
    await writeFile(packed,zstdCompressSync(Buffer.from(text)));
    for(const file of [plain,packed]) {
      const seen=[],bigs=[];
      await readLines(file,{maxLineBytes:1000,big:edge=>bigs.push(edge.length),final:true},event=>seen.push(event.n));
      assert.deepEqual(seen,[1,3],file.endsWith('.zst')?'compressed':'plain');
      assert.equal(bigs.length,2,'each long line goes to big, the last one too');
    }
  });
});

test('Claude: a later chunk of a request with the same token total still adds its 1-hour writes and fast tier',async()=>{
  await withFolder(async home=>{
    const event=(id,at,usage)=>{const line=claudeAssistant({id,at,cwd:home,usage:[10,100,1000,20]});Object.assign(line.message.usage,usage);return line;};
    await writeClaude(home,'-code-chunks','s1',[claudePrompt({at:T,cwd:home}),
      event('c1',T+MIN,{}),
      event('c1',T+2*MIN,{cache_creation:{ephemeral_5m_input_tokens:400,ephemeral_1h_input_tokens:600},speed:'fast'}),
    ]);
    const c1=claudeOf(await read(home)).sessions[0].requests.find(request=>request.key==='c1');
    assert.deepEqual([c1.at,c1.cacheWrite1h,c1.speed],[T+MIN,600,'fast']);
  });
});

test('two equal copies of a request keep the 1-hour writes and fast tier either one has',async()=>{
  const {priced}=await import('../scripts/ledger.mjs');
  const request=(extra)=>({key:'k',at:T,model:'claude-opus-5-5',values:[0,0,1_000_000,0],agent:null,cacheWrite1h:0,speed:null,...extra});
  const kept=[...priced([{id:'a',first:1,requests:[request({})]},{id:'b',first:2,requests:[request({cacheWrite1h:1_000_000,speed:'fast'})]}]).values()].flat();
  assert.equal(kept.length,1);
  assert.deepEqual([kept[0].cacheWrite1h,kept[0].speed],[1_000_000,'fast']);
});

test('Codex: a running total logged just before the first ledger record of its turn is not counted again, and turn_context can set the tier',async()=>{
  await withFolder(async home=>{
    const id='77777777-7777-4777-8777-777777777777';
    const usage=([input,cached,output])=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
    await writeCodex(home,id,[
      {type:'session_meta',timestamp:iso(T),payload:{id,cwd:home,source:'cli'}},
      {type:'turn_context',timestamp:iso(T),payload:{turn_id:'t1',model:'gpt-6-sol',cwd:home}},
      codexToken(T+MIN,[1000,800,50],[1000,800,50]),
      {type:'turn_context',timestamp:iso(T+2*MIN),payload:{turn_id:'t2',model:'gpt-6-sol',cwd:home,service_tier:'priority'}},
      // The snapshot of t2's request is written a moment before its record.
      codexToken(T+3*MIN-1,[1500,1100,80],[500,300,30]),
      {type:'token_usage_record',timestamp:iso(T+3*MIN),payload:{thread_id:id,turn_id:'t2',response_id:'resp-1',usage:usage([500,300,30])}},
    ]);
    const tool=(await read(home)).tools.find(each=>each.source.id==='codex');
    const requests=tool.sessions.flatMap(session=>session.requests);
    assert.deepEqual(requests.map(request=>request.values).sort(byJson),[[200,800,0,50],[200,300,0,30]].sort(byJson),'t1 by its running total, t2 once by its record');
    assert.equal(requests.find(request=>request.values[1]===300).speed,'fast');
  });
});

test('Codex: a rollout in both sessions and archived_sessions counts once, from the larger copy',async()=>{
  await withFolder(async home=>{
    const repo=path.join(home,'code','meadow');
    await mkdir(path.join(repo,'.git'),{recursive:true});
    const parent='77777777-7777-4777-8777-777777777777',child='88888888-8888-4888-8888-888888888888';
    const patch=(at,id)=>[
      {type:'response_item',timestamp:iso(at),payload:{type:'custom_tool_call',name:'apply_patch',call_id:id,input:'*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** End Patch'}},
      {type:'response_item',timestamp:iso(at),payload:{type:'custom_tool_call_output',call_id:id,output:'Success'}}];
    const failing=(at,id)=>[
      {type:'response_item',timestamp:iso(at),payload:{type:'function_call',name:'exec_command',call_id:id,arguments:JSON.stringify({cmd:'cat missing.txt'})}},
      {type:'response_item',timestamp:iso(at),payload:{type:'function_call_output',call_id:id,output:'Process exited with code 1'}}];
    const parentEvents=[
      {type:'session_meta',timestamp:iso(T),payload:{id:parent,cwd:repo,source:'cli'}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:repo}},
      ...patch(T+MIN,'p1'),...failing(T+MIN+1000,'f1'),...failing(T+MIN+2000,'f2'),
      codexToken(T+2*MIN,[1000,800,50],[1000,800,50]),
      {type:'event_msg',timestamp:iso(T+2*MIN),payload:{type:'task_complete'}},
    ];
    const childEvents=[
      {type:'session_meta',timestamp:iso(T+MIN),payload:{id:child,parent_thread_id:parent,cwd:repo,agent_role:'reviewer'}},
      {type:'turn_context',timestamp:iso(T+MIN),payload:{model:'gpt-6-luna',cwd:repo}},
      codexToken(T+90000,[200,0,20],[200,0,20]),
    ];
    // The archived parent is the larger copy: it holds one more request than the one left in sessions.
    const parentFile=await writeCodex(home,parent,parentEvents);
    const childFile=await writeCodex(home,child,childEvents);
    const archive=path.join(home,'.codex','archived_sessions');
    await mkdir(archive,{recursive:true});
    await writeFile(path.join(archive,path.basename(parentFile)),jsonl([...parentEvents,codexToken(T+3*MIN,[1500,1100,80],[500,300,30])]));
    await writeFile(path.join(archive,path.basename(childFile)),jsonl(childEvents));
    const [session]=codexOf(await read(home)).sessions;
    assert.equal(session.requests.length,3,'two parent requests from the larger copy and the subagent request');
    assert.deepEqual(session.agents,[{key:child,kind:'review'}]);
    assert.equal(session.writes.length,1);
    assert.deepEqual(session.runs.map(run=>run.count),[2]);
  });
});

test('Codex: lines an older fork copied from its parent count only in the parent',async()=>{
  await withFolder(async home=>{
    const repo=path.join(home,'code','meadow');
    await mkdir(path.join(repo,'.git'),{recursive:true});
    const parent='99999999-9999-4999-8999-999999999999',fork='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const copied=[
      {type:'session_meta',timestamp:iso(T),payload:{id:parent,cwd:repo,source:'cli'}},
      {type:'turn_context',timestamp:iso(T),payload:{model:'gpt-6-sol',cwd:repo}},
      {type:'event_msg',timestamp:iso(T),payload:{type:'user_message',message:'Mow the meadow'}},
      {type:'response_item',timestamp:iso(T+MIN),payload:{type:'custom_tool_call',name:'apply_patch',call_id:'p1',input:'*** Begin Patch\n*** Update File: src/a.js\n@@\n-a\n+b\n*** End Patch'}},
      {type:'response_item',timestamp:iso(T+MIN),payload:{type:'custom_tool_call_output',call_id:'p1',output:'Success'}},
      codexToken(T+2*MIN,[1000,800,50],[1000,800,50]),
    ];
    await writeCodex(home,parent,copied);
    await writeCodex(home,fork,[
      {type:'session_meta',timestamp:iso(T+5*MIN),payload:{id:fork,cwd:repo,source:'cli',forked_from_id:parent}},
      ...copied,
      {type:'turn_context',timestamp:iso(T+6*MIN),payload:{model:'gpt-6-sol',cwd:repo}},
      codexToken(T+7*MIN,[1100,800,60],[100,0,10]),
    ]);
    const sessions=codexOf(await read(home)).sessions;
    const forkRow=sessions.find(session=>session.id===fork),parentRow=sessions.find(session=>session.id===parent);
    assert.equal(parentRow.writes.length,1);
    assert.equal(forkRow.writes.length,0,'the copied patch is the parent\'s');
    assert.deepEqual(forkRow.typed,[],'the copied prompt is the parent\'s');
    assert.deepEqual(forkRow.requests.map(request=>request.values),[[100,0,0,10]]);
    assert.equal(forkRow.first,T+6*MIN,'the fork starts when its own lines do');
  });
});

test('a line that passes the cap only in its last chunk, after earlier chunks carried its start, is never parsed',{skip:!zstd&&'this Node has no zstd'},async()=>{
  const {zstdCompressSync}=await import('node:zlib');
  await withFolder(async folder=>{
    // Past the 4 MB read chunk, and over the cap by a few bytes right before its newline.
    const cap=5*1024*1024;
    const open=JSON.stringify({n:2,pad:''});
    const long=`${open.slice(0,-2)}${'x'.repeat(cap+10-open.length)}"}`;
    assert.equal(Buffer.byteLength(long),cap+10);
    const text=[JSON.stringify({n:1}),long,JSON.stringify({n:3})].join('\n');
    const plain=path.join(folder,'a.jsonl'),packed=path.join(folder,'b.jsonl.zst');
    await writeFile(plain,`${text}\n`);
    await writeFile(packed,zstdCompressSync(Buffer.from(`${text}\n`)));
    for(const file of [plain,packed]) {
      const seen=[],bigs=[];
      await readLines(file,{maxLineBytes:cap,big:edge=>bigs.push(edge.length)},event=>seen.push(event.n));
      assert.deepEqual(seen,[1,3],file.endsWith('.zst')?'compressed':'plain');
      assert.equal(bigs.length,1);
    }
  });
});
