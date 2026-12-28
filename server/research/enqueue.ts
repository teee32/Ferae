import { localQueues } from './availability.js';
import { randomUUID } from 'node:crypto';
import { withCurrentKnowledge } from '../knowledge/references.js';
import { processingPlan } from '../processing/context.js';
import { bindChildReview, checkParentDeadline, lockParent, policyHash, type WorkflowParent } from './workflows/visual/parent.js';
import { checkClientExpiry, lockWorkflow } from '../external/guard.js';
import { inProject } from './science/evidence.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { documentPublishSql, documentReadSql, getDocument, getProject, visibleDocumentIds } from '../access.js';
import { uuid } from '../validation.js';
import { selectProviderRevision } from '../credentials/runtime.js';
import type { User } from '../types.js';
import type { JobKind, ResearchJob } from './types.js';
import { canonicalJson, digest } from './text.js';
import { getJob } from './jobs.js';
import { isReadingAction } from './reading-action-definitions.js';
import { prepareReadingAction } from './reading-actions.js';
import { readableInputs } from './input-access.js';
import { checkPlanFiles, type FilePin } from './workflows/files.js';
import type { LaunchedDiagram } from './workflows/visual/definition.js';
import { prepareReadingPath, type PathSource } from './reading-paths.js';
import { prepareTask } from './task-input.js';
import { prepareEnrichment } from './enrichment.js';

export interface EnqueueOptions {
  kind: JobKind;
  document_id?: string;
  revision_id?: string;
  project_id?: string;
  provider_id?: string;
  embedding_provider_id?: string;
  payload?: Record<string, unknown>;
  idempotency_key?: string;
  request_fingerprint?: string;
}

export async function previousRequest(user: User, key: string | undefined, fingerprint: string | null): Promise<ResearchJob | undefined> {
  if (!key) return undefined;
  const row = (await db.query<ResearchJob & { request_fingerprint: string }>('SELECT * FROM research_jobs WHERE user_id=$1 AND idempotency_key=$2', [user.id, key])).rows[0];
  if (!row) return undefined;
  const job = await getJob(user, row.id);
  if (row.request_fingerprint !== fingerprint) throw new HttpError(409, 'idempotency_conflict', '此幂等键已用于不同的任务请求');
  return job;
}

type Admission = Pick<ResearchJob, 'id' | 'kind' | 'payload' | 'project_id' | 'document_id' | 'revision_id'>;

/** Initial top-level admission and retries must take the same project lock.
 * A caller's earlier read cannot fence a concurrent removal or loss of scope.
 * Child admissions instead hold their live parent and its review locks. */
export async function admitJob<T>(
  user: User, job: Admission, write: (client: PoolClient | typeof db) => Promise<T>,
): Promise<T> {
  const project = job.project_id;
  if (!project) return write(db);
  const plan = job.kind === 'workflow' && job.payload.visual ? job.payload as LaunchedDiagram & Record<string, unknown> : undefined;
  const delegated = plan?.external_client_id;
  const writer = !!delegated || !!plan?.visual.nodes.some(n => n.op.kind === 'executor' || n.op.kind === 'publish');
  const commit = async (client: PoolClient) => {
    if (delegated && plan) await lockWorkflow(client, delegated, user.id, project, plan);
    if (job.kind === 'workflow') {
      await checkPlanFiles(client, user, project, job.payload.files as Record<string, FilePin>);
    } else {
      const inputs = job.kind === 'reading_path' && Array.isArray(job.payload.sources)
        ? job.payload.sources as PathSource[]
        : job.document_id && job.revision_id ? [{ document_id: job.document_id, revision_id: job.revision_id }] : [];
      if (!await readableInputs(client, user, project, inputs, true)) {
        throw new HttpError(403, 'job_scope_changed', '任务资料已不在授权项目范围内');
      }
    }
    const result = await write(client);
    if (delegated) await checkClientExpiry(client, delegated);
    return result;
  };
  return job.kind === 'research_task' && job.payload.knowledge
    ? withCurrentKnowledge(user, job, commit)
    : inProject(user, project, writer, ({ client }) => commit(client));
}

