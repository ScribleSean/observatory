// Only these values leave the reader: a folder's last name, a short hash of the
// session id, first and last request times, per-model counts, subagent counts
// and a short hash and token count for each subagent.
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {isProtectedFolder} from '../lib/protected-folders.mjs';
import {TIME_ZONE} from '../lib/timezone.mjs';
import {claudeRequest,codexTurn,modelName as sharedModelName} from './sources/usage.mjs';
import {readLines,isCompressed,isTranscript,transcriptBase} from './sources/jsonl.mjs';

export const LIMITS=Object.freeze({maxFiles:5000,maxTotalBytes:2*1024*1024*1024,maxLineBytes:16*1024*1024});
// A file last written before this window cannot hold a request from today.
const WINDOW_MS=26*3600000;
const NAME=/^[\p{L}\p{N}_.+ -]{1,64}$/u;
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);

class Unavailable extends Error {}

export const sessionHash=(provider,id)=>createHash('sha256').update(`${provider}:${id}`).digest('hex').slice(0,10);
export const modelName=sharedModelName;

const formatters=new Map();
export function dayKey(at,timeZone=TIME_ZONE) {
  let formatter=formatters.get(timeZone);
  if(!formatter) {
    formatter=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
    formatters.set(timeZone,formatter);
  }
  return formatter.format(at);
}

// The repository a folder belongs to, by its last name. Worktree folders are
// often named after a branch, so a worktree takes its repository's name: the
// folder above .claude/worktrees, the repository in a Codex log, the folder
// after Conductor's workspaces, or the folder above another worktrees folder.
// A folder named after the session's branch has the branch removed. The home
// folder is "~" and anything above it is left out, so a user name is never a
// project. Temporary folders are one project. Nothing else of the path is kept.
const TEMP=[['tmp'],['private','tmp'],['var','folders'],['private','var','folders']];
const segments=value=>value.replace(/^[\\/]{2}[?.][\\/]/,'').split(/[\\/]+/).filter(part=>part && part!=='.');
const folded=parts=>parts.map(part=>part.toLowerCase());
const startsWith=(parts,prefix)=>prefix.length<=parts.length && prefix.every((part,index)=>parts[index]===part);
const valid=name=>typeof name==='string' && NAME.test(name) && name!=='..'?name:null;
const repositoryName=value=>typeof value==='string'?valid(value.split(/[\\/:]+/).filter(Boolean).at(-1)?.replace(/\.git$/i,'')):null;

export function projectName(cwd,home='',{repository=null,branch=null}={}) {
  if(typeof cwd!=='string' || !(path.posix.isAbsolute(cwd) || path.win32.isAbsolute(cwd)))return null;
  const parts=segments(cwd),lower=folded(parts);
  const homeParts=typeof home==='string' && home?folded(segments(home)):null;
  if(TEMP.some(prefix=>startsWith(lower,prefix)) ||
    lower.some((part,index)=>part==='appdata' && lower[index+1]==='local' && lower[index+2]==='temp'))return 'temp';
  let folder=parts;
  const tree=lower.findIndex(part=>part==='worktrees' || part==='.worktrees');
  const conductor=lower.findIndex((part,index)=>part==='workspaces' && lower[index-1]==='conductor');
  if(tree>0 && lower[tree-1]==='.claude')folder=parts.slice(0,tree-1);
  else if(tree>=0) {
    const named=repositoryName(repository);
    if(named)return named;
    // Codex keeps worktrees as .codex/worktrees/<id>/<repository>.
    if(lower[tree-1]==='.codex')folder=tree+2<parts.length?parts.slice(0,tree+3):[];
    else folder=parts.slice(0,tree);
  } else if(conductor>=0)folder=conductor+1<parts.length?parts.slice(0,conductor+2):[];
  if(!folder.length)return null;
  const lowerFolder=folded(folder);
  if(homeParts) {
    if(lowerFolder.length===homeParts.length && startsWith(homeParts,lowerFolder))return '~';
    if(startsWith(homeParts,lowerFolder))return null;
  }
  let name=folder.at(-1);
  const slug=typeof branch==='string'?branch.split('/').filter(Boolean).at(-1)?.toLowerCase():null;
  if(folder===parts && slug && !['main','master','head','trunk','develop'].includes(slug)) {
    const lowerName=name.toLowerCase();
    if(lowerName===slug)return null;
    const cut=lowerName.length-slug.length-1;
    if(cut>0 && lowerName.endsWith(slug) && '-_. '.includes(lowerName[cut]))name=name.slice(0,cut);
  }
  return valid(name || null);
}

