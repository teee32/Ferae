import { randomUUID } from 'node:crypto';
import { batchCapacity, batchClass, localBudget, lockBatchBudget, lockBudget, type LocalBudget } from '../scheduling/budget.js';
import { legacyProcessingPlan } from '../processing/context.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { uuid } from '../validation.js';
import { documentPublishSql, documentReadSql, getDocument, getProject, projectReadSql, projectWriteSql, visibleDocumentIds } from '../access.js';
import type { User } from '../types.js';
import type { ResearchJob } from './types.js';
import { checkReferences } from '../knowledge/references.js';
import { checkWorkflowFiles } from './workflows/files.js';
import { publishTask } from './task-publication.js';
import { sourceIdentity, sourceLease } from './publication-lease.js';
import { discardDrafts } from '../runs/drafts.js';
import { enrichmentEnabled } from './enrichment-config.js';

// Each SSE connection needs a fresh private snapshot. Check the same pinned
// parse target as a cancellation without fetching a document and a revision
// separately. A positive match proves read and reparse. All other jobs and
// negative checks retain the full access check and its precise error.
// Keep the extra joins off ordinary reads of unrelated jobs.
const parserScope = `,
    CASE WHEN research_jobs.kind IN ('parse','index_enrichment') AND research_jobs.project_id IS NULL
      AND research_jobs.document_id IS NOT NULL AND research_jobs.revision_id IS NOT NULL AND research_jobs.workspace_id=$3 THEN
      EXISTS(SELECT 1 FROM documents d JOIN document_revisions r ON r.document_id=d.id
        WHERE d.id=research_jobs.document_id AND d.workspace_id=$3 AND r.id=research_jobs.revision_id
          AND ${documentPublishSql('$2', '$4')})
    END AS parser_access`;

/** Jobs are private to their requester and never expose another user's prompts. */
export async function getJob(user: User, id: string, purpose: 'read' | 'cancel' | 'subscribe' = 'read'): Promise<ResearchJob> {
  const checkParser = purpose === 'cancel' || purpose === 'subscribe';
  const { rows: [job] } = await db.query<ResearchJob & { parser_access?: boolean | null }>(
    `SELECT *${checkParser ? parserScope : ''} FROM research_jobs WHERE id=$1 AND user_id=$2 AND queue IN ('interactive','batch','external')`,
    checkParser ? [id, user.id, user.workspace_id, user.role] : [id, user.id],
  );
  if (!job) throw new HttpError(404, 'job_not_found', '找不到任务');
  if (checkParser && job.parser_access === true) uuid(job.document_id);
  else await assertJobAccess(user, job);
  if (checkParser) delete job.parser_access;
  return job;
}

async function assertProjectScope(user: User, project: string, document: string | null): Promise<void> {
  // visibleDocumentIds checks the project itself before resolving its readable subtree.
  if (!document) { await getProject(user, project); return; }
  if (!(await visibleDocumentIds(user, project, true)).includes(document)) {
    throw new HttpError(403, 'job_scope_changed', '任务资料已不在授权项目范围内');
  }
}

/** Only for a manager's hard delete, in the transaction holding the project
 * FOR UPDATE. There is no public way for a former member to cancel a private
 * wait. A returning member can still resume it until the project is deleted.
 * Never wait for a job lock here: workers may lock the job before the project.
 * Busy rows and live children remain visible to the deletion guard. */
export async function retireInaccessibleProjectWaits(client: PoolClient, projectId: string): Promise<void> {
  const dormant = await client.query<{ id: string; user_id: string }>(`
    SELECT j.id,j.user_id FROM research_jobs j
    JOIN projects p ON p.id=j.project_id JOIN users u ON u.id=j.user_id
    WHERE j.project_id=$1 AND j.queue IN ('interactive','batch')
      AND j.parent_workflow_id IS NULL AND j.lease_owner IS NULL AND j.lease_until IS NULL
      AND (j.status='waiting_authorization' OR (j.kind='workflow' AND j.status='queued'
        AND j.available_at='infinity' AND j.progress->>'stage' IN ('paused','waiting_approval')))
      AND NOT (j.kind='workflow' AND j.payload ? 'external_client_id')
      AND NOT (u.active AND u.workspace_id=p.workspace_id AND ${projectReadSql('p','u.id')})
      AND NOT EXISTS (SELECT 1 FROM research_jobs child WHERE child.parent_workflow_id=j.id
        AND child.status NOT IN ('succeeded','failed','cancelled'))
      AND NOT EXISTS (SELECT 1 FROM research_job_attempts a WHERE a.job_id=j.id AND a.finished_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM task_steps s WHERE s.job_id=j.id AND s.status='started')
    ORDER BY j.id FOR UPDATE OF j SKIP LOCKED FOR SHARE OF u SKIP LOCKED`, [projectId]);
  for (const job of dormant.rows) await cancelOwnedJob(client, job.user_id, job.id);
}