/** Pin configuration revisions without exposing keys in a durable job. */
export async function enqueueJob(user: User, options: EnqueueOptions, parent?: WorkflowParent): Promise<ResearchJob> {
  const key = options.idempotency_key;
  if (key !== undefined && (!key.trim() || key.length > 200)) throw new HttpError(400, 'invalid_idempotency_key', '幂等键长度应为 1–200 个字符');
  const { idempotency_key: _key, request_fingerprint: _fingerprint, ...input } = options;
  void _key; void _fingerprint;
  if (parent && (options.kind !== 'research_task' || !key || options.request_fingerprint)) {
    throw new HttpError(400, 'invalid_child', '工作流只能通过固定请求派发研究任务');
  }
  const fingerprint = key ? options.request_fingerprint ?? digest(canonicalJson({ ...input, parent: parent?.id })) : null;
  const existing = await previousRequest(user, key, fingerprint);
  if (existing) return existing;
  const document = options.document_id ? await getDocument(user, options.document_id, options.kind === 'compile') : undefined;
  // Re-parsing, or choosing a parser, replaces the source blocks every reader cites.
  if (document && (options.kind === 'parse' || options.payload?.parser !== undefined) && !document.can_reparse) {
    throw new HttpError(403, 'DOCUMENT_READ_ONLY', '只有资料所有者或所在项目的编辑者可以重新解析共享原文');
  }
  if (options.project_id) await getProject(user, options.project_id);
  if (options.document_id && options.project_id && !(await visibleDocumentIds(user, options.project_id, true)).includes(options.document_id)) {
    throw new HttpError(403, 'job_scope', '任务资料不在指定项目的可读范围内');
  }
  let payload = options.payload ?? {};
  if (options.kind !== 'research_task' && payload.knowledge !== undefined) {
    throw new HttpError(400, 'invalid_task', '只有研究任务可直接选择项目知识');
  }
  if (options.kind === 'index_enrichment') {
    if (!options.document_id || !options.revision_id) throw new HttpError(400, 'job_input', '索引增强需要明确的资料修订');
    payload = await prepareEnrichment(user, options.document_id, options.revision_id, payload);
  }
  const interactive = isReadingAction(options.kind) || (options.kind !== 'research_task' && payload.scope === 'selection');
  if (interactive) {
    if (!options.document_id || !options.revision_id) throw new HttpError(400, 'selection_required', '阅读动作需要明确的资料版本');
    payload = await prepareReadingAction(user, options.document_id, options.revision_id, options.kind, payload);
  } else if (options.kind === 'reading_path') {
    payload = await prepareReadingPath(user, options);
  }
  let provider: { profile_id: string; revision_id: string } | undefined;
  let embedding: { profile_id: string; revision_id: string } | undefined;
  let missing: string | null = null;
  if (!['parse', 'compile', 'embed', 'index_enrichment', 'workflow'].includes(options.kind)) {
    try {
      provider = await selectProviderRevision(user.id, { ...(options.provider_id ? { provider_id: options.provider_id } : {}), ...(options.project_id ? { project_id: options.project_id } : {}), purpose: 'chat' });
    } catch (error) {
      if (options.kind === 'research_task') throw error;
      if (!(error instanceof HttpError) || ![400, 404, 409].includes(error.statusCode)) throw error;
      missing = error.message;
    }
  }
  if (options.kind === 'research_task' && provider) payload = await prepareTask(user, options, provider);
  if (['embed', 'vibe'].includes(options.kind) || (options.kind === 'reading_path' && payload.retrieval_mode === 'hybrid')) {
    try {
      embedding = await selectProviderRevision(user.id, { ...(options.embedding_provider_id ? { provider_id: options.embedding_provider_id } : options.kind === 'embed' && options.provider_id ? { provider_id: options.provider_id } : {}), ...(options.project_id ? { project_id: options.project_id } : {}), purpose: 'embedding' });
    } catch (error) {
      if (!(error instanceof HttpError) || ![400, 404, 409].includes(error.statusCode)) throw error;
      missing ??= error.message;
    }
  }
  if (parent && (!provider || parent.providerRevision !== provider.revision_id)) {
    throw new HttpError(409, 'provider_changed', '模型配置已更新，请重新确认本次运行');
  }
  const id = randomUUID();
  let job: ResearchJob | undefined;
  try {
    const insert = (client: PoolClient | typeof db) => client.query<ResearchJob>(`INSERT INTO research_jobs
    (id,user_id,workspace_id,kind,document_id,revision_id,project_id,provider_id,provider_revision_id,embedding_provider_id,embedding_revision_id,payload,status,error_code,error,idempotency_key,request_fingerprint,queue,processing_plan,parent_workflow_id,available_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,CASE WHEN $20::uuid IS NULL THEN now() ELSE 'infinity'::timestamptz END)
    ON CONFLICT(user_id,idempotency_key) DO NOTHING RETURNING *`, [
    id, user.id, user.workspace_id, options.kind, options.document_id ?? null, options.revision_id ?? null,
    options.project_id ?? null, provider?.profile_id ?? options.provider_id ?? null, provider?.revision_id ?? null,
    embedding?.profile_id ?? options.embedding_provider_id ?? null, embedding?.revision_id ?? null,
    JSON.stringify(payload), missing ? 'waiting_authorization' : 'queued', missing ? 'provider_configuration_required' : null, missing, key ?? null, fingerprint, interactive ? 'interactive' : 'batch', JSON.stringify(processingPlan()), parent?.id,
    ]);
    const selection = options.kind === 'research_task' && payload.knowledge
      ? { id, project_id: options.project_id!, kind: options.kind, payload } : undefined;
    const admit = (write: (client: PoolClient) => ReturnType<typeof insert>) =>
      selection ? withCurrentKnowledge(user, selection, write) : transaction(write);
    const result = parent ? await admit(async client => {
      const deadline = await lockParent(client, parent, user.id, options.project_id);
      if (!options.project_id || !parent.policy || await policyHash(options.project_id, client) !== parent.policy) {
        throw new HttpError(409, 'approval_changed', '项目约束已变化，请重新确认');
      }
      const inserted = await insert(client);
      if (inserted.rowCount) await bindChildReview(client, parent, id, user.id);
      await checkParentDeadline(client, deadline);
      return inserted;
    }) : await admitJob(user, {
      id, kind: options.kind, payload, project_id: options.project_id ?? null,
      document_id: options.document_id ?? null, revision_id: options.revision_id ?? null,
    }, insert);
    job = result.rows[0];
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== '23505') throw error;
    const raced = await previousRequest(user, key, fingerprint);
    if (raced) return raced;
    throw new HttpError(409, 'job_already_active', '此文件版本已有相同的解析任务正在等待或执行');
  }
  job ??= await previousRequest(user, key, fingerprint);
  if (!job) throw new Error('Job insertion returned no row');
  if (job.status === 'queued') localQueues[interactive ? 'interactive' : 'batch'].notify();
  return job;
}

