import { randomUUID } from 'node:crypto';
import { getProject, projectReadSql } from '../../access.js';
import { db, transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import { hasMemoryTargets, unavailableTargets } from '../../memory/bridge.js';
import { processingPlan, type ProcessingPlan } from '../../processing/context.js';
import { validateTarget } from '../../runs/versions.js';
import type { User } from '../../types.js';
import { uuid } from '../../validation.js';
import { pinSelection } from '../selected-context.js';
import { reconciliation, unresolvedModel } from './reconciliation.js';
import { readableSources } from './access.js';
import { reserve, sum, taskLimit } from './budget.js';
import { maxAttempts, parsePin, type Prepared } from './policy.js';
import type {
  AgentBudget, AgentGroup, AgentGroupSummary, AgentHost, AgentPin, AgentResult, AgentTask,
  GroupStatus, TaskSpec, TaskStatus,
} from './types.js';

export interface GroupRow extends Omit<AgentGroupSummary, 'created_at' | 'updated_at'> {
  user_id: string;
  budget: AgentBudget;
  created_at: Date;
  updated_at: Date;
}
export interface TaskRow extends Prepared {
  job_id: string;
  phase: TaskStatus;
  budget: AgentBudget;
  usage: Partial<AgentBudget>;
  charged: Partial<AgentBudget>;
  reservation: AgentBudget | null;
  reserved_at: Date | null;
  cancel_after: Date | null;
  approved_at: Date | null;
  submissions: number;
  checks: number;
  started_at: Date | null;
  finished_at: Date | null;
  attempts: number;
  progress: { stage?: string; unconfirmed_model?: boolean; private_memory?: boolean };
  result: AgentResult | null;
  error_code: string | null;
  lease_owner: string | null;
  lease_until: Date | null;
  available_at: Date;
  waiting_budget: boolean;
  processing_plan: ProcessingPlan;
}

export const groupColumns = `g.id,g.user_id,g.project_id,g.goal,g.mode,g.max_concurrency,g.status,
  g.revision,g.event_cursor,g.created_at,g.updated_at`;
const missing = () => new HttpError(404, 'agent_group_not_found', '找不到任务组');
const denied = () => new HttpError(403, 'access_changed', '任务输入或访问权限已改变');

export async function lockGroup(client: PoolClient, id: string) {
  const group = (await client.query<GroupRow>(
    `SELECT ${groupColumns},g.budget FROM agent_groups g WHERE g.id=$1 FOR UPDATE`, [id],
  )).rows[0];
  if (!group) throw missing();
  return group;
}

/** The group lock precedes all child locks. No network call runs under this lock. */
export async function taskRows(client: PoolClient, group: GroupRow): Promise<TaskRow[]> {
  // Scheduling, cancellation and dependency traversal never need a private
  // reply. Load it separately only for the authorized owner's view.
  return (await client.query<TaskRow>(`SELECT t.*,j.attempts,j.progress,j.error_code,
      CASE WHEN j.progress->>'private_memory'='true' THEN NULL ELSE j.result END AS result,
      j.lease_owner,j.lease_until,j.available_at,j.available_at='infinity' AS waiting_budget,j.processing_plan
    FROM agent_tasks t JOIN research_jobs j ON j.id=t.job_id
    WHERE t.group_id=$1 AND j.project_id=$2 AND j.user_id=$3 AND j.kind='agent_task' AND j.queue='agent'
    ORDER BY t.ordinal`, [group.id, group.project_id, group.user_id])).rows;
}

export async function emit(
  client: PoolClient, group: GroupRow, kind: string, taskKey?: string,
  stage?: string, requestHash?: string,
) {
  const result = await client.query<{ cursor: string }>(`WITH next AS (
      UPDATE agent_groups SET event_cursor=event_cursor+1,updated_at=clock_timestamp()
      WHERE id=$1 RETURNING id,event_cursor)
    INSERT INTO agent_events(group_id,cursor,kind,task_key,stage,request_hash)
      SELECT id,event_cursor,$2,$3,$4,$5 FROM next RETURNING cursor`,
  [group.id, kind, taskKey, stage, requestHash]);
  group.event_cursor = result.rows[0].cursor;
}

// Apply defaults after hashing the caller's request, before the pin is
// validated. Legacy rows are projected the same way without rewriting them.
export function effectiveSpec(host: AgentHost | undefined, spec: TaskSpec): TaskSpec {
  const defaults = host?.builtinDefaults;
  if (!defaults || spec.kind !== 'tool' || spec.provider_id || spec.installation_id || spec.mcp ||
      (spec.version && spec.environment)) return spec;
  return { ...spec, version: spec.version ?? defaults.version, environment: spec.environment ?? defaults.environment };
}

export async function prepare(host: AgentHost, user: User, project: string, input: TaskSpec): Promise<Prepared> {
  const spec = effectiveSpec(host, input);
  const pin = parsePin(await host.pin({ user, project_id: project, task: spec }));
  return { spec, pin };
}

type Source = NonNullable<AgentPin['sources']>[number];

/** Bind only directly linked, indexed documents selected by the user. The
 * current head may advance later; the exact revision and index stay pinned. */
export async function pinInputs(client: PoolClient, user: User, project: string, task: Prepared) {
  const { spec, pin } = task;
  await pinSelection(client, user, project, spec, pin);
  const docs = spec.document_ids ?? [];
  if (docs.length) {
    const rows = await client.query<Source>(`SELECT d.id AS document_id,r.id AS revision_id,i.fingerprint
      FROM project_documents pd JOIN documents d ON d.id=pd.document_id
      JOIN document_revisions r ON r.document_id=d.id AND r.id=d.current_revision_id
      JOIN document_indexes i ON i.revision_id=r.id
      WHERE pd.project_id=$1 AND d.workspace_id=$2 AND d.id=ANY($3::uuid[])
      ORDER BY d.id FOR SHARE OF pd,d,r,i`, [project, user.workspace_id, docs]);
    if (rows.rowCount !== docs.length) throw denied();
    pin.sources = rows.rows;
  }
  await checkInputs(client, user, project, [task]);
}

export async function checkInputs(
  client: PoolClient, user: User, project: string, tasks: Prepared[], lock = true,
) {
  const versions = [...new Set(tasks.flatMap(t => t.spec.input_version_ids ?? []))];
  if (versions.length) {
    await validateTarget(client, {
      project_id: project, input_version_ids: versions, artifact_id: null, expected_version_id: null, kind: '',
    });
  }
  const sources = tasks.flatMap(t => t.pin.sources ?? []);
  if (!sources.length) return;
  const rows = await client.query(`SELECT p.document_id FROM unnest($1::uuid[],$2::uuid[],$3::text[])
      AS p(document_id,revision_id,fingerprint)
    JOIN project_documents pd ON pd.document_id=p.document_id AND pd.project_id=$4
    JOIN documents d ON d.id=pd.document_id AND d.workspace_id=$5
    JOIN document_revisions r ON r.id=p.revision_id AND r.document_id=d.id
    JOIN document_indexes i ON i.revision_id=r.id AND i.fingerprint=p.fingerprint
    ORDER BY p.document_id ${lock ? 'FOR SHARE OF pd,r,i' : ''}`,
  [sources.map(p => p.document_id), sources.map(p => p.revision_id),
    sources.map(p => p.fingerprint), project, user.workspace_id]);
  if (rows.rowCount !== sources.length) throw denied();
}

export async function addTask(
  client: PoolClient, group: GroupRow, user: User, task: Prepared, ordinal: number, host: AgentHost,
) {
  const id = randomUUID();
  const { spec, pin } = task;
  await checkInputs(client, user, group.project_id, [task]);
  await host.authorize({ user, project_id: group.project_id, task: spec, pin, run_id: id, client });
  const phase = spec.depends_on?.length ? 'pending' : spec.approval ? 'waiting_approval' : 'ready';
  await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,
      provider_id,provider_revision_id,processing_plan,payload,progress)
    VALUES($1,$2,$3,$4,'agent_task','agent',$5,$6,$7,$8,$9)`,
  [id, user.id, user.workspace_id, group.project_id, spec.provider_id, pin.provider_revision_id,
    processingPlan(), { group_id: group.id, task_key: spec.key }, { stage: phase }]);
  await client.query(`INSERT INTO agent_tasks(job_id,group_id,task_key,ordinal,spec,pin,budget,phase)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [id, group.id, spec.key, ordinal, spec, pin, taskLimit(spec, group.budget), phase]);
  await emit(client, group, 'added', spec.key, phase);
}