/** The caller must check current project and job access before cancellation. */
export async function cancelOwnedJob(client: PoolClient, userId: string, jobId: string, children = false): Promise<void> {
  if (children) {
    // Obtain a fresh snapshot after a concurrent admission commits its child.
    const parent = await client.query("SELECT id FROM research_jobs WHERE id=$1 AND user_id=$2 AND kind='workflow' AND queue IN ('batch','interactive') FOR UPDATE", [jobId, userId]);
    if (!parent.rowCount) return;
  }
  // A job that reached a terminal state meanwhile keeps it; published results are never relabelled as cancelled.
  const external = await client.query<{id: string}>(`WITH cancelled AS (
    UPDATE research_jobs SET cancel_requested=true,status='cancelled',lease_owner=NULL,lease_until=NULL,updated_at=now()
    WHERE (id=$1 OR ($3 AND parent_workflow_id=$1)) AND user_id=$2 AND queue IN ('interactive','batch','external') AND status IN ('queued','waiting_authorization','running')
    RETURNING id,attempts,kind,revision_id
  ), closed_attempt AS (
    UPDATE research_job_attempts a SET status='cancelled',finished_at=now(),error_code='job_cancelled'
    FROM cancelled c WHERE a.job_id=c.id AND a.attempt=c.attempts AND a.finished_at IS NULL
  ), interrupted AS (
    UPDATE task_steps s SET status='interrupted',reason_code='job_cancelled',finished_at=now(),usage=reserved
    FROM cancelled c WHERE s.job_id=c.id AND s.status='started'
  ), reset_parse AS (
    UPDATE document_revisions r SET
    parse_status=CASE WHEN EXISTS (SELECT 1 FROM document_indexes i WHERE i.revision_id=r.id) THEN 'ready' ELSE 'cancelled' END,
    error=NULL
    FROM cancelled c WHERE c.kind='parse' AND r.id=c.revision_id AND r.parse_status IN ('queued','running')
  ) SELECT id FROM cancelled WHERE kind='external_run' ORDER BY id`, [jobId, userId, children]);
  // A delegated cancellation and a cancelled workflow child must release the
  // same draft budget as a direct request, even if the remote tool is offline.
  for (const { id } of external.rows) await discardDrafts(client, 'run', id);
}

/** Recheck document and project visibility at execution and publication time. */
export async function assertJobAccess(user: User, job: ResearchJob): Promise<void> {
  const document = job.document_id ? await getDocument(user, job.document_id, job.kind === 'compile') : undefined;
  if (document && (job.kind === 'parse' || job.kind === 'index_enrichment' || job.payload?.parser !== undefined) && !document.can_reparse) {
    throw new HttpError(403, 'DOCUMENT_READ_ONLY', '只有资料所有者或所在项目的编辑者可以重新解析共享原文');
  }
  if (job.project_id) await assertProjectScope(user, job.project_id, job.document_id);
  if (job.revision_id) {
    const row = await db.query('SELECT id FROM document_revisions WHERE id=$1 AND document_id=$2', [job.revision_id, job.document_id]);
    if (!row.rowCount) throw new HttpError(404, 'revision_not_found', '任务原文件版本已删除');
  }
  if (job.kind === 'workflow') await checkWorkflowFiles(user, job);
  if (job.kind === 'research_task' && job.payload.knowledge) await checkReferences(job);
  if (job.kind === 'reading_path' && Array.isArray(job.payload.sources)) {
    const allowed = job.project_id ? new Set(await visibleDocumentIds(user, job.project_id, true)) : null;
    for (const source of job.payload.sources as { document_id: string; revision_id: string }[]) {
      await getDocument(user, source.document_id);
      if (allowed && !allowed.has(source.document_id)) throw new HttpError(403, 'job_scope_changed', '阅读路径中的资料已离开项目');
      if (!(await db.query('SELECT 1 FROM document_revisions WHERE id=$1 AND document_id=$2', [source.revision_id, source.document_id])).rowCount) throw new HttpError(404, 'revision_not_found', '阅读路径中的原文版本已删除');
    }
  }
}