// The nearest folder at or above cwd that holds a .git entry, so a subfolder
// counts as its repository. The home folder and anything above it are never
// a repository here, so a dotfiles repository at home does not take every folder.
export function repositoryRoot(cwd,home='',platform=process.platform) {
  if(typeof cwd!=='string' || !path.isAbsolute(cwd))return null;
  const stop=typeof home==='string' && home?path.resolve(home):null;
  let folder=path.resolve(cwd);
  if(stop && !folder.toLowerCase().startsWith(stop.toLowerCase()+path.sep))return null;
  // Looking for .git inside Documents, Desktop or Downloads makes macOS ask for access.
  if(isProtectedFolder(folder,stop ?? undefined,platform))return null;
  for(;;) {
    const parent=path.dirname(folder);
    if(parent===folder || folder===stop)return null;
    if(fs.existsSync(path.join(folder,'.git')))return folder;
    folder=parent;
  }
}

function namer(home) {
  const cache=new Map();
  return (cwd,options)=>{
    if(typeof cwd!=='string')return projectName(cwd,home,options);
    if(!cache.has(cwd))cache.set(cwd,repositoryRoot(cwd,home) ?? cwd);
    return projectName(cache.get(cwd),home,options);
  };
}

// A Codex log is named rollout-<time>-<thread id>.jsonl, or .jsonl.zst once Codex has compressed it.
const THREAD=/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i;

async function files(root,since,limits,budget={files:0,bytes:0},byThread=null) {
  const found=[];
  const walk=async folder=>{
    let entries;
    try {entries=await fs.promises.readdir(folder,{withFileTypes:true});}
    catch(error) {if(error.code==='ENOENT')return;throw error;}
    for(const entry of entries) {
      const full=path.join(folder,entry.name);
      if(entry.isSymbolicLink())continue;
      if(entry.isDirectory()) {await walk(full);continue;}
      if(!entry.isFile() || !isTranscript(entry.name))continue;
      const thread=byThread && THREAD.exec(entry.name)?.[1].toLowerCase();
      if(thread && !byThread.has(thread))byThread.set(thread,full);
      let info;
      try {info=await fs.promises.stat(full);}
      catch(error) {if(error.code==='ENOENT')continue;throw error;}
      if(info.mtimeMs<since)continue;
      budget.files+=1;
      budget.bytes+=info.size;
      found.push(full);
      if(budget.files>limits.maxFiles || budget.bytes>limits.maxTotalBytes)throw new Unavailable();
    }
  };
  await walk(root);
  return found.sort((a,b)=>a.localeCompare(b));
}

// A line over maxLineBytes is skipped, not parsed. None of the events read here is that long.
async function lines(file,limits,keep,each) {
  const take=line=>{
    if(line.length>limits.maxLineBytes || !keep(line))return;
    let event;
    try {event=JSON.parse(line);} catch {return;}
    if(object(event))each(event);
  };
  // A compressed log is read whole through the shared stream reader, which skips a line over the cap itself.
  if(isCompressed(file)) {await readLines(file,{raw:true,maxLineBytes:limits.maxLineBytes},bytes=>take(bytes.toString('utf8')));return;}
  let input;
  try {input=fs.createReadStream(file);await new Promise((resolve,reject)=>input.once('open',resolve).once('error',reject));}
  catch(error) {input?.destroy();if(error.code==='ENOENT')return;throw error;}
  const reader=readline.createInterface({input,crlfDelay:Infinity});
  try {
    for await (const line of reader)take(line);
  } finally {reader.close();input.destroy();}
}

function sessions() {
  const map=new Map();
  return {
    add({provider,id,project,at,model,values,subagent,agent=null}) {
      const key=JSON.stringify([provider,id,project?.toLowerCase() ?? null]);
      let row=map.get(key);
      if(!row) {row={provider,id,project,start:at,end:at,subagentTokens:0,agents:new Map(),models:new Map()};map.set(key,row);}
      row.start=Math.min(row.start,at);
      row.end=Math.max(row.end,at);
      const total=values.reduce((a,b)=>a+b,0);
      if(subagent===null || row.subagentTokens===null)row.subagentTokens=null;
      else if(subagent)row.subagentTokens+=total;
      if(subagent && agent!==null)row.agents.set(agent,(row.agents.get(agent) ?? 0)+total);
      let counts=row.models.get(model);
      if(!counts) {counts=[0,0,0,0];row.models.set(model,counts);}
      values.forEach((value,index)=>{counts[index]+=value;});
    },
    rows() {
      return [...map.values()].map(row=>({provider:row.provider,id:row.id,project:row.project,
        start:new Date(row.start).toISOString(),end:new Date(row.end).toISOString(),subagentTokens:row.subagentTokens,
        // Each subagent that could be told apart, largest first. One whose turns name no agent is only in the total.
        subagents:[...row.agents].map(([agent,totalTokens])=>({id:sessionHash(row.provider,agent),totalTokens}))
          .sort((a,b)=>b.totalTokens-a.totalTokens || a.id.localeCompare(b.id)),
        models:[...row.models].map(([model,[inputTokens,cacheReadTokens,cacheCreationTokens,outputTokens]])=>({model,
          inputTokens,cacheReadTokens,cacheCreationTokens,outputTokens,totalTokens:inputTokens+cacheReadTokens+cacheCreationTokens+outputTokens}))}));
    },
  };
}

