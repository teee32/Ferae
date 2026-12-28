import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { getProject, type ProjectRecord } from '../access.js';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { checkClientExpiry, requireExternalClient } from '../external/guard.js';
import { inProject, type Scope } from '../research/science/evidence.js';
import { validTaskJson } from '../research/task-json.js';
import type { RunInput } from '../runs/store.js';
import { identifier, lockWriter, parseTarget, validateTarget } from '../runs/versions.js';
import type { User } from '../types.js';
import { object } from '../validation.js';
import { enforceConstraints } from './enforce.js';

const invalid = () =>
  new HttpError(403, 'approval_required', '操作需要与本次输入、工具、环境和约束一致的有效批准');
const conflict = () => new HttpError(409, 'approval_changed', '审批状态或请求依据已变化，请重新确认');
const missing = () => new HttpError(404, 'approval_not_found', '未找到审批请求');

// A private alias stays reserved even after the connection is removed.
// Lock the live connection for approval and use, but allow rejection and
// withdrawal after removal. Global adapters have no personal environment.
const liveConnection = `(run_approvals.environment_id IS NULL OR EXISTS (
  SELECT 1 FROM research_environments e WHERE e.id=run_approvals.environment_id
    AND e.owner_id=run_approvals.user_id AND e.project_id=run_approvals.project_id
    AND e.deleted_at IS NULL FOR SHARE
))`;

// Keep the two execution channels distinct even when a tool, version
// and environment label are shared by a project run and an Agent tool.
export const agentSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('builtin') }),
  z.strictObject({
    kind: z.literal('plugin'), installation_id: z.uuid().toLowerCase(), package_id: z.uuid().toLowerCase(),
    grant_revision: z.int().min(1).max(2147483647),
  }),
]);
export type ApprovalOperation = RunInput & { agent?: z.infer<typeof agentSource> };

// Agent plugins use the selected owner's environment UUID directly. Other
// executors resolve the immutable deployment behind a public alias.
function environmentFor(operation: string, user: string, project: string) {
  return `CASE
    WHEN ${operation} #>> '{agent,kind}'='plugin' AND ${operation}->>'environment'<>'bubblewrap'
      THEN (${operation}->>'environment')::uuid
    WHEN ${operation} ? 'agent' THEN NULL::uuid
    ELSE (SELECT b.environment_id FROM executor_bindings b
      WHERE b.user_id=${user} AND b.project_id=${project} AND b.tool=${operation}->>'tool'
        AND b.version=${operation}->>'version' AND b.environment=${operation}->>'environment') END`;
}

export function parseRun(data: Record<string, unknown>): RunInput {
  const input = {
    ...parseTarget(data),
    tool: identifier(data.tool),
    version: identifier(data.version),
    environment: identifier(data.environment),
  };
  if (!input.input_version_ids.length) throw new HttpError(400, 'input_required', '需要已保存的输入版本');
  return input;
}

export async function requestApproval(actor: User, projectId: string, body: unknown, clientId?: string) {
  const data = object(body);
  const input: ApprovalOperation = parseRun({ ...data, project_id: projectId });
  if (data.agent !== undefined) {
    const source = agentSource.safeParse(data.agent);
    if (!source.success || clientId || input.artifact_id ||
        (source.data.kind === 'builtin'
          ? input.environment !== 'local' || input.version !== '1' || !['csv.stats', 'plot_csv', 'markdown_note'].includes(input.tool)
          : !/^[0-9a-f]{64}$/.test(input.version) ||
            (input.environment !== 'bubblewrap' && !z.uuid().safeParse(input.environment).success)))
      throw new HttpError(400, 'invalid_agent_approval', '仅支持固定输入和单份新产物的 Agent 工具，请检查工具和部署版本');
    input.agent = source.data;
    input.environment = input.environment.toLowerCase();
  }
  return inProject(actor, projectId, true, scope => requestInProject(scope, input, clientId));
}

