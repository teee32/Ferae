import { HttpError } from '../errors.js';
import { MAX_PAGE_BYTES } from '../pdf/config.js';
import { parsePageText, pageBlocks, type PdfPageText, type PdfWord } from '../pdf/text.js';
import type { ParsedBlock } from '../research/types.js';
import { processingWorker } from './client.js';
import { selectedProcessor } from './context.js';
const invalid=()=>new HttpError(502,'processing_output_invalid','PDF 文字处理结果无效');
function units(value:unknown):string {
  if(!Array.isArray(value)||value.some(n=>!Number.isInteger(n)||n<0||n>65535))throw invalid();
  let result='';for(let offset=0;offset<value.length;offset+=8192)result+=String.fromCharCode(...value.slice(offset,offset+8192) as number[]);
  return result;
}
function rect(value:unknown):[number,number,number,number] {
  if(!Array.isArray(value)||value.length!==4||value.some(n=>typeof n!=='string'||!n.length||!Number.isFinite(Number(n))||Number(n)<0||Number(n)>1))throw invalid();
  return value.map(Number) as [number,number,number,number];
}
function record(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))throw invalid();return value as Record<string,unknown>;}
async function run(operation:string,input:unknown,signal?:AbortSignal):Promise<unknown[]> {
  try{return (await processingWorker().run(operation,Buffer.from(JSON.stringify(input)),signal)).flat();}
  catch(error){
    if(error instanceof HttpError){
      if(error.code==='pdf_page_text_limit')throw new HttpError(413,error.code,'页面文字产物超过安全限制');
      if(error.code==='pdf_page_invalid')throw new HttpError(502,error.code,'PDF 服务返回的页面文字无效');
    }
    throw error;
  }
}
export async function parsePdfPage(xml:string,pageNumber:number,signal?:AbortSignal):Promise<PdfPageText>{
  if(selectedProcessor('pdf_text')==='legacy')return parsePageText(xml,pageNumber);
  if(Buffer.byteLength(xml)>MAX_PAGE_BYTES)throw new HttpError(413,'pdf_page_text_limit','页面文字产物超过安全限制');
  const rows=await run('pdf_page',{xml},signal);
  const header=record(rows.shift());
  const width=Number(header.width);const height=Number(header.height);
  if(header.kind!=='page'||typeof header.width!=='string'||typeof header.height!=='string'||!Number.isFinite(width)||!Number.isFinite(height)||width<=0||height<=0||rows.length>100_000)throw invalid();
  const words:PdfWord[]=[];
  for(const value of rows){
    const row=record(value);const text=units(row.text);const rectangle=rect(row.rect);
    if(row.kind!=='word'||!text.trim()||!Number.isSafeInteger(row.line)||!Number.isSafeInteger(row.block)||Number(row.line)<0||Number(row.block)<0||rectangle[2]===0||rectangle[3]===0)throw invalid();
    const previous=words.at(-1);
    if(previous&&(Number(row.line)<previous.line||Number(row.block)<previous.block))throw invalid();
    words.push({text,rect:rectangle,line:Number(row.line),block:Number(row.block)});
  }
  const page={page:pageNumber,width,height,words,text:words.map((word,index)=>`${index?word.line===words[index-1]!.line?' ':'\n':''}${word.text}`).join('')};
  // The limit applies to the exact business representation, not UTF-16 wire rows.
  if(Buffer.byteLength(JSON.stringify(page))>MAX_PAGE_BYTES)throw new HttpError(413,'pdf_page_text_limit','页面文字产物超过安全限制');
  return page;
}
function utf16Units(text: string): number[] {
  return Array.from({ length: text.length }, (_, index) => text.charCodeAt(index));
}

function blockFromWords(text: string, rects: number[][], page: number, revisionId: string): ParsedBlock {
  if (!text || text !== text.trim() || !rects.length) throw invalid();
  // Locator field order contributes to the historical index fingerprint.
  return { text, heading: `第 ${page} 页`, locator: { type: 'pdf', revision_id: revisionId, page, rects, quote: text } };
}

export async function pdfPageBlocks(page: PdfPageText, revisionId: string, signal?: AbortSignal): Promise<ParsedBlock[]> {
  if (selectedProcessor('pdf_text') === 'legacy') return pageBlocks(page, revisionId);
  if (page.words.length > 100_000 || Buffer.byteLength(JSON.stringify(page)) > MAX_PAGE_BYTES) {
    throw new HttpError(413, 'pdf_page_text_limit', '页面文字产物超过安全限制');
  }
  // ECMAScript's Unicode matcher treats a valid surrogate pair as one scalar.
  // Only isolated surrogates require the original UTF-16 units on the wire.
  const words = page.words.map(({ text, line, block }) => ({
    text: /[\uD800-\uDFFF]/u.test(text) ? utf16Units(text) : text, line, block,
  }));
  let rows: unknown[];
  try { rows = await run('pdf_block_indices_v1', words, signal); }
  catch (error) {
    if (!(error instanceof HttpError) || error.code !== 'processing_capability_unavailable') throw error;
    // Previously packaged workers use the same kernel with full rectangle frames.
    const input = page.words.map(word => ({ text: utf16Units(word.text), rect: word.rect.map(String), line: word.line, block: word.block }));
    const legacy = await run('pdf_blocks', { words: input }, signal);
    const allowed = new Set(page.words.map(word => JSON.stringify(word.rect)));
    return legacy.map(value => {
      const row = record(value);
      if (!Array.isArray(row.rects)) throw invalid();
      const rects = row.rects.map(rect);
      if (rects.some(item => !allowed.has(JSON.stringify(item)))) throw invalid();
      return blockFromWords(units(row.text), rects, page.page, revisionId);
    });
  }
  let previous = -1;
  return rows.map(value => {
    const row = record(value);
    if (!Array.isArray(row.words)) throw invalid();
    const rects = row.words.map((index: unknown) => {
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index < previous || index >= page.words.length) throw invalid();
      previous = index;
      return page.words[index]!.rect;
    });
    return blockFromWords(typeof row.text === 'string' ? row.text : units(row.text), rects, page.page, revisionId);
  });
}
