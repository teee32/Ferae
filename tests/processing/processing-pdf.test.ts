import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parsePageText, pageBlocks, type PdfPageText } from '../../server/pdf/text.js';
import { parsePdfPage, pdfPageBlocks } from '../../server/processing/pdf.js';
import { closeProcessingWorker } from '../../server/processing/client.js';
import { processingPlan, selectedProcessor, withProcessingContext, type ProcessingPlan } from '../../server/processing/context.js';
import { blockId, digest } from '../../server/research/text.js';
import { MAX_PAGE_BYTES } from '../../server/pdf/config.js';
// @ts-expect-error Runtime fixture helper.
import { pdfFixture } from '../support/fixtures.mjs';
const enabled=process.env.FERAE_RUST_TESTS==='1';
const revision='00000000-0000-4000-8000-000000000017';
const word=(text:string,x=20)=>`<word xMin="${x}" yMin="10" xMax="${x+20}" yMax="20">${text}</word>`;
const xml=(content:string)=>`<?xml version="1.0"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><html><body><doc><page width="200" height="100">${content}</page></doc></body></html>`;
const flow=(content:string)=>`<flow><block><line>${content}</line></block></flow>`;

test('additive PDF processing plans keep previously pinned jobs on the legacy converter',async()=>{
  const saved=process.env.FERAE_PDF_TEXT_PROCESSOR;
  try{
    process.env.FERAE_PDF_TEXT_PROCESSOR='rust';const plan=processingPlan();assert.equal(plan.processors.pdf_text,'rust');
    const old:ProcessingPlan=structuredClone(plan);delete old.processors.pdf_text;
    await withProcessingContext(3,'a'.repeat(64),async()=>assert.equal(selectedProcessor('pdf_text'),'legacy'),old);
    await withProcessingContext(4,'a'.repeat(64),async()=>{process.env.FERAE_PDF_TEXT_PROCESSOR='legacy';assert.equal(selectedProcessor('pdf_text'),'rust');},plan);
    const invalid=structuredClone(plan);Object.assign(invalid.processors,{pdf_text:'unknown'});
    assert.throws(()=>withProcessingContext(1,'a'.repeat(64),async()=>undefined,invalid),{code:'processing_version_unavailable'});
  }finally{if(saved===undefined)delete process.env.FERAE_PDF_TEXT_PROCESSOR;else process.env.FERAE_PDF_TEXT_PROCESSOR=saved;}
});

