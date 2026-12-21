// Which Claude Code sessions are in the middle of a turn right now, from the small file each running Claude Code
// process keeps in <Claude folder>/sessions/<pid>.json (the terminal app and the desktop app's Code sessions both
// write one). A turn waiting on a long tool call or on a subagent writes nothing to its transcript for minutes, but
// its process still says busy. Only the session id, the status, the process id and the file's two times are read;
// the folder, the session's name and anything else in the file stay here.
import {lstat,open,readdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import {promisify} from 'node:util';
import path from 'node:path';
import {execFile} from '../lib/cycle-processes.mjs';

const run=promisify(execFile);
const MAX_FILES=200;
const MAX_BYTES=16384;
const MAX_PID=0x7fffffff;
const SESSION_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Without the process list, a busy status this old is more likely a process that died and a number reused since.
export const BUSY_UNCHECKED_MS=2*3600000;
// `ps -o lstart=` counts whole seconds, and the file's times are taken a moment after the process starts.
const START_SLACK_MS=2000;

// Signal 0 checks that a process with this number exists without touching it. One owned by another account (EPERM)
// is not this account's Claude Code.
export function processAlive(pid) {
  try {process.kill(pid,0);return true;}
  catch {return false;}
}

const time=value=>Number.isSafeInteger(value) && value>0?value:null;

/** One sessions/<pid>.json file as {pid, id, since} when it says busy, else null. since: when the file says its process started. */
export function busyEntry(raw,file) {
  if(raw===null || typeof raw!=='object' || Array.isArray(raw))return null;
  const pid=raw.pid,id=raw.sessionId;
  if(!Number.isSafeInteger(pid) || pid<=1 || pid>MAX_PID || `${pid}.json`!==file)return null;
  if(typeof id!=='string' || !SESSION_ID.test(id) || raw.status!=='busy')return null;
  const started=time(raw.startedAt),updated=time(raw.statusUpdatedAt);
  if(updated===null)return null;
  return {pid,id:id.toLowerCase(),since:started ?? updated,updated};
}

// `ps -o pid=,lstart=,comm=` lines. The start comes before the name because the name can hold spaces.
export function parseProcessStarts(text) {
  const rows=new Map();
  for(const line of String(text).split('\n')) {
    const match=/^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/.exec(line);
    if(!match)continue;
    const started=Date.parse(match[2]);
    if(Number.isFinite(started))rows.set(Number(match[1]),{started,name:path.posix.basename(match[3])});
  }
  return rows;
}

/** Each pid's start time and executable name, or null when the list could not be read. One `ps` for every pid. */
export async function processStarts(pids,{exec=run,platform=process.platform}={}) {
  if(!pids.length)return new Map();
  if(platform==='win32')return null;
  try {
    const {stdout}=await exec('ps',['-p',pids.join(','),'-o','pid=,lstart=,comm='],{timeout:5000,env:{...process.env,LC_ALL:'C',LANG:'C'}});
    return parseProcessStarts(stdout);
  } catch(error) {
    // ps exits 1 when none of the pids exist, which is an answer, not a failure.
    return typeof error?.stdout==='string' && error.code===1?parseProcessStarts(error.stdout):null;
  }
}

/**
 * Whether the process a busy file names is still the one that wrote it: a live process named claude that started no
 * later than the file says. Without the process list, a status older than BUSY_UNCHECKED_MS is refused.
 */
export function sameProcess(entry,starts,{now=Date.now(),alive=processAlive}={}) {
  if(!alive(entry.pid))return false;
  if(starts===null)return now-entry.updated<=BUSY_UNCHECKED_MS;
  const found=starts.get(entry.pid);
  return Boolean(found) && found.name==='claude' && found.started<=entry.since+START_SLACK_MS;
}

async function smallJson(file) {
  const before=await lstat(file);
  if(!before.isFile() || before.size>MAX_BYTES)return null;
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW ?? 0)|(constants.O_NONBLOCK ?? 0));
  try {
    const info=await handle.stat();
    if(!info.isFile() || info.size>MAX_BYTES || info.dev!==before.dev || info.ino!==before.ino)return null;
    return JSON.parse(await handle.readFile('utf8'));
  } finally {await handle.close();}
}

/**
 * @param {string|null} claudeFolder the Claude Code folder (~/.claude, or CLAUDE_CONFIG_DIR)
 * @returns {Promise<Set<string>|null>} busy session ids, or null when the folder could not be read
 */
export async function readBusyClaudeSessions(claudeFolder,{alive=processAlive,starts=processStarts,now=Date.now()}={}) {
  if(typeof claudeFolder!=='string' || !path.isAbsolute(claudeFolder))return null;
  const folder=path.join(claudeFolder,'sessions');
  let names;
  try {
    // A link here could point the reader anywhere.
    const info=await lstat(folder);
    if(info.isSymbolicLink() || !info.isDirectory())return null;
    names=(await readdir(folder)).filter(name=>/^\d{1,10}\.json$/.test(name)).slice(0,MAX_FILES);
  } catch(error) {return error?.code==='ENOENT'?new Set():null;}
  const entries=[];
  for(const name of names) {
    try {
      const entry=busyEntry(await smallJson(path.join(folder,name)),name);
      if(entry)entries.push(entry);
    } catch {}
  }
  let list=null;
  try {list=await starts(entries.map(entry=>entry.pid));} catch {list=null;}
  return new Set(entries.filter(entry=>sameProcess(entry,list,{now,alive})).map(entry=>entry.id));
}
