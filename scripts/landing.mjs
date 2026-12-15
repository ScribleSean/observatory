// Renders the public landing page from site/: the template, the sample week and the chart code it shares with the page.
// The chart is drawn here at the sample moment, so the page reads complete without JavaScript, and redrawn in the page when scrubbed.
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const SITE=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','site');
// Copied from the font packages the dashboard already ships, so the page loads no font from the network.
export const LANDING_FONTS=[
  ['geist-sans','geist-sans-latin-400-normal.woff2'],['geist-sans','geist-sans-latin-500-normal.woff2'],
  ['geist-sans','geist-sans-latin-600-normal.woff2'],['geist-mono','geist-mono-latin-400-normal.woff2'],
];

export function renderLanding() {
  const chart=createRequire(import.meta.url)(path.join(SITE,'chart.cjs'));
  const readings=JSON.parse(readFileSync(path.join(SITE,'readings.json'),'utf8'));
  const state=chart.state(readings,'all',chart.NOW);
  const when=chart.label(chart.NOW);
  const escape=text=>text.replace(/&/g,'&amp;').replace(/"/g,'&quot;');
  const fill={
    EYEBROW:`The forecast, ${when}`,H1:`${state.lead}${state.at?` <em>${state.at}</em>`:''}.`,
    RMARK:chart.mark(state.used,state.star),RPCT:`${state.used}%`,RNAME:'Claude weekly',RWHEN:`${when}, now`,
    VNOW:String(chart.NOW),VTEXT:escape(state.valuetext),
    SVG_DK:chart.svg(chart.G.dk,readings,'all',chart.NOW),SVG_PH:chart.svg(chart.G.ph,readings,'all',chart.NOW),
    READINGS:JSON.stringify(readings),
    CHART:readFileSync(path.join(SITE,'chart.cjs'),'utf8').replace(/\nif \(typeof module[^\n]*\n?/,'\n'),
  };
  let html=readFileSync(path.join(SITE,'landing.html'),'utf8');
  for (const [key,value] of Object.entries(fill)) html=html.split(`{{${key}}}`).join(value);
  const left=html.match(/\{\{[A-Z_]+\}\}/);
  if (left) throw new Error(`landing page placeholder ${left[0]} has no value`);
  return html;
}
