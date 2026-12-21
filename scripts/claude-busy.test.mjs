import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {BUSY_UNCHECKED_MS,busyEntry,parseProcessStarts,processAlive,processStarts,readBusyClaudeSessions,sameProcess} from './claude-busy.mjs';

const ids=['0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b','1b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b','2b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b'];
const now=Date.parse('2026-03-10T15:00:00Z');
const started=now-3600000;
const file=(pid,status,id,extra={})=>({pid,sessionId:id,cwd:'/synthetic/project',name:'synthetic title',kind:'interactive',
  entrypoint:'claude-desktop',status,startedAt:started,statusUpdatedAt:now-60000,...extra});
const claudeAt=(at,name='claude')=>({started:at,name});

test('a busy file gives its pid, session id and start, and nothing else', () => {
  assert.deepEqual(busyEntry(file(101,'busy',ids[0]),'101.json'),{pid:101,id:ids[0],since:started,updated:now-60000});
  assert.equal(busyEntry(file(102,'idle',ids[0]),'102.json'),null);
  // The file must be the process's own, the id a session id, and the pid a real one.
  assert.equal(busyEntry(file(103,'busy',ids[0]),'104.json'),null);
  assert.equal(busyEntry(file(105,'busy','../../synthetic'),'105.json'),null);
  assert.equal(busyEntry(file(2147483648,'busy',ids[0]),'2147483648.json'),null);
  assert.equal(busyEntry(file(106,'busy',ids[0],{statusUpdatedAt:undefined}),'106.json'),null);
  assert.equal(busyEntry(null,'107.json'),null);
});

test('a reused process number is not the session that wrote the file', () => {
  const entry=busyEntry(file(201,'busy',ids[0]),'201.json');
  const alive=()=>true;
  assert.equal(sameProcess(entry,new Map([[201,claudeAt(started-1000)]]),{now,alive}),true);
  // Started after the file says its process did: a new process with the old number.
  assert.equal(sameProcess(entry,new Map([[201,claudeAt(started+60000)]]),{now,alive}),false);
  // Another program under the number.
  assert.equal(sameProcess(entry,new Map([[201,claudeAt(started-1000,'zsh')]]),{now,alive}),false);
  assert.equal(sameProcess(entry,new Map(),{now,alive}),false);
  assert.equal(sameProcess(entry,new Map([[201,claudeAt(started-1000)]]),{now,alive:()=>false}),false);
  // No process list: a recent busy status stands, an old one does not.
  assert.equal(sameProcess(entry,null,{now,alive}),true);
  assert.equal(sameProcess({...entry,updated:now-BUSY_UNCHECKED_MS-1},null,{now,alive}),false);
});

test('a process owned by another account does not count as alive', () => {
  assert.equal(processAlive(process.pid),true);
  // Process 1 belongs to the system: kill(1, 0) fails with EPERM for a normal account.
  if(process.platform!=='win32' && process.getuid?.()!==0)assert.equal(processAlive(1),false);
});

test('the process list is read once and its names may hold spaces', async () => {
  const text=' 301 Tue Mar 10 09:00:00 2026 /synthetic/Application Support/claude.app/Contents/MacOS/claude\n302 Tue Mar 10 09:05:07 2026 zsh\nnoise\n';
  const rows=parseProcessStarts(text);
  assert.equal(rows.get(301).name,'claude');
  assert.equal(rows.get(302).name,'zsh');
  assert.equal(rows.size,2);
  const calls=[];
  const exec=async(command,args)=>{calls.push([command,...args]);return {stdout:text};};
  assert.equal((await processStarts([301,302],{exec,platform:'darwin'})).size,2);
  assert.deepEqual(calls,[['ps','-p','301,302','-o','pid=,lstart=,comm=']]);
  const none=async()=>{const error=Error('exit 1');error.code=1;error.stdout='';throw error;};
  assert.deepEqual(await processStarts([303],{exec:none,platform:'darwin'}),new Map());
  const broken=async()=>{throw Error('ps missing');};
  assert.equal(await processStarts([303],{exec:broken,platform:'darwin'}),null);
  assert.equal(await processStarts([303],{exec,platform:'win32'}),null);
});

test('the sessions folder gives the busy ids and nothing else', async t => {
  const root=realpathSync(await fs.mkdtemp(path.join(tmpdir(),'observatory-claude-busy-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  assert.deepEqual(await readBusyClaudeSessions(root),new Set());
  const folder=path.join(root,'sessions');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder,'201.json'),JSON.stringify(file(201,'busy',ids[0])));
  await fs.writeFile(path.join(folder,'202.json'),JSON.stringify(file(202,'idle',ids[1])));
  await fs.writeFile(path.join(folder,'203.json'),'not json');
  await fs.writeFile(path.join(folder,'203.synthetic.key'),'synthetic');
  if(process.platform!=='win32') {
    await fs.writeFile(path.join(root,'elsewhere.json'),JSON.stringify(file(204,'busy',ids[2])));
    await fs.symlink(path.join(root,'elsewhere.json'),path.join(folder,'204.json'));
  }
  const asked=[];
  const starts=async pids=>{asked.push(pids);return new Map(pids.map(pid=>[pid,claudeAt(started-1000)]));};
  assert.deepEqual(await readBusyClaudeSessions(root,{alive:()=>true,starts,now}),new Set([ids[0]]));
  assert.deepEqual(asked,[[201]]);
  assert.equal(await readBusyClaudeSessions('relative/folder'),null);
});

test('a sessions folder that is a link or a file is refused', {skip:process.platform==='win32' && 'Requires POSIX file link semantics'}, async t => {
  const root=realpathSync(await fs.mkdtemp(path.join(tmpdir(),'observatory-claude-busy-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const real=path.join(root,'real');
  await fs.mkdir(path.join(real,'sessions'),{recursive:true});
  await fs.writeFile(path.join(real,'sessions','201.json'),JSON.stringify(file(201,'busy',ids[0])));
  const linked=path.join(root,'linked');
  await fs.mkdir(linked);
  await fs.symlink(path.join(real,'sessions'),path.join(linked,'sessions'));
  const starts=async pids=>new Map(pids.map(pid=>[pid,claudeAt(started-1000)]));
  assert.equal(await readBusyClaudeSessions(linked,{alive:()=>true,starts,now}),null);
  const plain=path.join(root,'plain');
  await fs.mkdir(plain);
  await fs.writeFile(path.join(plain,'sessions'),'synthetic');
  assert.equal(await readBusyClaudeSessions(plain,{alive:()=>true,starts,now}),null);
});
