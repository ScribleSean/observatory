// Renders the public landing page from site/landing.html and site/landing.js, filled from the same fictional snapshot
// the web demo ships (lib/sample-r2.mjs). Every number, time and forecast on the page is worked out here, at build
// time, by the app's own code: the stored forecast as every surface shows it (lib/forecast.mjs shown), the figures as
// the dashboard computes them (lib/view-r2.mjs) and the status JSON as `npm run status -- --json` prints it
// (lib/agent-status.mjs). The page script only animates what is already written into the page.
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DEMO_NOW,SAMPLE_VIEW,sampleR2Combined} from '../lib/sample-r2.mjs';
import {snapshotNow} from '../lib/demo-clock.mjs';
import {readAt,shown} from '../lib/forecast.mjs';
import {agentStatus} from '../lib/agent-status.mjs';
import {sessionLabel} from '../lib/ledger-join.mjs';
import {compact} from '../lib/panel-data.mjs';
import {metric,resolveBlock} from '../lib/view-r2.mjs';
import {dateIn,defaultScope,periodOf} from '../lib/scope.mjs';

const SITE=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','site');
const DAY=86400000;
// Copied from the font packages the dashboard already ships, so the page loads no font from the network.
export const LANDING_FONTS=[
  ['geist-sans','geist-sans-latin-200-normal.woff2'],['geist-sans','geist-sans-latin-400-normal.woff2'],
  ['geist-sans','geist-sans-latin-500-normal.woff2'],['geist-sans','geist-sans-latin-600-normal.woff2'],
  ['geist-mono','geist-mono-latin-400-normal.woff2'],['geist-mono','geist-mono-latin-500-normal.woff2'],
];
const SYSTEM={Mac:'Mac',Windows:'Windows',Linux:'Linux'};
// The hero's call to action: one line to paste into a coding agent. Setup asks no questions (scripts/setup.mjs).
export const SETUP_PROMPT='Set up Observatory on this computer from https://github.com/ScribleSean/observatory';
// Days in the spend chart, today included.
export const CHART_DAYS=7;

/** The demo's own snapshot, as scripts/demo.mjs ships it under demo/local/combined.json. */
export const demoSnapshot=()=>({demo:true,...sampleR2Combined(DEMO_NOW)});

const capital=text=>text ? text.charAt(0).toUpperCase()+text.slice(1) : text;

/**
 * Everything the landing page shows, from one snapshot read at its own time.
 * @param {any} combined a combined.json, the demo's by default
 * @param {number} [now]
 */
