import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {
  CACHE_PAGE_SIZE,DEFAULT_LIMITS,DEFAULT_SCAN_BYTES,FIRST_LINE_BYTES,MAX_CACHE_BYTES,MAX_FILES,MAX_LINES,MAX_LINE_BYTES,MAX_READ_SECONDS,
  MAX_RETAINED_BYTES,MAX_TOTAL_BYTES,collectSettings,pyDumps,summarize,
} from './read-settings.mjs';
import {SettingsCache,cacheEvent,windowsCanonical} from './read-settings-cache.mjs';
import {FIXTURE_NAMES,buildFixture,fixtureOptions} from './fixtures/read-settings/build.mjs';


const goldens=fileURLToPath(new URL('./fixtures/read-settings/',import.meta.url));
const parsed=value=>JSON.parse(JSON.stringify(value));
const run=(events,cutoff=new Date('2026-01-01T00:00:00Z'))=>{
  const result=summarize(parsed(events),cutoff);
  return {result,output:JSON.stringify(result)};
};
const settings=(effort,speed)=>({timestamp:'2026-09-06T12:00:00Z',type:'event_msg',payload:{type:'thread_settings_applied',thread_settings:{model:'gpt-6-astra',reasoning_effort:effort,service_tier:speed,cwd:'PRIVATE'}}});
const usage=n=>({timestamp:'2026-09-06T12:01:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:n,cached_input_tokens:n/2,cache_write_input_tokens:0,output_tokens:n/10,reasoning_output_tokens:n/20,total_tokens:n+n/10}}}});
const now=()=>new Date().toISOString();
const sum=rows=>rows.reduce((n,row)=>n+row.totalTokens,0);

// The reader names files from the native realpath, which on Windows also expands 8.3
// aliases such as RUNNER~1 in TEMP. fs.realpathSync keeps them, so use the native form.
function temporary() {
  const realpath=process.platform==='win32'?fs.realpathSync.native:fs.realpathSync;
  return realpath(fs.mkdtempSync(path.join(os.tmpdir(),'observatory-read-settings-')));
}
async function inTemporary(action) {
  const root=temporary();
  try {return await action(root);}
  finally {fs.rmSync(root,{recursive:true,force:true});}
}
function privateFolder(folder) {
  fs.mkdirSync(folder,{recursive:true,mode:0o700});
  fs.chmodSync(folder,0o700);
  return folder;
}
const jsonl=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
const stat=file=>fs.statSync(file,{bigint:true});
function cacheRows(cache) {
  const db=new DatabaseSync(path.join(cache,'events.sqlite'));
  try {return db.prepare('SELECT * FROM events ORDER BY key').all().map(row=>({...row}));}
  finally {db.close();}
}

test('settings split cumulative increments and preserve exclusive token categories',()=>{
  const {result:[rows],output}=run([settings('ultra','priority'),usage(100),usage(100),settings('medium','default'),usage(200)]);
  assert.equal(rows.length,2);assert.equal(rows[0].speed,'fast');assert.equal(rows[1].effort,'medium');
  assert.equal(rows[0].totalTokens,110);assert.equal(rows[1].totalTokens,110);assert.equal(rows[0].inputTokens,50);
  assert.ok(!output.includes('PRIVATE'));
});

test('unknown settings are not guessed and tool arguments never leave reader',()=>{
  const call={timestamp:'2026-09-06T12:00:00Z',type:'response_item',payload:{type:'function_call',name:'exec_command',call_id:'private-id',arguments:'SECRET'}};
  const {result:[rows,tools],output}=run([usage(100),call,call]);
  assert.equal(rows[0].effort,'unknown');assert.equal(rows[0].speed,'unknown');
  assert.equal(tools[0].count,1);assert.equal(tools[0].category,'Shell');assert.ok(!output.includes('SECRET'));assert.ok(!output.includes('private-id'));
});

test('exact tool identities preserve case and namespace without reading arguments',()=>{
  const call=(name,namespace,id,timestamp='2026-09-06T12:00:00Z')=>({timestamp,type:'response_item',payload:{type:'function_call',name,namespace,call_id:id,arguments:'PRIVATE_ARGUMENTS'}});
  const {result:[,rows],output}=run([
    call('ToolName','one','a'),call('ToolName','two','b'),call('toolname','one','c'),call('ToolName','one','a'),
    call('functions.exec',undefined,'d'),call('PRIVATE NAME','BAD NAMESPACE','e'),call('x'.repeat(201),null,'f'),
    call('old_tool','one','g','2025-12-01T12:00:00Z'),
  ]);
  assert.equal(rows.length,5);
  assert.equal(rows.find(r=>r.tool==='ToolName'&&r.namespace==='one').count,1);
  assert.equal(rows.find(r=>r.tool==='ToolName'&&r.namespace==='two').count,1);
  assert.equal(rows.find(r=>r.tool==='toolname').count,1);
  assert.equal(rows.find(r=>r.tool==='functions.exec').namespace,'');
  assert.equal(rows.find(r=>r.tool==='Unknown tool').count,2);
  for(const secret of ['PRIVATE','BAD NAMESPACE','old_tool','x'.repeat(201)])assert.ok(!output.includes(secret));
});

test('last request usage survives a cumulative reset without counting repeated reports',()=>{
  const first=usage(100),reset=usage(20);
  reset.payload.info.last_token_usage=usage(50).payload.info.total_token_usage;
  const {result:[rows]}=run([settings('high','standard'),first,reset,reset]);
  assert.equal(rows[0].totalTokens,165);
  assert.equal(rows[0].speed,'standard');
});

test('selected model changes do not relabel usage from the preceding turn',()=>{
  const context=model=>({timestamp:'2026-09-06T12:00:00Z',type:'turn_context',payload:{model,effort:'high'}});
  const {result:[rows]}=run([context('gpt-5.6-sol'),usage(100),settings('ultra','priority'),usage(200),context('gpt-6-astra'),usage(300)]);
  assert.equal(sum(rows.filter(r=>r.model==='gpt-5.6-sol')),220);
  const astra=rows.find(r=>r.model==='gpt-6-astra');
  assert.equal(astra.totalTokens,110);assert.equal(astra.speed,'fast');assert.equal(astra.effort,'high');
});

test('saved logs are read as UTF-8 bytes',async()=>{
  await inTemporary(async root=>{
    const stamp=now();
    const events=[{type:'session_meta',payload:{id:'fixture',note:'PRIVATE_\u0081'}},settings('high','standard'),usage(100)].map(e=>({...e,timestamp:stamp}));
    fs.mkdirSync(path.join(root,'sessions'));
    fs.writeFileSync(path.join(root,'sessions/one.jsonl'),events.map(e=>JSON.stringify(e)).join('\n'),'utf8');
    const result=await collectSettings(root);
    assert.equal(result.status,'ok');assert.equal(result.profiles[0].totalTokens,110);
    assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  });
});

test('private file cache warms within budget and preserves exact totals across reuse, append and truncation',async()=>{
  await inTemporary(async root=>{
    const call={timestamp:'2026-09-06T12:00:00Z',type:'response_item',payload:{type:'function_call',name:'exec_command',namespace:'functions',call_id:'PRIVATE_CALL_ID',arguments:'PRIVATE_ARGUMENTS'}};
    const stamp=now();
    const events=[settings('high','standard'),call,call,usage(100)].map(e=>({...e,timestamp:stamp}));
    const logs=path.join(root,'logs');fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});
    const cache=privateFolder(path.join(root,'cache'));
    const content=(identity,rows)=>jsonl([{type:'session_meta',payload:{id:identity,note:'PRIVATE_META'}},...rows]);
    const one=path.join(logs,'sessions/one.jsonl'),two=path.join(logs,'sessions/two.jsonl');
    fs.writeFileSync(one,content('PRIVATE_ONE',events));
    fs.writeFileSync(two,content('PRIVATE_TWO',events));
    const expected=await collectSettings(logs);
    let budget=Math.max(fs.statSync(one).size,fs.statSync(two).size)+10;
    await assert.rejects(collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:budget}),/warming/);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:budget}),expected);
    assert.equal(cacheRows(cache).length,2);
    const check=new SettingsCache(cache);
    check.events(one,stat(one));check.events(two,stat(two));
    assert.equal(check.hits,2);assert.equal(check.scannedBytes,0);check.close();
    const db=new DatabaseSync(path.join(cache,'events.sqlite'));
    db.exec("UPDATE events SET data='[null]' WHERE key=(SELECT key FROM events LIMIT 1)");
    db.close();
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:budget}),expected);
    budget=100000;
    const appended={...events.at(-1),payload:{type:'token_count',info:{total_token_usage:{input_tokens:200,cached_input_tokens:100,cache_write_input_tokens:0,output_tokens:20,reasoning_output_tokens:10,total_tokens:220}}}};
    fs.writeFileSync(one,content('PRIVATE_ONE',[...events,appended]));
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:budget}),await collectSettings(logs));
    fs.writeFileSync(one,content('PRIVATE_ONE',events.slice(0,1)));
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:budget}),await collectSettings(logs));
    assert.ok(!fs.readFileSync(path.join(cache,'events.sqlite')).includes('PRIVATE'));
  });
});

