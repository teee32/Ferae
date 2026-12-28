import { pathToFileURL } from 'node:url';
import { pdfjs } from '../research/pdfjs.js';
import { HttpError } from '../errors.js';
import { assertNativeInput } from '../research/input-limits.js';

export const MAX_OCR_PAGES = 500;
export interface PageImage { page: number; width: number; height: number; png: Buffer }
/** Renders only explicitly selected pages; no OCR or cloud access. */
export async function renderPdfPages(path: string, pages: number[], signal?: AbortSignal): Promise<PageImage[]> {
  if (!pages.length || pages.length > 4 || pages.some(page => !Number.isInteger(page) || page < 1) || new Set(pages).size !== pages.length) throw new HttpError(400, 'invalid_pages', '每次请选择 1–4 个不同页码');
  const result: PageImage[] = []; let bytes = 0;
  await eachPdfPage(path, pages, async image => {
    bytes += image.png.length;
    if (bytes > 16 * 1024 * 1024) throw new HttpError(413, 'page_images_too_large', '所选页面图片过大，请减少页数');
    result.push(image);
  }, signal);
  return result;
}

/** OCR holds one image at a time, loading the PDF only once. */
export async function eachPdfPage(path: string, pages: number[] | 'all', visit: (image: PageImage) => Promise<void>, signal?: AbortSignal): Promise<void> {
  await assertNativeInput(path);
  signal?.throwIfAborted();
  const { createCanvas } = await import('@napi-rs/canvas');
  const { getDocument } = await pdfjs();
  signal?.throwIfAborted();
  const loading = getDocument({ url: pathToFileURL(path).href, useSystemFonts: true, disableStream: true, disableAutoFetch: true, rangeChunkSize: 1024 * 1024 });
  const abort = () => { void loading.destroy().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await loading.promise;
    if (pages === 'all' && pdf.numPages > MAX_OCR_PAGES) throw new HttpError(413, 'ocr_page_limit', '本地 OCR 单次支持最多 500 页，请先拆分文件');
    const selected = pages === 'all' ? Array.from({ length: pdf.numPages }, (_, index) => index + 1) : pages;
    for (const number of selected) {
      signal?.throwIfAborted();
      if (number > pdf.numPages) throw new HttpError(400, 'invalid_pages', '所选页码超过文档页数');
      const page = await pdf.getPage(number); const original = page.getViewport({ scale: 1 });
      const scale = Math.min(2, 2000 / Math.max(original.width, original.height));
      const viewport = page.getViewport({ scale });
      if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) throw new HttpError(422, 'invalid_page_size', 'PDF 页面尺寸无效');
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const rendering = page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: canvas.getContext('2d') as unknown as CanvasRenderingContext2D, viewport });
      const cancel = () => rendering.cancel(); signal?.addEventListener('abort', cancel, { once: true });
      try { await rendering.promise; } finally { signal?.removeEventListener('abort', cancel); page.cleanup(); }
      const png = await canvas.encode('png');
      if (png.length > 16 * 1024 * 1024) throw new HttpError(413, 'page_images_too_large', '页面图片超过处理限制');
      await visit({ page: number, width: canvas.width, height: canvas.height, png });
    }
  } finally { signal?.removeEventListener('abort', abort); await loading.destroy(); }
}
