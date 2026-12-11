// npm run update and npm run patch:save against temporary git repositories: an upstream bare repository, a "dev"
// clone that pushes new versions, and the "user" clone being updated. Setup, install and doctor are stand-ins, so no
// test needs the menu bar app or a real setup.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile,execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {EXIT,STATE_FILE,changelogLines,engineFloor,parseArgs,update,versionAtLeast} from '../scripts/update.mjs';
import {savePatch} from '../scripts/patch-save.mjs';
import {withFolder} from './helpers.mjs';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');

// Every git command in this file, the script's included, reads only this configuration.
const gitHome=mkdtempSync(path.join(tmpdir(),'observatory-update-git-'));
writeFileSync(path.join(gitHome,'gitconfig'),'[user]\n\tname = Test\n\temail = test@example.invalid\n[commit]\n\tgpgsign = false\n'+
  '[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[advice]\n\tdetachedHead = false\n');
process.env.GIT_CONFIG_GLOBAL=path.join(gitHome,'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM='1';
process.on('exit',()=>rmSync(gitHome,{recursive:true,force:true}));

const gitSync=(cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const APP=['line one','line two','line three','line four','line five','line six','line seven',''].join('\n');

async function fixture(folder) {
  const remote=path.join(folder,'upstream.git'),dev=path.join(folder,'dev'),user=path.join(folder,'user');
  gitSync(folder,'init','-q','--bare',remote);
  gitSync(folder,'init','-q',dev);
  const files={'package.json':JSON.stringify({name:'observatory',version:'1.0.0',engines:{node:'>=20.0.0'}},null,2)+'\n',
    'package-lock.json':'{"lockfileVersion": 3, "packages": {}}\n','CHANGELOG.md':'# Changelog\n\n- First version.\n',
    'app.txt':APP,'.gitignore':'/local-patches/\n/node_modules/\n/mine.local\n'};
  for(const [name,text] of Object.entries(files))await writeFile(path.join(dev,name),text);
  gitSync(dev,'add','-A');gitSync(dev,'commit','-qm','First version');
  gitSync(dev,'remote','add','origin',remote);gitSync(dev,'push','-q','origin','main');
  gitSync(folder,'clone','-q',remote,user);
  const push=async(change,message)=>{
    for(const [name,text] of Object.entries(change))await writeFile(path.join(dev,name),text);
    gitSync(dev,'add','-A');gitSync(dev,'commit','-qm',message);gitSync(dev,'push','-q','origin','main');
    return gitSync(dev,'rev-parse','HEAD');
  };
  return {remote,dev,user,push,head:()=>gitSync(user,'rev-parse','HEAD'),read:name=>readFile(path.join(user,name),'utf8'),
    write:(name,text)=>writeFile(path.join(user,name),text),status:()=>gitSync(user,'status','--porcelain'),
    state:()=>existsSync(gitSync(user,'rev-parse','--absolute-git-dir')+'/'+STATE_FILE)};
}

const edit=(text,index,line)=>{const lines=text.split('\n');lines[index]=line;return lines.join('\n');};

function stand_ins({setup=0,install=0,doctorOk=true}={}) {
  const calls=[];
  return {calls,commands:{
    install:async()=>{calls.push('install');return {code:install};},
    setup:async()=>{calls.push('setup');return {code:setup};},
    doctor:async()=>{calls.push('doctor');return {code:doctorOk?0:1,stdout:JSON.stringify({schema:1,ok:doctorOk,checks:[{ok:doctorOk,text:'Test check'}]})};},
  }};
}
const run=(f,options={})=>update({repo:f.user,log:()=>{},platform:'linux',...options});

test('up to date: nothing runs and nothing changes',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  const before=f.head();
  const report=await run(f,{commands});
  assert.equal(report.result,'up-to-date');
  assert.equal(report.exitCode,EXIT.ok);
  assert.equal(f.head(),before);
  assert.deepEqual(calls,[]);
}));

