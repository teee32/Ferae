import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { Readable } from 'node:stream';
import { db } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import type { Revision } from '../research/types.js';
import { MAX_PAGE_BYTES, MAX_PDF_BYTES, MAX_PDF_PAGES, requirePdfService } from './config.js';
import type { PdfPageText } from './text.js';
import { parsePdfPage } from '../processing/pdf.js';

export interface PdfSource { source_id: string; engine_version: string; page_count: number; engine_build_id?: string; engine_release_version?: string }

export async function serviceRequest(path: string, init: RequestInit = {}, signal?: AbortSignal, timeout = 90_000): Promise<Response> {
  const service = requirePdfService();
  const signals = [AbortSignal.timeout(timeout)];
  if (signal) signals.push(signal);
  let response: Response;
  try {
    response = await fetch(new URL(path, service.url), { ...init, redirect: 'error', signal: AbortSignal.any(signals), headers: { ...init.headers, Authorization: `Bearer ${service.token}` } });
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    throw new HttpError(503, 'pdf_service_unavailable', error instanceof Error && error.name === 'TimeoutError' ? 'PDF 服务处理超时，请稍后重试' : 'PDF 服务暂不可用，原件仍可下载');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) throw new HttpError(404, 'pdf_source_expired', 'PDF 服务中的临时原件已过期');
    if (response.status === 413) throw new HttpError(413, 'pdf_processing_limit', 'PDF 超出隔离处理服务的安全限制');
    if (response.status === 422) throw new HttpError(422, 'pdf_processing_failed', 'PDF 无法处理，文件可能损坏、加密或不受支持');
    if (response.status === 429 || response.status === 503 || response.status === 507) throw new HttpError(503, 'pdf_service_busy', 'PDF 处理服务资源暂时不足，请稍后重试');
    throw new HttpError(502, 'pdf_processing_failed', 'PDF 隔离处理未能完成，请稍后重试或下载原件');
  }
  return response;
}

export async function readLimited(response: Response, maximum: number): Promise<Buffer> {
  if (!response.body) throw new HttpError(502, 'pdf_service_response', 'PDF 服务返回空响应');
  const reader = response.body.getReader(); const parts: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      total += next.value.byteLength;
      if (total > maximum) throw new HttpError(413, 'pdf_service_output_limit', 'PDF 服务返回内容超过安全限制');
      parts.push(next.value);
    }
    return Buffer.concat(parts, total);
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  try { return JSON.parse((await readLimited(response, 64 * 1024)).toString('utf8')) as Record<string, unknown>; }
  catch (error) { if (error instanceof HttpError) throw error; throw new HttpError(502, 'pdf_service_response', 'PDF 服务返回无效信息'); }
}

export function pdfSourceMetadata(value: Record<string, unknown>): PdfSource {
  if (typeof value.source_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value.source_id) || typeof value.engine_version !== 'string' || value.engine_version.length > 200 || !Number.isInteger(value.pages) || Number(value.pages) < 1 || Number(value.pages) > MAX_PDF_PAGES) {
    throw new HttpError(422, 'pdf_metadata_invalid', 'PDF 页数或服务元信息超出支持范围');
  }
  const build=value.engine_build_id;
  if(build!==undefined&&(typeof build!=='string'||!/^[A-Za-z0-9._+-]{1,96}$/u.test(build)))throw new HttpError(422,'pdf_metadata_invalid','PDF 引擎构建标识无效');
  return { source_id: value.source_id, engine_version: build===undefined?value.engine_version:`${value.engine_version}@${build}`, page_count: Number(value.pages),...(build===undefined?{}:{engine_build_id:build as string,engine_release_version:value.engine_version}) };
}

