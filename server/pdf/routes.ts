import { feraeSetting } from '../environment.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { array, bool, choice, id, integer, nullable, obj, str, type ContractMap } from '../api-schema.js';
import { requireUser } from '../auth.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { uuid } from '../validation.js';
import type { Revision } from '../research/types.js';
import { MAX_PDF_PAGES, NATIVE_PDF_BYTES, requirePdfService } from './config.js';
import { findTool } from '../tools/manager.js';
import { cachedPdfPage, pdfRevision, queuePdfRender, registerPdfRenderWorker } from './render.js';

const querySchema = obj({ revision_id: id });
const status = choice('unprepared', 'preparing', 'ready', 'failed', 'unavailable');
const metadataSchema = obj({ revision_id: id, mode: choice('native','paged'), available: bool, status, page_count: nullable(integer), error: nullable(str) }, ['revision_id','mode','available','status','page_count','error']);
const pageSchema = obj({ revision_id: id, page: integer, status, error: nullable(str), image_url: nullable(str), text_url: nullable(str) }, ['revision_id','page','status','error','image_url','text_url']);
const textSchema = obj({ revision_id: id, page: integer, width: { type: 'number' }, height: { type: 'number' }, text: str, words: array(obj({ text: str, rect: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 }, line: integer, block: integer }, ['text','rect'])) }, ['revision_id','page','width','height','text','words']);
export const pdfContracts: ContractMap = {
  'GET /documents/:id/pdf': { summary: 'Read PDF viewing mode and preparation state', querystring: querySchema, response: { 200: metadataSchema } },
  'POST /documents/:id/pdf/prepare': { summary: 'Prepare a large PDF asynchronously', querystring: querySchema, response: { 202: metadataSchema } },
  'GET /documents/:id/pdf/pages/:page': { summary: 'Read private PDF page preparation state', querystring: querySchema, response: { 200: pageSchema } },
  'POST /documents/:id/pdf/pages/:page/prepare': { summary: 'Prepare a private PDF page asynchronously', querystring: querySchema, response: { 202: pageSchema } },
  'GET /documents/:id/pdf/pages/:page/text': { summary: 'Read authorized PDF word boxes', querystring: querySchema, response: { 200: textSchema } },
  'GET /documents/:id/pdf/pages/:page/image': { summary: 'Read an authorized PDF page image', querystring: querySchema, produces: ['image/jpeg'], response: { 200: { type: 'string', format: 'binary' } } },
};

async function requireManagedPdfService() {
  if (['full', 'modular'].includes(feraeSetting('PDF_PROFILE') ?? '') && !await findTool('poppler')) throw new HttpError(503, 'pdf_component_missing', '请先安装 PDF 处理组件；原件已保存');
  requirePdfService();
}

function input(request: FastifyRequest) {
  const params = request.params as { id: string; page?: string };
  const query = request.query as { revision_id?: string };
  const page = params.page === undefined ? 0 : Number(params.page);
  if (!Number.isInteger(page) || page < 0 || page > MAX_PDF_PAGES || (params.page !== undefined && page === 0)) throw new HttpError(400, 'pdf_page_invalid', 'PDF 页码无效');
  return { documentId: uuid(params.id), revisionId: query.revision_id ? uuid(query.revision_id) : undefined, page };
}

async function requestState(revision: Revision, page: number) {
  return (await db.query<{ status: string; error: string | null }>('SELECT status,error FROM pdf_render_requests WHERE revision_id=$1 AND page=$2', [revision.id, page])).rows[0];
}

