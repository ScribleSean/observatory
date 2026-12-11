// npm run patch:save -- <name>: save the working folder's uncommitted changes as local-patches/<name>.patch, so
// npm run update re-applies them after each update. New files count, ignored files do not. The folder is not changed.
// When other patches are already saved, the new one holds only what is on top of them, so each change is saved once.
import {existsSync} from 'node:fs';
import {mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PATCH_FOLDER,REPO,applyInIndex,git,readPatches,treeDiff,worktreeTree} from './update.mjs';

export const PATCH_NAME=/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * @returns {Promise<{ok: boolean, file?: string, replaced?: boolean, message: string}>}
 */
export async function savePatch({repo=REPO,name,replace=false}={}) {
  const bare=String(name ?? '').replace(/\.patch$/,'');
  if(!PATCH_NAME.test(bare))return {ok:false,message:'Give the patch a name of letters, digits, dots, dashes or underscores, for example: npm run patch:save -- 01-my-change'};
  if((await git(repo,['rev-parse','--show-toplevel'],{allowFail:true})).code!==0)return {ok:false,message:'This folder is not a git checkout.'};
  const fileName=`${bare}.patch`;
  const file=path.join(repo,PATCH_FOLDER,fileName);
  const replaced=existsSync(file);
  if(replaced && !replace)return {ok:false,message:`${PATCH_FOLDER}/${fileName} already exists. Pick another name, or add --replace to save over it.`};

  const head=(await git(repo,['rev-parse','HEAD^{tree}'])).stdout.trim();
  const others=(await readPatches(repo)).filter(patch=>patch.name!==fileName);
  const tree=await worktreeTree(repo);
  // The other patches, applied to HEAD, are the base. They must already be in the folder, or the new patch would undo them.
  let base=head;
  if(others.length) {
    const applied=await applyInIndex(repo,head,others,{threeWay:false});
    if(applied.failed)return {ok:false,message:`The saved patch ${applied.failed.patch} does not apply to this commit, so a new patch cannot be stacked on it. Fix or move that patch first.`};
    // A saved patch that still applies cleanly to the folder is missing from it. One already in the folder does not apply
    // again, even when later edits changed the same lines.
    for(const patch of others) {
      const again=await applyInIndex(repo,tree,[patch],{threeWay:false});
      if(!again.failed)return {ok:false,message:`The saved patch ${patch.name} is not in the working folder. Apply it first (git apply ${PATCH_FOLDER}/${patch.name}) or move it out of ${PATCH_FOLDER}.`};
    }
    base=applied.trees.at(-1);
  }
  const diff=await treeDiff(repo,base,tree);
  if(!diff.length)return {ok:false,message:others.length?'Nothing to save: every change in the folder is already in a saved patch.':'Nothing to save: the folder has no uncommitted changes.'};
  await mkdir(path.dirname(file),{recursive:true});
  await writeFile(file,diff);
  const files=(await git(repo,['diff','--name-only','--no-renames',base,tree])).stdout.trim().split('\n').filter(Boolean);
  return {ok:true,file,replaced,message:`${replaced?'Replaced':'Saved'} ${PATCH_FOLDER}/${fileName} (${files.length} file${files.length===1?'':'s'}). The folder was not changed. npm run update re-applies it after each update.`};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  const names=args.filter(arg=>!arg.startsWith('--'));
  try {
    const result=names.length===1?await savePatch({name:names[0],replace:args.includes('--replace')})
      :{ok:false,message:'Usage: npm run patch:save -- <name> [--replace]'};
    (result.ok?console.log:console.error)(result.message);
    process.exitCode=result.ok?0:1;
  } catch(error) {
    console.error(`patch:save stopped: ${error.message}`);
    process.exitCode=1;
  }
}