test('cached allowlisted events reproduce rolling cutoff, reset and setting semantics without private text',()=>{
  const reset=usage(20);reset.timestamp='2026-09-06T12:03:00Z';reset.payload.info.last_token_usage=usage(50).payload.info.total_token_usage;
  const events=parsed([settings('ultra','priority'),usage(100),usage(100),settings('medium','default'),reset,reset]);
  const safe=events.map(event=>cacheEvent(event)).filter(value=>value!==null);
  for(const event of safe)assert.deepEqual(cacheEvent(event,true),event);
  for(const cutoff of [new Date('2026-09-06T12:00:00Z'),new Date('2026-09-06T12:02:00Z')])
    assert.deepEqual(summarize(events,cutoff),summarize(safe,cutoff));
  assert.ok(!JSON.stringify(safe).includes('PRIVATE'));
});

test('cache retries one transient log change without expanding its scan budget',async()=>{
  await inTemporary(async root=>{
    const stamp=now();
    const logs=path.join(root,'logs');fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});
    const cache=privateFolder(path.join(root,'cache'));
    const file=path.join(logs,'sessions/one.jsonl');
    fs.writeFileSync(file,jsonl([{type:'session_meta',payload:{id:'PRIVATE_ID'}},...[settings('high','standard'),usage(100)].map(e=>({...e,timestamp:stamp}))]));
    const expected=await collectSettings(logs);
    class ChangingCache extends SettingsCache {
      static attempts=0;
      static spent=0;
      static changeAlways=false;
      constructor(...args) {super(...args);ChangingCache.attempts+=1;}
      events(target,info) {
        if(ChangingCache.attempts===1||ChangingCache.changeAlways)fs.appendFileSync(target,'\n');
        return super.events(target,info);
      }
      close(options) {ChangingCache.spent+=this.scannedBytes;super.close(options);}
    }
    const options={cacheDirectory:cache,cacheScanBudget:100000,cacheClass:ChangingCache};
    assert.deepEqual(await collectSettings(logs,options),expected);
    assert.equal(ChangingCache.attempts,2);assert.ok(ChangingCache.spent<=100000);
    ChangingCache.attempts=0;ChangingCache.changeAlways=true;
    await assert.rejects(collectSettings(logs,options),/warming/);
    assert.equal(ChangingCache.attempts,2);
  });
});

const meta=pyDumps({type:'session_meta',payload:{id:'synthetic'}})+'\n';
const event={timestamp:'2026-10-01T12:00:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:100,cached_input_tokens:50,output_tokens:10,reasoning_output_tokens:5,total_tokens:110}}}};
const content=meta+pyDumps(event)+'\n';
const bytes=text=>Buffer.byteLength(text);
function sessionsFolder(root) {
  const logs=path.join(root,'logs');
  fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});
  return logs;
}

test('a long non-ASCII session metadata line keeps its identity and invalid UTF-8 still fails closed',async()=>{
  await inTemporary(async root=>{
    const logs=sessionsFolder(root);
    const file=path.join(logs,'sessions/one.jsonl');
    const tail=pyDumps(event)+'\n';
    const line=JSON.stringify({type:'session_meta',payload:{id:'synthetic-session',note:'€'.repeat(400_000)}})+'\n';
    assert.ok(bytes(line)>1_000_000&&line.length<1_000_000);
    fs.writeFileSync(file,line+tail);
    const result=await collectSettings(logs);
    assert.equal(result.status,'ok');
    fs.writeFileSync(file,Buffer.concat([Buffer.from('{"type":"session_meta","payload":{"id":"synthetic'),Buffer.from([0xff]),Buffer.from('"}}\n'+tail)]));
    await assert.rejects(collectSettings(logs));
  });
});

test('retained tokens include old archives, canonical copies and fork continuations with warm-cache parity',async()=>{
  await inTemporary(async root=>{
    const [old,recent]=parsed([usage(100),usage(200)]);
    old.timestamp='2024-01-01T12:00:00Z';
    recent.timestamp=now();
    const logs=path.join(root,'logs');
    fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'));
    const cache=privateFolder(path.join(root,'cache'));
    const save=(file,identity,rows,parent=null,turn='PRIVATE_SHARED_TURN')=>{
      const target=path.join(logs,file);
      fs.writeFileSync(target,jsonl([{type:'session_meta',payload:{id:identity,forked_from_id:parent,note:'PRIVATE'}},{type:'turn_context',payload:{turn_id:turn}},...rows]));
      fs.utimesSync(target,1,1);
    };
    save('sessions/parent.jsonl','parent',[old,recent]);
    save('archived_sessions/copy.jsonl','parent',[old]);
    const child={...recent,timestamp:new Date(Date.now()+1000).toISOString()};
    save('archived_sessions/child.jsonl','child',[old,child],'parent');
    save('sessions/unrelated.jsonl','unrelated',[old]);
    save('archived_sessions/stale-copy.jsonl','unrelated',[],'parent');
    const expected=await collectSettings(logs);
    assert.equal(sum(expected.tokenProfiles),440);
    assert.equal(sum(expected.profiles),220);
    assert.ok(expected.tokenProfiles.some(r=>r.date==='2024-01-01'));
    assert.ok(expected.profiles.every(r=>r.date!=='2024-01-01'));
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),expected);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:0}),expected);
    assert.ok(!fs.readFileSync(path.join(cache,'events.sqlite')).includes('PRIVATE'));
    save('sessions/distinct.jsonl','distinct',[old],'parent','PRIVATE_OTHER_TURN');
    assert.equal(sum((await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:100000})).tokenProfiles),550);
    fs.unlinkSync(path.join(logs,'sessions/distinct.jsonl'));
    save('archived_sessions/child.jsonl','child',[old],'parent');
    assert.equal(sum((await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:100000})).tokenProfiles),330);
  });
});

