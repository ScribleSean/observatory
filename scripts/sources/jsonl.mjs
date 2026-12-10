// Reads the complete lines of an append-only JSONL file from a byte offset. A line still being
// written (no newline yet) is left for the next read, so the returned offset is always the end of a
// whole line and a later read can resume there. With `final`, for a file that has stopped changing,
// a last line without a newline is read too when it is a whole JSON object.
//
// A .jsonl.zst file (Codex compresses a rollout once it is finished) is decompressed as a stream and
// read whole every time: it has no offsets to resume from, so the returned offset is its compressed size.
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import zlib from 'node:zlib';

const CHUNK=4*1024*1024;
const NEWLINE=0x0a;
const EDGE=64*1024;
export const MAX_LINE_BYTES=16*1024*1024;

const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);

// keep: markers as strings. A line is parsed only when it holds one of them, which skips the large
// attachment and request lines without decoding them. A line over maxLineBytes is never parsed:
// big(text) gets its first and last 64 KB instead. With `raw`, each gets the line's bytes (without the
// newline) instead of the parsed object, for a reader with its own parser. The bytes may be reused after
// each returns, so a caller that keeps a line copies it.
export async function readLines(file,{offset=0,keep=[],maxLineBytes=MAX_LINE_BYTES,big=null,final=false,maxBytes=MAX_ZST_BYTES,raw=false}={},each) {
  if(isCompressed(file))return readCompressed(file,{keep,maxLineBytes,big,maxBytes,raw},each);
  const markers=keep.map(text=>Buffer.from(text));
  const wanted=line=>!markers.length || markers.some(marker=>line.indexOf(marker)>=0);
  let handle;
  try {handle=await fs.open(file,'r');}
  catch(error) {if(error.code==='ENOENT')return {offset,size:0,missing:true};throw error;}
  try {
    const {size}=await handle.stat();
    if(size<offset)return {offset:0,size,shrunk:true};
    const finish=line=>{
      if(!wanted(line))return;
      if(raw)return each(line);
      let event;
      try {event=JSON.parse(line.toString('utf8'));} catch {return;}
      if(object(event))each(event);
    };
    const buffer=Buffer.allocUnsafe(CHUNK);
    // readAt: where the next chunk starts. done: the end of the last whole line handled.
    // parts: the start of a line that crosses a chunk edge. head: set while skipping a line too long to parse.
    let readAt=offset,done=offset,parts=[],partBytes=0,head=null;
    while(readAt<size) {
      const chunkStart=readAt;
      const {bytesRead}=await handle.read(buffer,0,Math.min(CHUNK,size-readAt),readAt);
      if(!bytesRead)break;
      readAt+=bytesRead;
      let start=0;
      for(;;) {
        const end=buffer.indexOf(NEWLINE,start);
        if(end<0 || end>=bytesRead)break;
        const piece=buffer.subarray(start,end);
        if(head!==null) {
          if(big)big(head+Buffer.concat([...parts,piece]).subarray(-EDGE).toString('utf8'));
          head=null;
        } else if(partBytes+piece.length>maxLineBytes) {
          // Over the cap in the chunk that ends it: skipped like any other long line.
          if(big) {const line=Buffer.concat([...parts,piece]);big(line.subarray(0,EDGE).toString('utf8')+line.subarray(-EDGE).toString('utf8'));}
        } else finish(parts.length?Buffer.concat([...parts,piece]):piece);
        parts=[];partBytes=0;
        done=chunkStart+end+1;
        start=end+1;
      }
      if(start<bytesRead) {
        const rest=Buffer.from(buffer.subarray(start,bytesRead));
        if(head===null) {
          parts.push(rest);partBytes+=rest.length;
          if(partBytes>maxLineBytes) {head=Buffer.concat(parts).subarray(0,EDGE).toString('utf8');parts=[];}
        } else parts=[Buffer.concat([...parts,rest]).subarray(-EDGE)];
      }
    }
    if(final && head===null && parts.length && readAt===size) {
      const line=Buffer.concat(parts);
      let event=null;
      try {event=JSON.parse(line.toString('utf8'));} catch {}
      if(object(event)) {
        if(wanted(line))each(raw?line:event);
        done=size;
      }
    }
    return {offset:done,size};
  } finally {await handle.close();}
}