/** Caller holds the current user, project and write access in this transaction. */
export async function requestInProject({ client, user, projectId }: Scope, input: ApprovalOperation, clientId?: string) {
  if (input.project_id !== projectId.toLowerCase()) throw invalid();
  if ((await getProject(user, projectId, true, client)).status !== 'active') throw invalid();
  if (clientId) {
    await requireExternalClient(client, clientId, user.id, projectId, 'approval.request');
    await requireExternalClient(client, clientId, user.id, projectId, 'run.submit', input);
  }
  await validateTarget(client, input);
  const { checks } = await enforceConstraints(client, input, true);
  const id = randomUUID();
  const row = await client.query(
    `INSERT INTO run_approvals(id,project_id,user_id,client_id,operation,checks,status,environment_id)
    VALUES($1,$2,$3,$4,$5,$6,'pending',${environmentFor('$5::jsonb', '$3', '$2')})
    RETURNING id,status,expires_at,max_runs,used_runs,${liveConnection} AS available`,
    [id, projectId, user.id, clientId, input, JSON.stringify(checks)],
  );
  const { available, ...request } = row.rows[0];
  if (!available) throw conflict();
  if (clientId) await checkClientExpiry(client, clientId);
  return request;
}

export async function getApproval(actor: User, projectId: string, id: string, clientId: string) {
  return inProject(actor, projectId, false, async ({ client, user }) => {
    await requireExternalClient(client, clientId, user.id, projectId, 'approval.request');
    const row = await client.query(
      `SELECT id,status,expires_at,max_runs,used_runs FROM run_approvals
      WHERE id=$1 AND project_id=$2 AND user_id=$3 AND client_id=$4`,
      [id, projectId, user.id, clientId],
    );
    if (!row.rows.length) throw missing();
    return row.rows[0];
  });
}

const page = z.strictObject({
  id: z.uuid().optional(),
  status: z.enum(['pending', 'approved', 'rejected', 'revoked']).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(200)).optional(),
  offset: z.string().regex(/^\d{1,10}$/).transform(Number).pipe(z.int().max(2147483647)).optional(),
});

export async function listApprovals(actor: User, projectId: string, query: unknown = {}) {
  const parsed = page.safeParse(query);
  if (!parsed.success) throw new HttpError(400, 'invalid_approval_query', '请核对审批编号、状态和分页范围');
  const { id, status, limit = 200, offset = 0 } = parsed.data;
  return inProject(actor, projectId, false, async ({ client, user }) => {
    const manager = (await getProject(user, projectId, false, client)).can_manage;
    // Count only visible rows. Read audit trails only for the requested page
    // on the same snapshot, even when the last pending request was just decided.
    const result = await client.query<{ total: number; items: unknown[] }>(
      `WITH visible AS (
        SELECT id,created_at,(status='pending') AS pending FROM run_approvals
        WHERE project_id=$1 AND ($2 OR user_id=$3) AND ($4::uuid IS NULL OR id=$4)
          AND ($5::text IS NULL OR status=$5)
      ), page AS (
        SELECT * FROM visible ORDER BY pending DESC,created_at DESC,id DESC LIMIT $6 OFFSET $7
      ), agent_uses AS (
        SELECT t.spec->>'approval_id' AS grant_id,array_agg(t.job_id ORDER BY t.job_id) AS runs
        FROM agent_groups g JOIN agent_tasks t ON t.group_id=g.id
        JOIN page ON page.id::text=t.spec->>'approval_id'
        WHERE g.project_id=$1 AND g.user_id=$3 AND EXISTS (
          SELECT 1 FROM task_steps s WHERE s.job_id=t.job_id AND s.pins->>'approval_id'=t.spec->>'approval_id'
        ) GROUP BY t.spec->>'approval_id'
      ), details AS (
        SELECT a.id,a.project_id,a.user_id,a.client_id,a.operation,a.checks,a.status,a.created_at,a.expires_at,a.max_runs,a.used_runs,
          coalesce((SELECT json_agg(e ORDER BY e.id) FROM run_approval_events e WHERE e.approval_id=a.id),'[]') AS events,
          ARRAY(SELECT job_id FROM executor_runs WHERE approval_id=a.id ORDER BY job_id) AS runs,
          coalesce(agent_uses.runs,'{}'::uuid[]) AS agent_runs
        FROM page JOIN run_approvals a USING(id)
        LEFT JOIN agent_uses ON agent_uses.grant_id=a.id::text AND a.user_id=$3
      )
      SELECT (SELECT count(*)::int FROM visible) AS total,
        coalesce(json_agg(details ORDER BY (status='pending') DESC,created_at DESC,id DESC),'[]') AS items
      FROM details`,
      [projectId, manager, user.id, id ?? null, status ?? null, limit, offset],
    );
    const { total, items } = result.rows[0];
    return { items, total, has_more: offset + limit < total };
  });
}

