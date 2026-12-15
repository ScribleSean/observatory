import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {checkDemo,withLinkPreview,DEMO_URL,LANDING_DESCRIPTION} from './demo.mjs';
import {renderLanding,forecastsFor,LANDING_FONTS} from './landing.mjs';
import {windowForecast} from '../lib/forecast.mjs';
import {snapshotNow} from '../lib/demo-clock.mjs';
import {sampleR2Combined} from '../lib/sample-r2.mjs';
import {claimedRunout,shown} from '../lib/forecast.mjs';
import {freshness} from '../lib/panel-data.mjs';

const fictional={demo:true,devices:[{host:'Mac',name:'Studio'},{host:'Windows',name:'Tower'},{host:'Linux',name:'Lab'}]};

async function demoFolder({html='<script type="module" src="./assets/index-a1.js"></script>',landing='<a href="./demo/">Demo</a>',data=fictional,extra={}}={}) {
  const dir=await mkdtemp(path.join(tmpdir(),'observatory-demo-'));
  for (const folder of ['fonts','demo/assets','demo/local']) await mkdir(path.join(dir,folder),{recursive:true});
  const files={'index.html':landing,'fonts/geist-sans-latin-400-normal.woff2':'font','demo/index.html':html,
    'demo/assets/index-a1.js':'fetch("./local/combined.json")','demo/local/combined.json':JSON.stringify(data),...extra};
  for (const [file,text] of Object.entries(files)) {await mkdir(path.dirname(path.join(dir,file)),{recursive:true});await writeFile(path.join(dir,file),text);}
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
  assert.ok(await refused({extra:{'demo/assets/index-a1.js':'fetch("http://127.0.0.1:5601/local/combined.json")'}}));
  assert.ok(await refused({extra:{'demo/assets/index-a1.js.map':'{}'}}));
  assert.ok(await refused({extra:{'local/combined.json':JSON.stringify(fictional)}}),'data only under demo/');
  assert.ok(await refused({extra:{'fonts/other.woff2':'font'}}));
  assert.ok(await refused({html:'<script type="module" src="/assets/index-a1.js"></script>'}));
  assert.ok(await refused({landing:'<a href="/demo/">Demo</a>'}));
  for (const landing of ["<a href='/demo/'>Demo</a>",'<img srcset="/og.png 2x">','<style>@font-face{src:url(/fonts/a.woff2)}</style>','<script src="//cdn.example/x.js"></script>'])
    assert.ok(await refused({landing}),landing);
  assert.ok(await refused({landing:'<p>/Users/someone</p>'}));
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

test('demo builds at different times have the same data and the same forecast',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'observatory-demo-'));
  const builds=[];
  for (const [index,clock] of ['2026-11-28T16:35:08Z','2026-11-28T17:02:41Z','2027-03-09T03:59:59Z'].entries()) {
    const file=path.join(dir,`${index}.json`);
    execFileSync(process.execPath,['--import',`data:text/javascript,Date.now=()=>${Date.parse(clock)}`,fileURLToPath(new URL('./preview.mjs',import.meta.url))],
      {env:{...process.env,PREVIEW_OUT:file},stdio:'ignore'});
    builds.push(JSON.parse(await readFile(file,'utf8')));
  }
  for (const build of builds) {
    const week=build.glance.forecast.windows.find(window=>window.windowId==='seven_day');
    assert.deepEqual([week.headline,week.resets,week.status,week.confidence,week.remaining],
      ['Claude may run out Fri 2 PM','Resets Sun 12 PM','runs-out','high',40]);
    assert.deepEqual(build,builds[0],'nothing in the snapshot depends on the build clock');
  }
});

test('the sample week\'s forecast does not turn on the minute it is made',()=>{
  for (let minute=0;minute<360;minute+=7) {
    const now=Date.parse('2026-11-25T18:00:00Z')+minute*60000;
    const week=sampleR2Combined(now).glance.forecast.windows.find(window=>window.windowId==='seven_day');
    assert.equal(week.status,'runs-out',`minute ${minute}`);
    const hours=(claimedRunout(week)-now)/3600000;
    assert.ok(hours>44 && hours<52,`minute ${minute}: runs out ${hours.toFixed(1)} hours ahead, at the week's steady pace`);
  }
});

