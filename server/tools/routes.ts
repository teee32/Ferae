import type { FastifyInstance } from 'fastify';
import { requireUser } from '../auth.js';
import { getDocument } from '../access.js';
import { db } from '../db.js';
import { HttpError } from '../errors.js';
import { getRevision } from '../research/parsers.js';
import { uuid } from '../validation.js';
import { requestKey } from '../research/reading-notes.js';
import { cancelToolInstallation, installTool, listTools, probeTool, stopToolInstallations, toolIds, type ToolId } from './manager.js';
import { sandboxStatus } from './sandbox.js';
import { derivedPdf } from './documents.js';
import { readPages } from './vision.js';
import { processingStatus } from './processing-status.js';

export async function registerToolRoutes(app: FastifyInstance): Promise<void> {
  const pending = new Set<AbortController>();
  app.addHook('onClose', async () => { for (const controller of pending) controller.abort(); await stopToolInstallations(); });
  app.get('/api/v1/document-tools', async request => {
    const user = requireUser(request);
    return { ...await listTools(), ...await processingStatus(), sandbox: await sandboxStatus(), can_manage: ['owner', 'admin'].includes(user.role) };
  });
  const tool = (params: unknown): ToolId => {
    const value = (params as { id: string }).id;
    if (!(toolIds as readonly string[]).includes(value)) throw new HttpError(404, 'tool_not_found', '未知文档工具');
    return value as ToolId;
  };
  for (const action of ['install', 'cancel', 'probe'] as const) {
    app.post(`/api/v1/document-tools/:id/${action}`, async (request, reply) => {
      const user = requireUser(request);
      if (!['owner', 'admin'].includes(user.role)) throw new HttpError(403, 'tool_admin_required', '只有管理员可以安装或检测服务器工具');
      const id = tool(request.params);
      if (action === 'install') { reply.code(202); return installTool(id); }
      if (action === 'cancel') return { installation: cancelToolInstallation(id) };
      return probeTool(id);
    });
  }
  app.get('/api/v1/documents/:id/derived', async request => {
    const user = requireUser(request); const id = uuid((request.params as { id: string }).id);
    await getDocument(user, id); const query = request.query as { revision_id?: string };
    const source = await getRevision(id, query.revision_id ? uuid(query.revision_id) : undefined);
    const pdf = await derivedPdf(id, source.id);
    const error = (await db.query<{ error: string | null }>('SELECT error FROM document_revisions WHERE id=$1', [source.id])).rows[0]?.error ?? null;
    return { revision_id: source.id, pdf_revision_id: pdf?.id ?? null, pdf_byte_size: pdf ? Number(pdf.byte_size) : null, pdf_source_revision_id: source.id, status: source.parse_status, error };
  });
  app.post('/api/v1/documents/:id/visual-readings', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const user = requireUser(request); const id = uuid((request.params as { id: string }).id);
    const key = requestKey(request.headers['idempotency-key']);
    if (!key) throw new HttpError(400, 'request_key_required', '此操作需要 Idempotency-Key');
    const controller = new AbortController(); pending.add(controller);
    const close = () => { if (!reply.raw.writableEnded) controller.abort(); };
    reply.raw.on('close', close);
    try { return await readPages(user, id, request.body, key, AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)])); }
    finally { pending.delete(controller); reply.raw.off('close', close); }
  });
  app.get('/api/v1/documents/:id/visual-readings', async request => {
    const user = requireUser(request); const id = uuid((request.params as { id: string }).id);
    await getDocument(user, id);
    const rows = (await db.query(`SELECT id,source_revision_id,pdf_revision_id,pages,status,result,created_at FROM visual_readings
      WHERE user_id=$1 AND document_id=$2 ORDER BY created_at DESC LIMIT 50`, [user.id, id])).rows;
    return { items: rows.map(row => ({ ...row, status: row.status === 'running' && Date.now() - new Date(row.created_at).getTime() > 600000 ? 'interrupted' : row.status })) };
  });
}