const reason = z.string().trim().min(1).max(1200);
export const decision = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('approve'),
    reason,
    expires_at: z.iso.datetime({ offset: true }),
    max_runs: z.number().int().min(1).max(100).default(1),
  }),
  z.strictObject({ action: z.literal('reject'), reason }),
  z.strictObject({ action: z.literal('revoke'), reason }),
]);
export async function decideApproval(actor: User, projectId: string, id: string, body: unknown) {
  const parsed = decision.safeParse(body);
  if (!parsed.success || !validTaskJson(body))
    throw new HttpError(400, 'invalid_approval', '请指定批准依据、有效期和次数');
  return inProject(actor, projectId, true, scope => applyDecision(scope, id, parsed.data));
}

export const batchApproval = z.strictObject({
  ids: z.array(z.uuid()).min(2).max(5),
  reason,
  expires_at: z.iso.datetime({ offset: true }),
});

/** One human decision, one SQL transaction. Issue single-use grants for
 * concrete pending operations only. A different parameter set always needs
 * another review. Use a stable lock order for overlapping selections. */
export async function approveBatch(actor: User, projectId: string, body: unknown) {
  const parsed = batchApproval.safeParse(body);
  if (!parsed.success || !validTaskJson(body))
    throw new HttpError(400, 'invalid_approval', '请指定 2 至 5 项申请、批准依据和有效期');
  const { ids, reason, expires_at } = parsed.data;
  const unique = new Set(ids.map(id => id.toLowerCase()));
  if (unique.size !== ids.length) throw new HttpError(400, 'invalid_approval', '不能重复选择同一申请');
  return inProject(actor, projectId, true, async scope => {
    const project = await getProject(scope.user, projectId, true, scope.client);
    if (!project.can_manage) throw invalid();
    const batch = { project, inputs: [] as RunInput[] };
    const items = new Map<string, Awaited<ReturnType<typeof applyDecision>>>();
    for (const id of [...unique].sort()) {
      items.set(id, await applyDecision(scope, id, { action: 'approve', reason, expires_at, max_runs: 1 }, batch));
    }
    return { items: ids.map(id => items.get(id.toLowerCase())) };
  });
}

// Batch review is limited to the manager's own new outputs. A client grant,
// an overwrite, or a change of program must be inspected separately.
function addToBatch(batch: ApprovalOperation[], input: ApprovalOperation) {
  const first = batch[0];
  if (input.artifact_id || input.expected_version_id || (first && (
    !isDeepStrictEqual(first.agent, input.agent) || first.tool !== input.tool || first.version !== input.version || first.environment !== input.environment ||
    first.kind !== input.kind || first.input_version_ids.length !== input.input_version_ids.length
  )) || batch.some(other => isDeepStrictEqual(input.input_version_ids, other.input_version_ids)))
    throw new HttpError(409, 'approval_batch_mismatch', '只可同时批准同一程序、环境和输出类型的不同输入，且须另存为新产物');
  batch.push(input);
}

