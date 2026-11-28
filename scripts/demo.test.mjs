import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {checkDemo} from './demo.mjs';
import {snapshotNow} from '../lib/demo-clock.mjs';
import {sampleR2Combined} from '../lib/sample-r2.mjs';
import {claimedRunout,shown} from '../lib/forecast.mjs';
import {freshness} from '../lib/panel-data.mjs';

const fictional={demo:true,devices:[{host:'Mac',name:'Studio'},{host:'Windows',name:'Tower'},{host:'Linux',name:'Lab'}]};

async function demoFolder({html='<script type="module" src="./assets/index-a1.js"></script>',data=fictional,extra={}}={}) {
  const dir=await mkdtemp(path.join(tmpdir(),'observatory-demo-'));
  await mkdir(path.join(dir,'assets'));
  await mkdir(path.join(dir,'local'));
  const files={'index.html':html,'assets/index-a1.js':'fetch("./local/combined.json")','local/combined.json':JSON.stringify(data),...extra};
  for (const [file,text] of Object.entries(files)) await writeFile(path.join(dir,file),text);
  return dir;
}

test('the demo check passes fictional output and refuses anything else',async()=>{
  assert.deepEqual(await checkDemo(await demoFolder()),[]);
  const refused=async options=>(await checkDemo(await demoFolder(options))).length>0;
  assert.ok(await refused({data:{...fictional,demo:undefined}}));
  assert.ok(await refused({data:{...fictional,devices:[{name:'Real Laptop'}]}}));
  assert.ok(await refused({data:{...fictional,path:'/Users/someone/project'}}));
  assert.ok(await refused({data:{...fictional,path:'/home/someone/project'}}));
  assert.ok(await refused({data:{...fictional,path:'C:\\Users\\someone'}}));
  assert.ok(await refused({extra:{'assets/index-a1.js':'fetch("http://127.0.0.1:5601/local/combined.json")'}}));
  assert.ok(await refused({extra:{'assets/index-a1.js.map':'{}'}}));
  assert.ok(await refused({html:'<script type="module" src="/assets/index-a1.js"></script>'}));
});

test('the demo reads its snapshot at the moment it was made, whatever the visitor\'s clock',()=>{
  const built=Date.parse('2026-11-27T17:20:00Z');
  const data=sampleR2Combined(built);
  const original=structuredClone(data);
  for (const visitor of [built-3600000,built,built+3*3600000,built+7*86400000,built+40*86400000]) {
    const now=snapshotNow(data,visitor);
    assert.equal(now,built,'every visitor gets the snapshot\'s own now');
    for (const record of [...data.glance.forecast.engines,...data.glance.forecast.windows]) {
      const seen=shown(data.glance.forecast,record,now);
      assert.equal(seen.stale,false,`${record.name}: the stored forecast is current at the demo's now`);
      assert.equal(seen.headline,record.headline,'and shown exactly as stored');
      const runout=claimedRunout(record);
      if (runout!==null) assert.ok(runout>now && runout<Date.parse(record.resetsAt),`${record.headline} names a time ahead of now and before the reset`);
    }
    assert.ok(data.devices.filter(device=>!device.stale).every(device=>!freshness(device.collectedAt,now).stale),'a computer the demo shows as live reads as live');
  }
  assert.deepEqual(data,original,'the snapshot itself is never changed');
});

test('real data reads at the real clock',()=>{
  const built=Date.parse('2026-11-27T17:20:00Z'), real=built+7*86400000;
  const data=sampleR2Combined(built);
  assert.equal(snapshotNow({...data,demo:false},real),real);
  const unmarked={...data};
  delete unmarked.demo;
  assert.equal(snapshotNow(unmarked,real),real);
  assert.equal(snapshotNow({...data,generatedAt:'unknown'},real),real,'a demo with no readable time falls back to the real clock');
  assert.equal(snapshotNow(null,real),real);
});
