import { readFileSync } from 'node:fs';
import { HttpError } from '../errors.js';

export const NATIVE_PDF_BYTES = 256 * 1024 * 1024;
export const MAX_PDF_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_PAGE_BYTES = 8 * 1024 * 1024;
export const MAX_TEXT_BYTES = 128 * 1024 * 1024;
export const MAX_PDF_PAGES = 10_000;
export const MAX_PDF_BLOCKS = 100_000;

export function pdfServiceConfig(): { url: URL; token: string } | null {
  const base = process.env.PDF_SERVICE_URL;
  if (!base) return null;
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new HttpError(503, 'pdf_service_configuration', 'PDF 服务地址必须是独立的 HTTP(S) 来源地址');
  }
  const token = process.env.PDF_SERVICE_TOKEN_FILE ? readFileSync(process.env.PDF_SERVICE_TOKEN_FILE, 'utf8').trim() : process.env.PDF_SERVICE_TOKEN;
  if (!token || token.length < 24) throw new HttpError(503, 'pdf_service_configuration', 'PDF 服务密钥未配置');
  return { url, token };
}

export function requirePdfService(): { url: URL; token: string } {
  const configuration = pdfServiceConfig();
  if (!configuration) throw new HttpError(503, 'pdf_service_unavailable', '原件已保存；尚未配置大 PDF 处理服务，可以下载原件');
  return configuration;
}

export function pdfCacheLimit(): number {
  const value = Number(process.env.PDF_PAGE_CACHE_BYTES ?? 4 * 1024 * 1024 * 1024);
  if (!Number.isSafeInteger(value) || value < MAX_PAGE_BYTES) throw new Error('PDF_PAGE_CACHE_BYTES must be an integer of at least 8 MiB');
  return value;
}
