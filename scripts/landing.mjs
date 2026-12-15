// Renders the public landing page from site/: the template, the sample week and the chart code it shares with the page.
// Every hour's forecast is the app's own: lib/forecast.mjs runs on the readings before that hour, here at build time,
// and the page only looks the answers up as it is scrubbed. The chart is drawn here too, so the page reads complete
// without JavaScript.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {claimedRunout,windowForecast,worded} from '../lib/forecast.mjs';

const SITE=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','site');
const HOUR=3600000;
// The sample week opens on a Friday at 5 PM. Times are worded in UTC, so the page reads the same wherever it is built.
const OPENS=Date.UTC(2026,11,4,17);
const NAMES={all:'Claude',fable:'Fable'};
// Copied from the font packages the dashboard already ships, so the page loads no font from the network.
export const LANDING_FONTS=[
  ['geist-sans','geist-sans-latin-400-normal.woff2'],['geist-sans','geist-sans-latin-500-normal.woff2'],
  ['geist-sans','geist-sans-latin-600-normal.woff2'],['geist-mono','geist-mono-latin-400-normal.woff2'],
];

const loadChart=()=>createRequire(import.meta.url)(path.join(SITE,'chart.cjs'));

/** The app's forecast at each hour of the sample week, for one limit, in the short form the page reads. */
export function forecastsFor(used,chart=loadChart()) {
  const resets=OPENS+chart.WEEK*HOUR;
  const reading=(hours,index)=>({at:OPENS+hours*HOUR,remaining:100-used[index],resetsAt:resets});
  return chart.T.map((hours,index)=>{
    const now=OPENS+hours*HOUR;
    const record=windowForecast({remaining:100-used[index],resetsAt:new Date(resets).toISOString(),durationMinutes:chart.WEEK*60,
      readings:chart.T.slice(0,index).map(reading),now});
    const said=worded(record,'X',{now,timeZone:'UTC'}).say;
    const runout=claimedRunout(record);
    return {s:record.status,l:said.lead.replace(/^X/,''),w:said.when,x:said.tail,
      r:runout===null?null:Math.round((runout-OPENS)/HOUR*100)/100,k:record.leftAtReset};
  });
}

export function renderLanding() {
  const chart=loadChart();
  const readings=JSON.parse(readFileSync(path.join(SITE,'readings.json'),'utf8'));
  const forecasts={};
  for (const key of Object.keys(NAMES)) forecasts[key]=forecastsFor(readings[key],chart).map(f=>({...f,l:NAMES[key]+f.l}));
  // Like the menu bar panel, the page leads with the limit closest to running out.
  const now=Object.fromEntries(Object.keys(NAMES).map(key=>[key,chart.state(readings,forecasts,key,chart.NOW)]));
  const order=state=>state.f.s==='runs-out'?state.f.r:Infinity;
  const key=order(now.fable)<order(now.all)?'fable':'all';
  const lead=now[key], fable=now.fable;
  const when=chart.label(chart.NOW);
  const escape=text=>text.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;');
  // A time keeps its number and its AM or PM on one line.
  const keep=text=>text.replace(/(\d) (AM|PM)/g,'$1&nbsp;$2');
  const headline=state=>state.at?`${state.lead} <em>${keep(state.at)}</em>${state.tail?` ${state.tail}`:''}.`:`${state.lead}.`;
  const fill={
    EYEBROW:`The forecast, ${when}`,H1:headline(lead),KEY:key,
    ALL_PRESSED:String(key==='all'),FABLE_PRESSED:String(key==='fable'),
    RMARK:chart.mark(lead.used,lead.star),RPCT:`${lead.used}%`,RNAME:`${NAMES[key]} weekly`,RWHEN:`${when}, now`,
    VNOW:String(chart.NOW),VTEXT:escape(lead.valuetext),
    SVG_DK:chart.svg(chart.G.dk,readings,forecasts,key,chart.NOW),SVG_PH:chart.svg(chart.G.ph,readings,forecasts,key,chart.NOW),
    WEEK_PCT:String(now.all.used),FABLE_PCT:String(fable.used),
    PANEL_SAY:headline(fable),PANEL_TEXT:escape(headline(fable).replace(/<\/?em>/g,'').replace(/&nbsp;/g,' ')),
    READINGS:JSON.stringify(readings),FORECASTS:JSON.stringify(forecasts),
    CHART:readFileSync(path.join(SITE,'chart.cjs'),'utf8').replace(/\nif \(typeof module[^\n]*\n?/,'\n'),
  };
  let html=readFileSync(path.join(SITE,'landing.html'),'utf8');
  for (const [name,value] of Object.entries(fill)) html=html.split(`{{${name}}}`).join(value);
  const left=html.match(/\{\{[A-Z_]+\}\}/);
  if (left) throw new Error(`landing page placeholder ${left[0]} has no value`);
  return html;
}
