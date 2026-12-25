import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {demoChrome,checkDemo,withLinkPreview,DEMO_URL,LANDING_DESCRIPTION} from './demo.mjs';
import {renderLanding,landingData,demoSnapshot,LANDING_FONTS,SETUP_PROMPT} from './landing.mjs';
import {snapshotNow} from '../lib/demo-clock.mjs';
import {sampleR2Combined} from '../lib/sample-r2.mjs';
import {claimedRunout,shown} from '../lib/forecast.mjs';
import {freshness} from '../lib/panel-data.mjs';
import {metric} from '../lib/view-r2.mjs';
import {defaultScope} from '../lib/scope.mjs';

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

// The words a visitor reads: text and accessible labels, with scripts, styles and tags taken out and entities decoded.
const visible=html=>[
  html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g,' ').replace(/<[^>]+>/g,' '),
  ...[...html.matchAll(/aria-label="([^"]*)"/g)].map(match=>match[1]),
].join(' ').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&');

test('the landing page is complete without JavaScript and links to the demo beside it',async()=>{
  const html=renderLanding();
  const assets=Object.fromEntries([...LANDING_FONTS.map(([,font])=>[`fonts/${font}`,'font']),['og.png','png']]);
  assert.deepEqual(await checkDemo(await demoFolder({landing:withLinkPreview(html,{description:LANDING_DESCRIPTION}),extra:assets})),[],'the real page passes the check the deploy runs');
  assert.ok((await checkDemo(await demoFolder({landing:withLinkPreview(html,{description:LANDING_DESCRIPTION})}))).some(problem=>/refers to fonts\//.test(problem)),'a font the page names must be in the site');
  assert.doesNotMatch(html,/\{\{[A-Z_]+\}\}/,'every placeholder is filled');
  assert.doesNotMatch(html,/(src|href)="\//,'no absolute path, so it works under a subpath');
  assert.match(html,/href="\.\/demo\/"/);
  assert.match(html,/<h1>See how much of each plan limit is left\.<\/h1>/,'the headline is written into the page');
  // Every figure is written in final: an entrance only animates toward what is already there.
  for (const [,text,final] of html.matchAll(/data-text="([^"]*)">([^<]*)</g)) assert.equal(final,text,`the page shows ${text}, not a starting value`);
  assert.match(html,/<span class="digit">4<\/span><span class="digit">0<\/span>/,'the readout is written as 40');
  assert.match(html,/<canvas id="sky" role="img" aria-label="Orbit chart of plan limits\.[^"]+"/,'the sky says in words what it draws');
  const sky=html.match(/<canvas id="sky" role="img" aria-label="([^"]+)"/)[1];
  assert.match(sky,/Claude Code weekly, 40% left, may run out Fri 2\u00a0?\s?PM|Claude Code weekly, 40% left, may run out Fri 2 PM/,'the sky names the rings with a reading');
  assert.doesNotMatch(sky,/Not reported|has no plan|Off/i,'and leaves out the ones without one, as the drawing does');
  const fonts=[...html.matchAll(/url\(fonts\/([\w.-]+)\)/g)].map(match=>match[1]);
  assert.deepEqual([...new Set(fonts)].sort(),LANDING_FONTS.map(([,font])=>font).sort(),'the page asks for exactly the fonts the build copies');
  assert.equal(renderLanding(),html,'the same page every build');
  const previewed=withLinkPreview(html,{description:LANDING_DESCRIPTION});
  assert.equal((previewed.match(/<meta name="description"/g)??[]).length,1,'one description');
  assert.match(previewed,new RegExp(`<meta property="og:url" content="${DEMO_URL}"/>`));
  assert.match(withLinkPreview('<head></head>',{url:`${DEMO_URL}demo/`}),new RegExp(`og:url" content="${DEMO_URL}demo/"`));
});

test('the landing page shows each limit in the words the app itself uses',()=>{
  const combined=demoSnapshot(), now=snapshotNow(combined), outlook=combined.glance.forecast, html=renderLanding(combined);
  const text=visible(html), data=JSON.parse(html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)[1]);
  const record=(provider,windowId)=>outlook.windows.find(row=>row.engine===provider && row.windowId===windowId);
  const words=(provider,windowId)=>shown(outlook,record(provider,windowId),now);
  const limit=(provider,windowId)=>combined.glance.limits.find(row=>row.provider===provider && row.windowId===windowId);
  // What the snapshot says, read here straight from it and from lib/forecast.mjs.
  const expected={
    'claude/five_hour':{figure:limit('claude','five_hour').absent,phrase:null},
    'claude/seven_day':{figure:`${limit('claude','seven_day').remaining}% left`,phrase:words('claude','seven_day').phrase,resets:words('claude','seven_day').resets},
    'grok/weekly':{figure:`${limit('grok','weekly').remaining}% left`,phrase:words('grok','weekly').phrase,resets:words('grok','weekly').resets},
    'codex/secondary':{figure:outlook.engines.find(row=>row.engine==='codex').figure,phrase:shown(outlook,outlook.engines.find(row=>row.engine==='codex'),now).phrase},
  };
  assert.deepEqual(Object.fromEntries(Object.entries(expected).map(([id,value])=>[id,[value.figure,value.phrase]])),{
    'claude/five_hour':['Not reported',null],'claude/seven_day':['40% left','may run out Fri 2 PM'],
    'grok/weekly':['64% left','has room'],'codex/secondary':['Off','has no plan'],
  },'the snapshot the page is built from');
  const rings=Object.fromEntries(data.rings.map(ring=>[ring.id,ring]));
  for (const [id,value] of Object.entries(expected)) {
    assert.equal(rings[id].figure,value.figure,`${id}: the orbit's figure`);
    assert.equal(rings[id].phrase,value.phrase,`${id}: the orbit's forecast`);
    assert.ok(text.includes(value.figure.replace(/^(\d+)% left$/,'$1% left'))||text.includes(value.figure),`${id}: ${value.figure} is on the page`);
    if (value.phrase) assert.ok(text.toLowerCase().includes(value.phrase.toLowerCase()),`${id}: "${value.phrase}" is on the page`);
    if (value.resets) assert.ok(text.includes(value.resets),`${id}: "${value.resets}" is on the page`);
  }
  assert.deepEqual(data.rings.map(ring=>ring.id),['claude/five_hour','claude/seven_day','grok/weekly','codex/secondary'],'shortest window innermost');
  assert.deepEqual(data.rings.filter(ring=>ring.hot).map(ring=>ring.id),['claude/seven_day'],'one accent, on the limit that may run out');
  assert.equal(data.limits[data.lead].title,'Claude Code, weekly','the readout opens on it');
  assert.match(html,/<div class="num" id="num" role="img" aria-label="40 percent left">/);
});

test('the landing page names the day of every time it shows',()=>{
  const html=renderLanding(), data=landingData();
  const text=[visible(html),...data.rings.flatMap(ring=>[ring.figure,ring.phrase,ring.headline,ring.resets])].filter(Boolean).join(' | ');
  const times=[...text.matchAll(/(\S+)\s+(\d{1,2}(?::\d\d)?)\s(AM|PM)\b/g)];
  assert.ok(times.length>=8,'the page shows times');
  for (const [match,before] of times) assert.match(before,/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun),?$/,`"${match}" names its day`);
});

