import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db, transaction, type PoolClient } from '../db.js';
import { requireUser } from '../auth.js';
import { getDocument, getProject } from '../access.js';
import { HttpError } from '../errors.js';
import { selectProviderRevision } from '../credentials/runtime.js';
import { localQueues } from '../research/availability.js';
import { admitJob, enqueueJob } from '../research/enqueue.js';
import { cancelOwnedJob, getJob } from '../research/jobs.js';
import { sourcePage } from '../research/source-page.js';
import { getRevision } from '../research/parsers.js';
import { search, type KeywordPages, type RetrievalInfo } from '../research/search.js';
import { readStructure } from '../research/enrichment.js';
import { searchProjectNotes } from '../research/note-search.js';
import { conversationHistory } from '../research/conversation-scope.js';
import { converse, parseConversationInput } from '../research/conversations.js';
import { registerResearchEvents, type RunCheckpoints } from '../research/events.js';
import { buildGraph, listSuggestions } from '../research/graphs.js';
import { getSource, getSources, putSource } from '../research/latex.js';
import type { ResearchJob } from '../research/types.js';
import { canonicalJson, digest } from '../research/text.js';
import { resolveSelection } from '../research/reading-actions.js';
import { readingActionKinds } from '../research/reading-action-definitions.js';
import { getReadingPath, updatePathStep } from '../research/reading-paths.js';

const uuid = z.string().uuid();
const analyzeSchema = z.object({ kind: z.enum(['thought_tree', 'summary', 'translation', 'concepts', 'embed', 'vibe', ...readingActionKinds]).default('vibe'), scope: z.enum(['selection','document']).optional(), selection: z.unknown().optional(), provider_id: uuid.optional(), embedding_provider_id: uuid.optional(), project_id: uuid.optional(), revision_id: uuid.optional(), source_block_ids: z.array(uuid).max(1000).optional(), text: z.string().max(30000).optional(), target_language: z.string().max(100).optional(), locator: z.record(z.string(), z.unknown()).optional() });
const jobSchema = z.object({ kind: z.enum(['parse', 'compile', 'embed', 'thought_tree', 'summary', 'translation', 'concepts', 'vibe', 'suggestions', 'reading_path', 'index_enrichment', 'research_task', ...readingActionKinds]), document_id: uuid.optional(), revision_id: uuid.optional(), project_id: uuid.optional(), provider_id: uuid.optional(), embedding_provider_id: uuid.optional(), payload: z.record(z.string(), z.unknown()).optional() });
const querySchema = z.object({ query_mode: z.enum(['keywords','question']).optional(), q: z.string().min(1).max(1000), mode: z.enum(['fulltext', 'semantic', 'hybrid']).default('fulltext'), project_id: uuid.optional(), document_id: uuid.optional(), provider_id: uuid.optional(), include_archived: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(100).optional(), author: z.string().max(200).optional(), tag: z.string().max(100).optional(), year_from: z.coerce.number().int().min(1).max(9999).optional(), year_to: z.coerce.number().int().min(1).max(9999).optional(), format: z.enum(['pdf','epub','markdown','latex','office','csv']).optional(), status: z.enum(['active','archived']).optional() });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'invalid_request', result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 1000));
  return result.data;
}

function idOf(params: unknown): string { return parse(z.object({ id: uuid }), params).id; }

function idempotency(request: FastifyRequest, input: unknown): { idempotency_key?: string; request_fingerprint?: string } {
  const header = request.headers['idempotency-key'];
  if (header === undefined) return {};
  const key = parse(z.string().min(1).max(200).refine((value) => Boolean(value.trim())), header);
  return { idempotency_key: key, request_fingerprint: digest(canonicalJson({ route: request.routeOptions.url, params: request.params, input })) };
}

