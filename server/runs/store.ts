import { bindChildReview, checkParentDeadline, lockParent, policyHash, type WorkflowParent } from '../research/workflows/visual/parent.js';
import { randomUUID } from 'node:crypto';
import { getProject, projectReadSql } from '../access.js';
import { authorizeRun, checkRunExpiry, parseRun } from '../constraints/approvals.js';
import { requireExternalClient } from '../external/guard.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { processingPlan } from '../processing/context.js';
import { canonicalJson, digest } from '../research/text.js';
import type { User } from '../types.js';
import { object, text, uuid } from '../validation.js';
import { lockWriter, type Target } from './versions.js';
import { availableTo, lockExecutor } from './bindings.js';
import { ExecutorRotation } from './rotation.js';
import type { Executor } from './executor.js';

export interface RunInput extends Target {
  tool: string;
  version: string;
  environment: string;
}
export interface Snapshot {
  id: string;
  project_id: string;
  event_cursor: string;
  status: string;
  stage: string;
  input: RunInput;
  error_code: string | null;
  result: { artifact_id: string; version_id: string } | null;
}
const projection = `j.id,j.project_id,j.event_cursor::text AS event_cursor,j.created_at,j.updated_at,j.payload AS input,
  CASE WHEN j.status IN ('succeeded','failed','cancelled') THEN j.status
    WHEN j.progress->>'stage'='unknown' THEN 'unknown' ELSE j.status END AS status,
  CASE WHEN j.status IN ('succeeded','failed','cancelled') THEN j.status ELSE coalesce(j.progress->>'stage',j.status) END AS stage,
  j.error_code,j.result,j.attempts AS dispatch_checks,x.submit_reservations,
  round(extract(epoch FROM (x.dispatched_at-j.created_at))*1000)::float8 AS queue_ms,
  x.execution_ms::float8,x.publication_ms::float8,x.tool_calls,x.output_bytes::float8,NULL::int AS model_tokens
  FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id JOIN projects p ON p.id=j.project_id`;
export async function readRun(user: User, id: string) {
  const row = (
    await db.query<Snapshot>(`SELECT ${projection} WHERE j.id=$2 AND p.workspace_id=$3 AND ${projectReadSql('p')}`, [
      user.id,
      id,
      user.workspace_id,
    ])
  ).rows[0];
  if (!row) throw new HttpError(404, 'run_not_found', '找不到运行');
  return row;
}
export async function listRuns(user: User, projectId: string, before?: string) {
  await getProject(user, projectId);
  return {
    items: (
      await db.query<Snapshot>(
        `SELECT ${projection} WHERE j.project_id=$2 AND j.kind='external_run' AND p.workspace_id=$3 AND ${projectReadSql('p')}
    AND ($4::uuid IS NULL OR (j.created_at,j.id)<(SELECT created_at,id FROM research_jobs
        WHERE id=$4 AND project_id=$2 AND kind='external_run'))
    ORDER BY j.created_at DESC,j.id DESC LIMIT 100`,
        [user.id, projectId, user.workspace_id, before ?? null],
      )
    ).rows,
  };
}
// Trusted host context is kept separate from the request body. A workflow
// can itself be delegated, in which case both fences apply to the same run.
type RunAdmission = { externalClientId: string; parent?: WorkflowParent } |
  { externalClientId?: string; parent: WorkflowParent };

interface FrontendAdmission {
  pin: { id: string; package_id: string; grant_revision: number; sha256: string };
  authorize(client: PoolClient): Promise<void>;
  externalClientId?: never;
  parent?: never;
}