export function landingData(combined=demoSnapshot(),now=snapshotNow(combined)) {
  const view=combined.view, timeZone=view.timezone, outlook=combined.glance.forecast;
  const at=iso=>readAt(iso,{now,timeZone});
  const nowLabel=at(new Date(now).toISOString());
  const names=Object.fromEntries((combined.devices??[]).map(device=>[device.host,device.name]));
  const engineOf=provider=>outlook.engines.find(row=>row.engine===provider);
  const windowOf=(provider,windowId)=>outlook.windows.find(row=>row.engine===provider && row.windowId===windowId);

  // The limits, in the order the dashboard lists them, each with the stored forecast as every surface shows it.
  const limits=combined.glance.limits.filter(row=>row.window).map(row=>{
    const engine=engineOf(row.provider), own=windowOf(row.provider,row.windowId);
    const off=engine?.status==='off';
    const record=off ? engine : own;
    const words=record ? shown(outlook,record,now) : null;
    const left=row.absent || off || typeof row.remaining!=='number' ? null : Math.round(row.remaining);
    return {id:`${row.provider}/${row.windowId}`,name:`${row.name} ${row.window}`,title:`${row.name}, ${row.window}`,left,
      figure:row.absent ? row.absent : off ? engine.figure : `${left}% left`,
      phrase:words?.phrase ?? null,claim:capital(words?.phrase ?? ''),headline:words?.headline ?? null,resets:words?.resets ?? null,
      hot:record?.status==='runs-out' && !off};
  });
  const lead=limits.find(limit=>limit.hot) ?? limits.find(limit=>limit.left!==null);

  // Running now, named the way the dashboard names it.
  const running=[];
  for (const ledger of view.ledger??[]) for (const tool of ledger.tools??[]) for (const period of tool.periods??[])
    for (const session of period.sessions??[]) if (session.running) running.push({id:session.id,host:ledger.host,machine:names[ledger.host],label:sessionLabel(session),state:session.state});

  const today=dateIn(timeZone,now);
  // The orbits: each limit is a ring around the star, shortest window innermost. Today's sessions move along them,
  // sized by all their tokens: the ones running now on the 5-hour ring, the rest of Claude Code's on the weekly ring and
  // Codex sessions on Codex's.
  const MINUTES={'5-hour':300,weekly:10080,'30-day':43200};
  const rings=limits.map(limit=>({...limit,minutes:MINUTES[limit.name.split(' ').at(-1)] ?? 0}))
    .sort((a,b)=>a.minutes-b.minutes).map(({id,name,left,figure,phrase,headline,resets,hot})=>({id,name,used:left===null?null:100-left,figure,phrase,headline,resets,hot}));
  const live=new Set(running.map(session=>`${session.host}/${session.id}`));
  const ringIndex=id=>rings.findIndex(ring=>ring.id===id);
  const bodies=[];
  for (const history of view.ledgerHistory) for (const day of history.days) {
    if (day.date!==today || day.status!=='ok') continue;
    for (const session of day.sessions) {
      const isLive=live.has(`${history.host}/${session.id}`);
      const ring=day.tool==='codex' ? rings.findIndex(item=>item.id.startsWith('codex/')) : ringIndex(isLive?'claude/five_hour':'claude/seven_day');
      if (ring<0) continue;
      const tokens=['input','output','cacheRead','cacheWrite'].reduce((total,key)=>total+(session.tokens?.[key]??0),0);
      const named=isLive?running.find(item=>item.id===session.id):null;
      bodies.push({ring,seed:session.id,tokens,...(named?{name:named.label,detail:`${named.machine} · ${compact(tokens)} tokens`}:{})});
    }
  }

  // The computers, as the hub decided each one's state, with today's tokens as the dashboard counts them.
  const scope=defaultScope(combined,{now});
  const tokensToday=metric(combined,'tokens',{...scope,range:{unit:'day',anchor:today}},{now});
  const tokensOf=host=>tokensToday.breakdowns.device.find(part=>part.key===host)?.text ?? 'Unknown';
  const config=new Map((view.config??[]).map(row=>[row.host,row]));
  const computers=(combined.devices??[]).map(device=>({name:device.name,system:SYSTEM[device.host] ?? device.host,hub:config.get(device.host)?.role==='hub',
    current:device.state==='current',state:device.state==='current'?'Current':'Late',read:device.stateLabel,
    running:running.filter(session=>session.host===device.host).length,tokens:tokensOf(device.host)}))
    .sort((a,b)=>Number(b.hub)-Number(a.hub));
  const all={running:running.length,tokens:tokensToday.text,note:tokensToday.sumLabel?capital(tokensToday.sumLabel):''};

  // The week so far, as the dashboard's Overview opens on it.
  const period=periodOf(scope.range,{timeZone,now});
  const weekday=date=>new Intl.DateTimeFormat('en-US',{timeZone:'UTC',weekday:'short'}).format(Date.parse(`${date}T12:00:00Z`));
  const figure=key=>metric(combined,key,scope,{now});
  const byDevice=value=>(value.breakdowns?.device??[]).map(part=>`${part.label} ${part.text}`).join(' · ');
  const onMain=figure('onMain'), merged=figure('merged'), sessions=figure('sessions'), subagents=figure('subagents');
  const spend=figure('spend'), tokens=figure('tokens'), screen=figure('screenTime');
  const sum=value=>value.sumLabel?`${byDevice(value)}, ${value.sumLabel}`:byDevice(value);
  const shipped=[
    {value:onMain.value,text:String(onMain.value),kind:'int',label:'Commits on main',sub:`of ${onMain.of} commits`},
    {value:merged.value,text:merged.text,kind:'int',label:'Merged',sub:byDevice(merged)},
    {value:sessions.value,text:sessions.text,kind:'int',label:'Sessions',sub:`on ${scope.devices.length} computers`},
    {value:subagents.value,text:subagents.text,kind:'int',label:'Subagents',sub:byDevice(subagents)},
  ];
  const spent=[
    {value:spend.value,text:spend.text,kind:'usd',label:'Spend at API prices',sub:byDevice(spend)},
    {value:tokens.value,text:tokens.text,kind:'compact',label:'Tokens',sub:sum(tokens)},
    {value:screen.value,text:screen.text,kind:'duration',label:'Screen time',sub:sum(screen)},
  ];
  // Spend and commits on main for each of the last days, each day as the dashboard's day view reads it.
  const days=Array.from({length:CHART_DAYS},(_,index)=>{
    const date=dateIn(timeZone,now-(CHART_DAYS-1-index)*DAY), day={...scope,range:{unit:'day',anchor:date}};
    const daySpend=metric(combined,'spend',day,{now}), dayMain=metric(combined,'onMain',day,{now});
    return {date,label:weekday(date),today:date===today,spend:daySpend.value,spendText:daySpend.text,onMain:dayMain.value};
  });

  // What `npm run status -- --json` prints for this snapshot, cut to the forecast.
  const status=agentStatus(combined,now);
  const statusExcerpt={claude:{status:status.engines.claude.forecast.status,sentence:status.engines.claude.forecast.sentence,resets:status.engines.claude.forecast.resetsLabel},
    codex:{status:status.engines.codex.forecast.status,sentence:status.engines.codex.forecast.sentence},sentence:status.forecast.sentence};
  // The saved view as the dashboard draws it.
  const repos=resolveBlock('Breakdown',SAMPLE_VIEW.spec.elements.repos.props,combined,scope,{now});

  return {nowLabel,limits,lead,rings,bodies,sessionsToday:bodies.length,computers,all,shipped,spent,days,statusExcerpt,
    view:{title:SAMPLE_VIEW.title,total:repos.total.text,parts:repos.parts.map(part=>({label:part.label,text:part.text,share:part.share})),
      block:SAMPLE_VIEW.spec.elements.repos.type,metric:SAMPLE_VIEW.spec.elements.repos.props.metric,dim:SAMPLE_VIEW.spec.elements.repos.props.dim},
    week:{first:weekday(period.first),last:weekday(period.last)}};
}