test('fast-forward: a dry run shows the commits and changelog and changes nothing, then the update moves, runs setup and doctor',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  const before=f.head(),tracking=gitSync(f.user,'rev-parse','origin/main');
  const to=await f.push({'app.txt':edit(APP,4,'line five, better'),'CHANGELOG.md':'# Changelog\n\n- **Better line five.** It reads better.\n- First version.\n'},'Improve line five');
  const dry=await run(f,{commands,dryRun:true});
  assert.equal(dry.result,'would-update');
  assert.equal(dry.exitCode,EXIT.ok);
  assert.equal(dry.to,to);
  assert.deepEqual(dry.commits.map(commit=>commit.subject),['Improve line five']);
  assert.deepEqual(dry.changelog,['Better line five. It reads better.']);
  assert.equal(f.head(),before);
  assert.equal(gitSync(f.user,'rev-parse','origin/main'),tracking,'a dry run writes no ref');
  assert.equal(f.state(),false);
  assert.deepEqual(calls,[]);

  const report=await run(f,{commands});
  assert.equal(report.result,'updated');
  assert.equal(report.exitCode,EXIT.ok);
  assert.equal(f.head(),to);
  assert.equal(report.from,before);
  assert.match(report.message,new RegExp(`Updated from ${before.slice(0,7)} to ${to.slice(0,7)}`));
  assert.deepEqual(calls,['setup','doctor']);
  assert.equal(f.status(),'');
  assert.equal(f.state(),false);
}));

test('run twice: the second run finds nothing to do',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.push({'app.txt':edit(APP,0,'LINE ONE')},'Shout');
  assert.equal((await run(f,{commands})).result,'updated');
  const after=f.head();
  const second=await run(f,{commands});
  assert.equal(second.result,'up-to-date');
  assert.equal(f.head(),after);
  assert.deepEqual(calls,['setup','doctor']);
}));

test('diverged branch: refuses and changes nothing',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.write('app.txt',edit(APP,6,'my line seven'));
  gitSync(f.user,'commit','-qam','My own commit');
  const mine=f.head();
  await f.push({'app.txt':edit(APP,0,'upstream line one')},'Upstream change');
  const report=await run(f,{commands});
  assert.equal(report.result,'refused');
  assert.equal(report.exitCode,EXIT.refused);
  assert.match(report.message,/1 commit that origin does not/);
  assert.equal(f.head(),mine);
  assert.deepEqual(calls,[]);
}));

test('a remote with unrelated history is refused',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins();
  const other=path.join(folder,'other');
  gitSync(folder,'init','-q',other);
  await writeFile(path.join(other,'x.txt'),'x\n');
  gitSync(other,'add','-A');gitSync(other,'commit','-qm','Unrelated');
  gitSync(f.user,'remote','set-url','origin',other);
  const report=await run(f,{commands});
  assert.equal(report.result,'refused');
  assert.match(report.message,/shares no history/);
}));

test('dirty tree: refuses, names the files and leaves them alone',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.push({'app.txt':edit(APP,0,'upstream')},'Upstream');
  const before=f.head();
  await f.write('app.txt',edit(APP,3,'unsaved work'));
  await f.write('notes.txt','new file\n');
  const report=await run(f,{commands});
  assert.equal(report.result,'refused');
  assert.equal(report.exitCode,EXIT.refused);
  assert.deepEqual(report.dirty.sort(),['app.txt','notes.txt']);
  assert.match(report.recovery,/patch:save/);
  assert.equal(f.head(),before);
  assert.equal(await f.read('app.txt'),edit(APP,3,'unsaved work'));
  assert.equal(await f.read('notes.txt'),'new file\n');
  assert.deepEqual(calls,[]);
}));

test('ignored files do not count as changes',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins();
  await mkdir(path.join(f.user,'node_modules'));
  await f.write('node_modules/x.js','ignored\n');
  await f.push({'app.txt':edit(APP,0,'upstream')},'Upstream');
  assert.equal((await run(f,{commands})).result,'updated');
}));