test('malformed session metadata preserves local token counts',async()=>{
  await inTemporary(async root=>{
    fs.mkdirSync(path.join(root,'sessions'));fs.mkdirSync(path.join(root,'archived_sessions'));
    const stamp=now();
    [null,[],'PRIVATE_METADATA'].forEach((payload,index)=>{
      fs.writeFileSync(path.join(root,'sessions',`${index}.jsonl`),jsonl([{type:'session_meta',payload},{...usage(100),timestamp:stamp}]));
    });
    const result=await collectSettings(root);
    assert.equal(result.status,'ok');
    assert.equal(sum(result.profiles),330);
    assert.equal(sum(result.tokenProfiles),330);
  });
});

test('hour totals use retained deduplicated event times across hour and daylight saving boundaries',async()=>{
  const stamps=['2024-01-01T13:59:00Z','2024-01-01T14:01:00Z',
    '2024-03-10T06:59:00Z','2024-03-10T07:01:00Z','2024-11-03T05:30:00Z','2024-11-03T06:30:00Z'];
  const events=stamps.map((timestamp,i)=>({...usage((i+1)*100),timestamp}));
  events.push({...events.at(-1)},{...settings('high','standard'),timestamp:'2024-01-02T12:00:00Z'});
  const result=await inTemporary(async root=>{
    const logs=sessionsFolder(root);
    const cache=privateFolder(path.join(root,'cache'));
    const save=(name,parent=null)=>fs.writeFileSync(path.join(logs,'sessions',`${name}.jsonl`),
      jsonl([{type:'session_meta',payload:{id:name,forked_from_id:parent}},{type:'turn_context',payload:{turn_id:'synthetic-turn'}},...events]));
    save('parent');
    save('child','parent');
    const value=await collectSettings(logs);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),value);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,cacheScanBudget:0}),value);
    return value;
  });
  assert.deepEqual(result.hourTotals.map(row=>row.date),['2024-01-01','2024-03-10','2024-11-03']);
  assert.equal(result.hourTotals[0].hours[8],110);assert.equal(result.hourTotals[0].hours[9],110);
  assert.equal(result.hourTotals[1].hours[1],110);assert.equal(result.hourTotals[1].hours[2],0);assert.equal(result.hourTotals[1].hours[3],110);
  assert.equal(result.hourTotals[2].hours[1],220);
  for(const row of result.hourTotals) {
    assert.equal(row.hours.length,24);assert.ok(row.hours.every(value=>Number.isSafeInteger(value)&&value>=0));
    assert.equal(row.hours.reduce((total,value)=>total+value,0),sum(result.tokenProfiles.filter(day=>day.date===row.date)));
  }
  for(const row of [...result.profiles,...result.tokenProfiles]) {
    assert.equal(Object.hasOwn(row,'hours'),false);assert.equal(Object.hasOwn(row,'hourTotals'),false);
  }
});

test('private settings cache recovers an empty file and refuses other formats',async()=>{
  await inTemporary(async root=>{
    for(const kind of ['empty','table','non-SQLite','schema-free','version','application-id']) {
      const cache=privateFolder(path.join(root,kind));
      const file=path.join(cache,'events.sqlite');
      fs.closeSync(fs.openSync(file,'wx',0o600));
      if(kind==='non-SQLite')fs.writeFileSync(file,'synthetic invalid database');
      else if(kind!=='empty') {
        const db=new DatabaseSync(file);
        if(kind==='table')db.exec('CREATE TABLE other(value TEXT)');
        else if(kind==='application-id')db.exec('PRAGMA application_id=123');
        else if(kind==='version') {
          db.exec('CREATE TABLE events (key TEXT PRIMARY KEY, signature TEXT NOT NULL, data TEXT NOT NULL)');
          db.exec('PRAGMA user_version=2');
        } else db.exec('PRAGMA user_version=1');
        db.close();
      }
      if(kind==='empty') {
        const log=path.join(root,'synthetic.jsonl');
        for(const effort of ['high','medium']) {
          const line={type:'turn_context',payload:{model:'synthetic-model',effort}};
          fs.writeFileSync(log,JSON.stringify(line)+'\n');
          let check=new SettingsCache(cache);
          assert.equal(check.db.prepare('PRAGMA user_version').get().user_version,1);
          const expected=[cacheEvent(line)];
          assert.deepEqual(check.events(log,stat(log)),expected);
          check.close();
          check=new SettingsCache(cache);
          assert.deepEqual(check.events(log,stat(log)),expected);
          assert.equal(check.hits,1);
          check.close();
        }
      } else {
        const before=fs.readFileSync(file);
        assert.ok(before.length>0);
        assert.throws(()=>new SettingsCache(cache),
          error=>error.message===(kind==='non-SQLite'?'file is not a database':'Unsupported cache format'));
        assert.deepEqual(fs.readFileSync(file),before);
      }
    }
  });
});

// realpath expands aliases and follows links as GetFinalPathNameByHandle does. A redirect is
// followed too, but lstat follows it without calling it a link, as libuv does for a junction
// to a volume GUID path.
function windowsDisk(folders) {
  const win=path.win32;
  const child=(parent,part)=>{
    const found=Object.keys(folders).find(key=>win.dirname(key).toLowerCase()===parent.toLowerCase()&&
      [win.basename(key),folders[key].alias].some(name=>name?.toLowerCase()===part.toLowerCase()));
    if(!found)throw Object.assign(new Error(`ENOENT: ${parent} ${part}`),{code:'ENOENT'});
    return found;
  };
  const realpath=typed=>{
    const normal=win.normalize(typed);
    const {root}=win.parse(normal);
    let current=root.toUpperCase();
    for(const part of normal.slice(root.length).split('\\').filter(Boolean)) {
      const key=child(current,part);
      const target=folders[key].link??folders[key].redirect;
      current=target?realpath(target):key;
    }
    return current;
  };
  const lstat=typed=>{
    const normal=win.normalize(typed).replace(/\\+$/,'');
    const key=child(realpath(win.dirname(normal)),win.basename(normal));
    return {isSymbolicLink:()=>Boolean(folders[key].link)};
  };
  // Windows reports the short name of the entry itself, never of a junction that leads to it.
  const shortName=typed=>{
    const normal=win.normalize(typed);
    const key=child(realpath(win.dirname(normal)),win.basename(normal));
    return folders[key].alias??win.basename(key);
  };
  return {realpath,lstat,shortName};
}

