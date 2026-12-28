import { pdfjs } from './pdfjs.js';
import type { ParsedBlock } from './types.js';
import { HttpError } from '../errors.js';
import { pathToFileURL } from 'node:url';
import type { PDFDocumentLoadingTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { assertNativeInput, NATIVE_INPUT_LIMIT_BYTES, withVerifiedNativeFile } from './input-limits.js';

/** Extract PDF text and normalized page rectangles using the reader's native engine. */
export async function parsePdf(data: Uint8Array, signal?: AbortSignal): Promise<ParsedBlock[]> {
  if (data.byteLength > NATIVE_INPUT_LIMIT_BYTES) throw new HttpError(413, 'native_processing_limit', '大 PDF 需要隔离处理服务');
  signal?.throwIfAborted();
  const { getDocument } = await pdfjs();
  signal?.throwIfAborted();
  return extractPdf(getDocument({ data: Uint8Array.from(data), useSystemFonts: true }), signal);
}

export function parsePublishedPdf(path: string, expected: string, signal?: AbortSignal): Promise<ParsedBlock[]> {
  return withVerifiedNativeFile(path, expected, signal, file => parsePdfFile(file, signal));
}

/** The Node PDF.js transport reads the immutable local file without a preloaded copy. */
export async function parsePdfFile(path: string, signal?: AbortSignal): Promise<ParsedBlock[]> {
  await assertNativeInput(path);
  signal?.throwIfAborted();
  const { getDocument } = await pdfjs();
  signal?.throwIfAborted();
  return extractPdf(getDocument({ url: pathToFileURL(path).href, useSystemFonts: true, disableStream: true, disableAutoFetch: true, rangeChunkSize: 1024 * 1024 }), signal);
}

async function extractPdf(loading: PDFDocumentLoadingTask, signal?: AbortSignal): Promise<ParsedBlock[]> {
  const blocks: ParsedBlock[] = [];
  let textBytes = 0;
  const cancel = () => { void loading.destroy().catch(() => undefined); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > 10000) throw new HttpError(413, 'pdf_too_large', 'PDF 页数超过处理限制');
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      signal?.throwIfAborted();
      const page = await pdf.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      let text = '';
      let rects: number[][] = [];
      const flush = (): void => {
        if (text.trim()) {
          textBytes += Buffer.byteLength(text);
          if (blocks.length >= 100000 || textBytes > 128 * 1024 * 1024) throw new HttpError(413, 'document_too_large', '文档文本超过处理限制，请拆分后重试');
          blocks.push({ text: text.trim(), heading: `第 ${pageNumber} 页`, locator: { type: 'pdf', page: pageNumber, rects, quote: text.trim() } });
        }
        text = ''; rects = [];
      };
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        if (text.length + item.str.length > 1800) flush();
        const x = item.transform[4] ?? 0;
        const baseline = item.transform[5] ?? 0;
        const height = Math.abs(item.height || item.transform[3] || 10);
        const rectangle = [...viewport.convertToViewportPoint(x, baseline), ...viewport.convertToViewportPoint(x + item.width, baseline + height)] as number[];
        const x1 = Math.min(rectangle[0] ?? 0, rectangle[2] ?? 0);
        const y1 = Math.min(rectangle[1] ?? 0, rectangle[3] ?? 0);
        rects.push([x1 / viewport.width, y1 / viewport.height, Math.abs((rectangle[2] ?? 0) - (rectangle[0] ?? 0)) / viewport.width, Math.abs((rectangle[3] ?? 0) - (rectangle[1] ?? 0)) / viewport.height]);
        text += item.str + (item.hasEOL ? '\n' : ' ');
      }
      flush();
      page.cleanup();
    }
  } finally { signal?.removeEventListener('abort', cancel); await loading.destroy(); }
  return blocks;
}