/** Register authenticated research, indexing, compilation, and citation APIs. */
export async function registerResearch(app: FastifyInstance, checkpoints?: RunCheckpoints): Promise<void> {
  await registerResearchEvents(app, checkpoints);
  app.get('/api/v1/jobs', async (request) => {
    const user = requireUser(request);
    const query = parse(z.object({ status: z.enum(['queued', 'waiting_authorization', 'running', 'succeeded', 'failed', 'cancelled']).optional(), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(100) }), request.query);
    const rows = (await db.query<ResearchJob>("SELECT * FROM research_jobs WHERE user_id=$1 AND queue IN ('interactive','batch','external') AND ($2::text IS NULL OR status=$2) ORDER BY created_at DESC OFFSET $3 LIMIT $4", [user.id, query.status ?? null, query.offset, query.limit])).rows;
    const total = Number((await db.query<{ total: string }>("SELECT count(*) AS total FROM research_jobs WHERE user_id=$1 AND queue IN ('interactive','batch','external') AND ($2::text IS NULL OR status=$2)", [user.id, query.status ?? null])).rows[0]?.total ?? 0);
    const items = [];
    for (const job of rows) {
      try { items.push(await getJob(user, job.id)); }
      catch (error) { if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error; }
    }
    return { items, total, offset: query.offset, limit: query.limit, has_more: query.offset + query.limit < total };
  });
  app.post('/api/v1/jobs', async (request, reply) => {
    const user = requireUser(request); const body = parse(jobSchema, request.body);
    if (!['suggestions','reading_path'].includes(body.kind) && !body.document_id) throw new HttpError(400, 'document_required', '任务需要资料范围');
    if (body.kind === 'suggestions' && !body.project_id) throw new HttpError(400, 'project_required', '建议任务需要项目');
    if (body.kind === 'compile' && body.document_id) await getDocument(user, body.document_id, true);
    const revision = body.document_id ? await getRevision(body.document_id, body.revision_id) : undefined;
    const job = await enqueueJob(user, { ...body, ...(revision ? { revision_id: revision.id } : {}), ...idempotency(request, body) });
    return reply.code(202).send(job);
  });
  app.get('/api/v1/jobs/:id', async (request) => getJob(requireUser(request), idOf(request.params)));
  app.get('/api/v1/jobs/:id/steps', async request => {
    const job = await getJob(requireUser(request), idOf(request.params));
    if (job.kind !== 'research_task' && job.kind !== 'workflow') throw new HttpError(404, 'task_not_found', '找不到工具任务');
    const steps = await db.query(`SELECT seq,attempt,kind,tool,status,reason_code,pins,input,input_digest,output,evidence,
      reserved,usage,started_at,finished_at FROM task_steps WHERE job_id=$1 ORDER BY seq,attempt`, [job.id]);
    return { items: steps.rows };
  });
  app.post('/api/v1/jobs/:id/cancel', async (request) => {
    const user = requireUser(request); const job = await getJob(user, idOf(request.params), 'cancel');
    if (['succeeded', 'failed', 'cancelled'].includes(job.status)) return job;
    await transaction((client) => cancelOwnedJob(client, user.id, job.id, job.kind === 'workflow' && !!job.payload.visual));
    return getJob(user, job.id, 'cancel');
  });
  app.post('/api/v1/jobs/:id/retry', async (request) => {
    const user = requireUser(request); const job = await getJob(user, idOf(request.params));
    if (job.parent_workflow_id) throw new HttpError(409, 'workflow_child', '请从原工作流确认新的执行请求');
    if (job.kind === 'external_run') throw new HttpError(409, 'new_run_required', '请明确创建新的外部运行');
    if (!['failed', 'cancelled', 'waiting_authorization'].includes(job.status)) throw new HttpError(409, 'job_not_retryable', '任务正在执行或已成功');
    let chat = job.provider_revision_id ? { profile_id: job.provider_id, revision_id: job.provider_revision_id } : null;
    let embedding = job.embedding_revision_id ? { profile_id: job.embedding_provider_id, revision_id: job.embedding_revision_id } : null;
    const project = job.project_id ? { project_id: job.project_id } : {};
    if (!chat && !['parse', 'compile', 'embed', 'index_enrichment', 'workflow'].includes(job.kind)) chat = await selectProviderRevision(user.id, { ...project, ...(job.provider_id ? { provider_id: job.provider_id } : {}), purpose: 'chat' });
    if (!embedding && (['embed', 'vibe'].includes(job.kind) || (job.kind === 'reading_path' && job.payload.retrieval_mode === 'hybrid'))) embedding = await selectProviderRevision(user.id, { ...project, ...(job.embedding_provider_id ? { provider_id: job.embedding_provider_id } : job.kind === 'embed' && job.provider_id ? { provider_id: job.provider_id } : {}), purpose: 'embedding' });
    // Only a job that is still stopped is re-queued, so a concurrent retry cannot strip the lease from a new attempt.
    const requeue = (client: PoolClient | typeof db) => client.query(`UPDATE research_jobs SET status='queued',cancel_requested=false,lease_owner=NULL,lease_until=NULL,error=NULL,error_code=NULL,result=NULL,available_at=now(),updated_at=now(),
      provider_id=$3,provider_revision_id=$4,embedding_provider_id=$5,embedding_revision_id=$6
      WHERE id=$1 AND user_id=$2 AND project_id IS NOT DISTINCT FROM $7 AND queue IN ('interactive','batch') AND status IN ('failed','cancelled','waiting_authorization')`, [job.id, user.id, chat?.profile_id ?? job.provider_id, chat?.revision_id ?? null, embedding?.profile_id ?? job.embedding_provider_id, embedding?.revision_id ?? null, job.project_id]);
    const requeued = await admitJob(user, job, requeue);
    if (!requeued.rowCount) throw new HttpError(409, 'job_not_retryable', '任务正在执行或已成功');
    localQueues[job.queue === 'interactive' ? 'interactive' : 'batch'].notify();
    return getJob(user, job.id);
  });
  app.get('/api/v1/documents/:id/blocks', async (request) => {
    const user = requireUser(request); const id = idOf(request.params);
    const query = parse(z.object({ revision_id: uuid.optional(), block_id: uuid.optional(), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(2000).default(1000) }), request.query);
    return sourcePage(user, id, query);
  });
  app.get('/api/v1/documents/:id/structure', async (request) => {
    const query = parse(z.object({ revision_id: uuid.optional(), offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(200), view: z.enum(['full','outline']).default('full') }), request.query);
    return readStructure(requireUser(request), idOf(request.params), query.revision_id, query.offset, query.limit, query.view);
  });
  const keywordPages: KeywordPages = new Map();
  app.get('/api/v1/search', async (request) => {
    const body = parse(querySchema, request.query);
    const user = requireUser(request);
    let retrieval: RetrievalInfo | undefined;
    const options = { ...body, include_archived: body.include_archived === 'true', onRetrievalInfo: (info: RetrievalInfo) => { retrieval = info; } };
    const [sources, notes] = await Promise.all([search(user, options, keywordPages), searchProjectNotes(user, options)]);
    return { items: [...sources, ...notes].sort((left, right) => right.score - left.score).slice(0, body.limit ?? 30), mode: body.mode, retrieval };
  });
  app.post('/api/v1/conversations', async (request) => {
    const body = parseConversationInput(request.body);
    return converse(requireUser(request), body);
  });
  app.get('/api/v1/conversations', async (request) => {
    const user = requireUser(request);
    const query = parse(z.object({ project_id: uuid.optional() }), request.query);
    if (query.project_id) await getProject(user, query.project_id);
    return conversationHistory(user, query.project_id);
  });
  app.post('/api/v1/documents/:id/analyze', async (request, reply) => {
    const user = requireUser(request); const id = idOf(request.params); await getDocument(user, id);
    const body = parse(analyzeSchema, request.body ?? {}); const revision = await getRevision(id, body.revision_id);
    const job = await enqueueJob(user, { kind: body.kind, document_id: id, revision_id: revision.id, ...(body.provider_id ? { provider_id: body.provider_id } : {}), ...(body.embedding_provider_id ? { embedding_provider_id: body.embedding_provider_id } : {}), ...(body.project_id ? { project_id: body.project_id } : {}), payload: { scope: body.scope, selection: body.selection, source_block_ids: body.source_block_ids, text: body.text, target_language: body.target_language, locator: body.locator }, ...idempotency(request, body) });
    return reply.code(202).send(job);
  });
  app.get('/api/v1/documents/:id/analyses', async (request) => {
    const user = requireUser(request); const id = idOf(request.params); await getDocument(user, id);
    const query = parse(z.object({ revision_id: uuid.optional() }), request.query); const revision = await getRevision(id, query.revision_id);
    return { items: (await db.query(`SELECT a.*,i.fingerprint IS DISTINCT FROM a.source_fingerprint AS stale FROM analysis_artifacts a
      LEFT JOIN document_indexes i ON i.revision_id=a.revision_id WHERE a.document_id=$1 AND a.revision_id=$2
      AND (a.visibility='document' OR (a.user_id=$3 AND EXISTS(SELECT 1 FROM research_jobs j WHERE j.id=a.job_id AND j.status='succeeded')))
      ORDER BY a.created_at DESC LIMIT 100`, [id, revision.id, user.id])).rows };
  });
  app.post('/api/v1/documents/:id/selections/resolve', async request => {
    const body = parse(z.object({ revision_id: uuid, selection: z.unknown() }), request.body);
    return resolveSelection(requireUser(request), idOf(request.params), body.revision_id, body.selection);
  });
  app.post('/api/v1/reading-paths', async (request, reply) => {
    const body = parse(z.object({ question: z.string().trim().min(1).max(1000), document_id: uuid.optional(), revision_id: uuid.optional(), project_id: uuid.optional(), provider_id: uuid.optional(), embedding_provider_id: uuid.optional(), retrieval_mode: z.enum(['fulltext','hybrid']).default('fulltext') }), request.body);
    const revision = body.document_id ? await getRevision(body.document_id, body.revision_id) : null;
    return reply.code(202).send(await enqueueJob(requireUser(request), { kind: 'reading_path', document_id: body.document_id, revision_id: revision?.id, project_id: body.project_id, provider_id: body.provider_id, embedding_provider_id: body.embedding_provider_id, payload: { question: body.question, retrieval_mode: body.retrieval_mode }, ...idempotency(request, body) }));
  });
  app.get('/api/v1/reading-paths', async request => {
    const user = requireUser(request);
    const query = parse(z.object({ project_id: uuid.optional(), document_id: uuid.optional() }), request.query);
    if (query.project_id) await getProject(user, query.project_id);
    if (query.document_id) await getDocument(user, query.document_id);
    const rows = (await db.query<{ id: string }>('SELECT id FROM reading_paths WHERE user_id=$1 AND ($2::uuid IS NULL OR project_id=$2) AND ($3::uuid IS NULL OR document_id=$3) ORDER BY created_at DESC LIMIT 50', [user.id, query.project_id ?? null, query.document_id ?? null])).rows;
    const items = [];
    for (const row of rows) {
      try { items.push(await getReadingPath(user, row.id)); }
      catch (error) { if (!(error instanceof HttpError) || ![403,404].includes(error.statusCode)) throw error; }
    }
    return { items };
  });
  app.get('/api/v1/reading-paths/:id', async request => getReadingPath(requireUser(request), idOf(request.params)));
  app.patch('/api/v1/reading-paths/:id/steps/:stepId', async request => {
    const params = parse(z.object({ id: uuid, stepId: z.string().min(1).max(20) }), request.params);
    const body = parse(z.object({ status: z.enum(['unread','read','skipped']), version: z.number().int().positive() }), request.body);
    return updatePathStep(requireUser(request), params.id, params.stepId, body.status, body.version);
  });
  app.get('/api/v1/graph', async (request) => {
    const query = parse(z.object({ include_archived: z.enum(['true', 'false']).optional() }), request.query);
    return buildGraph(requireUser(request), undefined, query.include_archived === 'true');
  });
  app.get('/api/v1/projects/:id/graph', async (request) => buildGraph(requireUser(request), idOf(request.params)));
  app.get('/api/v1/projects/:id/suggestions', async (request) => ({ items: await listSuggestions(requireUser(request), idOf(request.params)) }));
  app.post('/api/v1/projects/:id/suggestions', async (request, reply) => {
    const body = parse(z.object({ provider_id: uuid.optional() }), request.body ?? {});
    return reply.code(202).send(await enqueueJob(requireUser(request), { kind: 'suggestions', project_id: idOf(request.params), ...body, ...idempotency(request, body) }));
  });
  app.post('/api/v1/suggestions/:id/dismiss', async (request) => {
    const user = requireUser(request);
    const result = await db.query('UPDATE research_suggestions SET dismissed_at=now() WHERE id=$1 AND user_id=$2 RETURNING id', [idOf(request.params), user.id]);
    if (!result.rowCount) throw new HttpError(404, 'suggestion_not_found', '找不到建议');
    return { ok: true };
  });
  app.get('/api/v1/documents/:id/sources', async (request) => {
    const query = parse(z.object({ revision_id: uuid.optional() }), request.query);
    return getSources(requireUser(request), idOf(request.params), query.revision_id);
  });
  app.get('/api/v1/documents/:id/source', async (request) => {
    const query = parse(z.object({ path: z.string().min(1).max(1000), revision_id: uuid.optional() }), request.query);
    return getSource(requireUser(request), idOf(request.params), query.path, query.revision_id);
  });
  app.put('/api/v1/documents/:id/source', async (request) => {
    const body = parse(z.object({ path: z.string().min(1).max(1000), content: z.string().max(2000000), revision_id: uuid }), request.body);
    return putSource(requireUser(request), idOf(request.params), body.revision_id, body.path, body.content);
  });
  app.post('/api/v1/documents/:id/compile', async (request, reply) => {
    const user = requireUser(request); const id = idOf(request.params); await getDocument(user, id, true);
    const body = parse(z.object({ main_file: z.string().min(1).max(1000), revision_id: uuid.optional() }), request.body);
    const revision = await getRevision(id, body.revision_id);
    return reply.code(202).send(await enqueueJob(user, { kind: 'compile', document_id: id, revision_id: revision.id, payload: { main_file: body.main_file }, ...idempotency(request, body) }));
  });
  app.get('/api/v1/documents/:id/compiled', async (request) => {
    const user = requireUser(request); const id = idOf(request.params); await getDocument(user, id);
    const query = parse(z.object({ revision_id: uuid.optional() }), request.query); const revision = await getRevision(id, query.revision_id);
    const compilation = (await db.query('SELECT revision_id,pdf_revision_id,main_file,status,log,updated_at FROM latex_compilations WHERE revision_id=$1', [revision.id])).rows[0];
    const latest = (await db.query<{ status: string; error: string | null }>("SELECT status,error FROM research_jobs WHERE revision_id=$1 AND kind='compile' ORDER BY created_at DESC LIMIT 1", [revision.id])).rows[0];
    const status = latest?.status ?? compilation?.status ?? 'not_compiled';
    const available = compilation?.pdf_revision_id ? compilation : (await db.query(`SELECT c.revision_id,c.pdf_revision_id FROM latex_compilations c
      JOIN document_revisions r ON r.id=c.revision_id JOIN document_revisions requested ON requested.id=$2
      WHERE c.document_id=$1 AND c.pdf_revision_id IS NOT NULL AND r.created_at<=requested.created_at
      ORDER BY r.created_at DESC,c.updated_at DESC LIMIT 1`, [id, revision.id])).rows[0];
    return { ...(compilation ?? {}), revision_id: revision.id, status, log: latest?.error ?? compilation?.log ?? '',
      pdf_revision_id: available?.pdf_revision_id ?? null, pdf_source_revision_id: available?.revision_id ?? null,
      fallback: Boolean(available && (available.revision_id !== revision.id || status !== 'succeeded')) };
  });
}