const stable = new Set<TaskStatus>(['paused', 'running', 'waiting_external', 'unknown', 'failed', 'succeeded', 'cancelled']);

export function canAdmit(group: GroupRow, tasks: TaskRow[], released = false) {
  const occupied = tasks.filter(t => ['running', 'waiting_external', 'unknown'].includes(t.phase)).length;
  return group.status !== 'paused' && occupied < group.max_concurrency
    && tasks.some(t => t.phase === 'ready' && (released || !t.waiting_budget));
}

/** Refresh derived states after a mutation. Blocked descendants retain their
 * inputs and become runnable again after the failed dependency is retried. */
export async function reconcile(client: PoolClient, group: GroupRow, released = false) {
  const tasks = await taskRows(client, group);
  const byKey = new Map(tasks.map(task => [task.spec.key, task]));
  const states = new Map<string, TaskStatus>();
  function phase(task: TaskRow): TaskStatus {
    const next = states.get(task.spec.key);
    if (next) return next;
    if (stable.has(task.phase)) return task.phase;
    const upstream = (task.spec.depends_on ?? []).map(key => phase(byKey.get(key)!));
    const value = upstream.some(s => ['failed', 'blocked', 'cancelled'].includes(s)) ? 'blocked'
      : upstream.some(s => s !== 'succeeded') ? 'pending'
      : task.spec.approval && !task.approved_at ? 'waiting_approval' : 'ready';
    states.set(task.spec.key, value);
    return value;
  }
  for (const task of tasks) {
    const next = phase(task);
    if (next === task.phase) continue;
    task.phase = next;
    await client.query('UPDATE agent_tasks SET phase=$2 WHERE job_id=$1', [task.job_id, next]);
    await client.query('UPDATE research_jobs SET progress=$2,updated_at=clock_timestamp() WHERE id=$1',
      [task.job_id, { stage: next }]);
    await emit(client, group, next, task.spec.key);
  }
  const any = (...phases: TaskStatus[]) => tasks.some(task => phases.includes(task.phase));
  if (released && any('ready')) {
    await client.query(`UPDATE research_jobs j SET available_at=clock_timestamp()
      FROM agent_tasks t WHERE t.group_id=$1 AND t.job_id=j.id AND t.phase='ready'
        AND j.status='queued' AND j.available_at='infinity'`, [group.id]);
  }
  const status: GroupStatus = group.status === 'cancelled' ? 'cancelled'
    : tasks.every(t => t.phase === 'succeeded') ? 'succeeded'
    : tasks.every(t => t.phase === 'cancelled') ? 'cancelled'
    : group.status === 'paused' ? 'paused'
    : any('running', 'waiting_external') || canAdmit(group, tasks, released) ? 'running'
    // Existing runs still need receipt lookup while independent siblings wait.
    : any('unknown') ? 'unknown'
    : any('waiting_approval') ? 'waiting_approval'
    : any('paused') ? 'running'
    : any('succeeded') ? 'partial' : 'failed';
  if (status !== group.status) {
    group.status = status;
    await client.query('UPDATE agent_groups SET status=$2 WHERE id=$1', [group.id, status]);
    await emit(client, group, 'group', undefined, status);
  }
}

