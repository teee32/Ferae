import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, rm, stat, readdir } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { db, transaction, type PoolClient } from '../db.js';
import { config } from '../config.js';
import { getDocument } from '../access.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { getRevision } from '../research/parsers.js';
import type { Revision } from '../research/types.js';
import { ensurePdfSource, fetchPageImage, fetchPageText } from './client.js';
import { MAX_PDF_BYTES, MAX_PDF_PAGES, pdfCacheLimit } from './config.js';
import type { PdfPageText } from './text.js';
import { cleanupPdfIndexStaging } from './staging.js';

interface CachedPage { page_text: PdfPageText; image_path: string }
export interface PreparedPage { text: PdfPageText; imagePath: string }
export interface PdfRenderFence { requestId: string; leaseOwner: string }
interface RenderRequest { id: string; revision_id: string; document_id: string; user_id: string; page: number; lease_owner: string }
const directory = () => join(config.dataDir, 'pdf-pages');

function imagePath(path: string): string {
  const rel = relative(directory(), path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new HttpError(404, 'pdf_page_not_found', '页面尚未准备');
  return path;
}

export function inactivePdfAccount(): HttpError {
  return new HttpError(403, 'pdf_access_revoked', '账户已停用');
}

export async function currentPdfUser(userId: string, documentId: string): Promise<User> {
  const user = (await db.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active=true', [userId])).rows[0];
  if (!user) throw inactivePdfAccount();
  await getDocument(user, documentId); return user;
}

export async function pdfRevision(user: User, documentId: string, revisionId?: string): Promise<Revision> {
  await currentPdfUser(user.id, documentId);
  const revision = await getRevision(documentId, revisionId);
  if (revision.mime !== 'application/pdf' && revision.format !== 'pdf') throw new HttpError(415, 'pdf_required', '该文件不是 PDF');
  if (Number(revision.byte_size) > MAX_PDF_BYTES) throw new HttpError(413, 'pdf_file_size', 'PDF 超过 2 GiB');
  return revision;
}

export async function cachedPdfPage(revision: Revision, page: number): Promise<PreparedPage | null> {
  const cached = (await db.query<CachedPage>(`SELECT p.page_text,p.image_path FROM pdf_page_cache p JOIN pdf_source_cache s ON s.revision_id=p.revision_id
    WHERE p.revision_id=$1 AND p.page=$2 AND p.source_hash=$3 AND s.engine_version=p.engine_version`, [revision.id, page, revision.hash])).rows[0];
  if (!cached) return null;
  try { if (!(await stat(imagePath(cached.image_path))).isFile()) return null; }
  catch { return null; }
  await db.query('UPDATE pdf_page_cache SET accessed_at=now() WHERE revision_id=$1 AND page=$2', [revision.id, page]);
  return { text: cached.page_text, imagePath: cached.image_path };
}

/** Hold the actual authorization rows until publication commits. */
export async function lockPdfAccess(client: PoolClient, userId: string, revision: Revision, options: { render?: PdfRenderFence; lockRevision?: boolean } = {}): Promise<void> {
  const fence = options.render;
  if (fence) {
    const lease = await client.query(`SELECT id FROM pdf_render_requests WHERE id=$1 AND lease_owner=$2 AND revision_id=$3
      AND status='running' AND lease_until>clock_timestamp() FOR UPDATE`, [fence.requestId, fence.leaseOwner, revision.id]);
    if (!lease.rowCount) throw new HttpError(409, 'pdf_request_cancelled', '页面准备已失效');
  }
  const user = (await client.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active=true FOR SHARE', [userId])).rows[0];
  if (!user) throw inactivePdfAccount();
  const document = (await client.query<{ owner_id: string }>('SELECT owner_id FROM documents WHERE id=$1 AND workspace_id=$2 FOR SHARE', [revision.document_id, user.workspace_id])).rows[0];
  const source = await client.query(`SELECT id FROM document_revisions WHERE id=$1 AND document_id=$2 AND hash=$3 FOR ${options.lockRevision ? 'UPDATE' : 'SHARE'}`, [revision.id, revision.document_id, revision.hash]);
  if (!document || !source.rowCount) throw new HttpError(403, 'pdf_access_revoked', '原件已删除或无权访问');
  if (document.owner_id === user.id) return;
  const project = (await client.query<{ id: string; owner_id: string; visibility: string }>(`SELECT p.id,p.owner_id,p.visibility FROM projects p JOIN project_documents pd ON pd.project_id=p.id
    WHERE pd.document_id=$1 AND p.workspace_id=$2 AND (p.owner_id=$3 OR p.visibility='workspace' OR EXISTS(SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=$3))
    ORDER BY p.id LIMIT 1 FOR SHARE OF p,pd`, [revision.document_id, user.workspace_id, user.id])).rows[0];
  if (!project) throw new HttpError(403, 'pdf_access_revoked', '原件访问权限已撤销');
  if (project.owner_id === user.id || project.visibility === 'workspace') return;
  const membership = await client.query('SELECT user_id FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE', [project.id, user.id]);
  if (!membership.rowCount) throw new HttpError(403, 'pdf_access_revoked', '项目访问权限已撤销');
}

async function storePage(userId: string, revision: Revision, engine: string, text: PdfPageText, image: Buffer, assertActive: () => Promise<void>, signal: AbortSignal, fence?: PdfRenderFence): Promise<PreparedPage> {
  await mkdir(directory(), { recursive: true, mode: 0o700 });
  const filename = join(directory(), `${randomUUID()}.jpg`); const temporary = `${filename}.part`;
  const bytes = image.byteLength + Buffer.byteLength(JSON.stringify(text));
  const limit = pdfCacheLimit();
  if (bytes > limit) throw new HttpError(413, 'pdf_page_cache_limit', '页面产物超过缓存容量');
  let persisted = false; const obsolete: string[] = [];
  try {
    await writeFile(temporary, image, { flag: 'wx', mode: 0o600 }); await rename(temporary, filename);
    await assertActive();
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631013)');
      signal.throwIfAborted();
      await lockPdfAccess(client, userId, revision, { render: fence });
      const previous = (await client.query<{ image_path: string }>('DELETE FROM pdf_page_cache WHERE revision_id=$1 AND page=$2 RETURNING image_path', [revision.id, text.page])).rows;
      obsolete.push(...previous.map(row => row.image_path));
      let total = Number((await client.query<{ total: string }>('SELECT COALESCE(sum(byte_size),0) AS total FROM pdf_page_cache')).rows[0]?.total ?? 0);
      const oldest = (await client.query<{ revision_id: string; page: number; image_path: string; byte_size: string }>('SELECT revision_id,page,image_path,byte_size FROM pdf_page_cache ORDER BY accessed_at')).rows;
      for (const row of oldest) {
        if (total + bytes <= limit) break;
        await client.query('DELETE FROM pdf_page_cache WHERE revision_id=$1 AND page=$2', [row.revision_id, row.page]);
        total -= Number(row.byte_size); obsolete.push(row.image_path);
      }
      await client.query(`INSERT INTO pdf_page_cache(revision_id,page,source_hash,engine_version,page_text,image_path,byte_size)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [revision.id, text.page, revision.hash, engine, JSON.stringify(text), filename, bytes]);
      signal.throwIfAborted();
    });
    persisted = true;
    await Promise.allSettled(obsolete.map(path => rm(imagePath(path), { force: true })));
    return { text, imagePath: filename };
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
    if (!persisted) await rm(filename, { force: true }).catch(() => undefined);
  }
}

/** Backend visual reading reuses the small, authorized page image. */
export async function preparePdfPage(user: User, documentId: string, revisionId: string, page: number, signal?: AbortSignal, extraCheck?: () => Promise<void>, fence?: PdfRenderFence): Promise<PreparedPage> {
  if (!Number.isInteger(page) || page < 1 || page > MAX_PDF_PAGES) throw new HttpError(400, 'pdf_page_invalid', 'PDF 页码无效');
  const revision = await pdfRevision(user, documentId, revisionId);
  const cached = await cachedPdfPage(revision, page);
  if (cached) { await extraCheck?.(); return cached; }
  const control = new AbortController();
  const combined = signal ? AbortSignal.any([signal, control.signal]) : control.signal;
  let checking = false;
  const assertActive = async () => { combined.throwIfAborted(); await currentPdfUser(user.id, documentId); await extraCheck?.(); };
  const timer = setInterval(() => {
    if (checking) return; checking = true;
    void assertActive().catch(error => control.abort(error)).finally(() => { checking = false; });
  }, 2000);
  try {
    const source = await ensurePdfSource(revision, combined);
    if (page > source.page_count) throw new HttpError(400, 'pdf_page_invalid', '页码超过 PDF 页数');
    const text = await fetchPageText(source, page, combined, true);
    const image = await fetchPageImage(source, page, combined);
    await assertActive(); return await storePage(user.id, revision, source.engine_version, text, image, assertActive, combined, fence);
  } finally { clearInterval(timer); }
}

export async function queuePdfRender(user: User, revision: Revision, page: number): Promise<void> {
  await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(7631014)');
    const existing = (await client.query<{ status: string; active: boolean }>('SELECT status,(lease_until>now()) AS active FROM pdf_render_requests WHERE revision_id=$1 AND page=$2', [revision.id, page])).rows[0];
    if (existing?.status === 'queued' || (existing?.status === 'running' && existing.active)) return;
    const counts = (await client.query<{ total: string; personal: string }>("SELECT count(*) AS total,count(*) FILTER (WHERE user_id=$1) AS personal FROM pdf_render_requests WHERE status IN ('queued','running')", [user.id])).rows[0]!;
    if (Number(counts.total) >= 64 || Number(counts.personal) >= 8) throw new HttpError(429, 'pdf_queue_full', '页面准备队列已满，请等待已有任务完成');
    await client.query(`INSERT INTO pdf_render_requests(id,revision_id,user_id,page) VALUES($1,$2,$3,$4)
      ON CONFLICT(revision_id,page) DO UPDATE SET status='queued',user_id=EXCLUDED.user_id,lease_owner=NULL,lease_until=NULL,error=NULL,updated_at=now()`, [randomUUID(), revision.id, user.id, page]);
  });
}

/** Only generated cache names are collected; original assets never enter this directory. */
async function cleanPageCache(): Promise<void> {
  let files: string[];
  try { files = await readdir(directory()); } catch { return; }
  const recorded = new Set((await db.query<{ image_path: string }>('SELECT image_path FROM pdf_page_cache')).rows.map(row => row.image_path));
  const before = Date.now() - 60 * 60_000;
  for (const file of files) {
    if (!/^[0-9a-f-]{36}\.jpg(?:\.part)?$/u.test(file)) continue;
    const path = join(directory(), file);
    if (recorded.has(path)) continue;
    const info = await stat(path).catch(() => null);
    if (info && info.mtimeMs < before) await rm(path, { force: true }).catch(() => undefined);
  }
}

/** Durable preview jobs survive server restarts without keeping a browser request open. */
export function registerPdfRenderWorker(app: FastifyInstance): void {
  const stop = new AbortController(); let running: Promise<void> | null = null; let timer: ReturnType<typeof setInterval> | undefined;
  let maintenance: Promise<void> | null = null; let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  async function consume(): Promise<void> {
    const lease = randomUUID();
    const request = (await db.query<RenderRequest>(`WITH candidate AS (SELECT id FROM pdf_render_requests WHERE status='queued' OR (status='running' AND lease_until<now()) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      UPDATE pdf_render_requests q SET status='running',lease_owner=$1,lease_until=now()+interval '60 seconds',updated_at=now()
      FROM candidate,document_revisions r WHERE q.id=candidate.id AND r.id=q.revision_id RETURNING q.*,r.document_id`, [lease])).rows[0];
    if (!request) return;
    const controller = new AbortController(); const signal = AbortSignal.any([stop.signal, controller.signal]);
    let checking = false;
    const check = async () => {
      signal.throwIfAborted(); await currentPdfUser(request.user_id, request.document_id);
      const result = await db.query("UPDATE pdf_render_requests SET lease_until=now()+interval '60 seconds' WHERE id=$1 AND lease_owner=$2 AND status='running' RETURNING id", [request.id, lease]);
      if (!result.rowCount) throw new HttpError(409, 'pdf_request_cancelled', '页面准备已失效');
    };
    const heartbeat = setInterval(() => { if (checking) return; checking = true; void check().catch(error => controller.abort(error)).finally(() => { checking = false; }); }, 2000);
    try {
      await check(); const user = await currentPdfUser(request.user_id, request.document_id);
      if (request.page === 0) await ensurePdfSource(await pdfRevision(user, request.document_id, request.revision_id), signal);
      else await preparePdfPage(user, request.document_id, request.revision_id, request.page, signal, check, { requestId: request.id, leaseOwner: lease });
      await check(); await db.query("UPDATE pdf_render_requests SET status='succeeded',lease_owner=NULL,lease_until=NULL,error=NULL WHERE id=$1 AND lease_owner=$2", [request.id, lease]);
    } catch (error) {
      await db.query('UPDATE pdf_render_requests SET status=$3,lease_owner=NULL,lease_until=NULL,error=$4 WHERE id=$1 AND lease_owner=$2', [request.id, lease, stop.signal.aborted ? 'queued' : 'failed', stop.signal.aborted ? null : error instanceof HttpError ? error.message : 'PDF 页面准备失败，请重试']);
    } finally { clearInterval(heartbeat); }
  }
  const tick = () => { if (running || stop.signal.aborted) return; running = consume().catch(() => undefined).finally(() => { running = null; }); };
  const maintain = () => {
    if (maintenance || stop.signal.aborted) return;
    maintenance = (async () => { await cleanupPdfIndexStaging(); await cleanPageCache(); })().catch(() => undefined).finally(() => { maintenance = null; });
  };
  app.addHook('onReady', async () => { maintain(); cleanupTimer = setInterval(maintain, 5 * 60_000); cleanupTimer.unref(); timer = setInterval(tick, 1000); timer.unref(); tick(); });
  app.addHook('preClose', async () => { if (timer) clearInterval(timer); if (cleanupTimer) clearInterval(cleanupTimer); stop.abort(); await Promise.all([running, maintenance]); });
}