test('a Windows cache folder may be named through an 8.3 short alias, but never through a link',()=>{
  const disk=windowsDisk({
    'C:\\Users':{},
    'C:\\Users\\runneradmin':{alias:'RUNNER~1'},
    'C:\\Users\\runneradmin\\AppData':{},
    'C:\\Users\\runneradmin\\AppData\\Local':{},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp':{},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\cache':{},
    'C:\\Elsewhere':{},
    'C:\\Elsewhere\\cache':{},
    'C:\\Elsewhere\\mounted':{},
    'C:\\Users\\Linked Folder':{alias:'LINKED~1',link:'C:\\Elsewhere'},
    'C:\\Users\\LINK~1':{link:'C:\\Elsewhere'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\jump':{link:'C:\\Elsewhere\\cache'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\MOVED~1':{link:'C:\\Elsewhere\\cache'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\mounted':{redirect:'C:\\Elsewhere\\mounted'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\sibling':{redirect:'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\cache'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\CACHE~1':{redirect:'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\cache'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\a long redirect':{alias:'ALONGR~1',redirect:'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\cache'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\a long cache':{alias:'ALONGC~1'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\a long junction':{alias:'ALONGJ~1',link:'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\a long cache'},
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\a long mount':{alias:'ALONGM~1',redirect:'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\a long cache'},
  });
  // GitHub's Windows runner sets TEMP to this short form.
  for(const directory of [
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\cache',
    'c:\\users\\runner~1\\appdata\\local\\temp\\cache\\',
    'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\cache',
    'C:/Users/runneradmin/AppData/Local/Temp/cache',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ALONGC~1',
  ])assert.equal(windowsCanonical(directory,disk),true,directory);
  for(const directory of [
    'C:\\Users\\Linked Folder\\cache',
    'C:\\Users\\LINKED~1\\cache',
    'C:\\Users\\LINK~1\\cache',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\jump',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\MOVED~1',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\mounted',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\sibling',
    // A junction to a volume GUID path is not reported by lstat, so an alias-shaped name could hide one.
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\CACHE~1',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ALONGR~1',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ALONGJ~1',
    'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ALONGM~1',
  ])assert.equal(windowsCanonical(directory,disk),false,directory);
});

test('on Windows a cache folder opens through its real 8.3 short alias, and a junction never opens',{skip:process.platform!=='win32'},t=>{
  // Unresolved on purpose: GitHub's runner gives TEMP as C:\Users\RUNNER~1\...
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'observatory-read-settings-'));
  const cmd=line=>execFileSync(process.env.ComSpec??'cmd.exe',['/d','/s','/c',`"${line}"`],
    {encoding:'utf8',windowsVerbatimArguments:true}).trim();
  const alias=folder=>cmd(`for %I in ("${folder}") do @echo %~sI`);
  const mounted=path.join(root,'a long mounted junction');
  try {
    const long=privateFolder(path.join(root,'a long cache folder name'));
    const junction=path.join(root,'a long junction name');
    fs.symlinkSync(long,junction,'junction');
    // lstat follows a junction to a volume GUID path and does not call it a link.
    const volume=cmd(`mountvol ${path.parse(long).root} /L`);
    cmd(`mklink /J "${mounted}" "${volume}${long.slice(path.parse(long).root.length)}"`);
    assert.equal(fs.lstatSync(mounted).isSymbolicLink(),false);
    for(const directory of [junction,alias(junction),mounted,alias(mounted)])
      assert.throws(()=>new SettingsCache(directory),/Unsafe cache directory/,directory);
    const short=alias(long);
    if(path.basename(short).toLowerCase()===path.basename(long).toLowerCase())return t.skip('8.3 names are off on this volume');
    for(const directory of [short,long,root])new SettingsCache(directory).close();
  } finally {
    // Remove the mounted junction itself first: a recursive delete would walk through it.
    try {fs.rmdirSync(mounted);} catch {}
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('Codex reader constants pin the requested scale and unchanged line skip',()=>{
  assert.equal(MAX_FILES,100_000);
  assert.equal(MAX_TOTAL_BYTES,2*1024**3);
  assert.equal(MAX_LINES,3_000_000);
  assert.equal(MAX_LINE_BYTES,8_000_000);
  assert.equal(MAX_READ_SECONDS,45);
  assert.equal(FIRST_LINE_BYTES,4_000_000);
  assert.equal(MAX_CACHE_BYTES,2*1024**3);
  assert.equal(CACHE_PAGE_SIZE,4096);
  assert.equal(Math.floor(MAX_CACHE_BYTES/CACHE_PAGE_SIZE),524288);
  assert.equal(MAX_RETAINED_BYTES,64*1024**2);
  assert.equal(DEFAULT_SCAN_BYTES,2*1024**3);
});

test('a first line longer than the first line limit follows the invalid metadata path without decoding',async()=>{
  for(const cached of [false,true]) {
    await inTemporary(async root=>{
      const logs=sessionsFolder(root);
      const file=path.join(logs,'sessions/one.jsonl');
      const options={cacheDirectory:cached?privateFolder(path.join(root,'cache')):null};
      const tail=pyDumps(event)+'\n';
      fs.writeFileSync(file,'invalid metadata\n'+tail);
      const expected=await collectSettings(logs,options);
      const first=' '.repeat(3_999_999)+'€\n';
      assert.deepEqual([...Buffer.from(first).subarray(3_999_999,4_000_002)],[0xe2,0x82,0xac]);
      fs.writeFileSync(file,first+tail);
      const result=await collectSettings(logs,options);
      assert.deepEqual(result,expected);
      assert.equal(result.status,'ok');
      assert.equal(result.tokenProfiles[0].totalTokens,110);
    });
  }
});

test('an interrupted byte limited pass keeps cached entries for unreached files',async()=>{
  await inTemporary(async root=>{
    const logs=sessionsFolder(root);
    const one=path.join(logs,'sessions/one.jsonl'),two=path.join(logs,'sessions/two.jsonl');
    const first=content.replaceAll('synthetic','a'),second=content.replaceAll('synthetic','b');
    fs.writeFileSync(one,first);fs.writeFileSync(two,second);
    const cache=privateFolder(path.join(root,'cache'));
    assert.equal((await collectSettings(logs,{cacheDirectory:cache})).status,'ok');
    const saved=cacheRows(cache);
    assert.equal(saved.length,2);
    fs.writeFileSync(one,first+'\n');
    const amount=bytes(first.split('\n')[0]+'\n')+bytes(second.split('\n')[0]+'\n');
    const reached=[];
    class TrackingCache extends SettingsCache {
      events(file,info) {reached.push(file);return super.events(file,info);}
    }
    const options={cacheDirectory:cache,cacheScanBudget:2*1024**3,cacheClass:TrackingCache};
    await assert.rejects(collectSettings(logs,{...options,limits:{maxTotalBytes:amount}}),/Session read limit/);
    assert.deepEqual(reached,[one]);
    assert.deepEqual(cacheRows(cache),saved);
    assert.equal((await collectSettings(logs,options)).tokenProfiles[0].totalTokens,220);
    fs.renameSync(two,path.join(logs,'sessions/two.txt'));
    assert.equal((await collectSettings(logs,options)).tokenProfiles[0].totalTokens,110);
    assert.equal(cacheRows(cache).length,1);
  });
});

for(const [limit,amount] of [['maxFiles',2],['maxTotalBytes',2*bytes(meta+content)],['maxLines',6]]) {
  test(`${limit} accepts below and at the cap and refuses one past it with and without cache`,async()=>{
    for(const cached of [false,true]) {
      for(const offset of [1,0,-1]) {
        await inTemporary(async root=>{
          const logs=sessionsFolder(root);
          fs.writeFileSync(path.join(logs,'sessions/one.jsonl'),content);
          fs.writeFileSync(path.join(logs,'sessions/two.jsonl'),content.replaceAll('synthetic','second-id'));
          const options={limits:{[limit]:amount+offset},cacheDirectory:cached?privateFolder(path.join(root,'cache')):null};
          if(offset<0)await assert.rejects(collectSettings(logs,options),/Too many files|Session read limit/);
          else {
            const result=await collectSettings(logs,options);
            assert.equal(result.status,'ok');
            assert.equal(result.tokenProfiles[0].totalTokens,220);
          }
        });
      }
    }
  });
}

test('retained event limit accepts below and at the cap and refuses one past on cold and warm cache',async()=>{
  const amount=[JSON.parse(meta),event].reduce((n,line)=>n+pyDumps(cacheEvent(parsed(line))).length,0);
  for(const warm of [false,true]) {
    for(const offset of [1,0,-1]) {
      await inTemporary(async root=>{
        const logs=sessionsFolder(root);
        fs.writeFileSync(path.join(logs,'sessions/one.jsonl'),content);
        const cache=privateFolder(path.join(root,'cache'));
        if(warm)assert.equal((await collectSettings(logs,{cacheDirectory:cache})).status,'ok');
        const options={cacheDirectory:cache,limits:{maxRetainedBytes:amount+offset}};
        if(offset<0)await assert.rejects(collectSettings(logs,options),/Private event cache entry limit/);
        else assert.equal((await collectSettings(logs,options)).tokenProfiles[0].totalTokens,110);
      });
    }
  }
});

test('cache file size accepts below and at the cap and refuses one past it',async()=>{
  for(const offset of [1,0,-1]) {
    await inTemporary(async root=>{
      fs.chmodSync(root,0o700);
      let cache=new SettingsCache(root);
      assert.equal(cache.db.prepare('PRAGMA max_page_count').get().max_page_count,524288);
      cache.close();
      const amount=fs.statSync(path.join(root,'events.sqlite')).size;
      const limits={...DEFAULT_LIMITS,maxCacheBytes:amount+offset};
      if(offset<0)assert.throws(()=>new SettingsCache(root,undefined,{limits}),/Unsafe cache file/);
      else {
        cache=new SettingsCache(root,undefined,{limits});
        cache.close();
      }
    });
  }
});

test('one synthetic retained history above the old 16 MB cap reads and reuses its cache',async()=>{
  await inTemporary(async root=>{
    const logs=sessionsFolder(root);
    const cache=privateFolder(path.join(root,'cache'));
    const safe=pyDumps(cacheEvent(parsed(event)));
    const count=Math.floor(16_000_000/safe.length)+1;
    assert.ok(count*safe.length>16_000_000);
    fs.writeFileSync(path.join(logs,'sessions/one.jsonl'),meta+(pyDumps(event)+'\n').repeat(count));
    const result=await collectSettings(logs,{cacheDirectory:cache});
    assert.equal(result.status,'ok');
    assert.equal(result.tokenProfiles[0].totalTokens,110);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),result);
  });
});

test('elapsed budget during cold and warm reads withholds already accumulated totals',async()=>{
  for(const warm of [false,true]) {
    await inTemporary(async root=>{
      const logs=sessionsFolder(root);
      fs.writeFileSync(path.join(logs,'sessions/one.jsonl'),content);
      const cache=privateFolder(path.join(root,'cache'));
      let clock=0;
      const options={cacheDirectory:cache,limits:{maxReadSeconds:0.001},clock:()=>clock};
      if(warm)assert.equal((await collectSettings(logs,options)).status,'ok');
      class SlowCache extends SettingsCache {
        close(closing) {clock+=0.002;super.close(closing);}
      }
      await assert.rejects(collectSettings(logs,{...options,cacheClass:SlowCache}),/Read time limit/);
    });
  }
});

test('skipped oversized lines still consume the total read budget',async()=>{
  for(const cached of [false,true]) {
    await inTemporary(async root=>{
      const logs=sessionsFolder(root);
      const data=meta+'x'.repeat(8_000_001)+'\n'+pyDumps(event)+'\n';
      fs.writeFileSync(path.join(logs,'sessions/one.jsonl'),data);
      const amount=bytes(meta+data);
      for(const offset of [0,-1]) {
        const options={limits:{maxTotalBytes:amount+offset,maxLines:4},cacheDirectory:cached?privateFolder(path.join(root,`cache${offset}`)):null};
        if(offset<0)await assert.rejects(collectSettings(logs,options),/Session read limit/);
        else assert.equal((await collectSettings(logs,options)).tokenProfiles[0].totalTokens,110);
      }
    });
  }
});

const skippedMalformedFixtures=new Map([
  ['crash-null-timestamp',120],['crash-naive-token',0],['crash-naive-tool',120],
  ['crash-overflow',120],['crash-overflow-utc',240],['crash-body-utf8',120],
  ['crash-info-string',120],['crash-unhashable-tier',120],['crash-surrogate-turn',120],
  ['crash-unhashable-turn-key',120],
]);

for(const name of FIXTURE_NAMES) {
  test(`fixture ${name} ${skippedMalformedFixtures.has(name)?'skips malformed events':'matches the saved Python result'} without and with a cache`,async()=>{
    const expected=JSON.parse(fs.readFileSync(path.join(goldens,`expected-${name}.json`),'utf8'));
    await inTemporary(async root=>{
      const codex=buildFixture(path.join(root,'codex'),name);
      const options=fixtureOptions(name);
      for(const [mode,cache] of [['plain',null],['cached',privateFolder(path.join(root,'cache'))],['cached',path.join(root,'cache')]]) {
        let actual;
        try {actual={ok:JSON.parse(JSON.stringify(await collectSettings(codex,{...options,cacheDirectory:cache})))};}
        catch {actual={error:true};}
        if(skippedMalformedFixtures.has(name)) {
          assert.equal(actual.ok?.status,'ok',`${name} ${mode}`);
          assert.equal(sum(actual.ok.tokenProfiles),skippedMalformedFixtures.get(name),`${name} ${mode}`);
          assert.equal(actual.ok.tools.length,0);
        } else assert.deepEqual(actual,expected[mode],`${name} ${mode}`);
        assert.ok(!JSON.stringify(actual).includes('PRIVATE'));
      }
    });
  });
}


test('a bad event between good events preserves settings and cumulative increments',async()=>{
  await inTemporary(async root=>{
    const logs=sessionsFolder(root);
    fs.copyFileSync(new URL('./fixtures/read-settings/mixed-events.jsonl',import.meta.url),path.join(logs,'sessions/mixed.jsonl'));
    let plain;
    for(const cacheDirectory of [null,privateFolder(path.join(root,'cache')),path.join(root,'cache')]) {
      const result=await collectSettings(logs,{now:new Date('2026-10-15T12:00:00Z'),cacheDirectory});
      assert.equal(result.status,'ok');
      assert.equal(sum(result.tokenProfiles),360);
      assert.equal(result.tokenProfiles.length,1);
      assert.equal(result.tokenProfiles[0].model,'gpt-6-astra');
      assert.equal(result.tokenProfiles[0].effort,'high');
      if(plain)assert.deepEqual(result,plain);
      else plain=result;
    }
  });
});

// The shape Codex 0.166 writes for a fork of a thread with legacy history: the
// fork's own session_meta, then a copy of the parent's session_meta and every
// parent line, all stamped with the time of the fork.
test('a legacy Codex fork does not count the parent turns it copied, cold or cached',async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),day=path.join(logs,'sessions','2026','10','30');
    fs.mkdirSync(day,{recursive:true});
    const cache=privateFolder(path.join(root,'cache'));
    const parentId='0199aaaa-0000-7000-8000-000000000001',forkId='0199aaaa-0000-7000-8000-000000000002';
    const stamp=offset=>new Date(Date.now()-3600_000+offset*1000).toISOString();
    const meta=(timestamp,id,extra={})=>({timestamp,type:'session_meta',payload:{id,cwd:'PRIVATE_CWD',history_mode:'legacy',...extra}});
    const turn=(timestamp,id)=>({timestamp,type:'turn_context',payload:{turn_id:id,model:'gpt-6-astra'}});
    const tokens=(timestamp,n)=>({...usage(n),timestamp});
    const parentLines=[meta(stamp(0),parentId),turn(stamp(1),'turn-1'),tokens(stamp(2),100)];
    const copied=parentLines.map(line=>({...line,timestamp:stamp(60)}));
    const parentFile=path.join(day,`rollout-2026-10-30T10-00-00-${parentId}.jsonl`);
    fs.writeFileSync(parentFile,jsonl(parentLines));
    fs.writeFileSync(path.join(day,`rollout-2026-10-30T10-01-00-${forkId}.jsonl`),jsonl([meta(stamp(59),forkId,{forked_from_id:parentId}),...copied]));
    const cold=await collectSettings(logs);
    assert.equal(sum(cold.tokenProfiles),110,'each turn once');
    assert.equal(sum(cold.profiles),110);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold,'a warm cache agrees');
    const saved=fs.readFileSync(path.join(cache,'events.sqlite'));
    assert.ok(!saved.includes('PRIVATE')&&!saved.includes(parentId),'the cache keeps no private text or thread id');
    fs.unlinkSync(parentFile);
    await assert.rejects(collectSettings(logs),/parent/);
  });
});

