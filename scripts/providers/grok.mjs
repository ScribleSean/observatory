// Grok, live from the weekly reading the Grok Bot app keeps on disk. The provider has one weekly pool and no 5-hour
// window. Once that reading's week is over, requests in the local request log carry it forward.
import {stat} from 'node:fs/promises';
import {readGrokUsage,readWeeklyUsage,requestTimesIn} from '../grok-usage.mjs';
import {fillWindows,neverRead} from '../provider-estimate.mjs';

const EXPECT=[{bucket:'grok',window:'weekly',durationMinutes:10080}];

export const adapter={id:'grok',name:'Grok',setting:'grokLimits',
  async read(ctx) {
    const {config,now,timeZone}=ctx,{appFolder=null,requestLog=null}=config.grok ?? {};
    const source=await readGrokUsage({appFolder,requestLog,now,timeZone});
    if(source.status==='not-connected')return source;
    // With the app closed for a while, its last reading is dated, then carried forward by the requests since.
    const reading=!source.windows.length && appFolder?await readWeeklyUsage(appFolder).catch(()=>null):null;
    const {requests}=source;
    const found=appFolder!==null && await stat(appFolder).then(()=>true,()=>false);
    if(source.status==='unavailable' && !found && !requestLog && await neverRead(config.dataFolder,'grok'))return {...source,status:'not-connected'};
    // The app answered, and this account has no weekly limit.
    if(reading && !reading.windows.length)return {...source,notReported:['weekly']};
    return fillWindows(ctx,adapter,reading?.windows.length?{provider:'Grok',scope:'account',status:'stale',...reading,...(requests?{requests}:{})}:source,
      {expect:EXPECT,next:found?'Open Grok Bot once to read this limit':'Set grok.appFolder to read this limit',canRead:found,events:async since=>requestLog?requestTimesIn(requestLog,since):null});
  }};
