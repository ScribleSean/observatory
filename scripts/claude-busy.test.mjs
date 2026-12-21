import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {busySession,readBusyClaudeSessions} from './claude-busy.mjs';

const ids=['0b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b','1b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b','2b1c2d3e-4f50-4617-8a9b-0c1d2e3f4a5b'];
const file=(pid,status,id)=>({pid,sessionId:id,cwd:'/synthetic/project',name:'synthetic title',kind:'interactive',
  entrypoint:'claude-desktop',status,statusUpdatedAt:1});

test('a session counts as busy only when its live process says so', () => {
  const alive=pid=>pid!==404;
  assert.equal(busySession(file(101,'busy',ids[0]),'101.json',alive),ids[0]);
  assert.equal(busySession(file(102,'idle',ids[0]),'102.json',alive),null);
  assert.equal(busySession(file(404,'busy',ids[0]),'404.json',alive),null);
  // The file must be the process's own, and the id a session id.
  assert.equal(busySession(file(103,'busy',ids[0]),'104.json',alive),null);
  assert.equal(busySession(file(105,'busy','../../synthetic'),'105.json',alive),null);
  assert.equal(busySession(null,'106.json',alive),null);
});

test('the sessions folder gives the busy ids and nothing else', async t => {
  const root=realpathSync(await fs.mkdtemp(path.join(tmpdir(),'observatory-claude-busy-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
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
  assert.deepEqual(await readBusyClaudeSessions(root,{alive:()=>true}),new Set([ids[0]]));
  assert.equal(await readBusyClaudeSessions('relative/folder'),null);
});
