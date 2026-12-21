// Claude, live from Claude Code's own /usage command and the copy of it Claude Code keeps.
import path from 'node:path';
import {claudeEnvironment} from '../../lib/claude-env.mjs';
import {readClaudeLimits,readUsageCache,ensureClaudeLimitsFolder,claudeLimitsSource,withinTime} from '../claude-limits.mjs';
import {fillWindows,neverRead} from '../provider-estimate.mjs';
import {requestTimes} from '../provider-events.mjs';

const EXPECT=[{bucket:'claude',window:'five_hour',durationMinutes:300},{bucket:'claude',window:'seven_day',durationMinutes:10080}];

export const adapter={id:'claude',name:'Claude',setting:'claudeLimits',
  async read(ctx,{limits=readClaudeLimits}={}) {
    const {config,home,environment}=ctx;
    await ensureClaudeLimitsFolder(config.dataFolder);
    const own=claudeEnvironment(config);
    const source=await withinTime(limits(config.dataFolder,{enabled:true,environment:own,readCache:()=>readUsageCache(own)}),20000)
      .catch(()=>({...claudeLimitsSource(null,{enabled:true}),usageCommand:'timed-out'}));
    const folder=environment.CLAUDE_CONFIG_DIR || path.join(home,'.claude');
    const events=since=>requestTimes({folders:[path.join(folder,'projects')],name:/\.jsonl$/,
      line:'"assistant"',request:row=>row.type==='assistant',time:'timestamp',since});
    const missing=source.usageCommand==='not-found';
    if(missing && !source.windows.length && await neverRead(config.dataFolder,'claude') && await events(ctx.now).catch(()=>null)===null)return {...source,status:'not-connected'};
    return fillWindows(ctx,adapter,source,{expect:EXPECT,next:missing?'Install Claude Code to read this limit':null,canRead:!missing,events});
  }};
