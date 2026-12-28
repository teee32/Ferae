import { selectedProcessor } from './context.js';
import { processingWorker } from './client.js';
import { splitText } from '../research/text.js';
import { HttpError } from '../errors.js';
export async function splitSource(text: string, signal?: AbortSignal): Promise<{ text: string; start: number; end: number }[]> {
  if (selectedProcessor('text') === 'legacy') return splitText(text);
  const batches = await processingWorker().run('split_utf16_source_v1', { utf16: text }, signal);
  const spans = batches.flat(); let previous = 0;
  if (spans.length > 100_000) throw new HttpError(413, 'document_too_large', '文档块数超过处理限制');
  const parts = spans.map(value => {
    const row = value as { start: number; end: number };
    if (!Number.isInteger(row?.start) || !Number.isInteger(row?.end) || row.start < previous || row.end <= row.start || row.end > text.length || text.slice(previous, row.start).trim()) throw new HttpError(502, 'processing_output_invalid', '文本处理返回了无效范围');
    previous = row.end;
    return { text: text.slice(row.start, row.end), start: row.start, end: row.end };
  });
  if (text.slice(previous).trim()) throw new HttpError(502, 'processing_output_invalid', '文本处理返回了不完整范围');
  return parts;
}