async function applyDecision(
  { client, user, projectId }: Scope, id: string, d: z.infer<typeof decision>,
  batch?: { project: ProjectRecord; inputs: RunInput[] },
) {
  const project = batch?.project ?? await getProject(user, projectId, true, client);
  const manager = project.can_manage;
  if (d.action === 'approve' && project.status !== 'active') throw invalid();
  const row = (await client.query('SELECT * FROM run_approvals WHERE id=$1 AND project_id=$2', [id, projectId]))
    .rows[0];
  if (!row || (batch && (row.user_id !== user.id || row.client_id))) throw missing();
  if (batch) addToBatch(batch.inputs, row.operation);
  if (!manager && !(d.action === 'revoke' && row.user_id === user.id)) throw invalid();
  if (d.action === 'approve') {
    // Lock both principals. Access may have changed since the application.
    if (row.user_id !== user.id) await lockWriter(client, row.user_id, projectId);
    if (row.client_id)
      await requireExternalClient(client, row.client_id, row.user_id, projectId, 'run.submit', row.operation);
    await validateTarget(client, row.operation);
    const { checks, approval } = await enforceConstraints(client, row.operation, true);
    if (batch && approval === 'each')
      throw new HttpError(409, 'approval_each_required', '项目要求对每项操作单独确认，请分别审批');
    if (!isDeepStrictEqual(row.checks, checks) || (approval === 'each' && d.max_runs !== 1)) throw conflict();
  }
  const status = { approve: 'approved', reject: 'rejected', revoke: 'revoked' }[d.action];
  const result = await client.query<{
    id: string; status: string; expires_at: Date | null; max_runs: number; used_runs: number;
  }>(
    `UPDATE run_approvals SET status=$2,expires_at=coalesce($3::timestamptz,expires_at),
      max_runs=coalesce($4,max_runs)
    WHERE id=$1 AND status=$5 AND ($3::timestamptz IS NULL OR $3::timestamptz>clock_timestamp())
      AND ($2<>'approved' OR (${liveConnection} AND environment_id IS NOT DISTINCT FROM
        ${environmentFor('operation', 'run_approvals.user_id', 'run_approvals.project_id')}))
    RETURNING id,status,expires_at,max_runs,used_runs`,
    [
      id,
      status,
      d.action === 'approve' ? d.expires_at : null,
      d.action === 'approve' ? d.max_runs : null,
      d.action === 'revoke' ? 'approved' : 'pending',
    ],
  );
  if (!result.rowCount) throw conflict();
  await client.query('INSERT INTO run_approval_events(approval_id,actor_id,action,reason) VALUES($1,$2,$3,$4)', [
    id,
    user.id,
    d.action,
    d.reason,
  ]);
  if (d.action === 'approve' && row.client_id) await checkClientExpiry(client, row.client_id);
  return result.rows[0]!;
}

export type RunGrant = { external_client_id?: string | null; approval_id?: string | null };

/** Check the clock after blocking work while the verified grants are locked.
 * Runs without explicit grants incur no SQL here. */
export async function checkRunExpiry(client: PoolClient, grant: RunGrant) {
  if (grant.external_client_id) await checkClientExpiry(client, grant.external_client_id);
  if (grant.approval_id && !(await client.query(
    "SELECT 1 FROM run_approvals WHERE id=$1 AND status='approved' AND expires_at>clock_timestamp()",
    [grant.approval_id],
  )).rowCount) throw invalid();
}

/** Reserve one use at job creation only. Reconciliation never spends a new
 * allowance. Re-check every dependency under locks before the final write. */
export async function authorizeRun(
  client: PoolClient,
  userId: string,
  input: ApprovalOperation,
  grant: RunGrant,
  stage: 'admit' | 'dispatch' | 'publish' | { previewUses: number },
  outputId?: string,
) {
  const { external_client_id: clientId, approval_id: approvalId } = grant;
  if (clientId) await requireExternalClient(client, clientId, userId, input.project_id, 'run.submit', input);
  await validateTarget(client, input);
  const { checks, approval } = await enforceConstraints(client, input, true, outputId);
  if (!approvalId) {
    if (
      approval ||
      (clientId &&
        (
          await client.query("SELECT 1 FROM external_clients WHERE id=$1 AND 'approval.request'=ANY(scopes)", [
            clientId,
          ])
        ).rowCount)
    )
      throw invalid();
    if (clientId && stage === 'dispatch') await checkClientExpiry(client, clientId);
    return;
  }
  const bound = `id=$1 AND user_id=$2 AND project_id=$3 AND client_id IS NOT DISTINCT FROM $4::uuid
    AND operation=$5::jsonb AND checks=$6::jsonb AND status='approved' AND expires_at>clock_timestamp()
    AND ${liveConnection}
    AND environment_id IS NOT DISTINCT FROM ${environmentFor('$5::jsonb', '$2', '$3')}
    AND (NOT $7 OR max_runs=1)`;
  const result = await client.query(
    stage === 'admit'
      ? `UPDATE run_approvals SET used_runs=used_runs+1 WHERE ${bound} AND used_runs<max_runs RETURNING id`
      : typeof stage === 'object'
      ? `SELECT id FROM run_approvals WHERE ${bound} AND max_runs-used_runs >= $8 FOR SHARE`
      : `SELECT id FROM run_approvals WHERE ${bound} AND used_runs>0 FOR SHARE`,
    [approvalId, userId, input.project_id, clientId, input, JSON.stringify(checks), approval === 'each',
      ...(typeof stage === 'object' ? [stage.previewUses] : [])],
  );
  if (!result.rowCount) throw invalid();
  if (stage === 'dispatch') await checkRunExpiry(client, grant);
}
