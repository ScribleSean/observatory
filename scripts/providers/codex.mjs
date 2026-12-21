// Codex, live from the Codex client. When the client cannot answer, the rate limits Codex itself recorded in its
// newest session log are the last live reading.
import {open,readdir,stat} from 'node:fs/promises';
import path from 'node:path';
import {collectQuota,findCodexExecutable} from '../collect-quota.mjs';
import {findWindowsQuotaClient,readWindowsQuotaSnapshot} from '../windows-quota.mjs';
import {fillWindows,neverRead} from '../provider-estimate.mjs';
import {requestTimes} from '../provider-events.mjs';

const EXPECT=[{bucket:'codex',window:'primary',durationMinutes:300},{bucket:'codex',window:'secondary',durationMinutes:10080}];
const LOGS_READ=5,TAIL_BYTES=2*1024*1024;

/** The rate limits of one session log line, as limit windows, or null. */
export function recordedLimits(line) {
  let row;
  try {row=JSON.parse(line);} catch {return null;}
  const limits=row?.payload?.rate_limits,at=Date.parse(row?.timestamp);
  if(!limits || typeof limits!=='object' || !Number.isFinite(at) || !['codex',undefined,null].includes(limits.limit_id))return null;
  const windows=['primary','secondary'].flatMap(window=>{
    const value=limits[window],used=value?.used_percent,minutes=value?.window_minutes,resets=value?.resets_at;
    if(typeof used!=='number' || !(used>=0 && used<=100) || !Number.isSafeInteger(minutes) || minutes<=0 || !Number.isSafeInteger(resets) || resets<=0 || resets>8640000000000)return [];
    return [{bucket:'codex',window,durationMinutes:minutes,remainingPercent:Math.round((100-used)*10)/10,
      resetsAt:new Date(resets*1000).toISOString(),checkedAt:new Date(at).toISOString()}];
  });
  return windows.length?{checkedAt:new Date(at).toISOString(),windows}:null;
}

async function newestRecorded(folder) {
  // Log names start with their date and time, so the last names are the newest.
  const files=(await readdir(folder,{recursive:true})).filter(file=>/rollout-[^/\\]*\.jsonl$/.test(file)).sort((a,b)=>a.localeCompare(b)).slice(-LOGS_READ).reverse();
  let best=null;
  for(const file of files) {
    const handle=await open(path.join(folder,file),'r');
    try {
      const {size}=await handle.stat(),length=Math.min(size,TAIL_BYTES),buffer=Buffer.alloc(length);
      await handle.read(buffer,0,length,size-length);
      for(const line of buffer.toString('utf8').split('\n').reverse()) {
        const found=line.includes('"rate_limits"')?recordedLimits(line):null;
        if(!found)continue;
        if(!best || found.checkedAt>best.checkedAt)best=found;
        break;
      }
    } finally {await handle.close();}
  }
  return best;
}

export const adapter={id:'codex',name:'Codex',setting:'codexLimits',
  async read(ctx,{quota=collectQuota,find=null}={}) {
    const {config,home,environment}=ctx;
    const resolveExecutable=find ?? (config.platform==='windows'?()=>findWindowsQuotaClient({configured:config.codexPath})
      :()=>findCodexExecutable({runtime:config.dataFolder,configured:config.codexPath}));
    let source=await quota(config.dataFolder,config.platform!=='windows'
      ?{enabled:true,resolveExecutable}
      :{enabled:true,resolveExecutable,readSnapshot:readWindowsQuotaSnapshot});
    const folder=environment.CODEX_HOME || path.join(home,'.codex'),sessions=path.join(folder,'sessions');
    if(source.status!=='ok' && source.status!=='needs-auth') {
      const recorded=await newestRecorded(sessions).catch(()=>null);
      if(recorded && !(Date.parse(source.checkedAt)>=Date.parse(recorded.checkedAt)))source={...source,status:'stale',...recorded};
    }
    // Neither a Codex folder nor a client: Codex is not on this computer.
    const missing=source.status==='unavailable' && !source.windows?.length && await neverRead(config.dataFolder,'codex') &&
      !await resolveExecutable().then(()=>true,()=>false);
    if(missing && !await stat(folder).then(()=>true,()=>false))return {...source,status:'not-connected',windows:[]};
    return fillWindows(ctx,adapter,source,{expect:EXPECT,onlySeen:true,next:missing?'Install Codex to read this limit':null,canRead:!missing,events:since=>requestTimes({folders:[sessions],name:/\.jsonl$/,
      line:'"user_message"',request:row=>row.type==='event_msg' && row.payload?.type==='user_message',time:'timestamp',since})});
  }};
