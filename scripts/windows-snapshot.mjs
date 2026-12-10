import {cleanSettings} from './snapshot-clean.mjs';
import {dayEstimate} from './token-store.mjs';

const fields=['inputTokens','cacheReadTokens','cacheCreationTokens','outputTokens','reasoningOutputTokens','totalTokens'];

export function tokensFromSettings(raw,host) {
  const settings=cleanSettings(raw,host);
  const profiles=settings.tokenProfiles || settings.profiles;
  const days=new Map();
  for(const profile of profiles) {
    if(fields.some(key=>profile[key]===null) ||
      profile.inputTokens+profile.cacheReadTokens+profile.cacheCreationTokens+profile.outputTokens!==profile.totalTokens ||
      profile.reasoningOutputTokens>profile.outputTokens)throw Error('Inconsistent saved token counters');
    const day=days.get(profile.date) || {date:profile.date,models:new Map(),...Object.fromEntries(fields.map(key=>[key,0]))};
    const model=day.models.get(profile.model) || {model:profile.model,inferred:profile.model==='unknown',...Object.fromEntries(fields.map(key=>[key,0]))};
    for(const key of fields) {day[key]+=profile[key];model[key]+=profile[key];}
    // The part that ran in the fast tier is kept, so it is priced at the fast multiplier now and when the day is kept.
    if(profile.speed==='fast') {
      model.fast??=Object.fromEntries(fields.map(key=>[key,0]));
      for(const key of fields)model.fast[key]+=profile[key];
    }
    day.models.set(profile.model,model);days.set(profile.date,day);
  }
  return {host,status:'ok',reader:'saved-log-events',scope:settings.tokenProfiles ? 'All retained saved Codex logs only' : 'Recent saved Codex logs only',
    days:[...days.values()].sort((a,b)=>a.date.localeCompare(b.date)).map(day=>{
      const models=[...day.models.values()].map(model=>({...model,apiEstimate:dayEstimate([model],{date:day.date})}));
      return {...day,models,apiEstimate:dayEstimate(models,{date:day.date})};
    })};
}

