import {rm} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {withCycleDeadline} from '../lib/cycle-processes.mjs';
import {loadConfig} from '../lib/config.mjs';
import {privateFolder} from '../lib/private-folder.mjs';
import {withRunLock} from '../lib/run-lock.mjs';
import {writeJsonAtomic} from '../lib/atomic-file.mjs';
import {glanceView} from '../lib/glance-view.mjs';
import {TIME_ZONE} from '../lib/timezone.mjs';
import {collect} from './collect.mjs';
import {nextRetry,MAX_TRIES} from './first-reading.mjs';
import {runHub,recombine} from './hub.mjs';
import {runSelfCheck} from './self-check.mjs';
import {archiveReadings,archiveActivityEvents} from './raw-archive.mjs';

// The flags shown in the menu bar and tray: lib/ledger-flags.mjs pools every computer's sessions per tool.
export async function glanceFlags(combined) {
  try {
    const {snapshotFlags}=await import('../lib/ledger-flags.mjs');
    return snapshotFlags(combined);
  } catch {return null;}
}

// The menu bar and tray apps draw public/local/glance.json and nothing else. When it cannot be made, the old
// file is removed so the apps fall back to combined.json rather than show an older glance.
// retryAt: when the app should run the next tick, when that is sooner than usual.
export async function writeGlance(config,combined,{now=Date.now(),flags=glanceFlags,retryAt=null}={}) {
  const file=path.join(await privateFolder(config.dataFolder,'public','local'),'glance.json');
  try {
    const timeZone=combined.view?.timezone ?? TIME_ZONE;
    const view=glanceView(combined,{now,timeZone,flags:await flags(combined,{now,timeZone}),settings:{titles:config.sessions?.titles!==false,accent:config.glance?.accent===true,host:config.host}});
    await writeJsonAtomic(file,retryAt?{...view,retryAt}:view);
    return 'ok';
  } catch(error) {
    await rm(file,{force:true});
    return error.message;
  }
}

// The readings to keep for good after a tick: this computer's own snapshot as it was collected and, on the hub,
// every other computer's snapshot it read just now. A copy carried from an earlier tick adds nothing new.
export function archivedSnapshots(config,own,combined) {
  const list=own?[{host:config.host,snapshot:own}]:[];
  if(config.role==='hub')for(const spoke of combined?.hub?.spokes ?? [])
    if(spoke.pull==='ok' && combined.snapshots?.[spoke.host])list.push({host:spoke.host,snapshot:combined.snapshots[spoke.host]});
  return list;
}

export async function tick(config,{collectStep=collect,hubStep=runHub,spokeStep=recombine,glanceStep=writeGlance,checkStep=runSelfCheck,archiveStep=archiveReadings,eventsStep=archiveActivityEvents,retryStep=nextRetry}={}) {
  const lockFolder=await privateFolder(config.dataFolder,'.runtime');
  return withRunLock(path.join(lockFolder,'tick.lock'),async()=>{
    const result={role:config.role,collect:'ok'};
    let own=null;
    try {const collected=await collectStep(config);result.sources=collected.status;own=collected.data ?? null;}
    catch(error) {result.collect=error.message;}
    const combined=config.role==='hub'?await hubStep(config):await spokeStep(config);
    result.combined=combined.generatedAt;
    result.title=combined.glance.title;
    let retryAt=null;
    try {retryAt=await retryStep(config,own);} catch {}
    if(retryAt)result.retryAt=retryAt;
    result.glance=await glanceStep(config,combined,{retryAt});
    if(combined.hub?.spokes)result.spokes=combined.hub.spokes;
    // Neither step can stop the tick: each reports its own failure.
    try {result.archived=await archiveStep(config,archivedSnapshots(config,own,combined));}
    catch(error) {result.archived=error.message;}
    try {const events=await eventsStep(config);if(events!==null)result.archivedEvents=events;}
    catch(error) {result.archivedEvents=error.message;}
    // The hub sees every computer, so it alone checks what reads Unknown or stale.
    if(config.role==='hub') {
      try {result.selfCheck=await checkStep(config,combined);}
      catch(error) {result.selfCheck=error.message;}
    }
    return result;
  });
}

export const TICK_DEADLINE_MS=4*60000;

// The apps read retryAt from glance.json. On Linux nothing does, so this process waits for it, without the lock.
export async function runTicks(config,run,{sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now}={}) {
  let outcome=await run(config);
  for(let retry=0;retry<MAX_TRIES && config.platform==='linux' && outcome.value?.retryAt;retry++) {
    await sleep(Math.max(0,Date.parse(outcome.value.retryAt)-now()));
    outcome=await run(config);
  }
  return outcome;
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {
    const outcome=await runTicks(await loadConfig(),config=>withCycleDeadline(()=>tick(config),{
      deadlineMs:TICK_DEADLINE_MS,shutdownSignals:['SIGTERM','SIGINT'],onDeadline:()=>{console.error('Tick stopped at its deadline');process.exit(2);},
    }));
    console.log(JSON.stringify(outcome.busy?{busy:true}:outcome.value));
  } catch(error) {
    console.error(`Tick failed: ${error.message}`);
    process.exitCode=1;
  }
}