/** Only the trusted revision path is read. The sidecar never sees a local path or user URL. */
async function uploadSource(revision: Revision, signal?: AbortSignal): Promise<PdfSource> {
  const storage = await realpath(revision.storage_path); const root = await realpath(config.dataDir);
  const within = relative(root, storage);
  if (!within || within.startsWith('..') || isAbsolute(within)) throw new HttpError(404, 'FILE_NOT_FOUND', '原件不存在');
  const file = await stat(storage); const size = Number(revision.byte_size);
  if (!file.isFile() || file.size !== size || !Number.isSafeInteger(size) || size <= 0 || size > MAX_PDF_BYTES) throw new HttpError(413, 'pdf_file_size', 'PDF 原件大小无效或超过 2 GiB');
  const stream = createReadStream(storage);
  try {
    const response = await serviceRequest('/sources', {
      method: 'POST', headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(size), 'X-Content-SHA256': revision.hash },
      body: Readable.toWeb(stream) as ReadableStream<Uint8Array>, duplex: 'half',
    } as RequestInit, signal, 30 * 60_000);
    const accepted = await json(response);
    if (typeof accepted.source_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(accepted.source_id)) throw new HttpError(502, 'pdf_service_response', 'PDF 服务返回无效原件标识');
    return pdfSourceMetadata(await json(await serviceRequest(`/sources/${accepted.source_id}`, {}, signal)));
  } finally { stream.destroy(); }
}

export async function ensurePdfSource(revision: Revision, signal?: AbortSignal): Promise<PdfSource> {
  requirePdfService();
  const old = (await db.query<{ source_id: string }>('SELECT source_id FROM pdf_source_cache WHERE revision_id=$1 AND source_hash=$2', [revision.id, revision.hash])).rows[0];
  let result: PdfSource | undefined;
  if (old) {
    try { result = pdfSourceMetadata(await json(await serviceRequest(`/sources/${encodeURIComponent(old.source_id)}`, {}, signal))); }
    catch (error) { if (!(error instanceof HttpError) || error.code !== 'pdf_source_expired') throw error; }
  }
  result ??= await uploadSource(revision, signal);
  await db.query(`INSERT INTO pdf_source_cache(revision_id,source_hash,source_id,engine_version,page_count) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(revision_id) DO UPDATE SET source_hash=$2,source_id=$3,engine_version=$4,page_count=$5,updated_at=now()`, [revision.id, revision.hash, result.source_id, result.engine_version, result.page_count]);
  return result;
}

export async function fetchPageText(source: PdfSource, page: number, signal?: AbortSignal, preview = false): Promise<PdfPageText> {
  const response = await serviceRequest(`/sources/${source.source_id}/pages/${page}/text${preview ? '?priority=preview' : ''}`, {}, signal);
  await checkPageEngine(source,response);
  return parsePdfPage((await readLimited(response, MAX_PAGE_BYTES)).toString('utf8'), page, signal);
}

export async function fetchPageImage(source: PdfSource, page: number, signal?: AbortSignal): Promise<Buffer> {
  const response = await serviceRequest(`/sources/${source.source_id}/pages/${page}/image?priority=preview`, {}, signal);
  await checkPageEngine(source,response);
  if (!response.headers.get('content-type')?.startsWith('image/jpeg')) { await response.body?.cancel(); throw new HttpError(502, 'pdf_image_invalid', 'PDF 服务返回无效页面图片'); }
  const bytes = await readLimited(response, MAX_PAGE_BYTES);
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new HttpError(502, 'pdf_image_invalid', 'PDF 服务返回无效页面图片');
  return bytes;
}

async function checkPageEngine(source:PdfSource,response:Response):Promise<void>{
  const build=response.headers.get('x-pdf-engine-build-id')??undefined;
  const version=response.headers.get('x-pdf-engine-version');
  if(build!==source.engine_build_id||(version!==null&&(build===undefined?version:`${version}@${build}`)!==source.engine_version)){
    await response.body?.cancel();
    throw new HttpError(409,'pdf_engine_changed','PDF 服务构建已变化，请创建新的解析任务');
  }
}