test('a legacy Codex fork does not count the parent tool calls it copied, cold or cached',async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),day=path.join(logs,'sessions','2026','10','30');
    fs.mkdirSync(day,{recursive:true});
    const cache=privateFolder(path.join(root,'cache'));
    const parentId='0199aaaa-0000-7000-8000-000000000003',forkId='0199aaaa-0000-7000-8000-000000000004';
    const stamp=offset=>new Date(Date.now()-3600_000+offset*1000).toISOString();
    const meta=(timestamp,id,extra={})=>({timestamp,type:'session_meta',payload:{id,cwd:'PRIVATE_CWD',history_mode:'legacy',...extra}});
    const call=(timestamp,id,name)=>({timestamp,type:'response_item',payload:{type:'function_call',call_id:id,name,arguments:'{}'}});
    const parentLines=[meta(stamp(0),parentId),call(stamp(1),'call-parent','exec_command')];
    const copied=parentLines.map(line=>({...line,timestamp:stamp(60)}));
    fs.writeFileSync(path.join(day,`rollout-2026-10-30T10-00-00-${parentId}.jsonl`),jsonl(parentLines));
    fs.writeFileSync(path.join(day,`rollout-2026-10-30T10-01-00-${forkId}.jsonl`),jsonl([meta(stamp(59),forkId,{forked_from_id:parentId}),...copied,call(stamp(61),'call-fork','apply_patch')]));
    const count=(result,tool)=>result.tools.filter(row=>row.tool===tool).reduce((n,row)=>n+row.count,0);
    const cold=await collectSettings(logs);
    assert.equal(count(cold,'exec_command'),1,'the copied call once');
    assert.equal(count(cold,'apply_patch'),1,"the fork's own call once");
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold,'a warm cache agrees');
  });
});