test('an ignored local file at a path the new version starts tracking: refuses and leaves the file alone',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.write('mine.local','my own settings\n');
  const before=f.head();
  await f.push({'.gitignore':'/local-patches/\n/node_modules/\n','mine.local':'upstream content\n'},'Ship mine.local');
  const dry=await run(f,{commands,dryRun:true});
  assert.equal(dry.result,'refused');
  const report=await run(f,{commands});
  assert.equal(report.result,'refused');
  assert.equal(report.exitCode,EXIT.refused);
  assert.match(report.message,/mine\.local/);
  assert.deepEqual(report.dirty,['mine.local']);
  assert.equal(f.head(),before);
  assert.equal(await f.read('mine.local'),'my own settings\n');
  assert.equal(f.state(),false);
  assert.deepEqual(calls,[]);
}));

for(const flag of ['--assume-unchanged','--skip-worktree']) {
  test(`hidden edits (${flag}) are refused before anything moves`,()=>withFolder(async folder=>{
    const f=await fixture(folder),{calls,commands}=stand_ins();
    const before=f.head();
    await f.push({'CHANGELOG.md':'# Changelog\n\n- Second.\n- First version.\n'},'Upstream');
    gitSync(f.user,'update-index',flag,'CHANGELOG.md');
    await f.write('CHANGELOG.md','hidden local edit\n');
    const report=await run(f,{commands});
    assert.equal(report.result,'refused');
    assert.equal(report.exitCode,EXIT.refused);
    assert.deepEqual(report.dirty,['CHANGELOG.md']);
    assert.match(report.recovery,/update-index --no-/);
    assert.equal(f.head(),before);
    assert.equal(await f.read('CHANGELOG.md'),'hidden local edit\n');
    assert.deepEqual(calls,[]);
  }));
}

test('the fast-forward itself fails after the patches came out: they go back in and the run is refused, not left half done',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.write('app.txt',edit(APP,0,'my line one'));
  assert.equal((await savePatch({repo:f.user,name:'mine'})).ok,true);
  const before=f.head();
  await f.push({'CHANGELOG.md':'# Changelog\n\n- Second.\n- First version.\n'},'Upstream');
  // Between taking the patches out and the merge, a hidden edit appears that the merge refuses to overwrite.
  const hooks={step:async name=>{
    if(name!=='fast-forward')return;
    gitSync(f.user,'update-index','--skip-worktree','CHANGELOG.md');
    await f.write('CHANGELOG.md','hidden local edit\n');
  }};
  const report=await run(f,{commands,hooks});
  assert.equal(report.result,'refused',report.message);
  assert.equal(report.exitCode,EXIT.refused);
  assert.match(report.message,/fast-forward/);
  assert.equal(f.head(),before);
  assert.equal(await f.read('app.txt'),edit(APP,0,'my line one'),'the patch is back in the folder');
  assert.equal(await f.read('CHANGELOG.md'),'hidden local edit\n');
  assert.equal(f.state(),false,'nothing is left to resume');
  assert.deepEqual(calls,[]);
}));

test('lockfile changed: dependencies are installed before setup, and only then',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.push({'package-lock.json':'{"lockfileVersion": 3, "packages": {"": {"name": "observatory"}}}\n'},'New lockfile');
  const report=await run(f,{commands});
  assert.equal(report.lockfileChanged,true);
  assert.deepEqual(calls,['install','setup','doctor']);
  assert.deepEqual(report.steps.find(step=>step.name==='install'),{name:'install',status:'done'});
}));

test('patch applies: a saved local change is kept across the update and stays unstaged',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.write('app.txt',edit(APP,0,'my line one'));
  await f.write('extra.txt','my new file\n');
  const saved=await savePatch({repo:f.user,name:'01-mine'});
  assert.equal(saved.ok,true,saved.message);
  const to=await f.push({'app.txt':edit(APP,6,'upstream line seven')},'Upstream seven');
  const dry=await run(f,{commands,dryRun:true});
  assert.deepEqual(dry.patches,[{name:'01-mine.patch',status:'applies',files:[]}]);
  const report=await run(f,{commands});
  assert.equal(report.result,'updated',report.message);
  assert.equal(f.head(),to);
  assert.equal(await f.read('app.txt'),edit(edit(APP,0,'my line one'),6,'upstream line seven'));
  assert.equal(await f.read('extra.txt'),'my new file\n');
  assert.deepEqual(f.status().split('\n').map(line=>line.trim()).sort(),['?? extra.txt','M app.txt']);
  assert.deepEqual(calls,['setup','doctor']);
  // Again with the patch applied: up to date, then another update keeps it too.
  assert.equal((await run(f,{commands})).result,'up-to-date');
  await f.push({'app.txt':edit(edit(APP,6,'upstream line seven'),3,'upstream line four')},'Upstream four');
  assert.equal((await run(f,{commands})).result,'updated');
  assert.equal(await f.read('app.txt'),edit(edit(edit(APP,0,'my line one'),6,'upstream line seven'),3,'upstream line four'));
}));

