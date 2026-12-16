import http from 'node:http';
import {statSync} from 'node:fs';
import {readFile,realpath,lstat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {allowedLocalRequest} from './scripts/request-policy.mjs';
import {loadConfig,localFolder} from './lib/config.mjs';
import {summaryOf} from './lib/summary.mjs';
import {listViews,VIEWS_SCHEMA} from './lib/saved-views.mjs';

const types={
  '.html':'text/html; charset=utf-8',
  '.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8',
  '.json':'application/json',
  '.svg':'image/svg+xml',
  '.png':'image/png',
  '.ttf':'font/ttf',
  '.woff2':'font/woff2',
};
const here=path.dirname(fileURLToPath(import.meta.url));

export function createLocalServer({assets=path.join(here,'dist/dashboard'),dataFolder}) {
  return http.createServer(async(req,res)=>{
    const port=req.socket.localPort;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
    if(!allowedLocalRequest(req,port)) {res.writeHead(403);return res.end('Forbidden');}
    if(!['GET','HEAD'].includes(req.method)) {res.writeHead(405);return res.end();}
    try {
      const url=new URL(req.url,`http://127.0.0.1:${port}`);
      let file;
      if(url.pathname==='/local/summary.json') {
        file=path.join(await realpath(localFolder({dataFolder})),'combined.json');
        if(await realpath(file)!==file)throw Error('Linked data path');
        const info=await lstat(file);
        if(!info.isFile() || info.size>16_000_000)throw Error('Not a file');
        const summary=summaryOf(JSON.parse(await readFile(file,'utf8')));
        if(!summary)throw Error('No summary');
        res.setHeader('Content-Type','application/json');
        res.writeHead(200);
        return res.end(req.method==='HEAD'?undefined:JSON.stringify(summary));
      }
      if(url.pathname==='/local/views.json') {
        // Saved views composed through the optional MCP server. Only views that pass the check are listed.
        const views=await realpath(dataFolder).then(listViews,error=>{if(error.code==='ENOENT')return [];throw error;});
        res.setHeader('Content-Type','application/json');
        res.writeHead(200);
        return res.end(req.method==='HEAD'?undefined:JSON.stringify({schema:VIEWS_SCHEMA,views}));
      }
      if(url.pathname==='/local/combined.json') {
        file=path.join(await realpath(localFolder({dataFolder})),'combined.json');
        if(await realpath(file)!==file)throw Error('Linked data path');
      } else {
        const requested=decodeURIComponent(url.pathname);
        const entry=requested==='/' || requested==='/index.html';
        const problem=entry?missingBuild(assets):null;
        if(problem) {
          res.setHeader('Content-Type','text/plain; charset=utf-8');
          res.writeHead(503);
          return res.end(req.method==='HEAD'?undefined:problem);
        }
        if((!entry && !requested.startsWith('/assets/')) || requested.includes('\\') || requested.split('/').includes('..') ||
          path.extname(requested)==='.json')throw Error('Unavailable route');
        const root=await realpath(assets);
        const target=path.join(root,entry?'index.html':requested);
        file=await realpath(target);
        if(file!==target || !file.startsWith(root+path.sep))throw Error('Linked or unavailable path');
      }
      const mime=types[path.extname(file)];
      if(!mime)throw Error('Unknown type');
      const info=await lstat(file);
      if(!info.isFile() || info.size>16_000_000)throw Error('Not a file');
      const data=await readFile(file);
      res.setHeader('Content-Type',mime);
      res.writeHead(200);
      res.end(req.method==='HEAD'?undefined:data);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
}

// Why this server cannot show the dashboard, or null when it can. The app was once set up from a folder whose build
// was later removed. Its server kept the port and answered every page with Not found, and Open dashboard opened that.
// Now the page answers 503 with this text, and the apps open the page only once it answers 200.
export function missingBuild(assets=path.join(here,'dist/dashboard')) {
  try {if(statSync(path.join(assets,'index.html')).isFile())return null;} catch {}
  return `The dashboard is not built in ${assets}. Run npm run setup again in ${path.resolve(assets,'..','..')}.`;
}

// With --with-parent the server lives only as long as the app that started it.
// It checks every few seconds and exits once that app has gone, however it ended.
// On macOS an orphan is handed to launchd, so its parent id changes. On Windows
// the parent id stays, so the check also asks whether that process still exists.
export function watchParent(parent,{intervalMs=2000,exit=()=>process.exit(0),currentParent=()=>process.ppid}={}) {
  const alive=pid=>{try {process.kill(pid,0);return true;}catch(error) {return error.code==='EPERM';}};
  // On macOS a parent id of 1 means the app was already gone when the server started.
  const gone=()=>(process.platform!=='win32' && parent===1) || currentParent()!==parent || !alive(parent);
  if(gone()) {exit();return ()=>{};}
  const timer=setInterval(()=>{if(gone())exit();},intervalMs);
  timer.unref();
  return ()=>clearInterval(timer);
}

// A server started before an update would keep its old code in memory while it serves the new page
// from disk, so the page would ask for data the old code does not make. Setup rebuilds the page on every
// update, so the server notes when the page was built and exits once it is rebuilt, even to the same bytes.
// The app starts a new server on the next Open dashboard.
export function watchBuild(file,{intervalMs=2000,exit=()=>process.exit(0)}={}) {
  const stamp=()=>{try {const info=statSync(file);return `${info.mtimeMs}:${info.size}`;}catch {return null;}};
  const first=stamp();
  const timer=setInterval(()=>{
    if(stamp()===first)return;
    console.log('The dashboard was rebuilt, so this server is stopping. Open the dashboard again to start the new one.');
    exit();
  },intervalMs);
  timer.unref();
  return ()=>clearInterval(timer);
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const problem=missingBuild();
  if(problem)console.error(problem);
  if(process.argv.includes('--with-parent'))watchParent(process.ppid,{intervalMs:Number(process.env.OBSERVATORY_PARENT_CHECK_MS) || 2000});
  watchBuild(path.join(here,'dist/dashboard','index.html'));
  const config=await loadConfig();
  const port=config.dashboard.port;
  createLocalServer({dataFolder:config.dataFolder}).listen(port,'127.0.0.1',()=>console.log(`Observatory dashboard: http://127.0.0.1:${port}`))
    .on('error',error=>{console.error(error.code==='EADDRINUSE'?`Port ${port} is already in use.`:error.message);process.exitCode=1;});
}
