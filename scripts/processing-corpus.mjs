#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as http from 'node:http';

export const repositoryRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export const corpusRoot=join(repositoryRoot,'work','processing-corpus');
export const corpusManifest=JSON.parse(await readFile(join(repositoryRoot,'docs','processing-corpus.json'),'utf8'));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function checked(entry,bytes){
  if(bytes.length!==entry.bytes||hash(bytes)!==entry.sha256)throw new Error(`${entry.file}: pinned size/SHA-256 mismatch; do not silently update the corpus manifest`);
  return bytes;
}
async function download(entry){
  if(entry.git_object)return checked(entry,execFileSync('git',['show',entry.git_object],{cwd:repositoryRoot,maxBuffer:entry.bytes+1024}));
  // Node 24 supports the same explicit proxy variables as common CLI downloaders.
  const restoreProxy=http.setGlobalProxyFromEnv?.();
  const failures=[];
  try{for(const url of entry.download_urls){
    try{
      const response=await fetch(url,{signal:AbortSignal.timeout(30_000)});
      if(!response.ok)throw new Error(`HTTP ${response.status}`);
      const reader=response.body.getReader();const parts=[];let size=0;
      try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>entry.bytes)throw new Error('response exceeds pinned size');parts.push(Buffer.from(value));}}
      finally{await reader.cancel();}
      return checked(entry,Buffer.concat(parts));
    }catch(error){failures.push(`${url}: ${error.message}`);}
  }
  throw new Error(`${entry.file}: download unavailable or upstream bytes changed\n${failures.join('\n')}`);
  }finally{restoreProxy?.();}
}
/** Default check is offline; fetching is explicit and never accepts a new fingerprint. */
export async function ensureCorpus({fetchMissing=false}={}){
  if(fetchMissing)await mkdir(corpusRoot,{recursive:true});
  for(const entry of corpusManifest.entries){
    const path=join(corpusRoot,entry.file);let bytes;
    try{bytes=await readFile(path);}
    catch(error){if(error.code!=='ENOENT')throw error;if(!fetchMissing)throw new Error(`Missing ${entry.file}; run node scripts/processing-corpus.mjs --fetch`);}
    if(bytes)checked(entry,bytes);
    else{
      bytes=await download(entry);const temporary=path+'.download';
      try{await writeFile(temporary,bytes,{flag:'wx',mode:0o600});await rename(temporary,path);}
      finally{await rm(temporary,{force:true});}
    }
    if(fetchMissing)await writeFile(path+'.NOTICE.txt',entry.notice+'\n',{mode:0o600});
  }
  return corpusManifest;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(process.argv.slice(2).some(arg=>!['--fetch','--check'].includes(arg)))throw new Error('Usage: node scripts/processing-corpus.mjs [--check|--fetch]');
  await ensureCorpus({fetchMissing:process.argv.includes('--fetch')});
  for(const entry of corpusManifest.entries)process.stdout.write(`${entry.sha256}  ${entry.file} (${entry.bytes} bytes)\n`);
}