// Decompressed bytes allowed from one .zst file, so a damaged or hostile file cannot fill memory or disk time.
export const MAX_ZST_BYTES=4*1024*1024*1024;
export const isCompressed=file=>file.endsWith('.jsonl.zst');
export const isTranscript=name=>name.endsWith('.jsonl') || name.endsWith('.jsonl.zst');
// The file name without .jsonl or .jsonl.zst.
export const transcriptBase=file=>file.replace(/\.jsonl(\.zst)?$/,'');
// Node added zstd in 22.15. On an older Node a compressed file cannot be read, which makes its tool
// Unknown rather than smaller.
export class NeedsNewerNode extends Error {constructor() {super('Reading .jsonl.zst needs Node 22.15 or later');this.reason='node-zstd';}}
export class TooLarge extends Error {constructor() {super('A compressed transcript is larger than the cap');this.reason='too-large';}}

async function readCompressed(file,{keep,maxLineBytes,big,maxBytes,raw},each) {
  if(typeof zlib.createZstdDecompress!=='function')throw new NeedsNewerNode();
  let size;
  try {({size}=await fs.stat(file));}
  catch(error) {if(error.code==='ENOENT')return {offset:0,size:0,missing:true};throw error;}
  const markers=keep.map(text=>Buffer.from(text));
  const wanted=line=>!markers.length || markers.some(marker=>line.indexOf(marker)>=0);
  const finish=line=>{
    if(!wanted(line))return;
    if(raw)return each(line);
    let event;
    try {event=JSON.parse(line.toString('utf8'));} catch {return;}
    if(object(event))each(event);
  };
  const source=createReadStream(file);
  const inflate=zlib.createZstdDecompress();
  source.on('error',error=>inflate.destroy(error));
  source.pipe(inflate);
  let parts=[],partBytes=0,head=null,total=0;
  try {
    for await (const chunk of inflate) {
      total+=chunk.length;
      if(total>maxBytes)throw new TooLarge();
      let start=0;
      for(;;) {
        const end=chunk.indexOf(NEWLINE,start);
        if(end<0)break;
        const piece=chunk.subarray(start,end);
        if(head!==null) {
          if(big)big(head+Buffer.concat([...parts,piece]).subarray(-EDGE).toString('utf8'));
          head=null;
        } else if(partBytes+piece.length>maxLineBytes) {
          // Over the cap in the chunk that ends it: skipped like any other long line.
          if(big) {const line=Buffer.concat([...parts,piece]);big(line.subarray(0,EDGE).toString('utf8')+line.subarray(-EDGE).toString('utf8'));}
        } else finish(parts.length?Buffer.concat([...parts,piece]):piece);
        parts=[];partBytes=0;start=end+1;
      }
      if(start<chunk.length) {
        const rest=Buffer.from(chunk.subarray(start));
        if(head===null) {
          parts.push(rest);partBytes+=rest.length;
          if(partBytes>maxLineBytes) {head=Buffer.concat(parts).subarray(0,EDGE).toString('utf8');parts=[];}
        } else parts=[Buffer.concat([...parts,rest]).subarray(-EDGE)];
      }
    }
  } finally {source.destroy();inflate.destroy();}
  // A compressed file is finished, so a last line without a newline counts when it is whole JSON.
  if(head===null && parts.length)finish(Buffer.concat(parts));
  else if(head!==null && big)big(head+Buffer.concat(parts).subarray(-EDGE).toString('utf8'));
  return {offset:size,size};
}