test('the demo page carries a large link preview with a 1200 by 630 image',async()=>{
  const html=withLinkPreview('<html><head><title>Observatory</title></head><body></body></html>');
  const meta=key=>html.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`))?.[1];
  for (const key of ['description','og:title','og:description','og:site_name','og:image:alt','twitter:title','twitter:description']) assert.ok(meta(key),`${key} is set`);
  assert.equal(meta('og:type'),'website');
  assert.equal(meta('og:url'),DEMO_URL);
  assert.equal(meta('og:image'),`${DEMO_URL}og.png`);
  assert.equal(meta('twitter:image'),meta('og:image'));
  assert.equal(meta('twitter:card'),'summary_large_image');
  assert.equal(meta('og:image:type'),'image/png');
  assert.equal(meta('twitter:image:alt'),meta('og:image:alt'));
  assert.ok(html.indexOf('og:title')<html.indexOf('</head>'),'the tags sit in the head');
  const png=readFileSync(new URL('../public/og.png',import.meta.url));
  assert.equal(png.toString('ascii',1,4),'PNG');
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[Number(meta('og:image:width')),Number(meta('og:image:height'))]);
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[1200,630]);
  assert.deepEqual(await checkDemo(await demoFolder({html,extra:{'og.png':'png'}})),[],'the demo check accepts the page and its image');
});

test('the demo may ship an empty saved-views list, so the dashboard asks for no missing file',async()=>{
  const views=JSON.stringify({schema:'observatory-views/1',views:[]});
  assert.deepEqual(await checkDemo(await demoFolder({extra:{'demo/local/views.json':views}})),[]);
});

test('the landing page is complete without JavaScript and links to the demo beside it',async()=>{
  const html=renderLanding();
  assert.deepEqual(await checkDemo(await demoFolder({landing:withLinkPreview(html,{description:LANDING_DESCRIPTION})})),[],'the real page passes the check the deploy runs');
  assert.doesNotMatch(html,/\{\{[A-Z_]+\}\}/,'every placeholder is filled');
  assert.doesNotMatch(html,/(src|href)="\//,'no absolute path, so it works under a subpath');
  assert.match(html,/href="\.\/demo\/"/);
  assert.match(html,/<h1 id="headline"[^>]*>[^<]+/,'the headline is written into the page');
  assert.equal((html.match(/<svg class="burn (dk|ph)"[^>]*><[a-z]/g)??[]).length,2,'both charts are drawn into the page');
  const fonts=[...html.matchAll(/url\(fonts\/([\w.-]+)\)/g)].map(match=>match[1]);
  assert.deepEqual([...new Set(fonts)].sort(),LANDING_FONTS.map(([,font])=>font).sort(),'the page asks for exactly the fonts the build copies');
  assert.equal(renderLanding(),html,'the same page every build');
  const previewed=withLinkPreview(html,{description:LANDING_DESCRIPTION});
  assert.equal((previewed.match(/<meta name="description"/g)??[]).length,1,'one description');
  assert.match(previewed,new RegExp(`<meta property="og:url" content="${DEMO_URL}"/>`));
  assert.match(withLinkPreview('<head></head>',{url:`${DEMO_URL}demo/`}),new RegExp(`og:url" content="${DEMO_URL}demo/"`));
});

test('the landing page says what the app itself forecasts at every hour of the sample week',()=>{
  const readings=JSON.parse(readFileSync(new URL('../site/readings.json',import.meta.url),'utf8'));
  for (const key of ['all','fable']) {
    const used=readings[key], hours=[...Array(139).keys(),138.6], forecasts=forecastsFor(used);
    assert.equal(forecasts.length,used.length,'one forecast per reading');
    const opens=Date.UTC(2026,11,4,17), resets=opens+168*3600000;
    for (const index of [0,30,90,120,hours.length-1]) {
      const now=opens+hours[index]*3600000;
      const record=windowForecast({remaining:100-used[index],resetsAt:new Date(resets).toISOString(),durationMinutes:10080,
        readings:hours.slice(0,index).map((hour,j)=>({at:opens+hour*3600000,remaining:100-used[j],resetsAt:resets})),now});
      assert.equal(forecasts[index].s,record.status,`${key} at hour ${hours[index]}`);
    }
  }
  const html=renderLanding(), now=forecastsFor(readings.fable).at(-1);
  assert.equal(now.s,'runs-out','the sample moment has a limit running out, so the hero shows a run-out');
  assert.ok(html.includes(`<h1 id="headline">Fable${now.l} <em>${now.w.replace(/(\d) (AM|PM)/g,'$1&nbsp;$2')}</em>`),'and the hero says it in the app\'s words');
});
