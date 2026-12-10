// The ledger's source adapters, one per coding tool. Adding a tool (Gemini CLI, Cursor) is one new
// file that exports an object of this shape and one line in SOURCES:
//
//   id              ToolId, also the snapshot's `tool`.
//   name            Display name.
//   limitEngine     The forecast engine whose limits this tool spends, or null.
//   configKey       The `sources` setting that turns it on.
//   modelFamily     Model ids this tool runs, for its smallest-model price.
//   autoResume      True when its transcripts say when a limit was hit, so autoResumeUsd is readable.
//   folder(env, home)               Where its transcripts are, or null.
//   rootField       The field of a token root (scripts/token-roots.mjs) that names its folder, for WSL.
//   weeklyReset({claudeLimits, quota})  The weekly limit's reset time in ms, or null.
//   readSessions(folder, {since, cache, home, platform, deadline, maxFiles})  SessionRecord[].
//
// A SessionRecord holds the tool's raw session id (hashed before it leaves the collector), title,
// first and last activity, requests {key, at, model, values: [input, cacheRead, cacheWrite, output],
// agent}, agents {key, kind}, writes {repo, at}, branches {repo, name, at}, retry runs {at, count,
// category}, rate limit and typed prompt times, the live turn state and the repository it ran in.
// Also `origin` ('headless' for a run with no one typing, 'interactive', or null when unknown) and `task`,
// the WorkKind of its first prompt (null when unknown). Only the kind is kept, never the prompt.
// Paths stay inside the collector.
import path from 'node:path';
import {readClaudeSessions,STATE_VERSION as CLAUDE_VERSION,BACKFILL_VERSION as CLAUDE_BACKFILL} from './claude.mjs';
import {readCodexSessions,STATE_VERSION as CODEX_VERSION,BACKFILL_VERSION as CODEX_BACKFILL} from './codex.mjs';
import {openParseCache} from './parse-cache.mjs';
import {MAX_FILES,BACKFILL_MAX_FILES} from './common.mjs';
import {readableRoots} from '../token-roots.mjs';

const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const folderFrom=(variable,fallback)=>(env,home)=>{
  const configured=env[variable];
  if(configured)return path.isAbsolute(configured)?configured:null;
  return home?path.join(home,fallback):null;
};
const resetMs=window=>{const at=Date.parse(window?.resetsAt);return Number.isFinite(at)?at:null;};
const WEEK_MINUTES=7*24*60;

export const claude={id:'claude',name:'Claude Code',limitEngine:'claude',configKey:'claudeCode',modelFamily:/^claude-/,autoResume:true,
  rootField:'claudeFolder',folder:folderFrom('CLAUDE_CONFIG_DIR','.claude'),
  weeklyReset:({claudeLimits})=>resetMs((object(claudeLimits) && Array.isArray(claudeLimits.windows)?claudeLimits.windows:[])
    .find(window=>window?.window==='seven_day')),
  readSessions:readClaudeSessions};

export const codex={id:'codex',name:'Codex',limitEngine:'codex',configKey:'codex',modelFamily:/^gpt-/,autoResume:false,
  rootField:'codexFolder',folder:folderFrom('CODEX_HOME','.codex'),
  weeklyReset:({quota})=>{
    const windows=(object(quota) && Array.isArray(quota.windows)?quota.windows:[]).filter(window=>window?.durationMinutes===WEEK_MINUTES);
    return resetMs(windows.find(window=>window.bucket==='codex') ?? windows[0]);
  },
  readSessions:readCodexSessions};

export const SOURCES=Object.freeze([claude,codex]);
// Each tool's backfill version, by tool id. A tool not named here is at 1.
export const BACKFILL_VERSIONS=Object.freeze({claude:CLAUDE_BACKFILL,codex:CODEX_BACKFILL});
// The cache's own format, then each adapter's state. Version 2 added the file id and fingerprint.
export const CACHE_VERSION=`ledger-2-${CLAUDE_VERSION}-${CODEX_VERSION}`;

// Reads every enabled tool. A tool that fails or runs out of time is 'unavailable', and the cache
// keeps what was read so the next collection goes further. `since` is a time, or an object of times by
// tool id, which reads only the tools it names (the ledger history's backfill, scripts/ledger-store.mjs).
// `roots` are the token roots (scripts/collect.mjs tokenRoots), so a Windows PC also reads its WSL folders.
export async function readLedgerSources({config,env=process.env,home,roots=null,cacheFile=null,since,deadline=Infinity,platform=process.platform,sources=SOURCES,cache=null,saveCache=true}) {
  const store=cache ?? await openParseCache(cacheFile,CACHE_VERSION);
  const tools=[];
  for(const source of sources) {
    if(!config.sources?.[source.configKey])continue;
    const from=object(since)?since[source.id]:since;
    if(object(since) && typeof from!=='number')continue;
    const maxFiles=from===0?BACKFILL_MAX_FILES:MAX_FILES;
    try {
      // With roots (Windows with WSL on), each readable root's folder, read with that root's home. A WSL
      // home is a Linux path. Without roots, the one folder for this computer.
      let places;
      if(roots)places=(await readableRoots(roots,source.rootField)).map(root=>({folder:root[source.rootField],home:root.home,platform:root.optional?'linux':platform}));
      else {
        const folder=source.folder(env,home);
        if(!folder) {tools.push({source,status:'unavailable',sessions:[]});continue;}
        places=[{folder,home,platform}];
      }
      const sessions=[];
      for(const place of places)sessions.push(...await source.readSessions(place.folder,{since:from,cache:store,home:place.home,platform:place.platform,deadline,maxFiles}));
      tools.push({source,status:'ok',sessions});
    } catch(error) {tools.push({source,status:'unavailable',reason:error?.reason ?? 'failed',sessions:[]});}
  }
  if(saveCache)try {await store.save();} catch {}
  return {tools,cache:store,cacheStats:store.stats()};
}
