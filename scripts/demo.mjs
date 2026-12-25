// Builds the public site: the landing page at the root and, under demo/, the normal dashboard build with fictional data beside it.
// The demo npm script builds first. Output: dist/demo, served from any subpath.
import {cp,mkdir,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {hostname,userInfo} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {summaryOf} from '../lib/summary.mjs';
import {LANDING_FONTS,renderLanding} from './landing.mjs';
import {VIEWS_SCHEMA} from '../lib/saved-views.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
// The computers of the round 2 fixture (lib/sample-r2.mjs) that scripts/preview.mjs serves.
const FICTIONAL_DEVICES=['Studio','Tower','Lab'];
const ALLOWED_FILE=/^(index\.html|og\.png|fonts\/geist-[\w-]+\.woff2|demo\/(index\.html|local\/(combined|summary|views)\.json|assets\/[\w-]+\.(js|css|svg|png|woff2)))$/;
const PAGES=['index.html','demo/index.html'];
// A root-relative or protocol-relative path in an attribute, a srcset or CSS: each breaks under a subpath.
const ABSOLUTE=/(?:\b(?:src|href|srcset|action|poster)\s*=\s*["']?\s*|url\(\s*["']?)\//i;
// The landing page loads nothing at run time: no fetch, no request object and no resource from another host. It works
// opened from a file, and a link out is only an <a href>.
const LANDING_LOADS=[/\bfetch\s*\(/,/XMLHttpRequest/,/\bimport\s*\(/,/\bEventSource\b/,/\bWebSocket\b/,/\bsendBeacon\b/,
  /\b(?:src|srcset|action|poster)\s*=\s*["']?\s*(?:https?:)?\/\//i,/url\(\s*["']?\s*(?:https?:)?\/\//i,/<link\b[^>]*\brel=["']?(?:stylesheet|preload|modulepreload|prefetch|preconnect|dns-prefetch)/i,
  /<script\b[^>]*\bsrc\s*=/i,/<script\b[^>]*\btype\s*=\s*["']?module/i,/\bimport\b[^;\n]*?\bfrom\s*["'`]/,/@import\b/i,
  /<link\b[^>]*\bhref\s*=\s*["']?\s*(?:[a-z][\w+.-]*:)?\/\//i,/<meta\b[^>]*\bhttp-equiv\s*=\s*["']?refresh/i];
// The link preview's tags are the only ones taken out before that check: they name the published address, which loads nothing.
const PREVIEW_TAG=/<meta (?:property="og:[\w:]+"|name="twitter:[\w:]+") content="[^"<>]*"\/>/g;
// Where the demo is published, for the link preview that chat apps and social sites draw.
export const DEMO_URL='https://observatory.arackal.org/';
export const DEMO_DESCRIPTION='A dashboard that shows where your Claude Code and Codex usage went, what it shipped, and when each plan limit runs out.';
export const LANDING_DESCRIPTION='A menu bar app and local dashboard that shows how much of each Claude Code and Codex plan limit is left, when it may run out, and what your agents shipped.';
const IMAGE_ALT='The Observatory overview: a week of spend by day beside the commits that reached main.';

// A page's link preview tags (Open Graph and X), placed just before </head>. Both pages share the one image.
export function withLinkPreview(html,{url=DEMO_URL,description=DEMO_DESCRIPTION}={}) {
  const image=`${DEMO_URL}og.png`;
  const tags=[
    ['name','description',description],
    ['property','og:type','website'],['property','og:site_name','Observatory'],['property','og:title','Observatory'],
    ['property','og:description',description],['property','og:url',url],
    ['property','og:image',image],['property','og:image:type','image/png'],['property','og:image:width','1200'],['property','og:image:height','630'],['property','og:image:alt',IMAGE_ALT],
    ['name','twitter:card','summary_large_image'],['name','twitter:title','Observatory'],['name','twitter:description',description],
    ['name','twitter:image',image],['name','twitter:image:alt',IMAGE_ALT],
  ].map(([kind,key,value])=>`<meta ${kind}="${key}" content="${value}"/>`).join('');
  if (!html.includes('</head>')) throw new Error('the page has no </head> for the link preview');
  return html.replace('</head>',`${tags}</head>`);
}

function forbidden() {
  const words=[/\/Users\//,/\/home\//,/(?<![\w\\])[A-Z]:\\{1,2}[A-Za-z]/,/file:\/\//,/\blocalhost\b/,/127\.0\.0\.1/,/[\w.+-]+@[\w-]+\.[\w.]+/];
  const escape=text=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const own=[hostname().split('.')[0],userInfo().username].filter(word=>word.length>=4 && !/^(runner|root)$/.test(word));
  return [...words,...own.map(word=>new RegExp(`\\b${escape(word)}\\b`,'i'))];
}

export async function checkDemo(dir,{patterns=forbidden()}={}) {
  const problems=[];
  const files=(await readdir(dir,{recursive:true,withFileTypes:true})).filter(entry=>entry.isFile())
    .map(entry=>path.relative(dir,path.join(entry.parentPath,entry.name)).split(path.sep).join('/'));
  for (const file of files) {
    if (!ALLOWED_FILE.test(file)) {problems.push(`unexpected file ${file}`);continue;}
    const text=await readFile(path.join(dir,file),'utf8');
    for (const pattern of patterns) if (pattern.test(text)) problems.push(`${file} matches ${pattern}`);
  }
  for (const page of PAGES) {
    const html=files.includes(page)?await readFile(path.join(dir,page),'utf8'):'';
    if (!html) problems.push(`${page} is missing`);
    if (ABSOLUTE.test(html)) problems.push(`${page} uses an absolute path, which breaks under a subpath`);
  }
  const page=files.includes('index.html')?await readFile(path.join(dir,'index.html'),'utf8'):'';
  const landing=page.replace(PREVIEW_TAG,'');
  for (const pattern of LANDING_LOADS) if (pattern.test(landing)) problems.push(`index.html loads something at run time: ${pattern}`);
  // Every file the page refers to is in the site: fonts, the demo, and the preview image at the published address.
  const refs=[...page.matchAll(/(?:\b(?:src|href)\s*=\s*["']|url\(\s*["']?)([^"')\s]+)/gi)].map(match=>match[1])
    .filter(ref=>!/^(?:#|[a-z][\w+.-]*:|\/\/)/i.test(ref));
  for (const [,ref] of page.matchAll(/<meta [^>]*content="([^"]*)"/g)) if (ref.startsWith(DEMO_URL)) refs.push(ref.slice(DEMO_URL.length));
  for (const ref of new Set(refs)) {
    const file=decodeURI(ref.split(/[?#]/)[0]).replace(/^\.\//,'');
    if (!files.includes(file==='' || file.endsWith('/') ? `${file}index.html` : file)) problems.push(`index.html refers to ${ref}, which the site does not have`);
  }
  let data=null;
  try {data=JSON.parse(await readFile(path.join(dir,'demo','local','combined.json'),'utf8'));} catch {problems.push('demo/local/combined.json is missing or not JSON');}
  if (data) {
    if (data.demo!==true) problems.push('demo/local/combined.json lacks the demo marker');
    const names=(data.devices??[]).map(device=>device.name);
    if (JSON.stringify(names)!==JSON.stringify(FICTIONAL_DEVICES)) problems.push(`device names are not the fictional ones: ${names.join(', ')}`);
  }
  return problems;
}

// Only the public build gets the return link and fictional-data label.
export function demoChrome(html) {
  if (!html.includes('<body>')) throw new Error('Missing demo body');
  return html.replace('<body>', `<body>
    <div style="background:var(--panel);border-bottom:1px solid var(--line)">
      <div class="wrap" style="display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:44px">
        <a href="../" style="color:inherit;padding:12px 0;text-underline-offset:3px">← Observatory</a>
        <span><b>Demo</b> · Fictional data</span>
      </div>
    </div>`);
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const out=path.join(ROOT,'dist','demo');
  await rm(out,{recursive:true,force:true});
  const demoDir=path.join(out,'demo');
  await cp(path.join(ROOT,'dist','dashboard'),demoDir,{recursive:true});
  await cp(path.join(ROOT,'public','og.png'),path.join(out,'og.png'));
  await mkdir(path.join(out,'fonts'));
  for (const [pkg,font] of LANDING_FONTS) await cp(path.join(ROOT,'node_modules','@fontsource',pkg,'files',font),path.join(out,'fonts',font));
  const page=path.join(demoDir,'index.html');
  await writeFile(page,withLinkPreview(demoChrome(await readFile(page,'utf8')),{url:`${DEMO_URL}demo/`}));
  await mkdir(path.join(demoDir,'local'));
  const file=path.join(demoDir,'local','combined.json');
  execFileSync(process.execPath,[path.join(ROOT,'scripts','preview.mjs')],{env:{...process.env,PREVIEW_OUT:file},stdio:'ignore'});
  const demo={demo:true,...JSON.parse(await readFile(file,'utf8'))};
  await writeFile(file,JSON.stringify(demo));
  // The landing page is filled from this same file, so its numbers are the demo's.
  await writeFile(path.join(out,'index.html'),withLinkPreview(renderLanding(demo),{description:LANDING_DESCRIPTION}));
  await writeFile(path.join(demoDir,'local','summary.json'),JSON.stringify(summaryOf(demo)));
  // The dashboard also asks for saved views; the demo has none, and an empty list saves a 404 on every load.
  await writeFile(path.join(demoDir,'local','views.json'),JSON.stringify({schema:VIEWS_SCHEMA,views:[]}));
  const problems=await checkDemo(out);
  if (problems.length) {console.error(problems.join('\n'));process.exit(1);}
  console.log(`Site built in ${path.relative(ROOT,out)}: the landing page, and the demo with fictional data only.`);
}