// Codex compresses a finished rollout to rollout-<time>-<thread id>.jsonl.zst.
const zlibModule=(await import('node:zlib')).default;
const zstd=typeof zlibModule.zstdCompressSync==='function';
const compressFile=file=>{
  fs.writeFileSync(`${file}.zst`,zlibModule.zstdCompressSync(fs.readFileSync(file)));
  fs.unlinkSync(file);
  return `${file}.zst`;
};
/** @returns {string[]} */
function compressedRollouts(logs) {
  const day=path.join(logs,'sessions','2026','10','30');
  fs.mkdirSync(day,{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'),{recursive:true});
  const parentId='0199bbbb-0000-7000-8000-000000000001',forkId='0199bbbb-0000-7000-8000-000000000002',oldId='0199bbbb-0000-7000-8000-000000000003';
  const stamp=offset=>new Date(Date.now()-3600_000+offset*1000).toISOString();
  const meta=(timestamp,id,extra={})=>({timestamp,type:'session_meta',payload:{id,cwd:'PRIVATE_CWD',history_mode:'legacy',...extra}});
  const turn=(timestamp,id)=>({timestamp,type:'turn_context',payload:{turn_id:id,model:'gpt-6-astra',effort:'high'}});
  const message=timestamp=>({timestamp,type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'PRIVATE_PROMPT'}]}});
  const call=(timestamp,id)=>({timestamp,type:'response_item',payload:{type:'function_call',call_id:id,name:'exec_command',arguments:'PRIVATE_ARGUMENTS'}});
  const tokens=(timestamp,n)=>({...usage(n),timestamp});
  const parentLines=[meta(stamp(0),parentId),{...settings('high','priority'),timestamp:stamp(0)},turn(stamp(1),'turn-1'),message(stamp(1)),call(stamp(2),'call-1'),tokens(stamp(2),100),tokens(stamp(3),300)];
  const files=[
    [path.join(day,`rollout-2026-10-30T10-00-00-${parentId}.jsonl`),parentLines],
    [path.join(day,`rollout-2026-10-30T10-01-00-${forkId}.jsonl`),[meta(stamp(59),forkId,{forked_from_id:parentId}),...parentLines.map(line=>({...line,timestamp:stamp(60)})),tokens(stamp(61),500)]],
    [path.join(logs,'archived_sessions',`rollout-2025-01-01T10-00-00-${oldId}.jsonl`),[meta('2025-01-01T10:00:00Z',oldId),tokens('2025-01-01T10:01:00Z',40)]],
  ];
  for(const [file,rows] of files)fs.writeFileSync(file,jsonl(rows));
  return files.map(([file])=>file);
}

test('a compressed .jsonl.zst rollout reads the same as the plain one, cold and cached',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    const files=compressedRollouts(logs);
    const plain=await collectSettings(logs);
    assert.ok(sum(plain.profiles)>0&&sum(plain.tokenProfiles)>sum(plain.profiles)&&plain.tools.length>0);
    for(const file of files)compressFile(file);
    assert.deepEqual(await collectSettings(logs),plain);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),plain);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),plain,'a warm cache agrees');
    assert.ok(!fs.readFileSync(path.join(cache,'events.sqlite')).includes('PRIVATE'));
  });
});