function summary(group: GroupRow): AgentGroupSummary {
  return {
    id: group.id, project_id: group.project_id, goal: group.goal, mode: group.mode,
    max_concurrency: group.max_concurrency, status: group.status, revision: group.revision,
    event_cursor: group.event_cursor, created_at: group.created_at.toISOString(), updated_at: group.updated_at.toISOString(),
  };
}

// Test permanent limits against settled charges only. Running siblings
// may still return all or part of their reservations.
export function retryBlock(task: TaskRow, group: GroupRow, settled: AgentBudget): AgentTask['retry_blocked_by'] {
  if (task.phase !== 'failed') return;
  if (task.submissions >= maxAttempts) return 'retry_limit';
  if (!reserve(task.spec, task.budget, task.charged, group.budget, settled)) return 'budget_exhausted';
}

function visibleTask(task: TaskRow, group: GroupRow, settled: AgentBudget, host?: AgentHost): AgentTask {
  const blocked = retryBlock(task, group, settled);
  return {
    ...effectiveSpec(host, task.spec), run_id: task.job_id, status: task.phase, stage: task.progress.stage ?? task.phase,
    attempts: task.submissions, provider_revision_id: task.pin.provider_revision_id ?? null,
    started_at: task.started_at?.toISOString() ?? null, finished_at: task.finished_at?.toISOString() ?? null,
    error_code: task.error_code, result: task.result, usage: task.usage,
    ...(task.phase === 'unknown' || unresolvedModel(task)) && { reconciliation: reconciliation(host, task) },
    ...blocked && { retry_blocked_by: blocked },
    charged: sum([task.charged, task.reservation ?? {}]), budget: task.budget,
  };
}

