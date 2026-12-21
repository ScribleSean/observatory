// Fills in the limit windows a provider gave no current number for, from use counted on this computer. Every number
// made here is marked source 'estimated' and says what it is based on. A current live number is never replaced.
// A window with nothing to measure against gets a count of its use instead, kept apart from the windows (`counts`), so
// no reader of limits can take it for one.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {privateFolder} from '../lib/private-folder.mjs';
import {writeJsonAtomic} from '../lib/atomic-file.mjs';
import {readingFresh,ENGINE_OFF_MS} from '../lib/freshness.mjs';
import {publishedLimit} from './plan-limits.mjs';
import strings from '../lib/strings.json' with {type:'json'};

const MINUTE=60000;
// A window this short starts with the first use after a reset. A longer one repeats on a fixed schedule.
const STARTS_ON_USE_MINUTES=300;
// A reading this small says too little about how much one request uses.
const MEASURABLE_PERCENT=2;
const ms=iso=>{const at=typeof iso==='string'?Date.parse(iso):NaN;return Number.isFinite(at)?at:null;};
const isObject=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const usedOf=window=>100-window.remainingPercent;
const keyOf=window=>`${window.bucket}.${window.window}`;
const readable=window=>isObject(window) && typeof window.window==='string' && window.durationMinutes>0 &&
  typeof window.remainingPercent==='number' && window.remainingPercent>=0 && window.remainingPercent<=100 && ms(window.checkedAt)!==null;

// Where the window that holds `now` began, given the last reading and the use since.
function currentStart({last,durationMinutes,events,now}) {
  const length=durationMinutes*MINUTE,reset=ms(last?.resetsAt),checked=ms(last?.checkedAt);
  if(!last)return {from:now-length,resetsAt:null,base:0};
  if(reset===null && usedOf(last)>0)return {from:checked,resetsAt:null,base:usedOf(last)};
  if(reset!==null && reset>now)return {from:checked,resetsAt:reset,base:usedOf(last)};
  if(durationMinutes>STARTS_ON_USE_MINUTES && reset!==null) {
    const from=reset+Math.floor((now-reset)/length)*length;
    return {from,resetsAt:from+length,base:0};
  }
  // Uncounted logs cannot say when this window began. The average pace is the only measure left, and it runs from the
  // reset (or the last reading) as if use had gone on, one window after another. The next reset is not known.
  // A reading can be stamped a little ahead of this clock, so it counts as made now.
  if(events===null) {const since=Math.min(reset ?? checked,now);return {from:since+Math.floor((now-since)/length)*length,resetsAt:null,base:0};}
  let start=null;
  for(const at of events)if(at>=(reset ?? checked) && at<=now && (start===null || at>=start+length))start=at;
  return start!==null && start+length>now?{from:start,resetsAt:start+length,base:0}:{from:now,resetsAt:null,base:0};
}

/**
 * One window worked out from local use, or null when nothing measures it.
 * @param {{id:string, name:string, def:{bucket:string,window:string,durationMinutes:number}, last:any, measured:any,
 *   events:number[]|null, plan?:object, now:number}} input `events` are request times, oldest first, or null when they
 *   cannot be counted. `last` is the newest live reading, `measured` the newest one large enough to scale from.
 */
export function estimateWindow({id,name,def,last,measured,events,plan={},now}) {
  const {from,resetsAt,base}=currentStart({last,durationMinutes:def.durationMinutes,events,now});
  const counted=events===null?null:events.filter(at=>at>=from && at<=now).length;
  const requests=counted===1?'1 request':`${counted} requests`;
  const result=(used,basis)=>({bucket:def.bucket,window:def.window,durationMinutes:def.durationMinutes,
    remainingPercent:Math.round(Math.max(0,Math.min(100,100-used))*10)/10,resetsAt:resetsAt===null?null:new Date(resetsAt).toISOString(),
    checkedAt:new Date(now).toISOString(),source:'estimated',basis});
  if(counted===0 && last)return result(base,`no ${name} use recorded on this computer since the last live reading or reset`);
  const read=measured?ms(measured.checkedAt):null,reset=measured?ms(measured.resetsAt):null;
  const began=read===null || reset===null?null:reset-def.durationMinutes*MINUTE;
  if(counted!==null && began!==null) {
    const before=events.filter(at=>at>=began && at<=read).length;
    if(before>0)return result(base+counted*usedOf(measured)/before,`${requests} on this computer, scaled from the last live reading`);
  }
  const published=publishedLimit(id,def.durationMinutes,plan);
  if(counted!==null && published)
    return result(base+100*counted/published.limit,`${requests} on this computer against the published ${published.plan} limit of ${published.limit}${published.assumed?', plan assumed':''}`);
  // Never exactly 0, which would say that nothing was used.
  if(began!==null && read>began && last)return result(Math.max(0.1,base+usedOf(measured)*Math.max(0,now-from)/(read-began)),'the average pace before the last live reading');
  return null;
}

export async function loadReadings(dataFolder,id) {
  try {
    const value=JSON.parse(await readFile(path.join(await privateFolder(dataFolder,'private-providers'),`${id}.json`),'utf8'));
    return isObject(value) && isObject(value.windows)?value.windows:{};
  } catch {return {};}
}