test('patches apply in name order, each on top of the one before',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins();
  await f.write('app.txt',edit(APP,1,'first'));
  assert.equal((await savePatch({repo:f.user,name:'01-a'})).ok,true);
  await f.write('app.txt',edit(APP,1,'second'));
  const second=await savePatch({repo:f.user,name:'02-b'});
  assert.equal(second.ok,true,second.message);
  const patch=await readFile(path.join(f.user,'local-patches','02-b.patch'),'utf8');
  assert.match(patch,/^-first$/m,'the second patch is on top of the first');
  await f.push({'app.txt':edit(APP,5,'upstream six')},'Upstream six');
  const report=await run(f,{commands});
  assert.equal(report.result,'updated',report.message);
  assert.equal(await f.read('app.txt'),edit(edit(APP,1,'second'),5,'upstream six'));
}));

test('patch conflicts: stops before anything moves, names the patch and files, folder as it was',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.write('app.txt',edit(APP,0,'my line one'));
  assert.equal((await savePatch({repo:f.user,name:'mine'})).ok,true);
  const before=f.head();
  await f.push({'app.txt':edit(APP,0,'their line one')},'Upstream one');
  const report=await run(f,{commands});
  assert.equal(report.result,'conflict');
  assert.equal(report.exitCode,EXIT.conflict);
  assert.deepEqual(report.conflict,{patch:'mine.patch',files:['app.txt']});
  assert.equal(f.head(),before);
  assert.equal(await f.read('app.txt'),edit(APP,0,'my line one'));
  assert.equal(f.status(),'M app.txt');
  assert.equal(f.state(),false);
  assert.deepEqual(calls,[]);
}));

test('a patch that fails after the fast-forward puts the folder back on the recorded commit',()=>withFolder(async folder=>{
  const f=await fixture(folder),{calls,commands}=stand_ins();
  await f.write('app.txt',edit(APP,0,'my line one'));
  await f.write('extra.txt','mine\n');
  assert.equal((await savePatch({repo:f.user,name:'mine'})).ok,true);
  const before=f.head();
  await f.push({'app.txt':edit(APP,6,'upstream seven'),'added.txt':'upstream file\n'},'Upstream');
  // Something outside the update changes the file between the plan and the apply, so the real apply fails.
  const hooks={step:async name=>{if(name==='apply:mine.patch')await f.write('app.txt','changed underneath\n');}};
  const report=await run(f,{commands,hooks});
  assert.equal(report.result,'conflict',report.message);
  assert.equal(report.exitCode,EXIT.conflict);
  assert.equal(report.conflict.patch,'mine.patch');
  assert.equal(f.head(),before);
  assert.equal(gitSync(f.user,'symbolic-ref','HEAD'),'refs/heads/main');
  assert.equal(await f.read('app.txt'),edit(APP,0,'my line one'));
  assert.equal(await f.read('extra.txt'),'mine\n');
  assert.equal(existsSync(path.join(f.user,'added.txt')),false);
  assert.equal(f.state(),false);
  assert.deepEqual(calls,[]);
}));