// Claude Code: one request can be written several times as it streams, so the
// largest counts for each message id win. Subagent turns carry
// isSidechain, their parent's sessionId and their own agentId.
async function readClaude(folder,{today,timeZone,since,home,limits}) {
  const requests=new Map(),name=namer(home);
  for(const file of await files(path.join(folder,'projects'),since,limits)) {
    // A subagent file sits in <session id>/subagents/ and belongs to that session,
    // whatever session id its own events carry.
    const inSubagents=path.basename(path.dirname(file))==='subagents';
    const owner=inSubagents?path.basename(path.dirname(path.dirname(file))):null;
    const fallback=transcriptBase(path.basename(file));
    await lines(file,limits,line=>line.includes('"assistant"') && line.includes('"usage"'),event=>{
      const request=claudeRequest(event);
      if(request===null)return;
      if(request==='invalid')throw new Unavailable();
      // Placeholder replies carry no message id and no usage.
      if(request==='empty' || dayKey(request.at,timeZone)!==today)return;
      if(request.invalid)throw new Unavailable();
      const {id:key,at,values,total}=request;
      const prior=requests.get(key);
      if(prior && prior.total>=total)return;
      const id=owner ?? (typeof event.sessionId==='string' && event.sessionId?event.sessionId:fallback);
      requests.set(key,{total,record:{provider:'claude',id:sessionHash('claude',id),project:name(event.cwd,{branch:event.gitBranch}),
        at:prior?Math.min(prior.record.at,at):at,model:request.model,values,
        subagent:inSubagents || (typeof event.isSidechain==='boolean'?event.isSidechain:null),
        // A subagent file is named agent-<its id>, so a turn without the id falls back to the same value.
        agent:typeof event.agentId==='string' && event.agentId?event.agentId:inSubagents?fallback.replace(/^agent-/,''):null}});
    });
  }
  const result=sessions();
  for(const {record} of requests.values())result.add(record);
  return result.rows();
}

const CODEX_KEEP=line=>line.includes('"session_meta"') || line.includes('"turn_context"') || line.includes('"token_count"') || line.includes('"token_usage_record"');