const escape=text=>String(text).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
// A time keeps its number and its AM or PM on one line.
const keep=text=>escape(text).replace(/(\d) (AM|PM)/g,'$1&nbsp;$2');
const quoted=text=>escape(JSON.stringify(text)).replace(/(\d) (AM|PM)/g,'$1&nbsp;$2');

/** The finished landing page, from the demo's snapshot unless another is given. */
export function renderLanding(combined=demoSnapshot()) {
  const data=landingData(combined);
  const {lead,view,statusExcerpt:status}=data;
  const digits=Math.max(...data.limits.filter(limit=>limit.left!==null).map(limit=>String(limit.left).length));
  const win=(limit,index)=>`<li class="${[limit.hot?'hot':'',limit.left===null?'none':'',limit===lead?'on':''].filter(Boolean).join(' ')}" data-i="${index}"${limit.left===null?'':' tabindex="0"'}>`
    +`<span class="n">${escape(limit.name)}</span><span class="v tab">${escape(limit.figure)}</span><span class="bar"><i style="transform:scaleX(${(limit.left??0)/100})"></i></span>`
    +`<span class="f">${keep([limit.claim,limit.hot?null:limit.resets].filter(Boolean).join(', '))}</span></li>`;
  const row=computer=>`<div class="tr"><span class="c1">${escape(computer.name)}</span><span class="c2 m g1">${escape(computer.system)}${computer.hub?', hub':''}</span>`
    +`<span class="c3 m state${computer.current?' cur':''}"><i></i>${computer.state}</span><span class="c4 big tab">${computer.running}</span>`
    +`<span class="c5 big tab">${escape(computer.tokens)}</span><span class="c6 m g1">${keep(computer.read)}</span></div>`;
  const kpi=cell=>`<div><span class="v tab" data-to="${cell.value}" data-kind="${cell.kind}" data-text="${escape(cell.text)}">${escape(cell.text)}</span>`
    +`<span class="l">${escape(cell.label)}</span><span class="c">${escape(cell.sub)}</span></div>`;
  const most=Math.max(...data.days.map(day=>day.spend ?? 0)), mostMain=Math.max(...data.days.map(day=>day.onMain ?? 0));
  const day=item=>`<div class="day${item.today?' today':''}"><span class="sp" style="--h:${((item.spend ?? 0)/most).toFixed(3)}"><em class="tab">${escape(item.spendText)}</em></span>`
    +`<span class="mn" style="--h:${((item.onMain ?? 0)/mostMain).toFixed(3)}"><em class="tab">${item.onMain ?? 'Unknown'}</em></span><span class="dl m up">${item.today?'Today':item.label}</span></div>`;
  const bigShare=Math.max(...view.parts.map(part=>part.share));
  const part=item=>`<div><span>${escape(item.label)}</span><i style="--s:${(item.share/bigShare).toFixed(3)}"></i><span>${escape(item.text)}</span></div>`;
  const term=[
    ['agent','<span class="k">$ npm run status -- --json</span>'],
    ['',`<span class="o">claude  <span class="k">${escape(status.claude.status)}</span>  <span class="hl">${quoted(status.claude.sentence)}</span></span>`],
    ['',`<span class="o">        ${quoted(status.claude.resets)}</span>`],
    ['',`<span class="o">codex   <span class="k">${escape(status.codex.status)}</span>  ${quoted(status.codex.sentence)}</span>`],
    null,
    ['agent','<span class="a">call compose_view</span>'],
    ['',`<span class="o">title  <span class="k">${quoted(view.title)}</span></span>`],
    ['',`<span class="o">block  <span class="k">${escape(view.block)}</span>  metric <span class="k">${escape(view.metric)}</span>  dim <span class="k">${escape(view.dim)}</span></span>`],
    null,
    ['mcp','<span class="k">saved. A view holds queries, not numbers. <span class="caret"></span></span>'],
  ].map(line=>line?`<div class="row"><span class="who">${line[0]}</span>${line[1]}</div>`:'<div class="gap"></div>').join('\n        ');
  const fill={
    SKY_LABEL:escape(`Each plan limit is an orbit around the star: ${data.rings.filter(ring=>ring.used!==null).map(ring=>[ring.name,ring.figure.toLowerCase(),ring.phrase].filter(Boolean).join(', ')).join('. ')}. Today's ${data.sessionsToday} sessions move along them, sized by tokens.`),
    PROMPT:escape(SETUP_PROMPT),
    SESSIONS_TODAY:String(data.sessionsToday),
    LEAD_TITLE:escape(lead.title),NOW:keep(data.nowLabel),LEAD_LEFT:String(lead.left),
    DIGITS:Array.from({length:digits},(_,index)=>`<span class="digit">${String(lead.left).padStart(digits,' ')[index].trim()}</span>`).join(''),
    LEAD_CLAIM:keep(lead.claim),LEAD_RESETS:keep(lead.resets ?? ''),LEAD_HOT:lead.hot?' hot':'',
    WINS:data.limits.map(win).join('\n      '),
    TERM:term,
    VIEW_TITLE:escape(view.title),VIEW_TOTAL:escape(view.total),VIEW_PARTS:view.parts.map(part).join(''),
    ROWS:data.computers.map(row).join('\n    '),
    ALL_RUNNING:String(data.all.running),ALL_TOKENS:escape(data.all.tokens),ALL_NOTE:escape(data.all.note),
    CHART_DAYS:String(CHART_DAYS),
    WEEK_SPAN:escape(`${data.week.first} to ${data.week.last}`),
    SHIPPED:data.shipped.map(kpi).join('\n    '),SPENT:data.spent.map(kpi).join('\n    '),
    DAYS:data.days.map(day).join('\n      '),
    CHART_LABEL:escape(`Spend and commits on main, each of the last ${CHART_DAYS} days: ${data.days.map(item=>`${item.today?'today':item.label} ${item.spendText} and ${item.onMain}`).join(', ')}.`),
    DATA:JSON.stringify({limits:data.limits.map(({left,title,claim,resets,hot,figure})=>({left,title,claim,resets,hot,figure})),lead:data.limits.indexOf(lead),rings:data.rings,bodies:data.bodies}).replace(/</g,'\\u003c'),
    SCRIPT:readFileSync(path.join(SITE,'landing.js'),'utf8'),
  };
  let html=readFileSync(path.join(SITE,'landing.html'),'utf8');
  for (const [name,value] of Object.entries(fill)) html=html.split(`{{${name}}}`).join(value);
  const left=html.match(/\{\{[A-Z_]+\}\}/);
  if (left) throw new Error(`landing page placeholder ${left[0]} has no value`);
  return html;
}