async function metadata(revision: Revision) {
  const source = (await db.query<{ page_count: number }>('SELECT page_count FROM pdf_source_cache WHERE revision_id=$1 AND source_hash=$2', [revision.id, revision.hash])).rows[0];
  const pending = await requestState(revision, 0);
  const managed = ['full', 'modular'].includes(feraeSetting('PDF_PROFILE') ?? '');
  const available = Boolean(process.env.PDF_SERVICE_URL) && (!managed || Boolean(await findTool('poppler')));
  return { revision_id: revision.id, mode: Number(revision.byte_size) > NATIVE_PDF_BYTES ? 'paged' : 'native', available,
    status: source ? 'ready' : !available ? 'unavailable' : pending?.status === 'failed' ? 'failed' : ['queued','running'].includes(pending?.status ?? '') ? 'preparing' : 'unprepared',
    page_count: source?.page_count ?? null, error: !available ? '原件已保存；尚未配置大 PDF 处理服务，可以下载原件' : pending?.error ?? null };
}

async function pageState(revision: Revision, page: number) {
  const cached = await cachedPdfPage(revision, page); const pending = await requestState(revision, page);
  const managed = ['full', 'modular'].includes(feraeSetting('PDF_PROFILE') ?? '');
  const available = Boolean(process.env.PDF_SERVICE_URL) && (!managed || Boolean(await findTool('poppler')));
  const prefix = `/api/v1/documents/${revision.document_id}/pdf/pages/${page}`;
  return { revision_id: revision.id, page, status: cached ? 'ready' : !available ? 'unavailable' : pending?.status === 'failed' ? 'failed' : ['queued','running'].includes(pending?.status ?? '') ? 'preparing' : 'unprepared',
    error: !available ? '尚未配置大 PDF 处理服务' : pending?.error ?? null,
    image_url: cached ? `${prefix}/image?revision_id=${revision.id}` : null, text_url: cached ? `${prefix}/text?revision_id=${revision.id}` : null };
}

export async function registerPdfRoutes(app: FastifyInstance): Promise<void> {
  const prefix = '/api/v1/documents/:id/pdf';
  app.get(prefix, async request => { const value = input(request); return metadata(await pdfRevision(requireUser(request), value.documentId, value.revisionId)); });
  app.post(`${prefix}/prepare`, async (request, reply) => {
    const value = input(request); const user = requireUser(request); const revision = await pdfRevision(user, value.documentId, value.revisionId);
    await requireManagedPdfService(); const existing = await metadata(revision);
    if (existing.status !== 'ready') await queuePdfRender(user, revision, 0);
    return reply.code(202).send(await metadata(revision));
  });
  app.get(`${prefix}/pages/:page`, async request => { const value = input(request); return pageState(await pdfRevision(requireUser(request), value.documentId, value.revisionId), value.page); });
  app.post(`${prefix}/pages/:page/prepare`, async (request, reply) => {
    const value = input(request); const user = requireUser(request); const revision = await pdfRevision(user, value.documentId, value.revisionId);
    await requireManagedPdfService(); if (!(await cachedPdfPage(revision, value.page))) await queuePdfRender(user, revision, value.page);
    return reply.code(202).send(await pageState(revision, value.page));
  });
  app.get(`${prefix}/pages/:page/text`, async (request, reply) => {
    const value = input(request); const revision = await pdfRevision(requireUser(request), value.documentId, value.revisionId);
    const cached = await cachedPdfPage(revision, value.page);
    if (!cached) throw new HttpError(404, 'pdf_page_not_ready', '页面尚未准备，请先准备该页');
    return reply.header('Cache-Control', 'private, no-store').send({ revision_id: revision.id, ...cached.text });
  });
  app.get(`${prefix}/pages/:page/image`, async (request, reply) => {
    const value = input(request); const revision = await pdfRevision(requireUser(request), value.documentId, value.revisionId);
    const cached = await cachedPdfPage(revision, value.page);
    if (!cached) throw new HttpError(404, 'pdf_page_not_ready', '页面尚未准备，请先准备该页');
    const info = await stat(cached.imagePath);
    return reply.header('Cache-Control', 'private, no-store').type('image/jpeg').header('Content-Length', info.size).send(createReadStream(cached.imagePath));
  });
  registerPdfRenderWorker(app);
}