export async function listGroups(user: User, project: string, before?: string) {
  await getProject(user, project);
  const rows = await db.query<GroupRow>(`SELECT ${groupColumns} FROM agent_groups g
    JOIN projects p ON p.id=g.project_id
    WHERE g.user_id=$1 AND p.id=$2 AND p.workspace_id=$3 AND ${projectReadSql('p')} AND ${readableSources}
      AND ($4::uuid IS NULL OR (g.created_at,g.id)<(SELECT created_at,id FROM agent_groups
        WHERE id=$4 AND user_id=$1 AND project_id=$2))
    ORDER BY g.created_at DESC,g.id DESC LIMIT 100`, [user.id, project, user.workspace_id, before]);
  return { items: rows.rows.map(summary) };
}

// One consistent read of the group, current project ACL, source links and
// private data. Keep network writes outside this transaction. The scheduler
// can advance an unrelated task without waiting for a diagnostic reader.
function snapshot<T>(read: (client: PoolClient) => Promise<T>): Promise<T> {
  return transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return read(client);
  });
}

async function groupView(client: PoolClient, user: User, id: string, host?: AgentHost): Promise<AgentGroup> {
  const group = (await client.query<GroupRow>(`SELECT ${groupColumns},g.budget FROM agent_groups g
    JOIN projects p ON p.id=g.project_id
    JOIN users u ON u.id=g.user_id AND u.workspace_id=p.workspace_id AND u.active
    WHERE g.user_id=$1 AND g.id=$2 AND p.workspace_id=$3 AND ${projectReadSql('p')}`,
  [user.id, id, user.workspace_id])).rows[0];
  if (!group) throw missing();
  const items = await taskRows(client, group);
  await checkInputs(client, user, group.project_id, items, false);
  const privateJobs = items.filter(item => item.progress.private_memory && item.phase === 'succeeded')
    .map(item => item.job_id);
  if (privateJobs.length) {
    const tracked = await hasMemoryTargets(user, 'agent_job', privateJobs, client);
    const blocked = await unavailableTargets(user, 'agent_job', privateJobs, undefined, client);
    const visible = privateJobs.filter(job => tracked.has(job) && !blocked.has(job));
    if (visible.length) {
      const { rows } = await client.query<{ id: string; result: AgentResult | null }>(
        `SELECT id,result FROM research_jobs WHERE id=ANY($1::uuid[]) AND user_id=$2 AND workspace_id=$3
          AND project_id=$4 AND kind='agent_task' AND queue='agent' AND status='succeeded' AND NOT cancel_requested`,
        [visible, user.id, user.workspace_id, group.project_id]);
      const replies = new Map(rows.map(row => [row.id, row.result]));
      for (const item of items) if (item.progress.private_memory) item.result = replies.get(item.job_id) ?? null;
    }
  }
  const settled = sum(items.map(item => item.charged));
  const tasks = items.map(task => visibleTask(task, group, settled, host));
  // Use the same snapshot as the graph. A node-level resume or a later
  // manual group pause must not clear or resurrect a pending plan review.
  const reviewing = group.mode === 'dynamic' && group.status === 'paused'
    && tasks.some(t => t.kind === 'plan' && t.review_plan && t.status === 'succeeded')
    && (await client.query<{ kind: string }>(`SELECT kind FROM agent_events WHERE group_id=$1
      AND (kind='plan_review' OR (kind='resume' AND task_key IS NULL)) ORDER BY cursor DESC LIMIT 1`,
    [group.id])).rows[0]?.kind === 'plan_review';
  return { ...summary(group), ...reviewing && { review_pending: true },
    tasks, budget: group.budget, charged: sum(tasks.map(t => t.charged)) };
}

export function readGroup(user: User, id: string, host?: AgentHost): Promise<AgentGroup> {
  return snapshot(client => groupView(client, user, id, host));
}

/** A run ID is a locator, never authority. Resolve private proposal and
 * diagnostic links through the same current ACL as the parent task group. */
export function withAgentRun<T>(
  user: User, runId: string,
  read: (client: PoolClient, run: { group_id: string; project_id: string; task: AgentTask }) => Promise<T>,
): Promise<T> {
  return snapshot(async client => {
    const row = (await client.query<{ group_id: string }>(`SELECT t.group_id FROM agent_tasks t
      JOIN agent_groups g ON g.id=t.group_id WHERE t.job_id=$1 AND g.user_id=$2`, [uuid(runId), user.id])).rows[0];
    if (!row) throw missing();
    const group = await groupView(client, user, row.group_id);
    const task = group.tasks.find(item => item.run_id === runId.toLowerCase());
    if (!task) throw missing();
    return read(client, { group_id: group.id, project_id: group.project_id, task });
  });
}

export function readAgentRun(user: User, runId: string) {
  return withAgentRun(user, runId, async (_client, run) => run);
}
