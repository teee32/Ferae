import { XMLParser } from 'fast-xml-parser';
import { HttpError } from '../errors.js';
import type { ParsedBlock } from '../research/types.js';
import { MAX_PAGE_BYTES } from './config.js';

export interface PdfWord { text: string; rect: [number, number, number, number]; line: number; block: number }
export interface PdfPageText { page: number; width: number; height: number; words: PdfWord[]; text: string }

type XmlNode = Record<string, unknown>;
const array = (value: unknown): XmlNode[] => (Array.isArray(value) ? value : value == null ? [] : [value]).filter((node): node is XmlNode => typeof node === 'object' && node !== null);
const parser = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false, processEntities: true, isArray: name => ['flow', 'block', 'line', 'word'].includes(name) });

/** Interpret only bounded Poppler output; never render its HTML or resolve its DTD. */
export function parsePageText(xml: string, pageNumber: number): PdfPageText {
  if (Buffer.byteLength(xml) > MAX_PAGE_BYTES || /<!ENTITY|<!DOCTYPE[^>]*\[/iu.test(xml)) throw new HttpError(413, 'pdf_page_text_limit', '页面文字产物超过安全限制');
  let root: XmlNode;
  try { root = parser.parse(xml.replace(/<!DOCTYPE[^>]*>/giu, '')) as XmlNode; }
  catch { throw new HttpError(502, 'pdf_page_invalid', 'PDF 服务返回的页面文字无效'); }
  const html = root.html as XmlNode | undefined;
  const body = html?.body as XmlNode | undefined;
  const doc = (body?.doc ?? root.doc) as XmlNode | undefined;
  const pages = array(doc?.page);
  if (pages.length !== 1) throw new HttpError(502, 'pdf_page_invalid', 'PDF 服务必须返回单页文字');
  const page = pages[0]!;
  const width = Number(page['@_width']); const height = Number(page['@_height']);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) throw new HttpError(502, 'pdf_page_invalid', 'PDF 页面尺寸无效');
  const words: PdfWord[] = [];
  let blockIndex = 0; let lineIndex = 0;
  for (const flow of array(page.flow)) for (const block of array(flow.block)) {
    for (const line of array(block.line)) {
      for (const word of array(line.word)) {
        const text = String(word['#text'] ?? '');
        const x1 = Number(word['@_xMin']); const y1 = Number(word['@_yMin']);
        const x2 = Number(word['@_xMax']); const y2 = Number(word['@_yMax']);
        if (!text.trim()) continue;
        if (![x1, y1, x2, y2].every(Number.isFinite) || x2 < x1 || y2 < y1) throw new HttpError(502, 'pdf_page_invalid', 'PDF 文字坐标无效');
        const x = Math.max(0, Math.min(1, x1 / width)); const y = Math.max(0, Math.min(1, y1 / height));
        const w = Math.max(0, Math.min(1, x2 / width) - x); const h = Math.max(0, Math.min(1, y2 / height) - y);
        if (w === 0 || h === 0) continue;
        words.push({ text, rect: [x, y, w, h], line: lineIndex, block: blockIndex });
        if (words.length > 100_000) throw new HttpError(413, 'pdf_page_text_limit', '页面文字数量超过安全限制');
      }
      lineIndex++;
    }
    blockIndex++;
  }
  const result = { page: pageNumber, width, height, words, text: words.map((word, index) => `${index ? word.line === words[index - 1]!.line ? ' ' : '\n' : ''}${word.text}`).join('') };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_PAGE_BYTES) throw new HttpError(413, 'pdf_page_text_limit', '页面文字产物超过安全限制');
  return result;
}

/** Keep the existing immutable PDF locator shape and stable reading order. */
export function pageBlocks(page: PdfPageText, revisionId: string): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  let text = ''; let rects: number[][] = []; let previous: PdfWord | undefined;
  const flush = () => {
    if (text.trim()) blocks.push({ text: text.trim(), heading: `第 ${page.page} 页`, locator: { type: 'pdf', revision_id: revisionId, page: page.page, rects, quote: text.trim() } });
    text = ''; rects = [];
  };
  for (const word of page.words) {
    if (text && (text.length + word.text.length > 1800 || previous?.block !== word.block)) flush();
    const pieces = word.text.match(/[\s\S]{1,1800}/gu) ?? [];
    for (const piece of pieces) {
      if (text.length + piece.length > 1800) flush();
      text += `${text ? previous?.line === word.line ? ' ' : '\n' : ''}${piece}`;
      rects.push(word.rect);
    }
    previous = word;
  }
  flush(); return blocks;
}
