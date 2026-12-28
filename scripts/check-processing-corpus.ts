import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureCorpus, corpusRoot, repositoryRoot } from './processing-corpus.mjs';
import { parseEpubFile } from '../server/processing/epub.js';
import { splitSource } from '../server/processing/text.js';
import { bindSourceStructure } from '../server/processing/structure.js';
import { parsePdfPage, pdfPageBlocks } from '../server/processing/pdf.js';
import { closeProcessingWorker } from '../server/processing/client.js';
import { processingPlan, withProcessingContext } from '../server/processing/context.js';
import { parseSource } from '../server/research/sources.js';
import { markdownStructure } from '../server/research/structure.js';
import { blockId, digest } from '../server/research/text.js';
import type { ParsedBlock, SourceBlock } from '../server/research/types.js';
import type { StructureRange } from '../server/research/structure.js';

const manifest=await ensureCorpus();
const baselineDirectory=join(corpusRoot,'baseline');
const baselineFiles=['server/errors.ts','server/research/archive.ts','server/research/epub-parser.ts','server/research/sources.ts','server/research/structure.ts','server/research/text.ts','server/research/types.ts','server/pdf/text.ts','server/pdf/config.ts'];
for(const file of baselineFiles){const path=join(baselineDirectory,file);await mkdir(dirname(path),{recursive:true});await writeFile(path,execFileSync('git',['show',`${manifest.baseline_sha}:${file}`],{cwd:repositoryRoot}));}
const baselineEpub=await import(pathToFileURL(join(baselineDirectory,'server/research/epub-parser.ts')).href) as typeof import('../server/research/epub-parser.js');
const baselineSource=await import(pathToFileURL(join(baselineDirectory,'server/research/sources.ts')).href) as typeof import('../server/research/sources.js');
const baselineStructure=await import(pathToFileURL(join(baselineDirectory,'server/research/structure.ts')).href) as typeof import('../server/research/structure.js');
const baselineText=await import(pathToFileURL(join(baselineDirectory,'server/research/text.ts')).href) as typeof import('../server/research/text.js');
const baselinePdf=await import(pathToFileURL(join(baselineDirectory,'server/pdf/text.ts')).href) as typeof import('../server/pdf/text.js');
process.env.VIBE_PROCESSING_ROOT=corpusRoot;
const plan=processingPlan();for(const module of ['text','epub','structure','pdf_text'] as const)plan.processors[module]='rust';
const revision='aaaaaaaa-aaaa-5aaa-aaaa-aaaaaaaaaaaa',document='bbbbbbbb-bbbb-5bbb-abbb-bbbbbbbbbbbb';
const sourceBlocks=(blocks:ParsedBlock[],legacy=false):SourceBlock[]=>blocks.map((block,ordinal)=>({...block,id:(legacy?baselineText.blockId:blockId)(revision,ordinal,block.text),document_id:document,revision_id:revision,ordinal,content_hash:digest(block.text)}));
const results:Record<string,unknown>[]=[];
const output=join(corpusRoot,'results');await mkdir(output,{recursive:true});
async function identical(name:string,before:unknown,after:unknown){
  const oldJson=JSON.stringify(before),newJson=JSON.stringify(after);
  await writeFile(join(output,`${name}.baseline.json`),oldJson);await writeFile(join(output,`${name}.rust.json`),newJson);
  assert.equal(digest(newJson),digest(oldJson),`${name}: exact JSON/property order/fingerprint differs; inspect ignored corpus/results files`);
  assert.deepEqual(after,before,`${name}: value/locator/ID mismatch`);
  return digest(oldJson);
}
try{
  for(const entry of manifest.entries){
    const path=join(corpusRoot,entry.file),bytes=await readFile(path);
    await withProcessingContext(1,entry.sha256,async()=>{
      if(entry.format==='epub'){
        const oldRanges:StructureRange[]=[],newRanges:StructureRange[]=[];
        const oldBlocks=baselineEpub.parseEpub(bytes,oldRanges),newBlocks=await parseEpubFile(path,undefined,newRanges);
        const fingerprint=await identical('epub-blocks',oldBlocks,newBlocks);
        await identical('epub-ranges',oldRanges,newRanges);
        const oldSources=sourceBlocks(oldBlocks,true),newSources=sourceBlocks(newBlocks);await identical('epub-source-identities',oldSources,newSources);
        const oldNodes=baselineStructure.bindStructure(revision,oldRanges,oldSources),newNodes=await bindSourceStructure(revision,newRanges,newSources);
        const structure=await identical('epub-structure',oldNodes,newNodes);
        results.push({id:entry.id,input_sha256:entry.sha256,blocks:oldBlocks.length,ranges:oldRanges.length,block_fingerprint:fingerprint,structure_fingerprint:structure,status:'passed'});
      }else if(entry.format==='markdown'){
        const text=bytes.toString('utf8');const oldBlocks=baselineSource.parseSource(text,'README.md','markdown');
        const newBlocks=parseSource(text,'README.md','markdown',await splitSource(text));
        const fingerprint=await identical('markdown-blocks',oldBlocks,newBlocks);
        const oldRanges=baselineStructure.markdownStructure(text,'README.md'),newRanges=markdownStructure(text,'README.md');await identical('markdown-ranges',oldRanges,newRanges);
        const oldSources=sourceBlocks(oldBlocks,true),newSources=sourceBlocks(newBlocks);await identical('markdown-source-identities',oldSources,newSources);
        const oldNodes=baselineStructure.bindStructure(revision,oldRanges,oldSources),newNodes=await bindSourceStructure(revision,newRanges,newSources);
        const structure=await identical('markdown-structure',oldNodes,newNodes);
        results.push({id:entry.id,input_sha256:entry.sha256,blocks:oldBlocks.length,ranges:oldRanges.length,block_fingerprint:fingerprint,structure_fingerprint:structure,status:'passed'});
      }else if(entry.format==='pdf'){
        const xml=execFileSync('pdftotext',['-f','1','-l','1','-bbox-layout','-enc','UTF-8',path,'-'],{encoding:'utf8',maxBuffer:8*1024*1024});
        const oldPage=baselinePdf.parsePageText(xml,1),newPage=await parsePdfPage(xml,1);
        await identical('pdf-page',oldPage,newPage);
        const oldBlocks=baselinePdf.pageBlocks(oldPage,revision),newBlocks=await pdfPageBlocks(newPage,revision);
        const fingerprint=await identical('pdf-blocks',oldBlocks,newBlocks);await identical('pdf-source-identities',sourceBlocks(oldBlocks,true),sourceBlocks(newBlocks));
        results.push({id:entry.id,input_sha256:entry.sha256,pages:1,words:oldPage.words.length,blocks:oldBlocks.length,block_fingerprint:fingerprint,status:'passed'});
      }
    },plan);
    process.stdout.write(`${entry.id}: exact baseline/Rust compatibility passed\n`);
  }
  const binary=resolve(process.env.VIBE_PROCESSING_WORKER??'target/release/vibe-processing-worker');
  const version=spawnSync('pdftotext',['-v'],{encoding:'utf8'});if(version.status!==0)throw new Error('Cannot record Poppler version');
  const sourceFileSha256:Record<string,string>={};
  for(const file of ['package-lock.json','server/processing/client.ts','server/processing/artifacts.ts','server/processing/context.ts','server/processing/config.ts','server/processing/source.ts','server/processing/epub.ts','server/processing/structure.ts','server/processing/text.ts','server/processing/pdf.ts','server/research/sources.ts','server/research/structure.ts','server/research/text.ts'])sourceFileSha256[file]=digest(await readFile(join(repositoryRoot,file)));
  const report={kind:'fixed-real-input-compatibility',baseline_sha:manifest.baseline_sha,application_sha:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),worker_sha256:createHash('sha256').update(await readFile(binary)).digest('hex'),node:process.version,protocol:plan.protocol,engine:plan.engine,
    source_file_sha256:sourceFileSha256,poppler:(version.stdout||version.stderr).split('\n')[0],results,
    limitations:['One full EPUB, one small public PDF fixture and one repository Markdown document; not a representative performance corpus.','This compares exact outputs, not performance or mixed-load P95.','Large PDF rendering, OCR and target-platform installer acceptance are separate checks.']};
  await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n');
}finally{closeProcessingWorker();}
