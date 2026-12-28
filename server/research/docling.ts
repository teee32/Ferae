import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { HttpError } from '../errors.js';
import { splitText } from './text.js';
import { fetchDocumentService } from './connector-fetch.js';
import type { ParsedBlock, Revision } from './types.js';
import { assertNativeInput } from './input-limits.js';

const provenance = z.object({ page_no: z.number().int().positive(), charspan: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(), bbox: z.object({ l: z.number(), t: z.number(), r: z.number(), b: z.number(), coord_origin: z.enum(['TOPLEFT', 'BOTTOMLEFT']) }) });
const item = z.object({ text: z.string().optional(), label: z.string().optional(), prov: z.array(provenance).default([]), data: z.object({ table_cells: z.array(z.object({ text: z.string() })).optional() }).optional() });
const documentSchema = z.object({ texts: z.array(item).default([]), tables: z.array(item).default([]), pages: z.record(z.string(), z.object({ size: z.object({ width: z.number().positive(), height: z.number().positive() }) })) });

/** Preserve Docling's physical page provenance, including bottom-origin boxes. */
export function parseDoclingDocument(value: unknown): ParsedBlock[] {
  const result = documentSchema.safeParse(value);
  if (!result.success) throw new HttpError(502, 'docling_response', 'Docling 未返回包含页面坐标的文档 JSON');
  const document = result.data;
  const blocks: ParsedBlock[] = [];
  for (const entry of [...document.texts, ...document.tables]) {
    const text = entry.text ?? entry.data?.table_cells?.map((cell) => cell.text).join('\t') ?? '';
    if (!text.trim()) continue;
    if (new Set(entry.prov.map((location) => location.page_no)).size > 1 && entry.prov.some((location) => !location.charspan)) {
      throw new HttpError(502, 'docling_provenance', '跨页原文缺少字符定位范围，不能产生准确引用');
    }
    for (const location of entry.prov) {
      const page = document.pages[String(location.page_no)];
      if (!page) throw new HttpError(502, 'docling_provenance', 'Docling 原文引用缺少页面尺寸');
      const { l, r, t, b, coord_origin: origin } = location.bbox;
      const x = Math.min(l, r) / page.size.width;
      const y = (origin === 'BOTTOMLEFT' ? page.size.height - Math.max(t, b) : Math.min(t, b)) / page.size.height;
      const rectangle = [x, y, Math.abs(r - l) / page.size.width, Math.abs(b - t) / page.size.height];
      const locatedText = location.charspan ? text.slice(location.charspan[0], location.charspan[1]) : text;
      for (const part of splitText(locatedText)) blocks.push({ text: part.text, heading: `${entry.label ?? '原文'} · 第 ${location.page_no} 页`, locator: { type: 'pdf', page: location.page_no, rects: [rectangle], quote: part.text } });
    }
  }
  if (!blocks.length) throw new HttpError(422, 'docling_no_provenance', '没有提取到可定位的原文；不会用丢失坐标的 Markdown 代替');
  return blocks.sort((a, b) => (a.locator.page ?? 0) - (b.locator.page ?? 0) || (a.locator.rects?.[0]?.[1] ?? 0) - (b.locator.rects?.[0]?.[1] ?? 0));
}

/** Explicitly requested OCR/layout processing uses a separately deployed service. */
export async function parseWithDocling(revision: Revision, signal?: AbortSignal): Promise<ParsedBlock[]> {
  const service = process.env.DOCLING_SERVICE_URL;
  if (!service) throw new HttpError(503, 'docling_unavailable', '请先部署并配置 Docling 服务，普通文本解析无需该服务');
  if (revision.mime !== 'application/pdf' && revision.format !== 'pdf') throw new HttpError(400, 'docling_pdf_required', '增强解析目前仅用于 PDF');
  await assertNativeInput(revision.storage_path, revision.byte_size);
  const token = process.env.DOCLING_SERVICE_TOKEN_FILE ? (await readFile(process.env.DOCLING_SERVICE_TOKEN_FILE, 'utf8')).trim() : process.env.DOCLING_SERVICE_TOKEN;
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array(await readFile(revision.storage_path))], { type: 'application/pdf' }), revision.filename);
  form.append('to_formats', 'json');
  form.append('target_type', 'inbody');
  form.append('do_ocr', 'true');
  form.append('do_table_structure', 'true');
  // docling-serve's APIKeyAuth uses X-Api-Key, not an Authorization bearer token.
  const response = await fetchDocumentService(`${service.replace(/\/$/u, '')}/v1/convert/file`, { method: 'POST', body: form, headers: token ? { 'X-Api-Key': token } : {}, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600000)]) : AbortSignal.timeout(600000) }, 'docling');
  if (!response.ok) throw new HttpError(502, 'docling_failed', `Docling 处理失败（HTTP ${response.status}）`);
  const envelope: unknown = await response.json();
  const wrapped = z.object({ status: z.string(), document: z.object({ json_content: z.unknown() }) }).safeParse(envelope);
  if (!wrapped.success) throw new HttpError(502, 'docling_response', 'Docling 响应缺少 document.json_content');
  if (wrapped.data.status !== 'success') throw new HttpError(422, 'docling_incomplete', 'Docling 未完整处理文档，请检查服务日志后重试');
  let document = wrapped.data.document.json_content;
  if (typeof document === 'string') {
    try { document = JSON.parse(document); }
    catch { throw new HttpError(502, 'docling_response', 'Docling 返回的文档 JSON 无效'); }
  }
  return parseDoclingDocument(document).map((block) => ({ ...block, locator: { ...block.locator, revision_id: revision.id } }));
}
