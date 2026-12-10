// Counts Claude Code and Codex tokens per local day straight from the raw logs, with no code
// shared with the readers, so the dashboard's numbers can be checked against it.
// It prints JSON only: per provider and day, total, cache reads and the rest. No text from the logs.
// Runs as a plain script on any computer, also fed on standard input over ssh:
//   node raw-tokens.mjs <timeZone> <days> [cutoffISO] [home]
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import {fileURLToPath} from 'node:url';

const [timeZone='UTC',daysText='8',cutoffText='',homeArg='']=process.argv.slice(2);
const cutoff=cutoffText?Date.parse(cutoffText):Date.now();
const since=cutoff-Number(daysText)*86400000;
const home=homeArg||os.homedir();
const day=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
const dateOf=at=>day.format(new Date(at));

function* files(root,pattern) {
  let entries;
  try {entries=fs.readdirSync(root,{withFileTypes:true});}catch {return;}
  for(const entry of entries) {
    const full=path.join(root,entry.name);
    if(entry.isDirectory())yield* files(full,pattern);
    else if(entry.isFile() && pattern.test(entry.name)) {
      try {if(fs.statSync(full).mtimeMs>=since)yield full;}catch {}
    }
  }
}

function add(days,date,total,cache) {
  const row=days[date] ??= {total:0,cacheRead:0,other:0};
  row.total+=total;row.cacheRead+=cache;row.other+=total-cache;
}

// A finished log may be saved as .jsonl.zst. This script runs alone over ssh, so it cannot use the readers'
// stream reader and decompresses in one call, capped like them. Without zstd it stops rather than count less.
const MAX_ZST_BYTES=4*1024*1024*1024;
// The lines of a log, as split('\n') gives them. A large log cannot become one string, so each line is
// converted on its own.
export function* splitLines(bytes) {
  let start=0;
  for(let end;(end=bytes.indexOf(10,start))!==-1;start=end+1)yield bytes.subarray(start,end).toString('utf8');
  yield bytes.subarray(start).toString('utf8');
}
function lines(file) {
  let bytes;
  try {bytes=fs.readFileSync(file);}catch {return [];}
  if(!file.endsWith('.zst'))return splitLines(bytes);
  if(typeof zlib.zstdDecompressSync!=='function')throw Error('Reading .jsonl.zst needs Node 22.15 or later');
  return splitLines(zlib.zstdDecompressSync(bytes,{maxOutputLength:MAX_ZST_BYTES}));
}

function claude() {
  const days={};
  const seen=new Set();
  for(const file of files(path.join(home,'.claude','projects'),/\.jsonl(\.zst)?$/)) {
    for(const line of lines(file)) {
      if(!line.includes('"usage"'))continue;
      let event;try {event=JSON.parse(line);}catch {continue;}
      const usage=event?.message?.usage;
      if(event?.type!=='assistant' || !usage)continue;
      const at=Date.parse(event.timestamp);
      if(!(at>=since && at<=cutoff))continue;
      const key=`${event.message.id}|${event.requestId}`;
      if(seen.has(key))continue;
      seen.add(key);
      const n=name=>Number.isFinite(usage[name])?usage[name]:0;
      const cache=n('cache_read_input_tokens');
      add(days,dateOf(at),n('input_tokens')+cache+n('cache_creation_input_tokens')+n('output_tokens'),cache);
    }
  }
  return days;
}

// Codex's request ledger (token_usage_record) has one line per billed request, compaction included, which the
// running totals never show. From a log's first record on, its running totals are not counted, nor one from
// the first record's own turn that was logged a moment before it, and a record
// repeated in another log, as a fork's copy, counts once.
function codex() {
  const days={};
  const records=new Set();
  const root=process.env.CODEX_HOME||path.join(home,'.codex');
  const inWindow=at=>at>=since && at<=cutoff;
  for(const folder of ['sessions','archived_sessions']) {
    for(const file of files(path.join(root,folder),/^rollout-.*\.jsonl(\.zst)?$/)) {
      let last=null,start=Infinity,startTurn=null,turn=null;
      const snapshots=[],ledger=[];
      for(const line of lines(file)) {
        if(!line.includes('"token_count"') && !line.includes('"token_usage_record"') && !line.includes('"turn_context"'))continue;
        let event;try {event=JSON.parse(line);}catch {continue;}
        const at=Date.parse(event.timestamp);
        if(event?.type==='turn_context') {
          if(typeof event.payload?.turn_id==='string')turn=event.payload.turn_id;
          continue;
        }
        if(event?.type==='token_usage_record') {
          const id=event.payload?.response_id,usage=event.payload?.usage;
          if(typeof id!=='string' || !usage)continue;
          if(at<start) {start=at;startTurn=typeof event.payload.turn_id==='string'?event.payload.turn_id:null;}
          ledger.push({at,id,total:usage.total_tokens??0,cache:usage.cached_input_tokens??0});
          continue;
        }
        const total=event?.payload?.info?.total_token_usage;
        if(event?.payload?.type!=='token_count' || !total)continue;
        const now={total:total.total_tokens??0,cache:total.cached_input_tokens??0};
        if(last && now.total>=last.total && inWindow(at))snapshots.push({at,turn,total:now.total-last.total,cache:now.cache-last.cache});
        else if(!last && inWindow(at))snapshots.push({at,turn,...now});
        if(at<=cutoff)last=now;
      }
      for(const {at,turn:from,total,cache} of snapshots)if(at<start && (startTurn===null || from!==startTurn))add(days,dateOf(at),total,cache);
      for(const {at,id,total,cache} of ledger) {
        if(records.has(id))continue;
        records.add(id);
        if(inWindow(at))add(days,dateOf(at),total,cache);
      }
    }
  }
  return days;
}

// Run as a script, or fed on standard input, but not when a test imports splitLines.
const main=process.argv[1]==='-'||(process.argv[1]&&fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url)));
if(main)console.log(JSON.stringify({platform:process.platform,timeZone,cutoff:new Date(cutoff).toISOString(),claude:claude(),codex:codex()}));