for(const stopAt of ['remove-patches','fast-forward','apply-patches','apply:mine.patch','install','setup','doctor']) {
  test(`interrupted at ${stopAt}: the next run finishes the update`,()=>withFolder(async folder=>{
    const f=await fixture(folder),{calls,commands}=stand_ins();
    await f.write('app.txt',edit(APP,0,'my line one'));
    assert.equal((await savePatch({repo:f.user,name:'mine'})).ok,true);
    const to=await f.push({'app.txt':edit(APP,6,'upstream seven'),'package-lock.json':'{"lockfileVersion": 3, "packages": {"": {}}}\n'},'Upstream');
    const first=await run(f,{commands,hooks:{step:name=>{if(name===stopAt)throw Error('interrupted');}}});
    assert.equal(first.result,'error');
    assert.equal(first.exitCode,EXIT.error);
    assert.match(first.recovery,/npm run update again/);
    assert.equal(f.state(),true);
    const second=await run(f,{commands});
    assert.equal(second.result,'updated',second.message);
    assert.equal(second.resumed,true);
    assert.equal(f.head(),to);
    assert.equal(await f.read('app.txt'),edit(edit(APP,0,'my line one'),6,'upstream seven'));
    assert.equal(f.state(),false);
    assert.equal(calls.filter(call=>call==='setup').length>=1,true);
    assert.equal(calls.at(-1),'doctor');
  }));
}

test('interrupted inside the fast-forward, after the files moved and before the branch did: the next run finishes it',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins();
  const from=f.head();
  const to=await f.push({'app.txt':edit(APP,6,'upstream seven')},'Upstream');
  const first=await run(f,{commands,hooks:{step:name=>{if(name==='fast-forward')throw Error('interrupted');}}});
  assert.equal(first.result,'error');
  gitSync(f.user,'read-tree','-m','-u',from,to);
  assert.equal(f.head(),from);
  const second=await run(f,{commands});
  assert.equal(second.result,'updated',second.message);
  assert.equal(f.head(),to);
  assert.equal(f.status(),'');
}));

test('a stopped update whose folder changed since is left alone until --abandon',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins({setup:1});
  await f.push({'app.txt':edit(APP,6,'upstream seven')},'Upstream');
  const failed=await run(f,{commands});
  assert.equal(failed.result,'setup-failed');
  assert.equal(failed.exitCode,EXIT.setupFailed);
  await f.write('app.txt','edited after the failure\n');
  const stuck=await run(f,{commands:stand_ins().commands});
  assert.equal(stuck.result,'refused');
  assert.match(stuck.recovery,/--abandon/);
  assert.equal(await f.read('app.txt'),'edited after the failure\n');
  const abandoned=await run(f,{abandon:true});
  assert.equal(abandoned.result,'abandoned');
  assert.equal(f.state(),false);
  assert.equal(await f.read('app.txt'),'edited after the failure\n');
}));

test('setup fails: exit 4, and the next run retries setup',()=>withFolder(async folder=>{
  const f=await fixture(folder);
  const to=await f.push({'app.txt':edit(APP,6,'upstream seven')},'Upstream');
  const failing=stand_ins({setup:1});
  const first=await run(f,{commands:failing.commands});
  assert.equal(first.exitCode,EXIT.setupFailed);
  assert.equal(f.head(),to);
  assert.deepEqual(failing.calls,['setup']);
  const working=stand_ins();
  const second=await run(f,{commands:working.commands});
  assert.equal(second.result,'updated');
  assert.deepEqual(working.calls,['setup','doctor']);
}));

test('doctor lists something to fix: exit 5 after a finished update',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins({doctorOk:false});
  await f.push({'app.txt':edit(APP,6,'upstream seven')},'Upstream');
  const report=await run(f,{commands});
  assert.equal(report.result,'doctor-attention');
  assert.equal(report.exitCode,EXIT.doctorAttention);
  assert.equal(report.doctor.ok,false);
  assert.equal(f.state(),false);
}));

test('a new version that needs a newer Node is refused before anything moves',()=>withFolder(async folder=>{
  const f=await fixture(folder),{commands}=stand_ins();
  const before=f.head();
  await f.push({'package.json':JSON.stringify({name:'observatory',engines:{node:'>=99.0.0'}})+'\n'},'Needs Node 99');
  const report=await run(f,{commands,nodeVersion:'22.15.0'});
  assert.equal(report.result,'refused');
  assert.match(report.message,/Node 99\.0\.0/);
  assert.equal(f.head(),before);
}));

