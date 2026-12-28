import { randomUUID } from 'node:crypto';
import { getProject } from '../../access.js';
import { db, transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import { canonicalJson, digest } from '../../research/text.js';
import { lockWriter } from '../../runs/versions.js';
import type { User } from '../../types.js';
import { readableSources } from './access.js';
import { groupDefaults, sum } from './budget.js';
import { parseGroup, privateTextModel, requestsMemory, type Prepared } from './policy.js';
import {
  addTask, canAdmit, checkInputs, emit, groupColumns, lockGroup, pinInputs, prepare, readGroup, reconcile,
  taskRows, type GroupRow, type TaskRow,
} from './store.js';
import type { AgentHost } from './types.js';

export const terminal = ['failed', 'succeeded', 'cancelled'];
const active = "g.status IN ('running','paused','unknown','waiting_approval')";
const maxActive = 32;

/** Invalidate the lease first. External cancellation is a durable outbox
 * request; storing "cancelled" makes no assertion that a remote process exited. */
export async function cancelTask(client: PoolClient, group: GroupRow, task: TaskRow) {
  if (terminal.includes(task.phase)) return;
  await client.query(`UPDATE research_jobs SET status='cancelled',cancel_requested=true,
      progress='{"stage":"cancelled"}',lease_until=NULL,lease_owner=NULL,updated_at=clock_timestamp()
    WHERE id=$1`, [task.job_id]);
  await client.query(`UPDATE agent_tasks SET phase='cancelled',charged=$2,reservation=NULL,
      cancel_after=CASE WHEN $3 THEN clock_timestamp() END,finished_at=clock_timestamp()
    WHERE job_id=$1`, [task.job_id, sum([task.charged, task.reservation ?? {}]), task.pin.external && !!task.reservation]);
  await client.query(`UPDATE research_job_attempts SET status='cancelled',finished_at=clock_timestamp()
    WHERE job_id=$1 AND finished_at IS NULL`, [task.job_id]);
  await client.query(`UPDATE task_steps SET status='interrupted',reason_code='job_cancelled',
      finished_at=clock_timestamp(),usage=reserved WHERE job_id=$1 AND status='started'`, [task.job_id]);
  await emit(client, group, 'cancelled', task.spec.key);
}

/** A paused group (or one waiting for approval) may never visit a dispatch
 * fence again. Find a bounded set of inaccessible, dormant groups. This SQL
 * only selects candidates; recheck with the canonical ACL under the lock. */
async function retireDormant(client: PoolClient, owner?: string) {
  const candidates = await client.query<GroupRow>(`SELECT ${groupColumns} FROM agent_groups g
    JOIN users u ON u.id=g.user_id JOIN projects p ON p.id=g.project_id
    WHERE ($1::uuid IS NULL OR g.user_id=$1) AND ${active}
      AND NOT EXISTS (
        SELECT 1 FROM agent_tasks t JOIN research_jobs j ON j.id=t.job_id
        WHERE t.group_id=g.id AND (t.phase IN ('running','waiting_external')
          OR (t.phase='ready' AND g.status<>'paused' AND j.available_at<'infinity'
            AND g.max_concurrency>(SELECT count(*) FROM agent_tasks busy
              WHERE busy.group_id=g.id AND busy.phase='unknown')))
      ) AND NOT (
        u.active AND u.workspace_id=p.workspace_id AND u.role<>'viewer'
        AND (u.id=p.owner_id OR (p.visibility='workspace' AND u.role IN ('owner','admin'))
          OR EXISTS (SELECT 1 FROM project_members m
            WHERE m.project_id=p.id AND m.user_id=u.id AND m.role='editor'))
        AND ${readableSources}
      )
    ORDER BY g.created_at,g.id LIMIT 8 FOR UPDATE OF g SKIP LOCKED`, [owner]);
  for (const group of candidates.rows) {
    const tasks = await taskRows(client, group);
    // A concurrent claim can change the task rows during candidate selection.
    if (tasks.some(t => ['running', 'waiting_external'].includes(t.phase)) || canAdmit(group, tasks)) continue;
    try {
      const user = await lockWriter(client, group.user_id, group.project_id);
      await checkInputs(client, user, group.project_id, tasks);
      continue;
    } catch (error) {
      if (!(error instanceof HttpError && [403, 404].includes(error.statusCode))) throw error;
    }
    for (const task of tasks) await cancelTask(client, group, task);
    await client.query("UPDATE agent_groups SET status='cancelled',revision=revision+1 WHERE id=$1", [group.id]);
    await emit(client, group, 'cancel', undefined, 'access_changed');
  }
}

export function retireInaccessibleGroups() {
  return transaction(client => retireDormant(client));
}

export async function lockAdmission(client: PoolClient, user: string) {
  await client.query('SELECT pg_advisory_xact_lock(7631042,hashtext($1))', [user]);
}

export async function checkCapacity(client: PoolClient, user: string) {
  const full = async () => (await client.query(`SELECT 1 FROM agent_groups g
    WHERE g.user_id=$1 AND ${active} OFFSET $2 LIMIT 1`, [user, maxActive - 1])).rowCount;
  if (!await full()) return;
  // Also reclaim synchronously at the limit. A user must not be locked out
  // until a worker next runs maintenance or the revoked source is restored.
  await retireDormant(client, user);
  if (await full()) throw new HttpError(429, 'queue_full', '活动任务组过多');
}

function previous(row: { id: string; request_hash: string }, hash: string): string {
  if (row.request_hash !== hash) throw new HttpError(409, 'idempotency_conflict', '幂等键已用于其他任务组');
  return row.id;
}

export async function createGroup(host: AgentHost, user: User, project: string, input: unknown, key: string) {
  const body = parseGroup(input);
  const hash = digest(canonicalJson({ project, body }));
  await getProject(user, project, true);
  const lookup = 'SELECT id,request_hash FROM agent_groups WHERE user_id=$1 AND request_key=$2';
  const replay = (await db.query(lookup, [user.id, key])).rows[0];
  if (replay) return readGroup(user, previous(replay, hash), host);
  const tasks: Prepared[] = [], agents: Prepared[] = [];
  for (const spec of body.tasks) tasks.push(await prepare(host, user, project, spec));
  for (const spec of body.agents ?? []) agents.push(await prepare(host, user, project, spec));
  // Pre-upgrade jobs, dynamic roles, siblings and later additions never
  // implicitly gain access to private background.
  if (tasks.length === 1 && body.mode !== 'dynamic' && privateTextModel(tasks[0].spec)
      && tasks[0].spec.memory?.mode !== 'off' && !requestsMemory(tasks[0].spec))
    tasks[0].pin.auto_memory = true;
  const groupId = await transaction(async client => {
    const actor = await lockWriter(client, user.id, project);
    await lockAdmission(client, user.id);
    const prior = (await client.query(lookup, [user.id, key])).rows[0];
    if (prior) return previous(prior, hash);
    await checkCapacity(client, user.id);
    for (const task of [...tasks, ...agents]) await pinInputs(client, actor, project, task);
    const id = randomUUID();
    await client.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,
      budget,agents,request_key,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, user.id, project, body.goal, body.mode ?? 'graph', body.max_concurrency ?? 3,
      { ...groupDefaults, ...body.budget }, JSON.stringify(agents), key, hash]);
    const group = await lockGroup(client, id);
    await emit(client, group, 'created');
    for (const [i, task] of tasks.entries()) await addTask(client, group, actor, task, i, host);
    await reconcile(client, group);
    return id;
  });
  return readGroup(user, groupId, host);
}
