// Which Claude Code sessions are in the middle of a turn right now, from the small file each running Claude Code
// process keeps in <Claude folder>/sessions/<pid>.json (the terminal app and the desktop app's Code sessions both
// write one). A turn waiting on a long tool call or on a subagent writes nothing to its transcript for minutes, but
// its process still says busy. Only the session id, the status and the process id are read; the folder, the
// session's name and anything else in the file stay here.
import {lstat,open,readdir} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';

const MAX_FILES=200;
const MAX_BYTES=16384;
const SESSION_ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Signal 0 checks that the process exists without touching it. EPERM means it exists under another account.
export function processAlive(pid) {
  try {process.kill(pid,0);return true;}
  catch(error) {return error?.code==='EPERM';}
}

/** The session id of one sessions/<pid>.json file when its process is alive and busy, else null. */
export function busySession(raw,file,alive=processAlive) {
  if(raw===null || typeof raw!=='object' || Array.isArray(raw))return null;
  const pid=raw.pid,id=raw.sessionId;
  if(!Number.isSafeInteger(pid) || pid<=1 || `${pid}.json`!==file)return null;
  if(typeof id!=='string' || !SESSION_ID.test(id) || raw.status!=='busy')return null;
  return alive(pid)?id.toLowerCase():null;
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
export async function readBusyClaudeSessions(claudeFolder,{alive=processAlive}={}) {
  if(typeof claudeFolder!=='string' || !path.isAbsolute(claudeFolder))return null;
  const folder=path.join(claudeFolder,'sessions');
  let names;
  try {names=(await readdir(folder)).filter(name=>/^\d{1,10}\.json$/.test(name)).slice(0,MAX_FILES);}
  catch(error) {return error?.code==='ENOENT'?new Set():null;}
  const busy=new Set();
  for(const name of names) {
    try {
      const id=busySession(await smallJson(path.join(folder,name)),name,alive);
      if(id)busy.add(id);
    } catch {}
  }
  return busy;
}