/** Atomically claim ready or abandoned work with a fresh fencing token. */
export async function claimJob(queue?: 'batch' | 'interactive' | { tool: string; version: string; environment: string; binding?: { user_id: string; project_id: string } },
  dispatch?: { budget: LocalBudget; limit: number }, signal?: AbortSignal): Promise<ResearchJob | null> {
  signal?.throwIfAborted();
  const owner = randomUUID();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    signal?.throwIfAborted();
    // This transaction can wait behind another admission. Use the database
    // clock at grant time: a newly visible job may postdate BEGIN.
    const batch = queue === 'batch' || queue === undefined;
    let capacity = 2;
    let deep = false;
    let afterDrain = capacity;
    if (batch) {
      const budget = dispatch?.budget ?? localBudget();
      if (queue === 'batch') deep = await lockBatchBudget(client);
      else await lockBudget(client);
      signal?.throwIfAborted();
      ({ capacity, afterDrain } = await batchCapacity(client, budget, dispatch?.limit ?? budget.batchSlots));
      if (capacity < 0 && queue === 'batch') {
        await client.query('COMMIT');
        return null;
      }
    }
    // The immutable revision is needed only for recent jobs and when a busy
    // device excludes an entire class. Avoid joining every old queued document
    // to its revision on the common, unrestricted path.
    const constrained = batch && capacity >= 0 && capacity < 2;
    const draining = afterDrain > capacity;
    const cost = constrained ? batchClass :
      `(SELECT ${batchClass} FROM (VALUES(1)) v(n) LEFT JOIN document_revisions d ON d.id=r.revision_id)`;
    // Scheduled scope is a hint only. Age enrichment into the ordinary rotation,
    // then favor small work briefly WITHIN a project's turn. Old jobs stay FIFO.
    // A new scope ties the last turn or keeps its earlier arrival. It wins
    // the tie once. The next arrival can no longer jump an older turn just
    // because it has never run. Only batch claims use this shared turn clock.
    const priority = batch ? `(r.kind='index_enrichment' AND r.created_at > statement_timestamp()-interval '30 seconds'),
      COALESCE(t.served_at, LEAST(r.created_at,
        (SELECT COALESCE(max(served_at),'-infinity'::timestamptz) FROM queue_turns WHERE queue='batch'))),
      t.served_at IS NOT NULL, CASE WHEN r.queue='batch' AND r.created_at > statement_timestamp()-interval '3 seconds'
        THEN (${cost})=2 ELSE false END` : 't.served_at NULLS FIRST';
    // Reserve the next turn for aged jobs only when finishing active batches
    // can actually free the missing resources. A solver may hold them for hours.
    const fits = constrained ? `(r.queue<>'batch' OR (${batchClass})<=$10)` : 'true';
    const eligible = draining ? `(r.queue<>'batch' OR (${batchClass})<=
      CASE WHEN r.created_at<=statement_timestamp()-interval '30 seconds' THEN $11::int ELSE $10::int END)` : fits;
    const fields = `r.id,r.queue,COALESCE(r.project_id,link.scope_id,r.user_id) AS turn_scope,${fits} AS fits`;
    const ranked = `FROM research_jobs r
      LEFT JOIN queue_document_scopes link ON link.job_id=r.id
      LEFT JOIN queue_turns t ON t.queue=r.queue AND t.scope_id=COALESCE(r.project_id,link.scope_id,r.user_id)
      ${constrained ? 'LEFT JOIN document_revisions d ON d.id=r.revision_id' : ''}
      WHERE cancel_requested=false AND available_at<=statement_timestamp() AND (CASE WHEN $2::text IS NULL THEN r.queue IN ('interactive','batch') ELSE r.queue=$2 END)
      AND ${capacity < 0 ? "r.queue='interactive'" : eligible}
      AND (r.queue<>'external' OR (payload->>'tool'=$5 AND payload->>'version'=$6 AND payload->>'environment'=$7
        AND ($8::uuid IS NULL OR (r.user_id=$8 AND r.project_id=$9))))
      AND ($3::boolean OR kind<>'index_enrichment')
      AND (status='queued' OR (status='running' AND lease_until<=statement_timestamp())
        OR (status='waiting_authorization' AND CASE kind
          WHEN 'embed' THEN embedding_revision_id IS NOT NULL
          WHEN 'vibe' THEN provider_revision_id IS NOT NULL AND embedding_revision_id IS NOT NULL
          WHEN 'reading_path' THEN provider_revision_id IS NOT NULL AND (payload->>'retrieval_mode'<>'hybrid' OR embedding_revision_id IS NOT NULL)
          ELSE provider_revision_id IS NOT NULL END))
      ORDER BY ${priority},r.created_at,r.id`;
    const rotate = `candidate AS (SELECT * FROM head WHERE fits), turn AS (
      INSERT INTO queue_turns(queue,scope_id,served_at)
        SELECT queue,turn_scope,clock_timestamp() FROM candidate
        ON CONFLICT(queue,scope_id) DO UPDATE SET served_at=excluded.served_at
    )`;
    const grant = `UPDATE research_jobs j SET status='running',lease_owner=$1,lease_until=clock_timestamp()+interval '60 seconds',
      attempts=j.attempts+1,processing_plan=COALESCE(j.processing_plan,$4::jsonb),updated_at=clock_timestamp(),error=NULL,error_code=NULL FROM candidate c WHERE j.id=c.id RETURNING j.*`;
    const values = [owner,
      typeof queue === 'object' ? 'external' : queue ?? null, enrichmentEnabled(), JSON.stringify(legacyProcessingPlan()),
      typeof queue === 'object' ? queue.tool : null, typeof queue === 'object' ? queue.version : null,
      typeof queue === 'object' ? queue.environment : null,
      typeof queue === 'object' ? queue.binding?.user_id : null,
      typeof queue === 'object' ? queue.binding?.project_id : null, ...(constrained ? [capacity] : []),
      ...(draining ? [afterDrain] : [])];
    const scan = () => client.query<ResearchJob>(`WITH head AS (
      SELECT ${fields} ${ranked} FOR UPDATE OF r SKIP LOCKED LIMIT 1
    ), ${rotate} ${grant}`, values);
    let result;
    if (deep) {
      // LockRows above a sort prevents PostgreSQL from using a bounded sort.
      // Rank before locking, then require the very same tuple in this statement:
      // all eligibility, cost and turn decisions belong to that snapshot. A
      // concurrent update changes ctid even when the job id stays the same.
      result = await client.query<ResearchJob>(`WITH preferred AS MATERIALIZED (
        SELECT ${fields},r.ctid AS version ${ranked} LIMIT 1
      ), head AS (
        SELECT p.* FROM preferred p JOIN research_jobs r ON r.id=p.id AND r.ctid=p.version
        FOR UPDATE OF r SKIP LOCKED
      ), ${rotate}, granted AS (${grant})
      SELECT g.* FROM preferred p LEFT JOIN granted g ON g.id=p.id
      WHERE NOT EXISTS (SELECT 1 FROM head WHERE NOT fits)`, values);
      // A null id means that the preferred row changed or was locked. Retry
      // the complete ordered scan under the same budget lock. Empty queues
      // and an aged job waiting for capacity produce no rows, not a retry.
      if (result.rows[0]?.id === null) result = await scan();
    } else result = await scan();
    // An aged batch head waiting for resources must not mask ready
    // interactive work in mixed claims. Keep ordinary turn order otherwise.
    if (queue === undefined && draining && !result.rowCount) {
      values[1] = 'interactive';
      result = await scan();
    }
    const job = result.rows[0];
    if (job) {
      if (job.kind === 'research_task' || job.kind === 'workflow') await client.query(`UPDATE task_steps SET status='interrupted',
        reason_code='lease_lost',finished_at=clock_timestamp(),usage=reserved WHERE job_id=$1 AND status='started'`, [job.id]);
      await client.query(`UPDATE research_job_attempts SET status='lease_expired',finished_at=clock_timestamp()
        WHERE job_id=$1 AND finished_at IS NULL`, [job.id]);
      await client.query(`INSERT INTO research_job_attempts(job_id,attempt,lease_owner,started_at) VALUES($1,$2,$3,clock_timestamp())`, [job.id, job.attempts, owner]);
    }
    // A concurrent worker can return its lease while this claim waits for a
    // connection or a lock. Roll back the turn, lease and attempt together
    // if shutdown won the race. Already committed work is released by the loop.
    signal?.throwIfAborted();
    await client.query('COMMIT');
    return job ?? null;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

const ownedLease = `id=$1 AND lease_owner=$2 AND status='running' AND NOT cancel_requested`;
const cancelled = () => new HttpError(409, 'job_cancelled', '任务已取消或租约已失效');
// Keep the original 60s lease and poll frequency. Check the database clock on
// every call, but a claim/checkpoint already covers the first 15s.
const renewBefore = "clock_timestamp()+interval '45 seconds'";

async function renew(job: ResearchJob): Promise<void> {
  // The WHERE of a plain UPDATE can run before waiting on an unchanged locked
  // tuple. Test the timestamp again *after* the lock, including on retries.
  const renewed = await db.query(`WITH held AS MATERIALIZED (
      SELECT id,lease_until FROM research_jobs WHERE ${ownedLease} FOR UPDATE
    ), live AS MATERIALIZED (
      SELECT id,lease_until,lease_until<=${renewBefore} AS due FROM held WHERE lease_until>clock_timestamp()
    ), renewed AS (
      UPDATE research_jobs j SET lease_until=clock_timestamp()+interval '60 seconds',updated_at=clock_timestamp()
      FROM live WHERE j.id=live.id AND live.due AND live.lease_until>clock_timestamp() RETURNING j.id
    ) SELECT id FROM renewed UNION ALL SELECT id FROM live WHERE NOT due`, [job.id, job.lease_owner]);
  if (!renewed.rowCount) throw cancelled();
}

/** Every heartbeat checks ownership. Only due leases require a write. */
export async function heartbeat(job: ResearchJob): Promise<void> {
  // Long-running adapters can stay inside a single submit or output stream
  // for many lease checks. Validate the writer without a separate round trip.
  // The final publication still takes the membership locks in lockWriter.
  const writer = job.queue === 'external' ? `, EXISTS (
    SELECT 1 FROM users u JOIN projects p ON p.workspace_id=u.workspace_id
    WHERE u.id=research_jobs.user_id AND u.active AND p.id=research_jobs.project_id
    AND p.workspace_id=research_jobs.workspace_id AND ${projectWriteSql('p', 'u.id', 'u.role')}
  ) AS can_write` : '';
  const current = (await db.query<{ due: boolean; can_write?: boolean }>(`SELECT lease_until<=${renewBefore} AS due${writer}
    FROM research_jobs WHERE ${ownedLease} AND lease_until>clock_timestamp()`, [job.id, job.lease_owner])).rows[0];
  if (!current) throw cancelled();
  if (job.queue === 'external' && !current.can_write) throw new HttpError(403, 'access_changed', '执行权限已变更');
  if (current.due) await renew(job);
}

/** Callers with an admitted requester use the same live source checks as the worker. */
export async function assertWorkerActive(user: User, job: ResearchJob): Promise<void> {
  if (user.id !== job.user_id || user.workspace_id !== job.workspace_id) throw cancelled();
  if (job.queue === 'batch' && job.document_id && job.revision_id &&
      (job.kind === 'parse' || job.kind === 'index_enrichment') && job.payload?.scope !== 'selection') {
    await assertSourceJobActive(job, undefined, true);
    return;
  }
  await heartbeat(job);
  await assertJobAccess(user, job);
}

/** Read the live account, exact input, grants and lease in one snapshot.
 * A staging transaction uses its own client. The timer renews independently.
 * Distinguish an initially inactive requester from a grant lost during work. */
export async function assertSourceJobActive(job: ResearchJob, client?: PoolClient, admitted = false): Promise<string> {
  const sql = client ?? db;
  const state = (await sql.query<{
    due: boolean; role: User['role'] | null; owner_id: string | null; hash: string | null; can_reparse: boolean | null;
  }>(`SELECT j.lease_until<=${renewBefore} AS due,u.role,d.owner_id,r.hash,
      ${documentPublishSql('u.id', 'u.role')} AS can_reparse
    FROM research_jobs j
    LEFT JOIN users u ON u.id=j.user_id AND u.workspace_id=j.workspace_id AND u.active
    LEFT JOIN documents d ON d.id=j.document_id AND d.workspace_id=u.workspace_id AND ${documentReadSql('u.id')}
    LEFT JOIN document_revisions r ON r.id=j.revision_id AND r.document_id=d.id
    WHERE ${sourceLease} AND j.queue=$9 AND j.lease_until>clock_timestamp()`,
  [...sourceIdentity(job), job.queue ?? 'batch'])).rows[0];
  if (!state) throw cancelled();
  if (!state.role) {
    if (admitted && (job.kind === 'parse' || job.kind === 'index_enrichment')) {
      throw new HttpError(403, 'DOCUMENT_READ_ONLY', '编辑权限已撤销');
    }
    throw new HttpError(403, 'requester_inactive', '任务请求用户已停用');
  }
  uuid(job.document_id);
  if (!state.owner_id) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', 'Document not found');
  const owner = state.owner_id === job.user_id;
  if (job.kind === 'compile' && (!owner || state.role === 'viewer')) {
    throw new HttpError(403, 'DOCUMENT_READ_ONLY', 'Only the document owner can change, delete, or share this document');
  }
  if (!state.can_reparse && (job.kind === 'parse' || job.kind === 'index_enrichment' || job.payload.parser !== undefined)) {
    throw new HttpError(403, 'DOCUMENT_READ_ONLY', '只有资料所有者或所在项目的编辑者可以重新解析共享原文');
  }
  if (job.project_id) {
    // Walk upward only from this document's links. As in visibleDocumentIds
    // with includeArchived, every project on the path must be readable.
    const scope = (await sql.query<{ visible: boolean; linked: boolean }>(`WITH RECURSIVE readable AS (
      SELECT p.id,p.parent_id FROM project_documents pd JOIN projects p ON p.id=pd.project_id
      WHERE pd.document_id=$1 AND p.workspace_id=$2 AND ${projectReadSql('p', '$3')}
      UNION
      SELECT p.id,p.parent_id FROM projects p JOIN readable a ON a.parent_id=p.id
      WHERE p.workspace_id=$2 AND ${projectReadSql('p', '$3')}
    ) SELECT EXISTS(SELECT 1 FROM projects p WHERE p.id=$4 AND p.workspace_id=$2 AND ${projectReadSql('p', '$3')}) AS visible,
        EXISTS(SELECT 1 FROM readable WHERE id=$4) AS linked`, [job.document_id, job.workspace_id, job.user_id, job.project_id])).rows[0];
    if (!scope?.visible) throw new HttpError(404, 'PROJECT_NOT_FOUND', 'Project not found');
    if (!scope.linked) throw new HttpError(403, 'job_scope_changed', '任务资料已不在授权项目范围内');
  }
  if (state.hash === null) throw new HttpError(404, 'revision_not_found', '任务原文件版本已删除');
  if (state.due && !client) await renew(job);
  return state.hash;
}

/** Duplicates must still check cancellation and renew if due. Avoid moving
 * the replay cursor or replacing the tuple when progress is unchanged. */
export async function checkpoint(job: ResearchJob, progress: Record<string, unknown>): Promise<void> {
  const updated = await db.query(`WITH held AS MATERIALIZED (
      SELECT id,lease_until FROM research_jobs WHERE ${ownedLease} AND progress IS DISTINCT FROM $3::jsonb FOR UPDATE
    ) UPDATE research_jobs j SET progress=$3,updated_at=clock_timestamp(),lease_until=clock_timestamp()+interval '60 seconds'
      FROM held WHERE j.id=held.id AND held.lease_until>clock_timestamp()`,
  [job.id, job.lease_owner, JSON.stringify(progress)]);
  if (!updated.rowCount) await heartbeat(job);
}

/** Close an attempt; expired workers cannot overwrite a newer worker's status. */
export async function finishJob(job: ResearchJob, status: 'succeeded' | 'failed' | 'waiting_authorization' | 'cancelled', result: unknown, code?: string, message?: string): Promise<void> {
  if (job.kind === 'research_task' && status === 'succeeded') return publishTask(job, result);
  // Failure also writes the source revision. Wait for that lock before
  // checking the lease, in the same job-then-revision order as publication.
  const failedParse = job.kind === 'parse' && status === 'failed' && job.revision_id && job.document_id;
  const finish = (client: PoolClient | typeof db) => client.query(`WITH held AS MATERIALIZED (
      SELECT j.id,j.lease_until FROM research_jobs j
      ${failedParse ? 'JOIN document_revisions r ON r.id=j.revision_id AND r.document_id=j.document_id' : ''}
      WHERE j.id=$1 AND j.lease_owner=$2 AND j.status='running' FOR UPDATE OF j${failedParse ? ',r' : ''}
    ), finished AS (UPDATE research_jobs j SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE $3 END,
    result=CASE WHEN cancel_requested THEN NULL ELSE $4::jsonb END,error_code=$5,error=$6,lease_owner=NULL,lease_until=NULL,updated_at=now(),available_at=now()+interval '30 seconds'
    FROM held WHERE j.id=held.id AND held.lease_until>clock_timestamp() RETURNING kind,revision_id,status,error,attempts),
    closed AS (UPDATE research_job_attempts a SET status=f.status,finished_at=clock_timestamp(),error_code=$5
      FROM finished f WHERE a.job_id=$1 AND a.attempt=f.attempts AND a.lease_owner=$2 AND a.finished_at IS NULL)
    UPDATE document_revisions r SET parse_status='failed',error=f.error FROM finished f
    WHERE f.kind='parse' AND f.status='failed' AND r.id=f.revision_id
      -- Access can be revoked after the index transaction commits. Keep the
      -- failed attempt private without relabelling a ready shared revision.
      AND (r.parse_status <> 'ready' OR COALESCE($5::text, '') NOT IN
        ('DOCUMENT_READ_ONLY', 'DOCUMENT_NOT_FOUND', 'PROJECT_NOT_FOUND', 'requester_inactive', 'job_scope_changed'))`, [job.id, job.lease_owner, status, JSON.stringify(result ?? null), code ?? null, message ?? null]);
  if (job.kind !== 'workflow' || !job.payload.visual || status === 'succeeded') {
    await finish(db);
    return;
  }
  // A scope loss can terminate the parent between observations of a running
  // executor. Close its children in the same transaction as the failed attempt.
  await transaction(async client => {
    const active = await client.query(`SELECT id FROM research_jobs WHERE id=$1 AND lease_owner=$2
      AND status='running' AND lease_until>clock_timestamp() FOR UPDATE`, [job.id, job.lease_owner]);
    if (!active.rowCount) return;
    await finish(client);
    const children = await client.query<{ id: string }>(`SELECT c.id FROM research_jobs c
      JOIN research_jobs p ON p.id=c.parent_workflow_id
      WHERE p.id=$1 AND p.status=$2 AND c.status IN ('queued','waiting_authorization','running')`, [job.id, status]);
    for (const child of children.rows) await cancelOwnedJob(client, job.user_id, child.id);
  });
}

/** Graceful executor shutdown preserves queued work and never reverses user cancellation. */
export async function releaseInterruptedJob(job: ResearchJob): Promise<void> {
  await db.query(`WITH held AS MATERIALIZED (
      SELECT id,lease_until FROM research_jobs WHERE id=$1 AND lease_owner=$2 AND attempts=$3 AND status='running' FOR UPDATE
    ), released AS (
      UPDATE research_jobs j SET status=CASE WHEN cancel_requested THEN 'cancelled' ELSE 'queued' END,
        lease_owner=NULL,lease_until=NULL,available_at=clock_timestamp(),updated_at=clock_timestamp(),error_code='executor_restarted',error=NULL
      FROM held WHERE j.id=held.id AND held.lease_until>clock_timestamp() RETURNING j.status
    ) UPDATE research_job_attempts a SET status=CASE WHEN released.status='cancelled' THEN 'cancelled' ELSE 'interrupted' END,
      finished_at=clock_timestamp(),error_code='executor_restarted'
    FROM released WHERE a.job_id=$1 AND a.attempt=$3 AND a.lease_owner=$2 AND a.finished_at IS NULL`,
  [job.id, job.lease_owner, job.attempts]);
}