test('the landing page reads as the product, in plain public prose',()=>{
  const html=renderLanding(), text=visible(html);
  assert.doesNotMatch(text,/\b(sample|fictional|example data|not real|placeholder)\b/i,'no disclaimers');
  assert.doesNotMatch(text,/\u2014/,'no em dashes');
  assert.doesNotMatch(text,/;/,'no semicolons');
  assert.doesNotMatch(html,/127\.0\.0\.1|localhost/,'no local addresses');
  const data=landingData();
  assert.deepEqual(data.bodies.filter(body=>body.name).map(body=>body.name).sort((a,b)=>a.localeCompare(b)),['Lead planning export','Review run in orchard'],'the sessions running now are named in the sky');
  assert.ok(data.bodies.length>2,'and the rest of today\'s sessions move unnamed');
});

test('the landing page hands an agent one line to set it up, with the commands by hand beside it',()=>{
  const html=renderLanding();
  assert.equal(SETUP_PROMPT,'Set up Observatory on this computer from https://github.com/ScribleSean/observatory');
  assert.equal((html.match(new RegExp(`<code id="prompt2?">${SETUP_PROMPT.replace(/[.*+?^${}()|[\]\\/]/g,'\\$&')}</code><button type="button" class="copy" data-copy="prompt2?">Copy</button>`,'g'))??[]).length,2);
  assert.match(html,/git clone https:\/\/github\.com\/ScribleSean\/observatory\n<span class="p">\$ <\/span>cd observatory &amp;&amp; npm run setup/);
  const readme=readFileSync(new URL('../README.md',import.meta.url),'utf8');
  assert.match(readme,/npm run setup/,'the README the agent reads has the same command');
});