// Codex: each token_count event carries the running total and the last turn.
// A fork of a thread with legacy history starts with its own session_meta and
// then copies its parent's session_meta and every parent line, stamped with
// the time of the fork. Those copies are the parent's running totals, so they
// are left out, and the parent's log is read for them even when it is old.
// A paginated fork points at its parent and copies nothing, and a resumed
// thread appends to its own log. A repeated time and running total across
// logs is counted once. A thread with a parent is a subagent.
// Codex's request ledger (token_usage_record) has one line per billed request, compaction included, which
// the running totals never show. From a log's first record on, its running totals are not counted, nor one
// from the first record's own turn that was logged a moment before it, as in scripts/sources/codex.mjs
// codexTurns, and a record repeated in another log is counted once.
async function readCodex(folder,{today,timeZone,since,home,limits}) {
  const result=sessions(),seen=new Set(),name=namer(home);
  const roots=['sessions','archived_sessions'].map(name=>path.join(folder,name));
  const found=[],budget={files:0,bytes:0},byThread=new Map();
  for(const root of roots)found.push(...await files(root,since,limits,budget,byThread));
  const inWindow=new Set(found),inherited=new Map();
  const totalsOf=async thread=>{
    const file=byThread.get(thread);
    if(!file)throw new Unavailable();
    if(!inherited.has(file)) {
      if(!inWindow.has(file)) {
        budget.bytes+=(await fs.promises.stat(file)).size;
        if(budget.bytes>limits.maxTotalBytes)throw new Unavailable();
      }
      const totals=new Set();
      await lines(file,limits,line=>line.includes('"token_count"'),event=>{
        if(event.type==='event_msg' && object(event.payload) && event.payload.type==='token_count' && object(event.payload.info) &&
          object(event.payload.info.total_token_usage))totals.add(JSON.stringify(event.payload.info.total_token_usage));
      });
      inherited.set(file,totals);
    }
    return inherited.get(file);
  };
  for(const file of found) {
    let id=transcriptBase(path.basename(file)),project=null,repository=null,branch=null,model='unknown',subagent=null,agent=null,prior=null;
    let started=false,copiedFrom=null,ledgerStart=Infinity,ledgerTurn=null,turn=null;
    const pending=[];
    await lines(file,limits,CODEX_KEEP,event=>{
      const payload=object(event.payload)?event.payload:{};
      if(event.type==='session_meta') {
        // A later session_meta is a parent's, copied in by a fork.
        if(started) {
          if(copiedFrom===null)copiedFrom=typeof payload.id==='string'?payload.id.toLowerCase():'';
          return;
        }
        started=true;
        if(typeof payload.id==='string' && payload.id)id=payload.id;
        repository=object(payload.git) && typeof payload.git.repository_url==='string'?payload.git.repository_url:null;
        branch=object(payload.git) && typeof payload.git.branch==='string'?payload.git.branch:null;
        project=name(payload.cwd,{repository,branch});
        const parent=typeof payload.parent_thread_id==='string' && payload.parent_thread_id?payload.parent_thread_id:null;
        subagent=parent!==null || (object(payload.source) && Object.hasOwn(payload.source,'subagent')) || payload.thread_source==='subagent';
        if(parent) {agent=id;id=parent;}
        return;
      }
      if(event.type==='turn_context') {
        model=modelName(payload.model);
        if(typeof payload.turn_id==='string')turn=payload.turn_id;
        if(typeof payload.cwd==='string')project=name(payload.cwd,{repository,branch});
        return;
      }
      if(event.type==='token_usage_record') {
        if(typeof payload.response_id!=='string' || !payload.response_id || !object(payload.usage))return;
        const at=Date.parse(event.timestamp);
        if(!Number.isFinite(at))throw new Unavailable();
        if(at<ledgerStart) {ledgerStart=at;ledgerTurn=typeof payload.turn_id==='string'?payload.turn_id:null;}
        if(dayKey(at,timeZone)!==today)return;
        const identity=`r:${payload.response_id}`;
        if(seen.has(identity))return;
        seen.add(identity);
        const values=codexTurn(payload.usage);
        if(values==='invalid')throw new Unavailable();
        if(values==='empty')return;
        pending.push({running:identity,ledger:true,record:{provider:'codex',id:sessionHash('codex',id),project,at,model,values,subagent,agent}});
        return;
      }
      if(event.type!=='event_msg' || payload.type!=='token_count' || !object(payload.info))return;
      const total=payload.info.total_token_usage,last=payload.info.last_token_usage;
      if(!object(total))return;
      const running=JSON.stringify(total);
      if(running===prior)return;
      prior=running;
      const at=Date.parse(event.timestamp);
      if(!Number.isFinite(at))throw new Unavailable();
      if(dayKey(at,timeZone)!==today)return;
      const identity=JSON.stringify([event.timestamp,running]);
      if(seen.has(identity))return;
      seen.add(identity);
      if(!object(last)) {if(Object.values(total).some(value=>typeof value==='number' && value>0))throw new Unavailable();return;}
      const values=codexTurn(last);
      if(values==='invalid')throw new Unavailable();
      if(values==='empty')return;
      pending.push({running,turn,record:{provider:'codex',id:sessionHash('codex',id),project,at,model,values,subagent,agent}});
    });
    // Copies whose parent log cannot be found cannot be told apart, so the day is Unknown.
    const copies=copiedFrom===null || !pending.length?new Set():await totalsOf(copiedFrom);
    // A running total from the turn of the first record is that record's request, even when it was logged first.
    for(const {running,ledger,turn:from,record} of pending)
      if(!copies.has(running) && (ledger || (record.at<ledgerStart && (ledgerTurn===null || from!==ledgerTurn))))result.add(record);
  }
  return result.rows();
}

export async function collectProjectTokens({claudeFolder=null,codexFolder=null,now=new Date(),timeZone=TIME_ZONE,home='',limits={}}={}) {
  const options={today:dayKey(now,timeZone),timeZone,since:now.getTime()-WINDOW_MS,home,limits:{...LIMITS,...limits}};
  const read=async(folder,reader)=>{
    if(folder===null)return null;
    try {
      if(!(await fs.promises.stat(folder)).isDirectory())return {status:'unavailable'};
      return {status:'ok',sessions:await reader(folder,options)};
    } catch {return {status:'unavailable'};}
  };
  const [claude,codex]=await Promise.all([read(claudeFolder,readClaude),read(codexFolder,readCodex)]);
  return {date:options.today,timeZone,providers:{...(claude?{claude}:{}),...(codex?{codex}:{})}};
}
