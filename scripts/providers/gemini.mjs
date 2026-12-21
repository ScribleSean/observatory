// Gemini, live from the Antigravity CLI's own `agy usage` command, which uses that tool's sign-in. It sends no prompt
// and only prints the limits. Signed out, it prints an error and exits, and requests in the Antigravity transcripts are
// counted instead. It runs on a Mac only, in a sandbox that denies opening a browser or another app, so a read can
// never turn into a sign-in. Elsewhere that has not been checked, so only the transcripts are used.
import {access,stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {devNull} from 'node:os';
import path from 'node:path';
import {isProtectedFolder} from '../../lib/protected-folders.mjs';
import {toolEnvironment} from '../../lib/tool-env.mjs';
import {privateFolder} from '../../lib/private-folder.mjs';
import {runBounded} from '../claude-usage-command.mjs';
import {fillWindows,loadReadings} from '../provider-estimate.mjs';
import {requestTimes} from '../provider-events.mjs';

const WINDOWS={'5h':['five_hour',300],daily:['daily',1440],weekly:['weekly',10080],monthly:['monthly',43200]};
const EXPECT=[{bucket:'gemini',window:'five_hour',durationMinutes:300},{bucket:'gemini',window:'weekly',durationMinutes:10080}];
// With no live reading ever, the only published number is a daily one. Its own two windows are counted beside it.
const EXPECT_UNREAD=[EXPECT[0],{bucket:'gemini',window:'daily',durationMinutes:1440},EXPECT[1]];
const TIMEOUT_MS=25000;
// The usual log goes nowhere, so a reading every few minutes does not fill the tool's log folder.
export const USAGE_ARGUMENTS=Object.freeze(['--log-file',devNull,'usage','--output-format','json']);

const NO_BROWSER='(version 1)(allow default)(deny process-exec* (literal "/usr/bin/open") (literal "/usr/bin/osascript"))(deny lsopen)';

/** How the usage command is started: program, arguments and the whole environment. */
export function usageCommand(command,config,source) {
  return {file:'/usr/bin/sandbox-exec',args:['-p',NO_BROWSER,command,...USAGE_ARGUMENTS],environment:toolEnvironment(config,{source})};
}

/** The Gemini windows of `agy usage --output-format json`. Limits of other companies' models are left out. */
export function parseUsage(text,now) {
  let value;
  try {value=JSON.parse(text);} catch {return null;}
  const groups=value?.status==='SUCCESS' && value.command?.name==='usage'?value.command.data?.groups:null;
  if(!Array.isArray(groups))return null;
  const checkedAt=new Date(now).toISOString(),windows=[];
  for(const bucket of groups.flatMap(group=>Array.isArray(group?.buckets)?group.buckets:[])) {
    const known=Object.hasOwn(WINDOWS,bucket?.window ?? '')?WINDOWS[bucket.window]:null,left=bucket?.remaining_fraction;
    if(!known || !String(bucket.id).startsWith('gemini-') || typeof left!=='number' || !(left>=0 && left<=1) || windows.some(window=>window.window===known[0]))continue;
    // A window nobody has used yet has no reset. One that names a passed reset has started over.
    const reset=Date.parse(bucket.reset_time),ahead=reset>now;
    if(!ahead && left<1 && !(reset<=now))continue;
    windows.push({bucket:'gemini',window:known[0],durationMinutes:known[1],remainingPercent:ahead?Math.round(left*1000)/10:100,
      resetsAt:ahead?new Date(reset).toISOString():null,checkedAt});
  }
  return windows.length?{status:'ok',checkedAt,windows}:null;
}

async function findCommand({config,home,environment}) {
  const configured=config.providers?.gemini?.path;
  let candidates;
  if(configured)candidates=[configured];
  else candidates=[path.join(home,'.local/bin'),'/opt/homebrew/bin','/usr/local/bin',...(environment.PATH ?? '').split(path.delimiter)]
    .filter(folder=>path.isAbsolute(folder) && !isProtectedFolder(folder)).map(folder=>path.join(folder,'agy'));
  for(const file of candidates) {
    try {
      if(!(await stat(file)).isFile())continue;
      await access(file,constants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

export const adapter={id:'gemini',name:'Gemini',
  async read(ctx,{run=runBounded}={}) {
    const {config,home,environment,now}=ctx;
    const own=path.join(home,'.gemini'),brains=['antigravity-cli','antigravity'].map(name=>path.join(own,name,'brain'));
    // The command runs only where the tool has already been set up, so it never starts a first sign-in.
    const setUp=await stat(path.join(own,'antigravity-cli','cache','onboarding.json')).then(()=>true,()=>false);
    const command=setUp && config.platform==='mac'?await findCommand(ctx):null;
    let live=null;
    if(command) {
      const start=usageCommand(command,config,environment);
      const {output}=await run(start.file,start.args,{cwd:await privateFolder(config.dataFolder,'private-providers'),timeoutMs:TIMEOUT_MS,environment:start.environment,platform:process.platform});
      live=output===null?null:parseUsage(output,now);
    }
    const events=since=>requestTimes({folders:brains,name:/^[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/,
      line:'"PLANNER_RESPONSE"',request:row=>row.type==='PLANNER_RESPONSE',time:'created_at',since});
    const read=live || Object.keys(await loadReadings(config.dataFolder,'gemini')).length>0;
    if(!read && await events(now).catch(()=>null)===null)return {status:'not-connected',windows:[]};
    const next=config.platform!=='mac'?'This limit is read on a Mac only':command?'Run agy once to check its sign-in':'Set up the agy CLI to read this limit';
    return fillWindows(ctx,adapter,live ?? {status:'unavailable',windows:[]},{expect:read?EXPECT:EXPECT_UNREAD,onlySeen:true,events,next});
  }};
