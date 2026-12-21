// What each provider publishes about the size of its plan limits, in one place so it is easy to update. Used only
// when there is no live reading to measure against (scripts/provider-estimate.mjs).
// `plans` maps a plan to its limit per window length in minutes. A provider that publishes no number has none, and
// its estimates are scaled from its last live reading instead. Before the first one, its use is counted, never a percent.
// Checked on the official pages on 2026-12-21: Claude (Pro, Max and Ultra), Grok, and the 5-hour and weekly Gemini limits
// in Antigravity publish no size, only comparisons between plans or nothing. Do not add one from anywhere else.
export const PLAN_LIMITS=Object.freeze({
  claude:{checked:'2026-12-21',source:'https://support.claude.com',defaultPlan:null,plans:{}},
  codex:{checked:'2026-12-21',source:'https://learn.chatgpt.com/docs/pricing.md',defaultPlan:'plus',
    // Published as a range per model (15 to 160 local messages for GPT-6.1 Sol). The low end is used.
    plans:{plus:{300:15},business:{300:15}}},
  // One weekly pool, shown by the provider only as a percent. No shorter window is documented.
  grok:{checked:'2026-12-21',source:'https://docs.grok.com/grok/faq',defaultPlan:null,plans:{}},
  // Gemini is read through Antigravity, whose 5-hour and weekly windows have no published size. The Gemini CLI publishes
  // requests per day, but it is another product and Antigravity has no daily window, so that number is not used here.
  gemini:{checked:'2026-12-21',source:'https://geminicli.com/docs/resources/quota-and-pricing/',defaultPlan:null,plans:{}},
});

/** The published limit for one window, with the plan it is for and whether that plan was assumed. Null when none. */
export function publishedLimit(id,durationMinutes,{detected=null,configured=null}={},table=PLAN_LIMITS) {
  const entry=Object.hasOwn(table,id)?table[id]:null;
  if(!entry)return null;
  const known=[detected,configured].find(plan=>typeof plan==='string' && Object.hasOwn(entry.plans,plan));
  const plan=known ?? entry.defaultPlan;
  const limit=plan===null?null:entry.plans[plan]?.[durationMinutes];
  return limit>0?{limit,plan,assumed:known===undefined}:null;
}