test('native Poppler pages exactly preserve legacy text, coordinates, evidence identity and limits',{skip:!enabled,timeout:120000},async t=>{
  const root=await mkdtemp(join(tmpdir(),'ferae-pdf-text-'));
  const names=['FERAE_PROCESSING_ROOT','FERAE_PROCESSING_WORKER','FERAE_PDF_TEXT_PROCESSOR'];const saved=Object.fromEntries(names.map(key=>[key,process.env[key]]));
  Object.assign(process.env,{FERAE_PROCESSING_ROOT:root,FERAE_PROCESSING_WORKER:resolve(process.env.FERAE_PROCESSING_WORKER??'target/debug/ferae-processing-worker'),FERAE_PDF_TEXT_PROCESSOR:'rust'});
  try{
    await t.test('actual Poppler bbox output matches the legacy index converter',async t=>{
      let identity:string;
      try{const version=await promisify(execFile)('pdftotext',['-v'],{maxBuffer:64*1024,timeout:10000});identity=`${version.stdout}\n${version.stderr}`;}
      catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'){t.skip('Poppler pdftotext is not installed on this test target');return;}throw error;}
      if(!/\bpoppler\b/iu.test(identity)){
        const detected=identity.trim().split(/\r?\n/u)[0]?.slice(0,160)||'unknown implementation';
        t.skip(`Poppler bbox fixture requires Poppler; PATH pdftotext identifies as ${detected}`);return;
      }
      const path=join(root,'fixture.pdf');await writeFile(path,pdfFixture());
      // Once Poppler is confirmed, conversion errors must fail the fixture.
      const source=(await promisify(execFile)('pdftotext',['-f','1','-l','1','-bbox-layout',path,'-'],{maxBuffer:MAX_PAGE_BYTES,timeout:30000})).stdout;
      const before=parsePageText(source,1);const after=await parsePdfPage(source,1);
      assert.ok(before.words.length>0);assert.equal(JSON.stringify(after),JSON.stringify(before));
      assert.equal(JSON.stringify(await pdfPageBlocks(after,revision)),JSON.stringify(pageBlocks(before,revision)));
    });
    await t.test('multiple pages, Chinese, entities, CRLF, blank lines and geometric clipping',async()=>{
      const samples=[
        xml(flow(word('Research')+word('&amp; 中文😀 &lt; &quot; &apos; &gt; &nbsp; &#160; &#x1F600; &#xD800; &#0;',40))),
        xml('<flow><block><line/>'+`<line>${word('  a\r\nb\rc\n ')}</line><line>${word('duplicate')+word('duplicate',40)}</line></block><block><line>${word('different block')}</line></block></flow>`),
        xml(flow(word('a<![CDATA[<tag>]]>b &amp;lt; &unknown;')+word('clipped',-10)+word('outside',220))),
        xml(flow(word('\ufeff \t\n')+word('same',50))),xml(''),xml(flow('')),
        xml(flow(word('a'.repeat(1799))+word('b')+word('😀'.repeat(1801),40))),
        xml(flow(word('長'.repeat(5000))+word('😀text'.repeat(1100),40))),
      ];
      const legacyHashes:string[]=[];const rustHashes:string[]=[];let ordinal=0;
      for(const [index,source] of samples.entries()){
        const expected=parsePageText(source,index+1);const actual=await parsePdfPage(source,index+1);
        assert.deepEqual(actual,expected);assert.equal(JSON.stringify(actual),JSON.stringify(expected));
        const before=pageBlocks(expected,revision);const after=await pdfPageBlocks(actual,revision);
        assert.deepEqual(after,before);assert.equal(JSON.stringify(after),JSON.stringify(before));
        legacyHashes.push(digest(JSON.stringify(before)));rustHashes.push(digest(JSON.stringify(after)));
        assert.deepEqual(after.map((block,i)=>blockId(revision,ordinal+i,block.text)),before.map((block,i)=>blockId(revision,ordinal+i,block.text)));
        ordinal+=before.length;
      }
      assert.equal(digest(legacyHashes.join('')),digest(rustHashes.join('')));
    });
    await t.test('UTF-16 surrogate boundaries are not replaced or normalized during block mapping',async()=>{
      const text='\ud800'+'😀'.repeat(1800)+'\udfff';
      const page:PdfPageText={page:11,width:100,height:100,words:[{text,rect:[0.00001414817702060248,0.30000000000000004,Number('0.12345678901234567'),0.5555555555555556],line:0,block:0}],text};
      assert.equal(JSON.stringify(await pdfPageBlocks(page,revision)),JSON.stringify(pageBlocks(page,revision)));
    });
    await t.test('oversize, multi-page, unsafe-entity and invalid-coordinate output is rejected',async()=>{
      for(const source of ['x'.repeat(MAX_PAGE_BYTES+1),'<!DOCTYPE html [<!ENTITY x SYSTEM "file:///secret">]>'+xml(flow(word('&x;')))]){
        await assert.rejects(parsePdfPage(source,1),{statusCode:413,code:'pdf_page_text_limit'});
      }
      for(const source of ['<doc><page width="1" height="1"/><page width="1" height="1"/></doc>',xml(flow(word('x'))).replace('width="200"','width="NaN"'),xml(flow(word('x'))).replace('xMax="40"','xMax="-1"')]){
        await assert.rejects(parsePdfPage(source,1),{statusCode:502,code:'pdf_page_invalid'});
      }
      const many=xml(flow(word('x').repeat(100001)));
      assert.ok(Buffer.byteLength(many)<MAX_PAGE_BYTES);
      await assert.rejects(parsePdfPage(many,1),{statusCode:413,code:'pdf_page_text_limit'});
      const large=xml(flow(word('x'.repeat(4*1024*1024))));
      assert.throws(()=>parsePageText(large,1),{statusCode:413,code:'pdf_page_text_limit'});
      await assert.rejects(parsePdfPage(large,1),{statusCode:413,code:'pdf_page_text_limit'});
    });
  }finally{
    closeProcessingWorker();for(const [key,value]of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await rm(root,{recursive:true,force:true});
  }
});
