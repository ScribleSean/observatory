// Claude, live from Claude Code's own /usage command and the copy of it Claude Code keeps.
import path from 'node:path';
import {claudeEnvironment} from '../../lib/claude-env.mjs';
import {readClaudeLimits,readUsageCache,ensureClaudeLimitsFolder,withinTime} from '../claude-limits.mjs';
import {fillWindows} from '../provider-estimate.mjs';
import {requestTimes} from '../provider-events.mjs';

const EXPECT=[{bucket:'claude',window:'five_hour',durationMinutes:300},{bucket:'claude',window:'seven_day',durationMinutes:10080}];

export const adapter={id:'claude',name:'Claude',setting:'claudeLimits',
  async read(ctx) {
    const {config,home,environment}=ctx;
    await ensureClaudeLimitsFolder(config.dataFolder);
    const own=claudeEnvironment(config);
    const source=await withinTime(readClaudeLimits(config.dataFolder,{enabled:true,environment:own,readCache:()=>readUsageCache(own)}),20000);
    const folder=environment.CLAUDE_CONFIG_DIR || path.join(home,'.claude');
    return fillWindows(ctx,adapter,source,{expect:EXPECT,events:since=>requestTimes({folders:[path.join(folder,'projects')],name:/\.jsonl$/,
      line:'"assistant"',request:row=>row.type==='assistant',time:'timestamp',since})});
  }};
