// npm run update: bring this folder up to date with its upstream branch and keep the user's local patches.
// It fetches, shows what will change, fast-forwards only, re-applies local-patches/*.patch with git apply --3way in
// name order, installs dependencies when the lockfile changed, then runs npm run setup and npm run doctor.
// It never discards uncommitted work and never runs git reset --hard, git clean or a forced operation.
//
// Every step moves the folder between states it can recognise from two facts, the commit HEAD names and a hash of the
// working tree (taken through a temporary index, so the real one is not touched):
//   before:   the old commit, plus the local patches when they were applied
//   bare-old: the old commit with the patches taken out
//   bare-new: the new commit
//   patched:  the new commit with the first k patches applied, up to all of them
// The plan and those hashes are saved in the git folder before the first change, so a run that was stopped is finished
// or put back by the next one. docs/UPDATING.md has the commands, the exit codes and the --json fields.
import {execFile,spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {copyFile,lstat,mkdtemp,readFile,readdir,rename,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {minimumNode,nodeSupported} from './setup.mjs';

export const REPO=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export const PATCH_FOLDER='local-patches';
export const STATE_FILE='observatory-update.json';
const LOCK_FILE='observatory-update.lock';
const LOCKFILE='package-lock.json';

export const EXIT=Object.freeze({ok:0,error:1,refused:2,conflict:3,setupFailed:4,doctorAttention:5});

class Stop extends Error {
  constructor(result,exitCode,message,{recovery=null,...extra}={}) {super(message);Object.assign(this,{result,exitCode,recovery,extra});}
}

// git, run in the repository. Plumbing output only, so the user's language and colour settings do not matter.
export function git(repo,args,{env=null,input=null,allowFail=false}={}) {
  return new Promise((resolve,reject)=>{
    const child=execFile('git',args,{cwd:repo,env:{...process.env,...env},maxBuffer:256*1024*1024,encoding:'buffer',windowsHide:true},
      (error,stdout,stderr)=>{
        const result={code:error?(typeof error.code==='number'?error.code:1):0,stdout:stdout.toString('utf8'),stderr:stderr.toString('utf8'),raw:stdout};
        if(error && !allowFail)reject(Object.assign(Error(`git ${args[0]} failed: ${result.stderr.trim() || error.message}`),{git:result}));
        else resolve(result);
      });
    if(input!==null)child.stdin.end(input);
  });
}
const out=async(repo,args,options)=>(await git(repo,args,options)).stdout.trim();

// A file inside the git folder (works in a linked worktree too).
async function gitPath(repo,name) {return path.resolve(repo,await out(repo,['rev-parse','--git-path',name]));}

// Run `action(env)` with GIT_INDEX_FILE pointing at a throwaway copy of the index (or an empty one).
async function withTempIndex(repo,action,{copyReal=false}={}) {
  const folder=await mkdtemp(path.join(tmpdir(),'observatory-update-'));
  const file=path.join(folder,'index');
  try {
    if(copyReal) {
      const real=await gitPath(repo,'index');
      if(existsSync(real))await copyFile(real,file);
    }
    return await action({GIT_INDEX_FILE:file},folder);
  } finally {await rm(folder,{recursive:true,force:true});}
}

// The tree the working folder would commit as, ignored files left out. Copying the real index keeps its file stat cache,
// so unchanged files are not hashed again, and the real index stays as it was.
export function worktreeTree(repo) {
  return withTempIndex(repo,async env=>{
    await git(repo,['add','-A','--','.'],{env});
    // The patches folder is never part of the tree, even in a checkout whose .gitignore does not list it yet.
    await git(repo,['rm','-r','-q','--cached','--ignore-unmatch','--',PATCH_FOLDER],{env});
    return out(repo,['write-tree'],{env});
  },{copyReal:true});
}

const treeOf=(repo,commit)=>out(repo,['rev-parse',`${commit}^{tree}`]);
const DIFF=['diff','--binary','--full-index','--no-renames','--no-color','--no-ext-diff','--no-textconv','--src-prefix=a/','--dst-prefix=b/'];
export const treeDiff=async(repo,from,to)=>(await git(repo,[...DIFF,from,to])).raw;

// The local patches in name order, each with its content stored as a git blob, so a stopped run re-applies exactly
// what it planned even if the folder changes in between.
export async function readPatches(repo) {
  const folder=path.join(repo,PATCH_FOLDER);
  if(!existsSync(folder))return [];
  const names=(await readdir(folder,{withFileTypes:true})).filter(entry=>entry.isFile() && entry.name.endsWith('.patch')).map(entry=>entry.name)
    .sort((a,b)=>a<b?-1:a>b?1:0);
  const patches=[];
  for(const name of names) {
    const blob=await out(repo,['hash-object','-w','--no-filters','--',path.join(folder,name)]);
    patches.push({name,blob});
  }
  return patches;
}

async function patchFiles(repo,patches,folder) {
  const files={};
  for(const patch of patches) {
    const file=path.join(folder,patch.name);
    await writeFile(file,(await git(repo,['cat-file','blob',patch.blob])).raw);
    files[patch.name]=file;
  }
  return files;
}

const pathsOf=text=>[...new Set(text.split('\0').filter(Boolean))];

/**
 * Apply patches one by one to `base` in a temporary index, never the working folder.
 * @returns {Promise<{trees: string[], failed: null | {patch: string, files: string[], error: string}}>} trees[0] is
 *   base, trees[k] the tree after the first k patches.
 */
export async function applyInIndex(repo,base,patches,{threeWay=true,reverse=false}={}) {
  return withTempIndex(repo,async(env,folder)=>{
    await git(repo,['read-tree',base],{env});
    const files=await patchFiles(repo,patches,folder);
    const trees=[base];
    for(const patch of patches) {
      const args=['apply','--cached','--whitespace=nowarn',...(threeWay?['--3way']:[]),...(reverse?['-R']:[]),files[patch.name]];
      const applied=await git(repo,args,{env,allowFail:true});
      if(applied.code!==0) {
        let conflicted=pathsOf((await git(repo,['diff','--name-only','-z','--diff-filter=U'],{env,allowFail:true})).stdout);
        if(!conflicted.length)conflicted=pathsOf((await git(repo,['apply','--numstat','-z',files[patch.name]],{allowFail:true})).stdout)
          .map(line=>line.split('\t').pop()).filter(Boolean);
        return {trees,failed:{patch:patch.name,files:conflicted,error:(applied.stderr || applied.stdout).trim()}};
      }
      trees.push(await out(repo,['write-tree'],{env}));
    }
    return {trees,failed:null};
  });
}

const stripCredentials=url=>url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i,'$1');
const short=sha=>sha?.slice(0,7) ?? null;

// The lowest version in a ">=x.y.z" engines range, or null for any other form.
export function engineFloor(range) {
  const match=/^\s*>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?\s*$/.exec(range ?? '');
  return match?match.slice(1).map(part=>Number(part ?? 0)):null;
}
export function versionAtLeast(version,floor) {
  const parts=String(version).split('.').map(Number);
  for(let index=0;index<3;index++) {
    if((parts[index] ?? 0)>floor[index])return true;
    if((parts[index] ?? 0)<floor[index])return false;
  }
  return true;
}

// Lines added to CHANGELOG.md between two commits, as plain text.
export function changelogLines(diff) {
  return diff.split('\n').filter(line=>line.startsWith('+') && !line.startsWith('+++')).map(line=>line.slice(1).trim()).filter(Boolean)
    .map(line=>line.replace(/^[-*]\s+/,'').replace(/\*\*/g,'')).map(line=>line.length>110?line.slice(0,107)+'...':line);
}

function spawnCommand(repo,command,args,{capture=false,quiet=false}={}) {
  return new Promise(resolve=>{
    const windows=process.platform==='win32';
    const child=spawn(windows && command==='npm'?'npm.cmd':command,args,{cwd:repo,shell:windows,windowsHide:true,
      stdio:['ignore',capture?'pipe':(quiet?process.stderr:'inherit'),quiet?process.stderr:'inherit']});
    let text='';
    child.stdout?.on('data',chunk=>{text+=chunk;});
    child.on('error',error=>resolve({code:1,stdout:text,error:error.message}));
    child.on('close',code=>resolve({code:code ?? 1,stdout:text}));
  });
}

// The commands run after the code moves. Tests swap these for stand-ins.
export const defaultCommands={
  install:({repo,quiet})=>spawnCommand(repo,'npm',['ci'],{quiet}),
  setup:({repo,quiet})=>spawnCommand(repo,'npm',['run','setup'],{quiet}),
  doctor:({repo})=>spawnCommand(repo,'npm',['run','--silent','doctor','--','--json'],{capture:true}),
};

async function takeLock(repo) {
  const file=await gitPath(repo,LOCK_FILE);
  for(let attempt=0;attempt<2;attempt++) {
    try {await writeFile(file,JSON.stringify({pid:process.pid}),{flag:'wx'});return file;}
    catch(error) {
      if(error.code!=='EEXIST')throw error;
      let pid=null;
      try {pid=JSON.parse(await readFile(file,'utf8')).pid;}catch {}
      let alive=false;
      if(Number.isInteger(pid) && pid!==process.pid)try {process.kill(pid,0);alive=true;}catch(problem) {alive=problem.code==='EPERM';}
      if(alive)throw new Stop('refused',EXIT.refused,`Another update is running (process ${pid}).`);
      await rm(file,{force:true});
    }
  }
  throw new Stop('refused',EXIT.refused,'Could not take the update lock.');
}

async function readState(repo) {
  const file=await gitPath(repo,STATE_FILE);
  if(!existsSync(file))return null;
  return JSON.parse(await readFile(file,'utf8'));
}
async function saveState(repo,state) {
  const file=await gitPath(repo,STATE_FILE);
  await writeFile(file+'.tmp',JSON.stringify(state,null,2)+'\n');
  await rename(file+'.tmp',file);
}
async function dropState(repo) {await rm(await gitPath(repo,STATE_FILE),{force:true});}

async function operationInProgress(repo) {
  for(const name of ['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','BISECT_LOG'])
    if(existsSync(await gitPath(repo,name)))return name;
  return null;
}

// Where a recorded update stands: before, bare-old, moved (worktree already on the new commit, branch not yet),
// bare-new, patched-k, or unknown.
export async function position(repo,state) {
  const branch=await out(repo,['symbolic-ref','-q','HEAD'],{allowFail:true});
  if(branch!==`refs/heads/${state.branch}`)return {at:'unknown',why:'HEAD is not on the recorded branch'};
  const head=await out(repo,['rev-parse','HEAD']);
  const tree=await worktreeTree(repo);
  if(head===state.to) {
    const index=state.stepTrees.lastIndexOf(tree);
    if(index===state.stepTrees.length-1)return {at:'patched',applied:index,tree};
    if(index>=0)return {at:index===0?'bare-new':'patched',applied:index,tree};
  }
  if(head===state.from) {
    if(tree===state.oldTree)return {at:'before',tree};
    if(tree===state.fromTree)return {at:'bare-old',tree};
    if(tree===state.toTree)return {at:'moved',tree};
  }
  return {at:'unknown',why:'the working folder matches no step of the recorded update',tree};
}

// The real index back to HEAD with the working folder left alone. Only called when the working folder is a known
// state, so no change is lost: unstaged changes stay where they are.
async function unstage(repo) {
  await git(repo,['read-tree','HEAD']);
  await git(repo,['update-index','-q','--refresh'],{allowFail:true});
}

/**
 * Update the repository. Never throws: every outcome is a result object with an exitCode.
 * @param {{repo?: string, dryRun?: boolean, json?: boolean, fetch?: boolean, abandon?: boolean,
 *   commands?: Partial<typeof defaultCommands>, hooks?: {step?: (name: string) => void | Promise<void>},
 *   log?: (line: string) => void, nodeVersion?: string, platform?: NodeJS.Platform}} options
 */
export async function update({repo=REPO,dryRun=false,json=false,fetch=true,abandon=false,commands={},hooks={},log=console.log,
  nodeVersion=process.versions.node,platform=process.platform}={}) {
  const run={...defaultCommands,...commands};
  const report={schema:1,result:null,exitCode:null,dryRun,resumed:false,branch:null,remote:null,remoteUrl:null,from:null,to:null,
    commitCount:0,commits:[],changelog:[],lockfileChanged:false,patches:[],conflict:null,dirty:[],steps:[],doctor:null,message:null,recovery:null};
  const step=(name,status)=>{
    const existing=report.steps.find(entry=>entry.name===name);
    if(existing)existing.status=status;else report.steps.push({name,status});
  };
  const hook=async name=>{if(hooks.step)await hooks.step(name);};
  let lock=null;
  try {
    const top=await git(repo,['rev-parse','--show-toplevel'],{allowFail:true});
    if(top.code!==0)throw new Stop('refused',EXIT.refused,'This folder is not a git checkout, so it cannot update itself. Clone it with git.');
    let pkg=null;
    try {pkg=JSON.parse(await readFile(path.join(repo,'package.json'),'utf8'));}catch {}
    if(pkg?.name!=='observatory')throw new Stop('refused',EXIT.refused,'This folder is not an Observatory checkout.');
    if(!nodeSupported(nodeVersion,platform))throw new Stop('refused',EXIT.refused,`Node ${minimumNode(platform)} or later is required. This is Node ${nodeVersion}.`);

    if(abandon) {
      const state=await readState(repo);
      if(!state)throw new Stop('nothing-to-abandon',EXIT.ok,'No stopped update is recorded.');
      if(!dryRun)await dropState(repo);
      throw new Stop('abandoned',EXIT.ok,`${dryRun?'Would forget':'Forgot'} the stopped update from ${short(state.from)} to ${short(state.to)}. No file in the folder was changed.`);
    }

    if(!dryRun)lock=await takeLock(repo);
    const busy=await operationInProgress(repo);
    if(busy)throw new Stop('refused',EXIT.refused,`A git operation is in progress (${busy}). Finish or abort it first.`);

    const recorded=await readState(repo);
    let state;
    if(recorded) {
      state=recorded;
      report.resumed=true;
      Object.assign(report,{branch:state.branch,remote:state.remote,remoteUrl:state.remoteUrl,from:state.from,to:state.to,
        commitCount:state.commitCount ?? 0,commits:state.commits ?? [],changelog:state.changelog ?? [],lockfileChanged:state.lockfileChanged,
        patches:state.patches.map(patch=>({name:patch.name,status:'applies',files:[]}))});
      log(`A stopped update from ${short(state.from)} to ${short(state.to)} was found. Picking it up.`);
    } else {
      state=await plan(repo,{dryRun,fetch,json,nodeVersion,report,step,log});
      if(!state)return finish(report,log,json);
    }
    if(dryRun) {
      if(recorded) {
        const where=await position(repo,state);
        if(where.at==='unknown')throw stuck(state,where);
        report.result='would-resume';report.exitCode=EXIT.ok;
        report.message=`Would pick up the stopped update from ${short(state.from)} to ${short(state.to)} (now at step: ${where.at}). Nothing was changed.`;
      } else {
        report.result='would-update';report.exitCode=EXIT.ok;
        report.message=`Would update from ${short(state.from)} to ${short(state.to)}. Nothing was changed.`;
      }
      for(const name of ['fast-forward','apply-patches','install','setup','doctor'])
        if(!report.steps.some(entry=>entry.name===name))step(name,name==='install' && !state.lockfileChanged?'skipped':name==='apply-patches' && !state.patches.length?'skipped':'would-run');
      return finish(report,log,json);
    }
    if(!recorded)await saveState(repo,state);
    await converge(repo,state,{run,report,step,hook,log,json});
    return finish(report,log,json);
  } catch(error) {
    if(error instanceof Stop) {
      Object.assign(report,{result:error.result,exitCode:error.exitCode,message:error.message,recovery:error.recovery},error.extra);
    } else {
      Object.assign(report,{result:'error',exitCode:EXIT.error,message:`The update stopped: ${error.message}`,
        recovery:'Nothing was discarded. Run npm run update again: it finds where it stopped and finishes or puts the folder back.'});
    }
    return finish(report,log,json);
  } finally {
    if(lock)await rm(lock,{force:true});
  }
}

function finish(report,log,json) {
  if(!json) {
    log('');
    log(report.message);
    if(report.recovery)log(report.recovery);
  }
  return report;
}

function stuck(state,where) {
  return new Stop('refused',EXIT.refused,`A stopped update was found, but ${where.why}, so it was left alone.`,{recovery:
    `Nothing was discarded. Before the update the branch ${state.branch} was at ${state.from}, and the working folder was saved as git tree ${state.oldTree}. `+
    `Compare with: git diff ${state.oldTree}. Once your folder is how you want it, run npm run update -- --abandon to forget the stopped update.`});
}

// Preflight, fetch and the plan. Returns the state to save, or null when there is nothing to do (report filled in).
async function plan(repo,{dryRun,fetch,json,nodeVersion,report,step,log}) {
  const branchRef=await out(repo,['symbolic-ref','-q','HEAD'],{allowFail:true});
  if(!branchRef.startsWith('refs/heads/'))throw new Stop('refused',EXIT.refused,'HEAD is not on a branch. Switch to your branch (for example: git switch main) and run the update again.');
  const branch=branchRef.slice('refs/heads/'.length);
  const remote=await out(repo,['config','--get',`branch.${branch}.remote`],{allowFail:true});
  const mergeRef=await out(repo,['config','--get',`branch.${branch}.merge`],{allowFail:true});
  if(!remote || !mergeRef || remote==='.')throw new Stop('refused',EXIT.refused,`The branch ${branch} does not track a remote branch. Set one with: git branch --set-upstream-to=origin/main`);
  const url=await out(repo,['remote','get-url',remote],{allowFail:true});
  if(!url)throw new Stop('refused',EXIT.refused,`The remote ${remote} has no address.`);
  Object.assign(report,{branch,remote,remoteUrl:stripCredentials(url)});

  const from=await out(repo,['rev-parse','HEAD']);
  report.from=from;
  const fromTree=await treeOf(repo,from);
  const patches=await readPatches(repo);
  report.patches=patches.map(patch=>({name:patch.name,status:'not-checked',files:[]}));

  // The working folder must be clean, or hold exactly the local patches and nothing else.
  const tree=await worktreeTree(repo);
  let oldTree=fromTree,patchedBefore=false;
  if(tree!==fromTree) {
    const withPatches=patches.length?await applyInIndex(repo,fromTree,patches,{threeWay:false}):null;
    if(withPatches && !withPatches.failed && withPatches.trees.at(-1)===tree) {oldTree=tree;patchedBefore=true;}
    else {
      const changed=pathsOf((await git(repo,['diff','--name-only','-z','--no-renames',withPatches && !withPatches.failed?withPatches.trees.at(-1):fromTree,tree])).stdout);
      throw new Stop('refused',EXIT.refused,`The working folder has changes that are not saved as a local patch: ${changed.slice(0,8).join(', ')}${changed.length>8?` and ${changed.length-8} more`:''}.`,
        {recovery:'Nothing was changed. Save them with npm run patch:save -- <name> and take them out of the folder, or commit them, then run the update again.',dirty:changed});
    }
  }
  // Edits hidden by assume-unchanged or skip-worktree do not show in the tree hash, and a fast-forward can fail on them
  // after the patches came out. Refuse while any file carries either flag.
  const hidden=(await git(repo,['ls-files','-v','-z'])).stdout.split('\0').filter(entry=>/^([a-z]|S) /.test(entry)).map(entry=>entry.slice(2));
  if(hidden.length)throw new Stop('refused',EXIT.refused,`Some files are marked so git does not look at them (assume-unchanged or skip-worktree): ${hidden.slice(0,8).join(', ')}${hidden.length>8?` and ${hidden.length-8} more`:''}.`,
    {recovery:'Nothing was changed. Clear the marks with git update-index --no-assume-unchanged <file> and git update-index --no-skip-worktree <file>, save any change there as a local patch, then run the update again.',dirty:hidden});
  const index=await git(repo,['write-tree'],{allowFail:true});
  if(index.code!==0)throw new Stop('refused',EXIT.refused,'The index has unresolved conflicts. Resolve them first.');
  if(![fromTree,oldTree].includes(index.stdout.trim()))
    throw new Stop('refused',EXIT.refused,'Some changes are staged and the staged copy differs from the working folder. Unstage them with git restore --staged . and run the update again.');

  // Fetch. A dry run writes no ref: it asks for the branch's commit, then fetches its objects without updating anything.
  let to;
  if(fetch) {
    step('fetch','running');
    const env=json?{GIT_TERMINAL_PROMPT:'0'}:null;
    if(dryRun) {
      const listed=await git(repo,['ls-remote','--',remote,mergeRef],{env,allowFail:true});
      to=listed.stdout.split('\n').map(line=>line.split('\t')).find(([,ref])=>ref===mergeRef)?.[0];
      const fetched=to?await git(repo,['fetch','--quiet','--no-write-fetch-head','--refmap=','--no-tags',remote,mergeRef],{env,allowFail:true}):null;
      if(!to || fetched.code!==0)throw new Stop('refused',EXIT.refused,`Could not fetch ${mergeRef.replace('refs/heads/','')} from ${remote}: ${(fetched?.stderr || listed.stderr || 'the branch was not found').trim()}`);
    } else {
      const fetched=await git(repo,['fetch','--quiet',remote],{env,allowFail:true});
      if(fetched.code!==0)throw new Stop('refused',EXIT.refused,`Could not fetch from ${remote}: ${fetched.stderr.trim()}`,{recovery:'Nothing was changed. Check the network and run the update again.'});
    }
    step('fetch','done');
  } else step('fetch','skipped');
  if(!to) {
    const upstream=await git(repo,['rev-parse','--verify','-q','@{upstream}'],{allowFail:true});
    if(upstream.code!==0)throw new Stop('refused',EXIT.refused,`The upstream of ${branch} has not been fetched yet.`);
    to=upstream.stdout.trim();
  }
  report.to=to;

  if(to===from || (await git(repo,['merge-base','--is-ancestor',to,from],{allowFail:true})).code===0) {
    const ahead=to===from?0:Number(await out(repo,['rev-list','--count',`${to}..${from}`]));
    Object.assign(report,{result:'up-to-date',exitCode:EXIT.ok,to:from,
      message:`Already up to date at ${short(from)}${ahead?`, with ${ahead} local commit${ahead===1?'':'s'} not on ${remote}`:''}. Nothing was changed.`});
    return null;
  }
  const base=await git(repo,['merge-base',from,to],{allowFail:true});
  if(base.code!==0)throw new Stop('refused',EXIT.refused,`${remote} (${report.remoteUrl}) shares no history with this folder. It is not this repository.`);
  if(base.stdout.trim()!==from) {
    const mine=Number(await out(repo,['rev-list','--count',`${to}..${from}`]));
    throw new Stop('refused',EXIT.refused,`${branch} has ${mine} commit${mine===1?'':'s'} that ${remote} does not, so it cannot fast-forward. Nothing was changed.`,
      {recovery:`Keep your own work as local patches instead of commits: save each with npm run patch:save -- <name>, then move ${branch} to ${remote}'s commit yourself. Or rebase your commits onto ${remote}/${mergeRef.replace('refs/heads/','')}.`});
  }

  // What will change.
  const log1=await out(repo,['log','--no-color','--format=%H%x09%s',`${from}..${to}`]);
  const commits=log1?log1.split('\n').map(line=>{const [sha,...rest]=line.split('\t');return {sha,subject:rest.join('\t')};}):[];
  const changelog=changelogLines((await git(repo,['diff','--no-color','--no-ext-diff','-U0',from,to,'--','CHANGELOG.md'])).stdout);
  Object.assign(report,{commitCount:commits.length,commits:commits.slice(0,50),changelog:changelog.slice(0,50)});

  let target=null;
  try {target=JSON.parse((await git(repo,['show',`${to}:package.json`])).stdout);}catch {}
  const floor=engineFloor(target?.engines?.node);
  if(floor && !versionAtLeast(nodeVersion,floor))
    throw new Stop('refused',EXIT.refused,`The new version needs Node ${floor.join('.')} or later. This is Node ${nodeVersion}. Install a newer Node and run the update again. Nothing was changed.`);

  const toTree=await treeOf(repo,to);
  // A file the new version starts to track, sitting in the folder as an ignored file, would be overwritten by the
  // fast-forward without a word. Files the local patches create are taken out first, so they are not in the way.
  const added=pathsOf((await git(repo,['diff','--name-only','-z','--no-renames','--diff-filter=A',fromTree,toTree])).stdout);
  const inTheWay=[];
  for(const file of added) {
    if((await git(repo,['cat-file','-e',`${oldTree}:${file}`],{allowFail:true})).code===0)continue;
    if(await lstat(path.join(repo,file)).then(()=>true,()=>false))inTheWay.push(file);
  }
  if(inTheWay.length)throw new Stop('refused',EXIT.refused,`The new version adds ${inTheWay.slice(0,8).join(', ')}${inTheWay.length>8?` and ${inTheWay.length-8} more`:''}, and this folder already has a file there that git ignores. The update would overwrite it.`,
    {recovery:'Nothing was changed. Move or rename those files, then run the update again.',dirty:inTheWay});
  const trial=await applyInIndex(repo,toTree,patches,{threeWay:true});
  report.patches=patches.map((patch,index)=>({name:patch.name,
    status:index<trial.trees.length-1?'applies':trial.failed?.patch===patch.name?'conflicts':'not-checked',
    files:trial.failed?.patch===patch.name?trial.failed.files:[]}));
  const blobAt=async(tree,file)=>(await git(repo,['rev-parse','-q','--verify',`${tree}:${file}`],{allowFail:true})).stdout.trim();
  const newTree=trial.trees.at(-1);
  report.lockfileChanged=!trial.failed && await blobAt(oldTree,LOCKFILE)!==await blobAt(newTree,LOCKFILE);

  describePlan(report,log);
  if(trial.failed) {
    report.conflict={patch:trial.failed.patch,files:trial.failed.files};
    throw new Stop('conflict',EXIT.conflict,`The local patch ${trial.failed.patch} does not apply to ${short(to)}: it conflicts in ${trial.failed.files.join(', ') || 'files it changes'}. Nothing was changed.`,
      {recovery:`Your folder is as it was, on ${short(from)}. To keep updating, rebuild the patch against the new version: move ${trial.failed.patch} out of ${PATCH_FOLDER}, update, make the change again and save it with npm run patch:save -- <name>.`});
  }
  return {version:1,branch,remote,remoteUrl:report.remoteUrl,from,to,fromTree,toTree,oldTree,newTree,patchedBefore,stepTrees:trial.trees,
    patches,lockfileChanged:report.lockfileChanged,commitCount:report.commitCount,commits:report.commits,changelog:report.changelog,
    phase:'move',installed:false,startedAt:new Date().toISOString()};
}

function describePlan(report,log) {
  log(`Observatory update on ${report.branch}, from ${report.remote} (${report.remoteUrl})`);
  log(`  ${short(report.from)} to ${short(report.to)}: ${report.commitCount} new commit${report.commitCount===1?'':'s'}`);
  for(const commit of report.commits.slice(0,10))log(`    ${short(commit.sha)} ${commit.subject}`);
  if(report.commitCount>10)log(`    and ${report.commitCount-10} more`);
  if(report.changelog.length) {
    log('  Changelog:');
    for(const line of report.changelog.slice(0,6))log(`    ${line}`);
    if(report.changelog.length>6)log(`    and ${report.changelog.length-6} more lines`);
  }
  log(`  Dependencies: ${report.lockfileChanged?`${LOCKFILE} changed, npm ci will run`:'unchanged'}`);
  if(report.patches.length)log(`  Local patches: ${report.patches.map(patch=>`${patch.name} ${patch.status==='applies'?'applies':patch.status==='conflicts'?'CONFLICTS':'not checked'}`).join(', ')}`);
}

async function converge(repo,state,{run,report,step,hook,log,json}) {
  let where=await position(repo,state);
  if(where.at==='unknown')throw stuck(state,where);
  const done=where.at==='patched' && where.applied===state.stepTrees.length-1;
  if(state.phase!=='move' && !done)throw stuck(state,{why:'the working folder changed after the code moved'});
  if(state.phase==='move') {
    if(where.at==='before' && state.oldTree!==state.fromTree) {
      await hook('remove-patches');
      log('- take the local patches out for the update');
      const index=await out(repo,['write-tree']);
      if(index!==state.fromTree)await unstage(repo);
      await git(repo,['apply','-R','--whitespace=nowarn'],{input:await treeDiff(repo,state.fromTree,state.oldTree)});
      where={at:'bare-old'};
    }
    if(where.at==='before' || where.at==='bare-old') {
      await hook('fast-forward');
      log(`- fast-forward ${state.branch} to ${short(state.to)}`);
      const index=await out(repo,['write-tree']);
      if(index!==state.fromTree)await unstage(repo);
      const merged=await git(repo,['merge','--ff-only','--quiet','--no-edit',state.to],{allowFail:true});
      if(merged.code!==0) {
        // Nothing moved if the folder is still the old commit without the patches: put the patches back and stop.
        const now=await position(repo,state);
        if(now.at!=='bare-old' && now.at!=='before')throw Error(`git merge failed: ${(merged.stderr || merged.stdout).trim()}`);
        if(now.at==='bare-old' && state.oldTree!==state.fromTree)
          await git(repo,['apply','--whitespace=nowarn'],{input:await treeDiff(repo,state.fromTree,state.oldTree)});
        await dropState(repo);
        throw new Stop('refused',EXIT.refused,`git could not fast-forward ${state.branch}: ${(merged.stderr || merged.stdout).trim()}`,
          {recovery:`The folder is as it was, on ${short(state.from)}, with your local patches in place. Fix what git named, then run the update again.`});
      }
      where={at:'bare-new',applied:0};
    } else if(where.at==='moved') {
      // The working folder already holds the new commit and only the branch did not move yet.
      await git(repo,['update-ref','-m','observatory update: fast-forward',`refs/heads/${state.branch}`,state.to,state.from]);
      where={at:'bare-new',applied:0};
    }
    step('fast-forward','done');
    if(state.patches.length) {
      await hook('apply-patches');
      await withTempIndex(repo,async(_,folder)=>{
        const files=await patchFiles(repo,state.patches,folder);
        // --3way works through the index, so it must match the working folder: set it to the step the folder is at.
        await git(repo,['read-tree',state.stepTrees[where.applied]]);
        await git(repo,['update-index','-q','--refresh'],{allowFail:true});
        for(let index=where.applied;index<state.patches.length;index++) {
          const patch=state.patches[index];
          await hook(`apply:${patch.name}`);
          log(`- apply ${patch.name}`);
          const applied=await git(repo,['apply','--3way','--whitespace=nowarn',files[patch.name]],{allowFail:true});
          if(applied.code!==0) {
            const conflicted=pathsOf((await git(repo,['diff','--name-only','-z','--diff-filter=U'],{allowFail:true})).stdout);
            await restore(repo,state,log);
            report.conflict={patch:patch.name,files:conflicted};
            const entry=report.patches.find(item=>item.name===patch.name);
            if(entry)Object.assign(entry,{status:'conflicts',files:conflicted});
            throw new Stop('conflict',EXIT.conflict,`The local patch ${patch.name} conflicts in ${conflicted.join(', ') || 'files it changes'}. The folder was put back on ${short(state.from)} as it was.`,
              {recovery:`Rebuild the patch against the new version: move ${patch.name} out of ${PATCH_FOLDER}, run the update, make the change again and save it with npm run patch:save -- <name>.`});
          }
        }
        // --3way stages what it applies. Keep the local changes unstaged, as they were before the update.
        await unstage(repo);
      });
      const tree=await worktreeTree(repo);
      if(tree!==state.newTree) {
        await restore(repo,state,log);
        throw new Stop('error',EXIT.error,'After applying the local patches the folder did not match the plan, so it was put back as it was.',
          {recovery:'Nothing was discarded. Check the patches in local-patches/ with git apply --check and run the update again.'});
      }
      step('apply-patches','done');
    } else step('apply-patches','skipped');
    state.phase='install';
    await saveState(repo,state);
  }

  if(state.lockfileChanged && !state.installed) {
    await hook('install');
    log('- install dependencies with npm ci');
    const installed=await run.install({repo,quiet:json});
    if(installed.code!==0)
      throw new Stop('setup-failed',EXIT.setupFailed,`The code was updated to ${short(state.to)}, but npm ci failed.`,
        {recovery:'Fix the problem npm printed, then run npm run update again. It picks up at the install step.'});
    state.installed=true;
    await saveState(repo,state);
    step('install','done');
  } else step('install',state.installed?'done':'skipped');

  if(state.phase==='install' || state.phase==='setup') {
    await hook('setup');
    state.phase='setup';
    await saveState(repo,state);
    log('- run npm run setup');
    const ran=await run.setup({repo,quiet:json});
    if(ran.code!==0) {
      step('setup','failed');
      throw new Stop('setup-failed',EXIT.setupFailed,`The code was updated to ${short(state.to)}, but npm run setup failed.`,
        {recovery:'Fix the problem setup printed, then run npm run update again. It picks up at the setup step.'});
    }
    state.phase='doctor';
    await saveState(repo,state);
  }
  step('setup','done');

  await hook('doctor');
  log('- run npm run doctor');
  const checked=await run.doctor({repo});
  let doctor=null;
  try {doctor=JSON.parse(checked.stdout);}catch {}
  report.doctor=doctor;
  step('doctor',doctor?'done':'failed');
  await dropState(repo);
  if(!json && doctor?.checks)for(const line of doctor.checks)log(`  ${line.ok===true?'ok  ':line.ok===false?'fix ':'note'}  ${line.text}${line.fix?`\n        ${line.fix}`:''}`);
  const from=`Updated from ${short(state.from)} to ${short(state.to)}`;
  const patches=state.patches.length?`, with ${state.patches.length} local patch${state.patches.length===1?'':'es'} applied`:'';
  if(!doctor || !doctor.ok)
    Object.assign(report,{result:'doctor-attention',exitCode:EXIT.doctorAttention,
      message:`${from}${patches}. ${doctor?'npm run doctor lists something to fix (above).':'npm run doctor did not finish, so this computer was not checked.'}`});
  else Object.assign(report,{result:'updated',exitCode:EXIT.ok,message:`${from}${patches}.`});
}

// Put the folder back on the recorded commit as it was before the update. The current working folder is first saved
// as a tree (printed in the result), so even a half-applied patch can be looked at later.
async function restore(repo,state,log) {
  log(`- put the folder back on ${short(state.from)}`);
  const snapshot=await worktreeTree(repo);
  const changed=pathsOf((await git(repo,['diff','--name-only','-z','--no-renames',state.toTree,snapshot])).stdout);
  await git(repo,['read-tree',state.toTree]);
  const tracked=[],created=[];
  for(const file of changed)((await git(repo,['cat-file','-e',`${state.toTree}:${file}`],{allowFail:true})).code===0?tracked:created).push(file);
  if(tracked.length)await git(repo,['checkout',state.toTree,'--pathspec-from-file=-','--pathspec-file-nul'],{input:tracked.join('\0')+'\0'});
  for(const file of created)await unlink(path.join(repo,file)).catch(()=>{});
  await git(repo,['update-index','-q','--refresh'],{allowFail:true});
  if(await worktreeTree(repo)!==state.toTree)
    throw new Stop('error',EXIT.error,'The update stopped and could not put the folder back by itself.',{recovery:
      `Nothing was discarded. The folder as it stood is saved as git tree ${snapshot}, and before the update it was ${state.oldTree} on commit ${state.from}. `+
      `Compare with git diff ${state.oldTree}, then run npm run update -- --abandon.`});
  // Back to the recorded commit: the same switch git checkout makes, then the branch, only if it still names the new commit.
  await git(repo,['read-tree','-m','-u',state.toTree,state.fromTree]);
  await git(repo,['update-ref','-m','observatory update: put back',`refs/heads/${state.branch}`,state.from,state.to]);
  if(state.oldTree!==state.fromTree)await git(repo,['apply','--whitespace=nowarn'],{input:await treeDiff(repo,state.fromTree,state.oldTree)});
  await git(repo,['update-index','-q','--refresh'],{allowFail:true});
  await dropState(repo);
}

export function parseArgs(argv) {
  const known=new Set(['--dry-run','--json','--no-fetch','--abandon']);
  const unknown=argv.filter(arg=>!known.has(arg));
  return {dryRun:argv.includes('--dry-run'),json:argv.includes('--json'),fetch:!argv.includes('--no-fetch'),abandon:argv.includes('--abandon'),unknown};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const options=parseArgs(process.argv.slice(2));
  if(options.unknown.length) {
    console.error(`Unknown option: ${options.unknown.join(' ')}. Options: --dry-run, --json, --no-fetch, --abandon.`);
    process.exitCode=EXIT.refused;
  } else {
    const report=await update({...options,log:options.json?line=>console.error(line):console.log});
    if(options.json)process.stdout.write(JSON.stringify(report,null,2)+'\n');
    process.exitCode=report.exitCode;
  }
}