test('a newer compressed copy of a thread wins over a stale plain copy that is larger on disk',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs');
    fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'));
    const stamp=now();
    const meta={type:'session_meta',timestamp:stamp,payload:{id:'0199cccc-0000-7000-8000-000000000001'}};
    const stale=path.join(logs,'sessions','rollout-2026-10-30T10-00-00-0199cccc-0000-7000-8000-000000000001.jsonl');
    fs.writeFileSync(stale,jsonl([meta,{...usage(100),timestamp:stamp}]));
    fs.utimesSync(stale,1,1);
    const finished=path.join(logs,'archived_sessions',path.basename(stale));
    fs.writeFileSync(finished,jsonl([meta,{...usage(100),timestamp:stamp},{...usage(300),timestamp:stamp}]));
    compressFile(finished);
    assert.ok(fs.statSync(stale).size>fs.statSync(`${finished}.zst`).size);
    assert.equal(sum((await collectSettings(logs)).profiles),330);
  });
});

// Old rollouts written well before the 8-day window, each 100 KB once decompressed, and one recent one.
function oldCompressedRollouts(logs) {
  const archive=path.join(logs,'archived_sessions');
  fs.mkdirSync(archive,{recursive:true});fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});
  const tokens=(n,pad)=>({timestamp:'2026-01-01T00:00:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:n,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:n}}},note:'x'.repeat(pad)});
  const old=new Date('2026-01-02T00:00:00Z');
  for(let index=0;index<40;index++) {
    const file=path.join(archive,`rollout-2026-01-01T00-00-00-0199ffff-0000-7000-8000-${String(index).padStart(12,'0')}.jsonl`);
    fs.writeFileSync(file,jsonl([{type:'session_meta',timestamp:'2026-01-01T00:00:00Z',payload:{id:`old-${index}`}},...[1,2,3,4,5].map(n=>tokens(n,20000))]));
    fs.utimesSync(compressFile(file),old,old);
  }
  const stamp=now();
  const recent=path.join(logs,'sessions','rollout-2026-12-01T00-00-00-0199ffff-0000-7000-8000-999999999999.jsonl');
  fs.writeFileSync(recent,jsonl([{type:'session_meta',timestamp:stamp,payload:{id:'recent'}},{...usage(100),timestamp:stamp}]));
  compressFile(recent);
}

test('retained tokens include old compressed rollouts, cold and cached',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    oldCompressedRollouts(logs);
    const cold=await collectSettings(logs);
    assert.equal(sum(cold.profiles),110);
    assert.equal(cold.tokenProfiles.filter(row=>row.date==='2025-12-31'||row.date==='2026-01-01').reduce((n,row)=>n+row.totalTokens,0),40*5);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold,'a warm cache agrees');
  });
});

test('old compressed rollouts larger than the read budget warm over several runs, then cost no decompression',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    oldCompressedRollouts(logs);
    const expected=await collectSettings(logs);
    const limits={maxTotalBytes:300000};
    assert.ok(40*5*20000>limits.maxTotalBytes,'reading every old rollout whole would pass the limit');
    let result=null,runs=0;
    while(result===null&&runs<100) {
      runs+=1;
      try {result=await collectSettings(logs,{limits,cacheDirectory:cache});}
      catch(error) {assert.match(error.message,/warming/);}
    }
    assert.ok(runs>1,'the first run cannot read everything');
    assert.deepEqual(result,expected);
    const saved=Object.getOwnPropertyDescriptor(zlibModule,'createZstdDecompress');
    let whole=0;
    Object.defineProperty(zlibModule,'createZstdDecompress',{...saved,value:(...options)=>saved.value(...options).on('end',()=>{whole+=1;})});
    try {assert.deepEqual(await collectSettings(logs,{limits,cacheDirectory:cache}),expected);}
    finally {Object.defineProperty(zlibModule,'createZstdDecompress',saved);}
    assert.equal(whole,0);
  });
});

test('a recent fork of an old compressed parent still leaves out the turns it copied',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs');
    const files=compressedRollouts(logs);
    const plain=await collectSettings(logs);
    for(const file of files)compressFile(file);
    const old=new Date(Date.now()-30*86400000);
    fs.utimesSync(`${files[0]}.zst`,old,old);
    const result=await collectSettings(logs);
    assert.deepEqual([result.profiles,result.tools],[plain.profiles,plain.tools]);
  });
});

test('without zstd in Node a compressed rollout makes Codex Unknown, not smaller',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs');
    const [file]=compressedRollouts(logs);
    compressFile(file);
    const saved=Object.getOwnPropertyDescriptor(zlibModule,'createZstdDecompress');
    Object.defineProperty(zlibModule,'createZstdDecompress',{...saved,value:undefined});
    try {await assert.rejects(collectSettings(logs),error=>error.reason==='node-zstd');}
    finally {Object.defineProperty(zlibModule,'createZstdDecompress',saved);}
  });
});

// A rollout whose bulk is tool output, as a long Codex session is.
function heavyRollout(logs) {
  const day=path.join(logs,'sessions','2026','12','01');
  fs.mkdirSync(day,{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'),{recursive:true});
  const id='0199dddd-0000-7000-8000-000000000001';
  const stamp=offset=>new Date(Date.now()-3600_000+offset*1000).toISOString();
  const rows=[{timestamp:stamp(0),type:'session_meta',payload:{id}},{...settings('high','priority'),timestamp:stamp(0)},
    {timestamp:stamp(1),type:'turn_context',payload:{turn_id:'turn-1',model:'gpt-6-astra',effort:'high'}}];
  for(let index=0;index<40;index++) {
    rows.push({timestamp:stamp(2+index),type:'response_item',payload:{type:'function_call',call_id:`call-${index}`,name:'exec_command',arguments:'{}'}});
    rows.push({timestamp:stamp(2+index),type:'response_item',payload:{type:'function_call_output',call_id:`call-${index}`,output:'x'.repeat(100_000)}});
    rows.push({...usage(100*(index+1)),timestamp:stamp(2+index)});
  }
  const file=path.join(day,`rollout-2026-12-01T00-00-00-${id}.jsonl`);
  fs.writeFileSync(file,jsonl(rows));
  return file;
}

test('a compressed rollout of large tool outputs fits the same read budget as the plain one',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    const file=heavyRollout(logs);
    const limits={maxTotalBytes:Math.floor(1.5*fs.statSync(file).size)};
    const plain=await collectSettings(logs,{limits});
    assert.equal(plain.tools.reduce((n,row)=>n+row.count,0),40);
    compressFile(file);
    assert.deepEqual(await collectSettings(logs,{limits}),plain);
    assert.deepEqual(await collectSettings(logs,{limits,cacheDirectory:cache}),plain);
  });
});

test('a warm cache does not read a compressed rollout whole again',{skip:!zstd&&'this Node has no zstd'},async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    const file=heavyRollout(logs);
    const size=fs.statSync(file).size;
    const cold=await collectSettings(logs,{cacheDirectory:cache});
    compressFile(file);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold);
    // Count the decompressions that ran to the end of a file.
    const saved=Object.getOwnPropertyDescriptor(zlibModule,'createZstdDecompress');
    let whole=0;
    Object.defineProperty(zlibModule,'createZstdDecompress',{...saved,value:(...options)=>saved.value(...options).on('end',()=>{whole+=1;})});
    try {
      assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache,limits:{maxTotalBytes:Math.floor(size/2)}}),cold);
    } finally {Object.defineProperty(zlibModule,'createZstdDecompress',saved);}
    assert.equal(whole,0);
  });
});

