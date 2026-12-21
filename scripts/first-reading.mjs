// The first reading of each provider's limits: the one setup takes, and the sooner retries when a first read fails.
import path from 'node:path';
import {readFile} from 'node:fs/promises';
import {withCycleDeadline} from '../lib/cycle-processes.mjs';
import {privateFolder} from '../lib/private-folder.mjs';
import {withRunLock} from '../lib/run-lock.mjs';
import {writeJsonAtomic} from '../lib/atomic-file.mjs';
import {ENGINE_VIEW} from '../lib/combine.mjs';
import {countNote,countText} from '../lib/limit-counts.mjs';
import {windowLabel} from '../lib/panel-data.mjs';
import {TIME_ZONE} from '../lib/timezone.mjs';
import strings from '../lib/strings.json' with {type:'json'};
import {loadAdapters,providerContext,readEveryProvider} from './providers/index.mjs';
import {neverRead} from './provider-estimate.mjs';

export const FIRST_READING_MS=45000;
export const RETRY_MS=60000;
export const MAX_TRIES=3;
// The apps and the Linux timer run a tick this often anyway.
const TICK_MS=5*60000;
const TRIES_FILE='first_tries.json';

/** What one provider's reading came to, as one plain line. */
export function providerLine(name,source,host) {
  const say=text=>`${name}: ${text}`;
  if(source.status==='off')return say('off in the settings');
  if(source.status==='not-connected')return say('not set up on this computer');
  const used=row=>`${windowLabel(row.durationMinutes)} ${row.source==='estimated'?'about ':''}${Math.round(100-row.remainingPercent)}% used`;
  const live=source.windows.filter(row=>row.source!=='estimated'),estimated=source.windows.filter(row=>row.source==='estimated');
  const counts=source.counts ?? [];
  const parts=[
    live.length?`${source.status==='ok'?'read live':'last reading'}, ${live.map(used).join(', ')}`:null,
    estimated.length?`estimated, ${estimated.map(used).join(', ')}`:null,
    counts.length?`counted, ${counts.map(row=>`${windowLabel(row.durationMinutes)} ${countText(row)}`).join(', ')} ${countNote({...counts[0],hosts:[host]},{here:host})}`:null,
    source.next ?? (source.status==='needs-auth'?strings.counts.signIn:null),
  ].filter(Boolean);
  return say(parts.join('. ') || 'no reading yet, it is tried again when Observatory runs');
}

/**
 * Reads every provider once, under the lock every tick takes, and says what each came to. It stops at `deadlineMs`, with
 * every process it started, and says which providers were not done. The first tick after it keeps what it read.
 * @returns {Promise<string[]>}
 */
export async function firstReading(config,{now=Date.now(),context=providerContext(config,{now,timeZone:TIME_ZONE}),adapters=null,deadlineMs=FIRST_READING_MS}={}) {
  const list=adapters ?? await loadAdapters(),lines=new Map();
  const lock=path.join(await privateFolder(config.dataFolder,'.runtime'),'tick.lock');
  const {busy}=await withRunLock(lock,()=>new Promise((resolve,reject)=>{
    // The cycle's own timer does not keep the process alive, and a read that hangs may not either.
    const awake=setInterval(()=>{},1000),end=settle=>value=>{clearInterval(awake);settle(value);};
    withCycleDeadline(()=>readEveryProvider(context,{adapters:list,done:(adapter,source)=>lines.set(adapter.id,providerLine(adapter.name,source,config.host))}),
      {deadlineMs,onDeadline:end(resolve)}).then(end(resolve),end(reject));
  }));
  if(busy)return ['Observatory is reading right now, so its panel shows the limits first.'];
  return list.map(adapter=>lines.get(adapter.id) ?? `${adapter.name}: still reading, it shows once Observatory has run`);
}

/**
 * When to run again sooner than usual: while a provider that is set up has never been read live, a few times, a minute
 * apart, and never before that provider's own next attempt (`nextAttemptAt`). Null for the usual time.
 * @param {any} config @param {any} data the snapshot this tick collected @returns {Promise<string|null>}
 */
export async function nextRetry(config,data,{now=Date.now()}={}) {
  const sources={...data?.providerLimits,...Object.fromEntries(Object.entries(ENGINE_VIEW).map(([id,key])=>[id,data?.[key]]))};
  const waiting=[];
  for(const [id,source] of Object.entries(sources)) {
    if(!['ok','stale','unavailable'].includes(source?.status) || (source.windows ?? []).some(window=>window.source!=='estimated'))continue;
    // Nothing on this computer can read it, or the tool answered that there is no such limit.
    if(source.canRead===false || source.notReported?.length)continue;
    const at=Math.max(now+RETRY_MS,Date.parse(source.nextAttemptAt) || 0);
    if(at<now+TICK_MS && await neverRead(config.dataFolder,id))waiting.push({id,at});
  }
  if(!waiting.length)return null;
  const file=path.join(await privateFolder(config.dataFolder,'private-providers'),TRIES_FILE);
  let tries={};
  try {tries=JSON.parse(await readFile(file,'utf8')) ?? {};} catch {}
  const due=waiting.filter(({id})=>!(tries[id]>=MAX_TRIES));
  if(!due.length)return null;
  // Only a provider the next run can try uses up a try.
  const soonest=Math.min(...due.map(({at})=>at));
  await writeJsonAtomic(file,{...tries,...Object.fromEntries(due.filter(({at})=>at<=soonest).map(({id})=>[id,(tries[id] ?? 0)+1]))});
  return new Date(soonest).toISOString();
}
