// Builds the public web demo: the normal dashboard build with fictional data beside it.
// The demo npm script builds first. Output: dist/demo, served from any subpath.
import {cp,mkdir,readdir,readFile,rm,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {hostname,userInfo} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {summaryOf} from '../lib/summary.mjs';
import {VIEWS_SCHEMA} from '../lib/saved-views.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
// The computers of the round 2 fixture (lib/sample-r2.mjs) that scripts/preview.mjs serves.
const FICTIONAL_DEVICES=['Studio','Tower','Lab'];
const ALLOWED_FILE=/^(index\.html|og\.png|local\/(combined|summary|views)\.json|assets\/[\w-]+\.(js|css|svg|png|woff2))$/;
// Where the demo is published, for the link preview that chat apps and social sites draw.
export const DEMO_URL='https://observatory.arackal.org/';
const DESCRIPTION='A dashboard that shows where your Claude Code and Codex usage went, what it shipped, and when each plan limit runs out.';
const IMAGE_ALT='The Observatory overview: a week of spend by day beside the commits that reached main.';

// The demo page's link preview tags (Open Graph and X), placed just before </head>.
export function withLinkPreview(html) {
  const image=`${DEMO_URL}og.png`;
  const tags=[
    ['name','description',DESCRIPTION],
    ['property','og:type','website'],['property','og:site_name','Observatory'],['property','og:title','Observatory'],
    ['property','og:description',DESCRIPTION],['property','og:url',DEMO_URL],
    ['property','og:image',image],['property','og:image:type','image/png'],['property','og:image:width','1200'],['property','og:image:height','630'],['property','og:image:alt',IMAGE_ALT],
    ['name','twitter:card','summary_large_image'],['name','twitter:title','Observatory'],['name','twitter:description',DESCRIPTION],
    ['name','twitter:image',image],['name','twitter:image:alt',IMAGE_ALT],
  ].map(([kind,key,value])=>`<meta ${kind}="${key}" content="${value}"/>`).join('');
  if (!html.includes('</head>')) throw new Error('index.html has no </head> for the link preview');
  return html.replace('</head>',`${tags}</head>`);
}

function forbidden() {
  const words=[/\/Users\//,/\/home\//,/[A-Za-z]:\\\\/,/file:\/\//,/\blocalhost\b/,/127\.0\.0\.1/,/[\w.+-]+@[\w-]+\.[\w.]+/];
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
  const html=files.includes('index.html')?await readFile(path.join(dir,'index.html'),'utf8'):'';
  if (!html) problems.push('index.html is missing');
  if (/(src|href)="\//.test(html)) problems.push('index.html uses an absolute path, which breaks under a subpath');
  let data=null;
  try {data=JSON.parse(await readFile(path.join(dir,'local','combined.json'),'utf8'));} catch {problems.push('local/combined.json is missing or not JSON');}
  if (data) {
    if (data.demo!==true) problems.push('local/combined.json lacks the demo marker');
    const names=(data.devices??[]).map(device=>device.name);
    if (JSON.stringify(names)!==JSON.stringify(FICTIONAL_DEVICES)) problems.push(`device names are not the fictional ones: ${names.join(', ')}`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const out=path.join(ROOT,'dist','demo');
  await rm(out,{recursive:true,force:true});
  await cp(path.join(ROOT,'dist','dashboard'),out,{recursive:true});
  await cp(path.join(ROOT,'public','og.png'),path.join(out,'og.png'));
  const page=path.join(out,'index.html');
  await writeFile(page,withLinkPreview(await readFile(page,'utf8')));
  await mkdir(path.join(out,'local'));
  const file=path.join(out,'local','combined.json');
  execFileSync(process.execPath,[path.join(ROOT,'scripts','preview.mjs')],{env:{...process.env,PREVIEW_OUT:file},stdio:'ignore'});
  const demo={demo:true,...JSON.parse(await readFile(file,'utf8'))};
  await writeFile(file,JSON.stringify(demo));
  await writeFile(path.join(out,'local','summary.json'),JSON.stringify(summaryOf(demo)));
  // The dashboard also asks for saved views; the demo has none, and an empty list saves a 404 on every load.
  await writeFile(path.join(out,'local','views.json'),JSON.stringify({schema:VIEWS_SCHEMA,views:[]}));
  const problems=await checkDemo(out);
  if (problems.length) {console.error(problems.join('\n'));process.exit(1);}
  console.log(`Demo built in ${path.relative(ROOT,out)} with fictional data only.`);
}