test('the demo check refuses a landing page that loads anything at run time',async()=>{
  for (const landing of ['<script>fetch("./x.json")</script>','<script>new XMLHttpRequest()</script>','<script>import("./x.js")</script>',
    '<script>new WebSocket("wss://x")</script>','<script>navigator.sendBeacon("/x")</script>','<img src="https://example.com/x.png">',
    '<link rel="stylesheet" href="https://example.com/x.css">','<style>body{background:url(https://example.com/x.png)}</style>',
    '<script src="./x.js"></script>','<script type="module">1</script>','<script>import x from "./x.js"</script>',
    '<style>@import url(https://example.com/x.css)</style>','<link rel="icon" href="https://example.com/x.ico">',
    '<meta http-equiv="refresh" content="0;url=https://example.com">','<meta property="og:x" content="1"><script src="https://example.com/x.js"></script>'])
    assert.ok((await checkDemo(await demoFolder({landing}))).length>0,landing);
});

test('the landing script parses, and the week figures are the dashboard\'s own, sum note included',()=>{
  const combined=demoSnapshot(), now=snapshotNow(combined), html=renderLanding(combined);
  const script=html.match(/<script>\n([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(()=>new vm.Script(script,{filename:'landing.js'}),'the inline script is valid JavaScript');
  const scope=defaultScope(combined,{now}), week=html.slice(html.indexOf('id="week"'));
  for (const [key,label] of [['spend','Spend at API prices'],['tokens','Tokens'],['onMain','Commits on main'],['sessions','Sessions']]) {
    const value=metric(combined,key,scope,{now});
    const cell=week.match(new RegExp(`data-text="([^"]*)">[^<]*</span><span class="l">${label}</span><span class="c">([^<]*)</span>`));
    assert.ok(cell,`${label} is on the page`);
    assert.equal(cell[1],key==='onMain'?String(value.value):value.text,`${label} is the dashboard's figure`);
    if (value.sumLabel) assert.ok(cell[2].endsWith(value.sumLabel),`${label} says it is ${value.sumLabel}`);
  }
  assert.match(week,/not deduplicated/,'a sum across computers says so');
  assert.match(week,/Last 7 days/,'the chart says which days it covers');
});

test('public demo identifies fictional data before the dashboard loads and links back under a subpath', () => {
  const html=demoChrome('<body><div id="root"></div></body>');
  assert.match(html,/href="\.\.\/".*Observatory/);
  assert.match(html,/Fictional data[\s\S]*id="root"/);
  assert.throws(()=>demoChrome('<main></main>'));
});
