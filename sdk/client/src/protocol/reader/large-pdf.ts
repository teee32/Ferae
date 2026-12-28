/** The existing browser engines buffer their input; larger originals use bounded server pages. */
export const NATIVE_READER_MAX_BYTES = 256 * 1024 * 1024;

export function readerMode(format: string, bytes: unknown): 'native' | 'paged' | 'download' {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size <= NATIVE_READER_MAX_BYTES) return 'native';
  return format === 'pdf' ? 'paged' : 'download';
}

export type PdfPreparationStatus = 'unprepared' | 'preparing' | 'ready' | 'failed' | 'unavailable';
export interface LargePdfMetadata {
  revision_id: string;
  mode: 'native' | 'paged';
  available: boolean;
  status: PdfPreparationStatus;
  page_count: number | null;
  error: string | null;
}
export interface LargePdfPageStatus {
  revision_id: string;
  page: number;
  status: PdfPreparationStatus;
  error: string | null;
  image_url: string | null;
  text_url: string | null;
}
export interface LargePdfWord { text: string; rect: [number, number, number, number] }
export interface LargePdfText {
  revision_id: string;
  page: number;
  width: number;
  height: number;
  words: LargePdfWord[];
  text: string;
}

export function normalizedPage(value: unknown, count?: number | null): number {
  const number = Number(value);
  return Math.max(1, Math.min(Number.isSafeInteger(number) ? number : 1, count && count > 0 ? count : 10_000));
}

/** Drop invalid boxes before passing them to CSS or annotation geometry. */
export function validPdfRect(rect: unknown): rect is [number, number, number, number] {
  return Array.isArray(rect) && rect.length === 4 && rect.every(value => typeof value === 'number' && Number.isFinite(value))
    && rect[0] >= 0 && rect[1] >= 0 && rect[2] > 0 && rect[3] > 0
    && rect[0] + rect[2] <= 1.001 && rect[1] + rect[3] <= 1.001;
}

/** A page is usable only for the requested immutable revision and page. */
export function checkedPageText(value: LargePdfText, revisionId: string, page: number): LargePdfText {
  if (value.revision_id !== revisionId || value.page !== page || !Number.isFinite(value.width) || !Number.isFinite(value.height)
    || value.width <= 0 || value.height <= 0 || !Array.isArray(value.words)
    || value.words.some(word => typeof word?.text !== 'string' || !validPdfRect(word.rect))) {
    throw new Error('页面数据与当前文件版本不符，请重试。');
  }
  return value;
}
