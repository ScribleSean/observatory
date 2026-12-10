// The T3 parity harness's pure steps (scripts/harness/parity-t3.mjs), on fictional numbers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {summaryRows,ledgerRows,compare} from '../scripts/harness/parity-t3.mjs';

const bucket=(day,provider,model,[u,r,w,o])=>({day,provider,model,totals:{uncachedInputTokens:u,cachedInputTokens:r,cacheCreationTokens:w,outputTokens:o,reasoningTokens:0}});
const raw={entries:[{summary:{timeZone:'America/New_York',sinceDay:'2026-11-01',untilDay:'2026-11-02',buckets:[
  bucket('2026-11-01','claude','claude-opus-5-5',[1,100,10,5]),
  bucket('2026-11-01','claude','claude-opus-5-5',[0,0,0,1]),
  bucket('2026-11-02','codex','gpt-6-sol',[10,20,0,3]),
]}}]};

test('summary buckets for the same day and model add up, and the window and zone come along',()=>{
  const summary=summaryRows(raw);
  assert.equal(summary.timeZone,'America/New_York');
  assert.deepEqual(summary.rows.map(row=>[row.provider,row.day,row.total]),[['claude','2026-11-01',117],['codex','2026-11-02',33]]);
});

test('the ledger side keeps the largest copy of a request, counts only the window, and the comparison reports days off by more than 0.5%',()=>{
  const at=Date.parse('2026-11-01T17:00:00Z');
  const request=(key,values,when=at)=>({key,at:when,model:'claude-opus-5-5',values,agent:null});
  const tools=[{status:'ok',source:{id:'claude'},sessions:[
    {id:'a',first:at,requests:[request('m1',[1,100,10,5]),request('m1',[1,100,10,6])]},
    {id:'b',first:at+1,requests:[request('m1',[1,100,10,6]),request('old',[9,9,9,9],Date.parse('2026-10-01T17:00:00Z'))]},
  ]},{status:'unavailable',source:{id:'codex'},sessions:[]}];
  const ours=ledgerRows(tools,{timeZone:'America/New_York',sinceDay:'2026-11-01',untilDay:'2026-11-02'});
  assert.deepEqual(ours.rows.map(row=>row.total),[117]);
  const result=compare(summaryRows(raw).rows,ours.rows);
  const claude=result.providers.find(row=>row.provider==='claude'),codex=result.providers.find(row=>row.provider==='codex');
  assert.equal(claude.delta,0);
  assert.equal(claude.daysOff,0);
  assert.equal(codex.ours,0);
  assert.equal(codex.daysOff,1);
  assert.equal(result.largest[0].delta,-33);
});