export async function submitRun(
  user: User, body: unknown, header: unknown, executors: readonly Executor[],
  admission?: RunAdmission | FrontendAdmission | string | ExecutorRotation, legacyParent?: WorkflowParent,
) {
  const rotation = admission instanceof ExecutorRotation ? admission : undefined;
  if (admission instanceof ExecutorRotation) admission = undefined;
  const externalClientId = typeof admission === 'string' ? admission : admission?.externalClientId;
  const parent = typeof admission === 'object' ? admission.parent : legacyParent;
  const frontend = typeof admission === 'object' && 'pin' in admission ? admission : undefined;
  if (admission !== undefined && !externalClientId && !parent && !frontend) throw new HttpError(403, 'invalid_admission', '缺少运行授权范围');
  const data = object(body),
    key = text(header, 'Idempotency-Key');
  const input = parseRun(data);
  const approvalId = data.approval_id === undefined ? undefined : uuid(data.approval_id);
  const fingerprint = digest(canonicalJson({ route: 'runs', input, externalClientId, approvalId, parent: parent?.id, frontend: frontend?.pin }));
  let added: Executor | undefined;
  const id = await transaction(async (client) => {
    const deadline = parent && await lockParent(client, parent, user.id, input.project_id);
    await lockWriter(client, user.id, input.project_id);
    // Always acquire both quota locks in this order. Unrelated users working
    // in different projects need not wait on a global admission lock.
    await client.query('SELECT pg_advisory_xact_lock(7631023,hashtext($1::uuid::text))', [user.id]);
    await client.query('SELECT pg_advisory_xact_lock(7631024,hashtext($1::uuid::text))', [input.project_id]);
    await frontend?.authorize(client);
    const previous = (
      await client.query('SELECT id,request_fingerprint FROM research_jobs WHERE user_id=$1 AND idempotency_key=$2', [
        user.id,
        key,
      ])
    ).rows[0];
    if (previous) {
      if (externalClientId) await requireExternalClient(client,externalClientId,user.id,input.project_id,'run.submit',input);
      if (previous.request_fingerprint !== fingerprint)
        throw new HttpError(409, 'idempotency_conflict', '幂等键已用于不同输入');
      return previous.id;
    }
    const executor = executors.find(
      (e) => e.tool === input.tool && e.version === input.version && e.environment === input.environment &&
        availableTo(e, user.id, input.project_id),
    );
    const selected = await lockExecutor(client, executor, user.id, input.project_id);
    await authorizeRun(client, user.id, input, { external_client_id:externalClientId, approval_id:approvalId }, 'admit');
    if (parent?.policy && await policyHash(input.project_id, client) !== parent.policy) {
      throw new HttpError(409, 'approval_changed', '项目约束已变化，请重新确认');
    }
    const pending = await client.query(
      `SELECT greatest(count(*) FILTER (WHERE project_id=$1), count(*) FILTER (WHERE user_id=$2))::int AS n
      FROM research_jobs WHERE queue='external'
      AND status IN ('queued','running') AND (project_id=$1 OR user_id=$2)`,
      [input.project_id, user.id],
    );
    if (pending.rows[0].n >= 32) throw new HttpError(429, 'queue_full', '等待中的任务过多');
    const id = randomUUID();
    const inserted = await client.query(
      `INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,payload,idempotency_key,request_fingerprint,processing_plan,parent_workflow_id,available_at)
      VALUES($1,$2,$3,$4,'external_run','external',$5,$6,$7,$8,$9,CASE WHEN $9::uuid IS NULL THEN now() ELSE 'infinity'::timestamptz END) ON CONFLICT(user_id,idempotency_key) DO NOTHING`,
      [id, user.id, user.workspace_id, input.project_id, input, key, fingerprint, processingPlan(), parent?.id],
    );
    // A concurrent legacy /jobs request may own this key outside our quota locks.
    if (!inserted.rowCount) throw new HttpError(409, 'idempotency_conflict', '幂等键已用于不同输入');
    // A global adapter cannot inherit a removed personal deployment's old
    // label and thereby exercise an outstanding client grant for that host.
    const recorded = await client.query(`INSERT INTO executor_runs(job_id,external_client_id,approval_id,environment_id,bound_environment_id)
      SELECT $1,$2,$3,$4::uuid,$4::uuid WHERE $4::uuid IS NOT DISTINCT FROM (
        SELECT environment_id FROM executor_bindings
        WHERE user_id=$5 AND project_id=$6 AND tool=$7 AND version=$8 AND environment=$9
      )`, [id,externalClientId,approvalId,selected.binding?.environment_id,
      user.id,input.project_id,input.tool,input.version,input.environment]);
    if (!recorded.rowCount) throw new HttpError(409, 'tool_unavailable', '环境绑定已变化，请更新工具版本');
    if (frontend) {
      const { pin } = frontend;
      await client.query(`INSERT INTO plugin_frontend_runs(job_id,installation_id,package_id,grant_revision,sha256)
        VALUES($1,$2,$3,$4,$5)`, [id, pin.id, pin.package_id, pin.grant_revision, pin.sha256]);
    }
    if (parent) await bindChildReview(client, parent, id, user.id, !!approvalId);
    await checkRunExpiry(client, { external_client_id: externalClientId, approval_id: approvalId });
    if (deadline) await checkParentDeadline(client, deadline);
    added = selected;
    return id;
  });
  if (added) rotation?.queued(added);
  return readRun(user, id);
}

// Project observers get the public projection only. Authorize each session in the same statement.
export async function observeRuns(pairs: { session: string; id: string }[]) {
  const result = await db.query<{ session: string; snapshot: Snapshot }>(
    `SELECT q.session,to_jsonb(snapshot) AS snapshot
    FROM unnest($1::uuid[],$2::uuid[]) AS q(session,run_id)
    JOIN sessions s ON s.id=q.session AND s.revoked_at IS NULL AND s.expires_at>now()
    JOIN users u ON u.id=s.user_id AND u.active
    CROSS JOIN LATERAL (SELECT ${projection} WHERE j.id=q.run_id AND p.workspace_id=u.workspace_id AND ${projectReadSql('p', 'u.id')}) snapshot`,
    [pairs.map((o) => o.session), pairs.map((o) => o.id)],
  );
  return new Map(result.rows.map((r) => [r.session + ':' + r.snapshot.id, r.snapshot]));
}