/** Whether no limit of this provider was ever read live on this computer. */
export const neverRead=async(dataFolder,id)=>Object.keys(await loadReadings(dataFolder,id)).length===0;

export async function saveReadings(dataFolder,id,windows) {
  await writeJsonAtomic(path.join(await privateFolder(dataFolder,'private-providers'),`${id}.json`),{version:1,windows});
}

/**
 * A source with its live windows kept and every expected window without a current number estimated, or counted when
 * nothing measures it. Signed out, a provider that was never read is counted only.
 * @param {any} ctx the adapter context (scripts/providers/index.mjs)
 * @param {{id:string, name:string}} adapter
 * @param {any} source what the adapter read live
 * @param {{expect:{bucket:string,window:string,durationMinutes:number}[], onlySeen?:boolean, next?:string|null, canRead?:boolean, events:(since:number)=>Promise<number[]|null>}} options
 *   onlySeen: a plan can lack a window, so once any window has been read, only those are expected.
 *   next: what the user can do so the limit can be read, a short phrase that is true now. Shown until the first reading.
 *   canRead: false when this computer has no way to read the limit live, so trying again soon cannot help.
 */
export async function fillWindows(ctx,{id,name},source,{expect,onlySeen=false,next=null,canRead=true,events}) {
  if(['not-connected','unsupported'].includes(source.status))return source;
  const {now,config}=ctx;
  const saved=await loadReadings(config.dataFolder,id);
  const live=(Array.isArray(source.windows)?source.windows:[]).map(window=>({...window,checkedAt:window.checkedAt ?? source.checkedAt}));
  let changed=false;
  for(const window of live.filter(readable)) {
    const key=keyOf(window),entry=isObject(saved[key])?saved[key]:{};
    if(ms(window.checkedAt)>now+MINUTE || ms(entry.last?.checkedAt)>=ms(window.checkedAt))continue;
    const {bucket,durationMinutes,remainingPercent,resetsAt,checkedAt}=window;
    const last={bucket,window:window.window,durationMinutes,remainingPercent,resetsAt:resetsAt ?? null,checkedAt};
    saved[key]={last,measured:usedOf(last)>=MEASURABLE_PERCENT && last.resetsAt?last:entry.measured ?? null};
    changed=true;
  }
  if(changed)try {await saveReadings(config.dataFolder,id,saved);} catch {}
  const signedOut=source.status==='needs-auth',unread=!Object.keys(saved).length;
  if(signedOut && !unread)return source;
  // A reading holds until its reset, for a day at most. One with no reset holds only while it is fresh. When a read
  // fails, the last one that still holds stands, shown with its date.
  const lasts=Object.values(saved).map(entry=>entry?.last).filter(readable);
  const missed=lasts.filter(last=>!(source.notReported ?? []).includes(last.window) && !live.some(window=>keyOf(window)===keyOf(last)));
  const kept=[...live,...missed].filter(window=>readable(window) && now-ms(window.checkedAt)<ENGINE_OFF_MS &&
    (ms(window.resetsAt)===null?readingFresh(ms(window.checkedAt),now):ms(window.resetsAt)>now));
  const seen=lasts.filter(last=>expect.some(def=>def.bucket===last.bucket));
  const wanted=(onlySeen && seen.length?seen:expect)
    .filter(def=>!(source.notReported ?? []).includes(def.window) && !kept.some(window=>keyOf(window)===keyOf(def)));
  const made=[],counts=[];
  for(const def of wanted) {
    const {last=null,measured=null}=isObject(saved[keyOf(def)])?saved[keyOf(def)]:{};
    const good={last:readable(last)?last:null,measured:readable(measured)?measured:null};
    const length=def.durationMinutes*MINUTE;
    const since=Math.min(now-length,...[good.measured,good.last].filter(Boolean).map(window=>(ms(window.resetsAt) ?? ms(window.checkedAt))-length));
    let times=null;
    try {times=await events(since);} catch {}
    const window=signedOut?null:estimateWindow({id,name,def,...good,events:times,now,plan:{detected:source.plan,configured:config.providers?.[id]?.plan}});
    if(window)made.push(window);
    else if(times)counts.push({bucket:def.bucket,window:def.window,durationMinutes:def.durationMinutes,
      count:times.filter(at=>at>now-length && at<=now).length,checkedAt:new Date(now).toISOString(),seen:good.last!==null});
  }
  const windows=[...kept.map(window=>({...window,source:'live'})),...made].sort((a,b)=>a.durationMinutes-b.durationMinutes);
  const advice=!unread || !wanted.length?null:signedOut?strings.counts.signIn:next ?? (windows.length || counts.length?null:strings.counts.trying);
  source={...source,windows,...(unread?{unread:true}:{}),...(canRead?{}:{canRead}),...(counts.length?{counts}:{}),...(advice?{next:advice}:{})};
  if(!windows.length)return source;
  // The source is as new as its newest window, which is now for an estimate with nothing live beside it.
  const newest=Math.max(...(kept.length?kept:made).map(window=>ms(window.checkedAt)));
  const status=kept.length && ['ok','stale'].includes(source.status)?source.status:readingFresh(newest,now)?'ok':'stale';
  return {...source,status,checkedAt:new Date(newest).toISOString()};
}
