// Request times from a tool's own JSON-lines logs, for estimates. Only the times leave this file.
import {open,lstat,readdir} from 'node:fs/promises';
import path from 'node:path';

const MAX_BYTES=400*1024*1024;
const MAX_FILES=5000;

/**
 * Times of the matching lines since `since`, oldest first. Null when there is no folder to read or more log than one
 * collection may read, since a partial count would read as less use than there was.
 * @param {{folders:string[], name:RegExp, line:string, request:(row:any)=>boolean, time:string, since:number, maxBytes?:number}} options
 *   name: matched against the path below the folder. line: text every matching line holds, checked before parsing.
 */
export async function requestTimes({folders,name,line,request,time,since,maxBytes=MAX_BYTES}) {
  const files=[];
  let found=false,bytes=0;
  for(const folder of folders) {
    let entries;
    try {entries=await readdir(folder,{recursive:true,withFileTypes:true});} catch {continue;}
    found=true;
    for(const entry of entries) {
      const file=path.join(entry.parentPath,entry.name);
      if(!entry.isFile() || !name.test(path.relative(folder,file).split(path.sep).join('/')))continue;
      const info=await lstat(file).catch(()=>null);
      if(!info?.isFile() || info.mtimeMs<since)continue;
      files.push(file);bytes+=info.size;
      if(files.length>MAX_FILES || bytes>maxBytes)return null;
    }
  }
  if(!found)return null;
  const times=[];
  for(const file of files) {
    const handle=await open(file,'r');
    try {
      for await(const text of handle.readLines()) {
        if(!text.includes(line))continue;
        try {
          const row=JSON.parse(text),at=Date.parse(row?.[time]);
          if(Number.isFinite(at) && at>=since && request(row))times.push(at);
        } catch {}
      }
    } finally {await handle.close().catch(()=>{});}
  }
  return times.sort((a,b)=>a-b);
}
