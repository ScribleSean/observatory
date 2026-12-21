// The provider adapters: how Observatory reads each provider's plan limits. One file in this folder is one provider,
// found by listing the folder, so a new provider is one new file and nothing else.
//
// An adapter is an object exported as `adapter`:
//
//   id        Lowercase, also the key the panel and the config file (`providers.<id>`) use.
//   name      Display name.
//   setting   The `sources` key that turns it on, for the providers that have one. Without it the provider is read
//             unless the config says `"providers": {"<id>": {"limits": false}}`.
//   read(ctx) => {status, checkedAt, plan?, windows: [{bucket, window, durationMinutes, remainingPercent, resetsAt,
//             checkedAt, source: 'live' | 'estimated', basis?}]}
//
//   ctx is {config, now, home, environment, timeZone}. `window` is a stable id and `durationMinutes` gives the label.
//   `resetsAt` is null for a window that has not started. `status` is ok, stale, unavailable, needs-auth or
//   not-connected (the provider's tool is not on this computer).
//
// Where an adapter gets its numbers, in order:
//   1. Live, from the provider: its installed tool's own usage command, or a reading that tool left on disk. The tool
//      uses its own sign-in. An adapter reads no credential.
//   2. Estimated, by fillWindows (scripts/provider-estimate.mjs): requests counted in the tool's local logs, scaled
//      from the last live reading or measured against the published limit (scripts/plan-limits.mjs).
// A provider shows the windows it really has. A window its provider does not have is left out, never estimated.
// An estimate is always labelled. It never outranks a live reading in the menu bar, never enters the limit history and
// never steers the agent status.
import {readdir} from 'node:fs/promises';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';

export const PROVIDER_ID=/^[a-z][a-z0-9-]{0,31}$/;
const folder=new URL('./',import.meta.url);

export async function loadAdapters(from=folder) {
  const files=(await readdir(fileURLToPath(from))).filter(file=>/^[a-z][a-z0-9-]*\.mjs$/.test(file) && file!=='index.mjs').sort();
  const adapters=[];
  for(const file of files) {
    const {adapter}=await import(new URL(file,from).href);
    if(!PROVIDER_ID.test(adapter?.id ?? '') || typeof adapter.name!=='string' || typeof adapter.read!=='function')throw Error(`Invalid provider adapter ${file}`);
    adapters.push(adapter);
  }
  return adapters;
}

export const providerContext=(config,{now=Date.now(),timeZone='UTC',home=homedir(),environment=process.env}={})=>({config,now,timeZone,home,environment});

/** Reads one adapter by id. */
export async function readProvider(id,context) {
  const adapter=(await loadAdapters()).find(entry=>entry.id===id);
  return adapter.read(context);
}

/** Every provider with no `sources` key of its own, by id. One that fails is unavailable and stops no other. */
export async function readOtherProviders(context,adapters=null) {
  const others=(adapters ?? await loadAdapters()).filter(adapter=>!adapter.setting);
  return Object.fromEntries(await Promise.all(others.map(async adapter=>{
    const base={provider:adapter.name,scope:'account'};
    if(context.config.providers?.[adapter.id]?.limits===false)return [adapter.id,{...base,status:'off',windows:[]}];
    try {return [adapter.id,{...base,...await adapter.read(context)}];}
    catch {return [adapter.id,{...base,status:'unavailable',windows:[]}];}
  })));
}
