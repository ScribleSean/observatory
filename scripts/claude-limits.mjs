import {lstat,mkdir,open,rename,unlink,writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {readClaudeUsage} from './claude-usage-command.mjs';
import {assertPrivateOwner,assertPrivateRoot} from '../lib/private-folder.mjs';
import {READING_FRESH_MS} from '../lib/freshness.mjs';
import {MODEL_NAME} from '../lib/glance-limits.mjs';

export const CLAUDE_LIMITS_FOLDER='claude-limits';
export const CLAUDE_LIMITS_FILE='limits.json';
const windows={five_hour:300,seven_day:10080};
// Use only grows inside one reset period, so a reading a point or two lower is rounding and the higher one is kept.
// A fall of this many points is the allowance changing (a plan change in the middle of the period), and the new
// reading stands.
export const ALLOWANCE_CHANGE_POINTS=3;

const isObject=value=>value!==null && typeof value==='object' && !Array.isArray(value);

function cleanWindow(raw,observedAt) {
  if(!isObject(raw))return null;
  const used=raw.used_percentage ?? raw.usedPercentage,resets=raw.resets_at ?? raw.resetsAt;
  if(typeof used!=='number' || !Number.isFinite(used) || used<0 || used>100)return null;
  // Nothing used and no reset is a window that has not started.
  if(used===0 && resets==null && ('resets_at' in raw || 'resetsAt' in raw))return {usedPercentage:0,resetsAt:null};
  if(typeof resets!=='number' || !Number.isSafeInteger(Math.round(resets)) || resets<=observedAt || resets>observedAt+8*86400)return null;
  return {usedPercentage:Math.round(used*10)/10,resetsAt:Math.round(resets)};
}

// observed: when the numbers were read from Claude's servers, which is earlier than now when they came from Claude
// Code's own cache.
export function extractClaudeLimits(input,now=Date.now(),observed=now) {
  const observedAt=Math.floor(Math.min(observed,now)/1000);
  if(!isObject(input))return null;
  const record={observedAt,windows:{}};
  for(const name of Object.keys(windows)) {
    const window=cleanWindow(isObject(input.rate_limits)?input.rate_limits[name]:null,observedAt);
    if(window)record.windows[name]={...window,observedAt};
  }
  if(!Object.keys(record.windows).length)return null;
  const missing=cleanNames(input.notReported);
  if(missing)record.notReported={names:missing.filter(name=>!record.windows[name]),observedAt};
  const models=cleanModels(input.models,observedAt,observedAt);
  if(models)record.models=models;
  return record;
}

// Weekly limits for one model family ("Fable"), from the same read.
const MODELS_KEPT=4;
function cleanModels(raw,observedAt,now) {
  if(!Array.isArray(raw))return null;
  const models=[];
  for(const entry of raw) {
    if(!isObject(entry) || typeof entry.name!=='string' || !MODEL_NAME.test(entry.name) || models.some(model=>model.name===entry.name))continue;
    const at=entry.observedAt ?? observedAt;
    if(!Number.isSafeInteger(at) || at<=0 || at>now+60)continue;
    const window=cleanWindow(entry,at);
    if(window)models.push({name:entry.name,...window,observedAt:at});
    if(models.length===MODELS_KEPT)break;
  }
  return models;
}

// Window names the latest usage read left out because the account has no such limit right now.
function cleanNames(raw) {
  if(!Array.isArray(raw) || raw.length>Object.keys(windows).length || !raw.every(name=>Object.hasOwn(windows,name)))return null;
  return [...new Set(raw)];
}

function cleanStored(raw,now) {
  const seconds=Math.floor(now/1000);
  if(!isObject(raw))return null;
  const record={observedAt:0,windows:{}};
  for(const name of Object.keys(windows)) {
    const stored=isObject(raw.windows)?raw.windows[name]:null;
    if(!isObject(stored) || !Number.isSafeInteger(stored.observedAt) || stored.observedAt<=0 || stored.observedAt>seconds+60)continue;
    const window=cleanWindow(stored,stored.observedAt);
    if(!window)continue;
    record.windows[name]={...window,observedAt:stored.observedAt};
    record.observedAt=Math.max(record.observedAt,stored.observedAt);
  }
  if(!Object.keys(record.windows).length)return null;
  const missing=isObject(raw.notReported)?cleanNames(raw.notReported.names):null,at=raw.notReported?.observedAt;
  if(missing && Number.isSafeInteger(at) && at>0 && at<=seconds+60)record.notReported={names:missing,observedAt:at};
  const models=cleanModels(raw.models,null,seconds);
  if(models?.length)record.models=models;
  return record;
}

export function mergeClaudeLimits(previous,next,now=Date.now()) {
  const saved=cleanStored(previous,now);
  if(!next)return saved;
  if(!saved)return next;
  const merged={observedAt:Math.max(saved.observedAt,next.observedAt),windows:{}};
  // The newer of the two lists of windows a read left out. A tie goes to the incoming read.
  const absent=[saved.notReported,next.notReported].filter(Boolean).sort((a,b)=>a.observedAt-b.observedAt).at(-1) ?? null;
  for(const name of Object.keys(windows)) {
    const before=saved.windows[name],after=next.windows[name];
    let kept;
    if(!before || !after)kept=before ?? after;
    // A reading taken earlier than the saved one never replaces it, however late it arrives.
    else if(after.observedAt<before.observedAt)kept=before;
    else {
      const samePeriod=Math.abs(before.resetsAt-after.resetsAt)<=120;
      const late=samePeriod && before.usedPercentage>after.usedPercentage && before.usedPercentage-after.usedPercentage<ALLOWANCE_CHANGE_POINTS;
      // Rounding keeps the higher value, but the window was read just now, so the reading is as new as the later one.
      kept=late ? {...after,usedPercentage:before.usedPercentage} : after;
    }
    // A read that left the window out ends every reading of it taken no later than that read.
    if(kept && !(absent?.names.includes(name) && absent.observedAt>=kept.observedAt))merged.windows[name]=kept;
  }
  // The list keeps only the names no later reading has found.
  if(absent)merged.notReported={...absent,names:absent.names.filter(name=>!merged.windows[name])};
  // Each read lists every model line it saw, so a read at least as new replaces the earlier list. An older read, or
  // one with no list, keeps it.
  const modelsAt=saved.models?.length?Math.max(...saved.models.map(model=>model.observedAt)):-Infinity;
  const models=Array.isArray(next.models) && next.observedAt>=modelsAt?next.models:saved.models;
  if(models?.length)merged.models=models;
  return merged;
}

const folderOf=runtime=>path.join(runtime,CLAUDE_LIMITS_FOLDER);

async function plainText(file,limit) {
  let handle;
  try {
    const before=await lstat(file);
    if(!before.isFile() || before.isSymbolicLink() || before.nlink>1 || before.size>limit)throw Error('Unsafe Claude limits file');
    handle=await open(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info=await handle.stat();
    if(!info.isFile() || info.nlink>1 || info.size>limit || info.dev!==before.dev || info.ino!==before.ino)throw Error('Unsafe Claude limits file');
    // One byte past the size it should have, to see a file that grew while it was read.
    const buffer=Buffer.alloc(Math.min(info.size,limit)+1);
    let size=0;
    while(size<buffer.length) {
      const {bytesRead}=await handle.read(buffer,size,buffer.length-size,null);
      if(!bytesRead)break;
      size+=bytesRead;
    }
    if(size>limit || size>info.size)throw Error('Unsafe Claude limits file');
    return buffer.toString('utf8',0,size);
  } finally {await handle?.close().catch(()=>{});}
}

async function plainFile(file,limit) {
  return JSON.parse(await plainText(file,limit));
}

export async function ensureClaudeLimitsFolder(runtime) {
  if(typeof runtime!=='string' || !path.isAbsolute(runtime))throw Error('Absolute runtime required');
  const folder=folderOf(runtime);
  await mkdir(folder,{recursive:true,mode:0o700});
  await assertPrivateRoot(runtime);
  const info=await lstat(folder);
  if(!info.isDirectory() || info.isSymbolicLink())throw Error('Unsafe Claude limits folder');
  assertPrivateOwner(info,folder);
  return folder;
}

export async function writeJsonAtomic(file,value) {
  const temporary=path.join(path.dirname(file),`.${path.basename(file)}-${randomUUID()}.tmp`);
  try {await writeFile(temporary,JSON.stringify(value),{flag:'wx',mode:0o600});await rename(temporary,file);}
  finally {await unlink(temporary).catch(error=>{if(error.code!=='ENOENT')throw error;});}
}

export async function recordClaudeLimits(runtime,input,now=Date.now(),observed=now) {
  const next=extractClaudeLimits(input,now,observed);
  if(!next)return null;
  const folder=await ensureClaudeLimitsFolder(runtime);
  const file=path.join(folder,CLAUDE_LIMITS_FILE);
  let previous=null;
  try {previous=await plainFile(file,4096);}catch{}
  const merged=mergeClaudeLimits(previous,next,now);
  await writeJsonAtomic(file,merged);
  return merged;
}

const base={provider:'Claude Code',scope:'account'};

export function claudeLimitsSource(stored,{enabled,now=Date.now()}={}) {
  if(!enabled)return {...base,status:'not-connected',windows:[]};
  const record=cleanStored(stored,now);
  const seconds=Math.floor(now/1000);
  if(!record)return {...base,status:'unavailable',windows:[]};
  const missing=record.notReported && (seconds-record.notReported.observedAt)*1000<READING_FRESH_MS?record.notReported:null;
  // A later read that leaves a window out replaces an earlier reading of it.
  // A window that had not started could have by now, so that reading holds only while it is fresh.
  const live=Object.entries(record.windows).filter(([name,window])=>(window.resetsAt===null?(seconds-window.observedAt)*1000<READING_FRESH_MS:window.resetsAt>seconds) &&
    !(missing?.names.includes(name) && missing.observedAt>=window.observedAt));
  if(!live.length)return {...base,status:'unavailable',windows:[]};
  const checked=Math.max(...live.map(([,window])=>window.observedAt));
  const models=(record.models ?? []).filter(model=>model.resetsAt>seconds).map(model=>({name:model.name,usedPercent:model.usedPercentage,
    resetsAt:new Date(model.resetsAt*1000).toISOString(),checkedAt:new Date(model.observedAt*1000).toISOString()}));
  return {...base,status:(seconds-checked)*1000<READING_FRESH_MS?'ok':'stale',checkedAt:new Date(checked*1000).toISOString(),
    ...(missing?.names.length?{notReported:missing.names}:{}),...(models.length?{models}:{}),
    windows:live.map(([name,window])=>({bucket:'claude',window:name,durationMinutes:windows[name],checkedAt:new Date(window.observedAt*1000).toISOString(),
      remainingPercent:Math.round((100-window.usedPercentage)*10)/10,resetsAt:window.resetsAt===null?null:new Date(window.resetsAt*1000).toISOString()}))};
}

// Claude Code keeps the last plan usage it fetched in its global config file, with the time it fetched it, and its
// /usage command prints that copy while it is fresh by Claude Code's own rule. Every Claude Code process refreshes
// the same copy, so it is often newer than Observatory's last read. Only the two windows' numbers, their resets and
// the fetch time leave this function; nothing else in the file is kept.
export const CLAUDE_CONFIG_FILE='.claude.json';
const MAX_CONFIG_BYTES=16*1024*1024;

export function claudeConfigFile(environment=process.env) {
  const folder=environment?.CLAUDE_CONFIG_DIR,home=environment?.HOME ?? environment?.USERPROFILE;
  // Claude Code would read a relative folder against some working folder, so it names no file here.
  if(typeof folder==='string' && folder!=='')return path.isAbsolute(folder)?path.join(folder,CLAUDE_CONFIG_FILE):null;
  return typeof home==='string' && path.isAbsolute(home)?path.join(home,CLAUDE_CONFIG_FILE):null;
}

export function cleanUsageCache(config,now=Date.now()) {
  const cache=isObject(config)?config.cachedUsageUtilization:null;
  if(!isObject(cache) || !isObject(cache.utilization))return null;
  const fetchedAt=cache.fetchedAtMs;
  if(!Number.isSafeInteger(fetchedAt) || fetchedAt<=0 || fetchedAt>now+60000)return null;
  // A copy kept for another account than the one signed in now is not this account's usage.
  const account=isObject(config.oauthAccount)?config.oauthAccount.accountUuid:undefined;
  // Signed out, there is no account for the copy to belong to.
  if(typeof cache.accountUuid==='string' && cache.accountUuid!==account)return null;
  const rate_limits={};
  for(const name of Object.keys(windows)) {
    const raw=cache.utilization[name];
    if(!isObject(raw))continue;
    const used=typeof raw.utilization_precise==='number'?raw.utilization_precise:raw.utilization;
    const resets=typeof raw.resets_at==='string'?Date.parse(raw.resets_at):NaN;
    if(used===0 && raw.resets_at===null)rate_limits[name]={used_percentage:0,resets_at:null};
    else if(typeof used==='number' && Number.isFinite(used) && Number.isFinite(resets))rate_limits[name]={used_percentage:used,resets_at:Math.round(resets/1000)};
  }
  return Object.keys(rate_limits).length?{fetchedAt,rate_limits}:null;
}

export async function readUsageCache(environment=process.env,now=Date.now()) {
  const file=claudeConfigFile(environment);
  if(!file)return null;
  try {return cleanUsageCache(JSON.parse(await plainText(file,MAX_CONFIG_BYTES)),now);}
  catch {return null;}
}

// The usage command printed the cached copy when every window it printed matches it, so its numbers are as old as
// the copy, not as new as the command.
function printedFromCache(usage,cache) {
  if(!cache)return false;
  const names=Object.keys(usage.rate_limits ?? {});
  return names.length>0 && names.every(name=>{
    const printed=usage.rate_limits[name],cached=cache.rate_limits[name];
    return isObject(printed) && cached && Math.round(cached.used_percentage)===Math.round(printed.used_percentage) &&
      Math.abs(cached.resets_at-printed.resets_at)<=120;
  });
}

// readCache: Claude Code's cached copy of the usage (readUsageCache), or omitted to use the command alone.
export async function readClaudeLimits(runtime,{now=Date.now(),readUsage=readClaudeUsage,readCache=null,enabled=false,environment}={}) {
  if(enabled!==true)return claudeLimitsSource(null,{enabled:false,now});
  let usageCommand='failed';
  try {
    const copy=async()=>{try {return readCache?await readCache():null;} catch {return null;}};
    // The copy before the command is the one it printed when it did not fetch; the copy after is the one it fetched.
    const earlier=await copy();
    const result=await readUsage({cwd:path.join(runtime,CLAUDE_LIMITS_FOLDER),now,...(environment?{environment}:{})});
    const cache=await copy() ?? earlier;
    if(isObject(result) && ['read','not-found','failed','timed-out','unrecognized','signed-out'].includes(result.status)) {
      if(result.status==='read') {
        usageCommand='unrecognized';
        if(isObject(result.usage)) {
          const printed=[cache,earlier].find(copy=>printedFromCache(result.usage,copy));
          const observed=printed?printed.fetchedAt:now;
          usageCommand=await recordClaudeLimits(runtime,{rate_limits:result.usage.rate_limits,notReported:result.usage.notReported,models:result.usage.models},now,observed)?'read':'unrecognized';
        }
      } else if(result.usage===null)usageCommand=result.status;
    }
    // A copy another Claude Code process fetched after the command's reading is the newest number there is.
    if(cache && usageCommand!=='signed-out')await recordClaudeLimits(runtime,{rate_limits:cache.rate_limits},now,cache.fetchedAt).catch(()=>null);
  } catch {usageCommand='failed';}
  let stored=null;
  try {stored=await plainFile(path.join(folderOf(runtime),CLAUDE_LIMITS_FILE),4096);}catch{}
  const source=claudeLimitsSource(stored,{enabled:true,now});
  // Signed out of Claude Code: say so instead of an old or missing reading.
  if(usageCommand==='signed-out' && source.status!=='ok')return {...base,status:'needs-auth',windows:[],usageCommand};
  return {...source,usageCommand};
}

// Keep the timer referenced so pending work cannot let Node exit before the fallback.
export function withinTime(work,milliseconds) {
  let timer;
  const limit=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Timed out')),milliseconds);});
  return Promise.race([Promise.resolve(work),limit]).finally(()=>clearTimeout(timer));
}