/** Replay an active document-scoped parse only for the same uploader and revision. */
export async function enqueueParse(documentId: string, revisionId: string, userId: string): Promise<string> {
  // Use one snapshot for account, read, publish and revision checks. Never expose
  // another editor's job or replay a project-scoped job outside its project.
  const { rows: [row] } = await db.query<{
    document_id: string | null; revision_id: string | null; can_reparse: boolean | null; job_id: string | null;
  }>(`WITH target AS (
    SELECT u.id AS user_id, u.workspace_id, d.id AS document_id, r.id AS revision_id,
      ${documentPublishSql('u.id', 'u.role')} AS can_reparse
    FROM users u
    LEFT JOIN documents d ON d.id=$2 AND d.workspace_id=u.workspace_id AND ${documentReadSql('u.id')}
    LEFT JOIN document_revisions r ON r.id=$3 AND r.document_id=d.id
    WHERE u.id=$1 AND u.active
  ), queued AS (
    INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,processing_plan)
    SELECT $4,user_id,workspace_id,'parse',document_id,revision_id,$5 FROM target
    WHERE can_reparse AND revision_id IS NOT NULL
    ON CONFLICT(revision_id,kind) WHERE kind='parse' AND status IN ('queued','running','waiting_authorization')
    DO UPDATE SET updated_at=research_jobs.updated_at
    WHERE research_jobs.user_id=EXCLUDED.user_id AND research_jobs.workspace_id=EXCLUDED.workspace_id
      AND research_jobs.document_id=EXCLUDED.document_id AND research_jobs.project_id IS NULL
    RETURNING id
  )
  SELECT target.document_id,target.revision_id,target.can_reparse,queued.id AS job_id
  FROM target LEFT JOIN queued ON true`, [userId, uuid(documentId), uuid(revisionId, 'revision_id'), randomUUID(), JSON.stringify(processingPlan())]);
  if (!row) throw new HttpError(401, 'user_not_found', '用户不存在');
  if (!row.document_id) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  if (!row.can_reparse) throw new HttpError(403, 'DOCUMENT_READ_ONLY', '只有资料所有者或所在项目的编辑者可以重新解析共享原文');
  if (!row.revision_id) throw new HttpError(404, 'revision_not_found', '找不到文件版本');
  if (!row.job_id) throw new HttpError(409, 'job_already_active', '此文件版本已有相同的解析任务正在等待或执行');
  localQueues.batch.notify();
  return row.job_id;
}

/** The revision has already committed. Report the scheduling outcome without leaking another user's job. */
export async function queuePersistedParse(documentId: string, revisionId: string, userId: string):
Promise<{ job_id: string | null; parse_status: 'queued' | 'failed' }> {
  try {
    return { job_id: await enqueueParse(documentId, revisionId, userId), parse_status: 'queued' };
  } catch (error) {
    if (error instanceof HttpError && error.code === 'job_already_active') return { job_id: null, parse_status: 'queued' };
    // Preserve a competing parse or a worker's own failure. The document endpoint
    // exposes the full current state beyond this initial upload disposition.
    const { rowCount } = await db.query(`UPDATE document_revisions r
      SET parse_status='failed',error='Could not enqueue parsing; retry from the document processing panel'
      WHERE r.id=$1 AND r.document_id=$2 AND r.parse_status='queued'
        AND NOT EXISTS(SELECT 1 FROM research_jobs WHERE revision_id=r.id AND kind='parse'
          AND status IN ('queued','running','waiting_authorization'))`, [revisionId, documentId]);
    const failed = rowCount || (await db.query(
      "SELECT 1 FROM document_revisions WHERE id=$1 AND document_id=$2 AND parse_status='failed'", [revisionId, documentId],
    )).rowCount;
    return { job_id: null, parse_status: failed ? 'failed' : 'queued' };
  }
}