test('the JSON report keeps its field names',()=>withFolder(async folder=>{
  const f=await fixture(folder);
  const report=await run(f,{dryRun:true});
  assert.deepEqual(Object.keys(report),['schema','result','exitCode','dryRun','resumed','branch','remote','remoteUrl','from','to',
    'commitCount','commits','changelog','lockfileChanged','patches','conflict','dirty','steps','doctor','message','recovery']);
}));

test('patch:save refuses to stack on a saved patch that is not in the folder',()=>withFolder(async folder=>{
  const f=await fixture(folder);
  await f.write('app.txt',edit(APP,1,'first'));
  assert.equal((await savePatch({repo:f.user,name:'01-a'})).ok,true);
  await f.write('app.txt',edit(APP,5,'only this'));
  const result=await savePatch({repo:f.user,name:'02-b'});
  assert.equal(result.ok,false);
  assert.match(result.message,/01-a\.patch is not in the working folder/);
}));

test('patch:save checks the name, refuses an empty diff and an existing file unless --replace',()=>withFolder(async folder=>{
  const f=await fixture(folder);
  assert.equal((await savePatch({repo:f.user,name:'../escape'})).ok,false);
  assert.match((await savePatch({repo:f.user,name:'empty'})).message,/Nothing to save/);
  await f.write('app.txt',edit(APP,2,'mine'));
  assert.equal((await savePatch({repo:f.user,name:'one.patch'})).ok,true);
  assert.equal(existsSync(path.join(f.user,'local-patches','one.patch')),true);
  assert.match((await savePatch({repo:f.user,name:'one'})).message,/already exists/);
  await f.write('app.txt',edit(APP,2,'mine, again'));
  const replaced=await savePatch({repo:f.user,name:'one',replace:true});
  assert.equal(replaced.replaced,true);
  assert.match(await readFile(path.join(f.user,'local-patches','one.patch'),'utf8'),/^\+mine, again$/m);
  assert.equal(await f.read('app.txt'),edit(APP,2,'mine, again'),'saving changes nothing in the folder');
}));

test('the update and doctor commands print JSON on stdout with their exit code',async()=>{
  const runNode=(args,env={})=>new Promise(resolve=>execFile(process.execPath,args,{cwd:ROOT,env:{...process.env,...env}},
    (error,stdout)=>resolve({code:error?error.code:0,stdout})));
  const abandon=await runNode(['scripts/update.mjs','--abandon','--dry-run','--json']);
  assert.equal(abandon.code,0);
  assert.equal(JSON.parse(abandon.stdout).schema,1);
  const unknown=await runNode(['scripts/update.mjs','--force']);
  assert.equal(unknown.code,EXIT.refused);
  const doctor=await runNode(['scripts/doctor.mjs','--json'],{OBSERVATORY_CONFIG:path.join(tmpdir(),'observatory-no-such-config.json')});
  assert.equal(doctor.code,1);
  assert.deepEqual(Object.keys(JSON.parse(doctor.stdout)),['schema','ok','checks']);
  assert.equal(JSON.parse(doctor.stdout).ok,false);
});

test('helpers: engines floor, version compare, changelog lines and arguments',()=>{
  assert.deepEqual(engineFloor('>=22.15.0'),[22,15,0]);
  assert.deepEqual(engineFloor('>= 22'),[22,0,0]);
  assert.equal(engineFloor('^22'),null);
  assert.equal(versionAtLeast('22.15.0',[22,15,0]),true);
  assert.equal(versionAtLeast('22.9.1',[22,15,0]),false);
  assert.equal(versionAtLeast('23.0.0',[22,15,0]),true);
  assert.deepEqual(changelogLines('+++ b/CHANGELOG.md\n+- **Bold.** Text.\n+\n-- removed\n+### Fixed'),['Bold. Text.','### Fixed']);
  assert.deepEqual(parseArgs(['--dry-run','--json']),{dryRun:true,json:true,fetch:true,abandon:false,unknown:[]});
});