test('a compressed rollout keeps the lines of the events it uses, not tool output',async()=>{
  const {keepsLine}=await import('./read-settings.mjs');
  assert.equal(typeof keepsLine,'function');
  const line=row=>Buffer.from(JSON.stringify(row));
  assert.ok(keepsLine(line({type:'response_item',payload:{type:'function_call',call_id:'a',name:'exec_command'}})));
  assert.ok(keepsLine(line({type:'response_item',payload:{type:'custom_tool_call',call_id:'a',name:'apply_patch'}})));
  assert.ok(keepsLine(line(usage(100))));
  assert.ok(keepsLine(line(settings('high','priority'))));
  assert.ok(!keepsLine(line({type:'response_item',payload:{type:'function_call_output',call_id:'a',output:'function_call token_count'}})));
  assert.ok(!keepsLine(line({type:'response_item',payload:{type:'custom_tool_call_output',call_id:'a',output:'"function_call"'}})));
});

test('the request ledger wins over running totals from where it starts and counts a compaction request, cold and cached',async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    const day=path.join(logs,'sessions','2026','12','01');
    fs.mkdirSync(day,{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'));
    const parent='0199eeee-0000-7000-8000-000000000001',fork='0199eeee-0000-7000-8000-000000000002';
    const stamp=offset=>new Date(Date.now()-3600_000+offset*1000).toISOString();
    const counts=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
    const snapshot=(at,total,last)=>({timestamp:stamp(at),type:'event_msg',payload:{type:'token_count',info:{total_token_usage:counts(...total),last_token_usage:counts(...last)}}});
    const record=(at,id,values)=>({timestamp:stamp(at),type:'token_usage_record',payload:{thread_id:parent,turn_id:'t',response_id:id,usage:counts(...values)}});
    const turn=at=>({timestamp:stamp(at),type:'turn_context',payload:{turn_id:`turn-${at}`,model:'gpt-6-astra',effort:'high'}});
    fs.writeFileSync(path.join(day,`rollout-2026-12-01T10-00-00-${parent}.jsonl`),jsonl([
      {timestamp:stamp(0),type:'session_meta',payload:{id:parent}},turn(0),
      // Running totals only, before the ledger starts.
      snapshot(1,[1000,800,50],[1000,800,50]),
      turn(2),
      // From here every request has a record, and its snapshot is not counted again.
      record(3,'resp-1',[500,300,30]),snapshot(3,[1500,1100,80],[500,300,30]),
      // A compaction request the running totals never show.
      record(4,'resp-2',[4000,0,200]),
    ]));
    fs.writeFileSync(path.join(day,`rollout-2026-12-01T10-01-00-${fork}.jsonl`),jsonl([
      {timestamp:stamp(5),type:'session_meta',payload:{id:fork,forked_from_id:parent}},turn(5),
      record(3,'resp-1',[500,300,30]),record(6,'resp-3',[100,0,10]),
    ]));
    const cold=await collectSettings(logs);
    assert.equal(sum(cold.tokenProfiles),1050+530+4200+110);
    assert.equal(sum(cold.profiles),1050+530+4200+110);
    assert.equal(cold.hourTotals.flatMap(row=>row.hours).reduce((n,v)=>n+v,0),1050+530+4200+110);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold,'a warm cache agrees');
    assert.ok(!fs.readFileSync(path.join(cache,'events.sqlite')).includes('resp-'));
  });
});

test('a running total from the turn of the first ledger record is that request, even when logged a moment before it',async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs'),cache=privateFolder(path.join(root,'cache'));
    const day=path.join(logs,'sessions','2026','12','01');
    fs.mkdirSync(day,{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'));
    const id='0199eeee-0000-7000-8000-000000000003';
    const stamp=offset=>new Date(Date.now()-3600_000+offset*1000).toISOString();
    const counts=(input,cached,output)=>({input_tokens:input,cached_input_tokens:cached,cache_write_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output});
    const snapshot=(at,total,last)=>({timestamp:stamp(at),type:'event_msg',payload:{type:'token_count',info:{total_token_usage:counts(...total),last_token_usage:counts(...last)}}});
    const turn=(at,turnId)=>({timestamp:stamp(at),type:'turn_context',payload:{turn_id:turnId,model:'gpt-6-astra',effort:'high'}});
    fs.writeFileSync(path.join(day,`rollout-2026-12-01T10-00-00-${id}.jsonl`),jsonl([
      {timestamp:stamp(0),type:'session_meta',payload:{id}},
      turn(0,'turn-a'),snapshot(1,[1000,800,50],[1000,800,50]),
      // The first record's own turn wrote its running total a second before the record.
      turn(2,'turn-b'),snapshot(3,[1500,1100,80],[500,300,30]),
      {timestamp:stamp(4),type:'token_usage_record',payload:{thread_id:id,turn_id:'turn-b',response_id:'resp-1',usage:counts(500,300,30)}},
    ]));
    const cold=await collectSettings(logs);
    assert.equal(sum(cold.tokenProfiles),1050+530);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold);
    assert.deepEqual(await collectSettings(logs,{cacheDirectory:cache}),cold,'a warm cache agrees');
  });
});

test('the reader says when the oldest log still on disk was last written',async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs');
    fs.mkdirSync(path.join(logs,'sessions'),{recursive:true});fs.mkdirSync(path.join(logs,'archived_sessions'));
    const stamp=now();
    const write=(name,id,mtime)=>{
      const file=path.join(logs,name==='old'?'archived_sessions':'sessions',`rollout-${name}.jsonl`);
      fs.writeFileSync(file,jsonl([{type:'session_meta',timestamp:stamp,payload:{id}},{...usage(100),timestamp:stamp}]));
      fs.utimesSync(file,mtime,mtime);
    };
    write('old','one',new Date('2026-09-01T16:00:00Z'));
    write('new','two',new Date());
    let oldest=null;
    assert.equal((await collectSettings(logs,{onOldestLog:at=>{oldest=at;}})).status,'ok');
    assert.equal(oldest,Date.parse('2026-09-01T16:00:00Z'));
  });
});

const byText=(a,b)=>a.localeCompare(b);
test('the reader says which session files fed each day, and which are on disk now',async()=>{
  await inTemporary(async root=>{
    const logs=path.join(root,'logs');
    const stamp='2026-12-01T15:00:00Z';
    const write=(folder,id,n)=>{
      const dir=path.join(logs,folder);
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,`rollout-${id}.jsonl`),jsonl([{type:'session_meta',timestamp:stamp,payload:{id}},{...usage(n),timestamp:stamp}]));
    };
    write(path.join('sessions','2026','12','01'),'one',100);
    write('archived_sessions','two',200);
    fs.mkdirSync(path.join(logs,'sessions','empty'),{recursive:true});
    let sources=null;
    assert.equal((await collectSettings(logs,{now:new Date('2026-12-02T00:00:00Z'),onSources:value=>{sources=value;}})).status,'ok');
    const files=[path.join('archived_sessions','rollout-two.jsonl'),path.join('sessions','2026','12','01','rollout-one.jsonl')].sort(byText);
    assert.deepEqual([...sources.present].sort(byText),files);
    assert.deepEqual(Object.fromEntries([...sources.byDate].map(([date,set])=>[date,[...set].sort(byText)])),{'2026-12-01':files});
  });
});
