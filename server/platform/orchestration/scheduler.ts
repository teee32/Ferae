import { randomUUID } from 'node:crypto';
import { checkRunExpiry } from '../../constraints/approvals.js';
import { transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import { checkMemory, type MemoryContext } from '../../memory/bridge.js';
import { canonicalJson, digest } from '../../research/text.js';
import { lockWriter } from '../../runs/versions.js';
import type { User } from '../../types.js';
import { intentMeter, reserve, sum } from './budget.js';
import {
  maxAttempts, privateTextModel, rejectMemoryTransfer, requestsMemory, requireSummaryInput, sharedResult, type Prepared,
} from './policy.js';
import {
  checkInputs, effectiveSpec, emit, groupColumns, lockGroup, reconcile, taskRows, type GroupRow, type TaskRow,
} from './store.js';
import type { AgentBudget, AgentHost } from './types.js';

export interface Claim {
  group: GroupRow;
  agents: Prepared[];
  task: TaskRow;
  tasks: TaskRow[];
  owner: string;
  reservation: AgentBudget;
  reservedAt: number;
  dispatched: boolean;
  prepared?: User;
  attempt: number;
  /** Attempt-local only. Never include this in specs, intent digests or receipts. */
  memory?: MemoryContext;
}

const lost = () => new HttpError(409, 'lease_lost', '任务已取消或由其他工作进程接管');
export const leaseMs = 30_000;
export const maxUnknownChecks = 4;

/** Reserve a short batch before starting renewals. Otherwise a fast task's
 * own publication fence can make SKIP LOCKED skip all its runnable siblings.
 * Claim at most eight slots per transaction and leave at least one slot for
 * each other selected group. The least recently served group gets first pick. */
export async function claimTasks(host: AgentHost, capacity: number) {
  const slots = Math.min(8, capacity);
  return transaction(async client => {
    const groups = (await client.query<GroupRow>(`
      SELECT ${groupColumns},g.budget FROM agent_groups g
      WHERE g.status IN ('running','unknown','paused')
        AND EXISTS (
          SELECT 1 FROM agent_tasks t JOIN research_jobs j ON j.id=t.job_id
          WHERE t.group_id=g.id AND NOT j.cancel_requested AND (
            (t.phase='running' AND j.lease_until<=clock_timestamp())
            OR (j.status='queued' AND j.available_at<=clock_timestamp() AND (
              t.phase='waiting_external' OR (t.phase='unknown' AND t.checks<$1)
              OR (g.status='running' AND t.phase='ready' AND g.max_concurrency>(
                SELECT count(*) FROM agent_tasks busy WHERE busy.group_id=g.id
                AND busy.phase IN ('running','waiting_external','unknown')
              ))
            ))
          )
        )
      ORDER BY g.served_at NULLS FIRST,g.created_at,g.id LIMIT $2 FOR UPDATE OF g SKIP LOCKED`,
    [maxUnknownChecks, slots])).rows;
    if (!groups.length) return null;
    const claims: Claim[] = [];
    const now = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0].now;
    for (const [i, group] of groups.entries()) {
      const remainingGroups = groups.length - i - 1;
      const available = slots - claims.length - remainingGroups;
      const siblings = await claimGroup(client, group, now, available);
      await prepareLocal(client, host, group, siblings);
      claims.push(...siblings);
    }
    const prepared = claims.filter(c => c.prepared);
    if (prepared.length) {
      // All grant rows are now locked. A later sibling or group may have
      // blocked long enough for an earlier approval to expire.
      for (const claim of prepared) await checkRunExpiry(client, claim.task.spec);
      const renewed = await client.query(`UPDATE research_jobs j SET
          lease_until=clock_timestamp()+$3::int*interval '1 millisecond'
        FROM unnest($1::uuid[],$2::uuid[]) AS c(id,owner)
        WHERE j.id=c.id AND j.lease_owner=c.owner AND j.status='running'
          AND NOT j.cancel_requested AND j.lease_until>clock_timestamp()`,
      [prepared.map(c => c.task.job_id), prepared.map(c => c.owner), leaseMs]);
      if (renewed.rowCount !== prepared.length) throw lost();
    }
    // An empty batch can mean all chosen tasks were budget-limited. Poll
    // again for the next candidate, without occupying a worker slot.
    return claims;
  });
}

async function claimGroup(client: PoolClient, group: GroupRow, now: Date, available: number) {
  const tasks = await taskRows(client, group);
  const inFlight = tasks.filter(t => ['running', 'waiting_external', 'unknown'].includes(t.phase));
  const candidates = inFlight.filter(t => t.phase === 'running' ? t.lease_until && t.lease_until <= now
    : t.available_at <= now && (t.phase !== 'unknown' || t.checks < maxUnknownChecks));
  if (group.status === 'running' && inFlight.length < group.max_concurrency) {
    candidates.push(...tasks.filter(t => t.phase === 'ready' && t.available_at <= now)
      .slice(0, group.max_concurrency - inFlight.length));
  }
  const settled = sum(tasks.map(t => t.charged));
  let charged = sum([settled, ...tasks.map(t => t.reservation ?? {})]);
  const claims: Claim[] = [];
  let changed = false;
  await client.query('UPDATE agent_groups SET served_at=clock_timestamp() WHERE id=$1', [group.id]);
  for (const task of candidates.slice(0, available)) {
    const reservation = task.reservation ?? reserve(task.spec, task.budget, task.charged, group.budget, charged);
    if (reservation) {
      claims.push(await claimOne(client, group, task, tasks, reservation));
      if (!task.reservation) charged = sum([charged, reservation]);
    } else if (reserve(task.spec, task.budget, task.charged, group.budget, settled)) {
      // Another reservation might be refunded even when automatic receipt
      // lookup has stopped. Wake this task on settlement instead of polling.
      await client.query("UPDATE research_jobs SET available_at='infinity' WHERE id=$1", [task.job_id]);
      changed = true;
    } else {
      await client.query(`UPDATE research_jobs SET status='failed',error_code='budget_exhausted',
        progress='{"stage":"failed"}',updated_at=clock_timestamp() WHERE id=$1`, [task.job_id]);
      await client.query(`UPDATE agent_tasks SET phase='failed',finished_at=clock_timestamp() WHERE job_id=$1`,
        [task.job_id]);
      await emit(client, group, 'failed', task.spec.key, 'budget_exhausted');
      changed = true;
    }
  }
  if (changed) await reconcile(client, group);
  return claims;
}

async function claimOne(
  client: PoolClient, group: GroupRow, task: TaskRow, tasks: TaskRow[], reservation: AgentBudget,
): Promise<Claim> {
  const owner = randomUUID();
  const attempt = task.attempts + 1;
  const claimed = await client.query(`UPDATE research_jobs SET status='running',lease_owner=$2,
    lease_until=clock_timestamp()+$3::int*interval '1 millisecond',attempts=attempts+1,updated_at=clock_timestamp(),
    error_code=NULL,progress='{"stage":"running"}'
    WHERE id=$1 AND NOT cancel_requested AND (status='queued'
      OR (status='running' AND lease_until<=clock_timestamp())) RETURNING id`, [task.job_id, owner, leaseMs]);
  if (!claimed.rowCount) throw lost();
  await client.query(`UPDATE research_job_attempts SET status='lease_expired',finished_at=clock_timestamp()
    WHERE job_id=$1 AND finished_at IS NULL`, [task.job_id]);
  await client.query('INSERT INTO research_job_attempts(job_id,attempt,lease_owner) VALUES($1,$2,$3)',
    [task.job_id, attempt, owner]);
  const held = await client.query<{ reserved_at: Date }>(`UPDATE agent_tasks SET phase='running',reservation=$2,
      started_at=coalesce(started_at,clock_timestamp()),reserved_at=coalesce(reserved_at,clock_timestamp())
    WHERE job_id=$1 RETURNING reserved_at`, [task.job_id, reservation]);
  const dispatched = !!(await client.query(`SELECT 1 FROM task_steps WHERE job_id=$1 AND status='started'`,
    [task.job_id])).rowCount;
  await emit(client, group, dispatched ? 'reconciling' : 'started', task.spec.key);
  // Only the planner needs the role templates. In particular a heartbeat
  // and a sibling claim must not deserialize the entire private template set.
  const agents = task.spec.kind === 'plan' ? (await client.query<{ agents: Prepared[] }>(
    'SELECT agents FROM agent_groups WHERE id=$1', [group.id],
  )).rows[0].agents : [];
  return { group, agents, task, tasks, owner, reservation, reservedAt: held.rows[0].reserved_at.getTime(),
    dispatched, attempt } satisfies Claim;
}

/** No sibling input, hidden prompt or group history is inherited. Check the
 * transitive origin of explicitly shared results, even if they contain only text. */
export function selectedInputs(claim: Claim) {
  const selected = new Set<TaskRow>();
  function add(task: TaskRow) {
    if (selected.has(task)) return;
    selected.add(task);
    for (const key of task.spec.share_from ?? []) {
      const parent = claim.tasks.find(t => t.spec.key === key);
      if (!parent || parent.phase !== 'succeeded' || !parent.result ||
          parent.progress.private_memory || requestsMemory(parent.spec))
        throw new HttpError(409, 'context_forbidden', '上游结果不可用');
      add(parent);
    }
  }
  add(claim.task);
  return [...selected];
}

export function mayUseMemory({ group, task, tasks }: Claim) {
  if (group.mode !== 'graph' || !privateTextModel(task.spec) ||
      tasks.some(item => item.spec.share_from?.includes(task.spec.key))) return false;
  return requestsMemory(task.spec) || (!!task.pin.auto_memory && task.spec.memory?.mode !== 'off' && tasks.length === 1);
}

// Serialize with add under the group lock. A sibling may have been added
// while context was being prepared. Once marked, even an in-flight reply
// cannot become a source for a new share_from edge.
export async function reservePrivateReply(host: AgentHost, claim: Claim, memory: MemoryContext) {
  if (!mayUseMemory(claim) || !memory.text) rejectMemoryTransfer();
  await transaction(async client => {
    const { group, deadline } = await fence(client, claim);
    const actor = await authorize(client, host, claim);
    const marked = await client.query(`UPDATE research_jobs
      SET progress=progress || '{"private_memory":true}'::jsonb
      WHERE id=$1 AND NOT EXISTS (
        SELECT 1 FROM agent_tasks WHERE group_id=$2 AND job_id<>$1
          AND ($3 OR (spec->'share_from') ? $4)
      )`, [claim.task.job_id, group.id, !requestsMemory(claim.task.spec), claim.task.spec.key]);
    if (!marked.rowCount) rejectMemoryTransfer();
    await checkMemory(client, actor, memory);
    // A source lock may have outlived the model grant or the lease.
    await authorize(client, host, claim);
    await checkLeaseDeadline(client, deadline);
  });
  claim.memory = memory;
}

export async function fence(client: PoolClient, claim: Claim) {
  const group = await lockGroup(client, claim.group.id);
  const active = await client.query<{ deadline: string }>(`SELECT lease_until::text AS deadline
    FROM research_jobs WHERE id=$1 AND lease_owner=$2
    AND status='running' AND NOT cancel_requested AND lease_until>clock_timestamp() FOR UPDATE`,
  [claim.task.job_id, claim.owner]);
  if (!active.rowCount || group.status === 'cancelled') throw lost();
  return { group, deadline: active.rows[0].deadline };
}

/** The group and job locks prevent takeover, but cannot stop the clock.
 * Keep the locked deadline at PostgreSQL precision even after clearing the
 * lease, so the last attempt or downstream row wait can still abort commit. */
export async function checkLeaseDeadline(client: PoolClient, deadline: string) {
  if (!(await client.query('SELECT 1 WHERE $1::timestamptz>clock_timestamp()', [deadline])).rowCount) throw lost();
}

export async function authorize(client: PoolClient, host: AgentHost, claim: Claim, reserveOperation = false) {
  const { group } = claim;
  const user = await lockWriter(client, group.user_id, group.project_id);
  await checkSelection(client, host, claim, user, reserveOperation);
  if (claim.memory) await checkMemory(client, user, claim.memory);
  return user;
}

async function checkSelection(client: PoolClient, host: AgentHost, claim: Claim, user: User, reserveOperation: boolean) {
  const { task, group } = claim;
  // Also guard queued tasks persisted by an older host.
  requireSummaryInput(task.spec);
  if (requestsMemory(task.spec) && !mayUseMemory(claim)) rejectMemoryTransfer();
  await checkInputs(client, user, group.project_id, selectedInputs(claim));
  await host.authorize({
    user, project_id: group.project_id, task: task.spec, pin: task.pin, run_id: task.job_id, client,
    reserveOperation: reserveOperation && !claim.dispatched,
    upstream: (task.spec.share_from ?? []).map(key => ({
      key, result: sharedResult(claim.tasks.find(t => t.spec.key === key)!.result!),
    })),
  });
}

/** Commit an intent before leaving PostgreSQL for a model/tool call. On a
 * crash this row is authoritative even if no remote receipt was saved. */
export async function markDispatch(host: AgentHost, claim: Claim) {
  return transaction(async client => {
    const { group, deadline } = await fence(client, claim);
    await authorize(client, host, claim, true);
    await recordIntent(client, host, group, claim);
    await checkRunExpiry(client, claim.task.spec);
    await checkLeaseDeadline(client, deadline);
  });
}

async function recordIntent(client: PoolClient, host: AgentHost, group: GroupRow, claim: Claim) {
  const { task, reservation } = claim;
  if (task.submissions >= maxAttempts) throw new HttpError(409, 'retry_limit', '已达到执行次数上限');
  if (!claim.dispatched) {
    const kind = reservation.model_calls ? 'model' : 'tool';
    const { version, environment } = effectiveSpec(host, task.spec);
    const fingerprint = digest(canonicalJson({ spec: task.spec, pin: task.pin }));
    await client.query(`INSERT INTO task_steps(job_id,seq,attempt,kind,tool,input,input_digest,pins,evidence,
        idempotent,status,reserved)
      VALUES($1,1,$2,$3,$4,$5,$6,$7,$10,$8,'started',$9)`,
    [task.job_id, claim.attempt, kind, task.spec.model_tools ? 'model.agent' : task.spec.tool ?? task.spec.kind,
      { task_key: task.spec.key }, fingerprint, {
        model_tools: task.spec.model_tools,
        skill_sha256: task.spec.skill?.sha256,
        provider_revision_id: task.pin.provider_revision_id, installation_digest: task.pin.installation_digest,
        version, environment, approval_id: task.spec.approval_id,
        input_version_ids: task.spec.input_version_ids, sources: task.pin.sources,
      }, task.pin.idempotent, intentMeter(task.spec, reservation),
      task.spec.tool === 'library.search' && !task.spec.installation_id
        ? 'source' : task.spec.installation_id ? 'external' : 'none']);
  }
  await client.query('UPDATE agent_tasks SET submissions=submissions+1,checks=0 WHERE job_id=$1', [task.job_id]);
  await emit(client, group, 'dispatched', task.spec.key, task.spec.kind);
}

/** Pure local tools can share the writer lock and commit their individual
 * intents with the leases. Avoid serializing their starts on fresh group
 * locks. External calls, plugins, models and reconciliation keep their own
 * dispatch fences. A denied sibling must not poison the rest of the batch. */
async function prepareLocal(client: PoolClient, host: AgentHost, group: GroupRow, claims: Claim[]) {
  const local = claims.filter(({ task, dispatched }) => !dispatched && task.phase === 'ready'
    && task.pin.idempotent && !task.pin.external && !task.spec.provider_id && !task.spec.installation_id);
  if (!local.length) return;
  await client.query('SAVEPOINT local_intents');
  try {
    const user = await lockWriter(client, group.user_id, group.project_id);
    for (const claim of local) {
      await checkSelection(client, host, claim, user, true);
      await recordIntent(client, host, group, claim);
    }
    for (const claim of local) claim.prepared = { ...user };
  } catch {
    // Restore every original lease and handle errors in the normal per-task
    // path. No tool has been called or input data sent to an adapter.
    await client.query('ROLLBACK TO SAVEPOINT local_intents');
  }
  await client.query('RELEASE SAVEPOINT local_intents');
}

export async function renew(claim: Claim, host: AgentHost, stage?: string) {
  return transaction(async client => {
    const { group } = await fence(client, claim);
    const user = await authorize(client, host, claim);
    if (stage) {
      // Preserve a private result reservation across any subsequent stage.
      await client.query('UPDATE research_jobs SET progress=progress || $2::jsonb WHERE id=$1',
        [claim.task.job_id, { stage }]);
      await emit(client, group, 'progress', claim.task.spec.key, stage);
      // A progress event can wait after the adapter's last authorization.
      await checkRunExpiry(client, claim.task.spec);
    }
    const renewed = await client.query(`UPDATE research_jobs SET
      lease_until=clock_timestamp()+$3::int*interval '1 millisecond',updated_at=clock_timestamp()
      WHERE id=$1 AND lease_owner=$2 AND status='running' AND NOT cancel_requested AND lease_until>clock_timestamp()`,
    [claim.task.job_id, claim.owner, leaseMs]);
    if (!renewed.rowCount) throw lost();
    return user;
  });
}

/** Complete the attempt in the same transaction as publication or lookup state.
 * Recheck time after the host's final SQL so a stale lease rolls back the bytes. */
export async function closeAttempt(
  client: PoolClient, claim: Claim, state: 'succeeded' | 'failed' | 'unknown' | 'waiting_external',
  code?: string, result?: unknown, options: { delayMs?: number; unconfirmedModel?: boolean } = {},
) {
  const status = ['unknown', 'waiting_external'].includes(state) ? 'queued' : state;
  const closed = await client.query(`UPDATE research_jobs SET status=$3,progress=$4,
      error_code=$5,result=$6,lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp(),
      available_at=clock_timestamp()+$7::int*interval '1 millisecond'
    WHERE id=$1 AND lease_owner=$2 AND lease_until>clock_timestamp() AND NOT cancel_requested`,
  [claim.task.job_id, claim.owner, status, { stage: state, unconfirmed_model: options.unconfirmedModel,
    ...(state === 'succeeded' && claim.memory && { private_memory: true }) },
    code, result, options.delayMs ?? 0]);
  if (!closed.rowCount) throw lost();
  await client.query(`UPDATE research_job_attempts SET status=$3,error_code=$4,finished_at=clock_timestamp()
    WHERE job_id=$1 AND lease_owner=$2 AND finished_at IS NULL`,
  [claim.task.job_id, claim.owner, state, code]);
}

export async function releaseClaim(claim: Claim) {
  return transaction(async client => {
    const { group, deadline } = await fence(client, claim);
    await client.query(`UPDATE research_jobs SET lease_until=clock_timestamp(),
      error_code='executor_restarted',updated_at=clock_timestamp() WHERE id=$1`, [claim.task.job_id]);
    await client.query(`UPDATE research_job_attempts SET status='interrupted',finished_at=clock_timestamp()
      WHERE job_id=$1 AND lease_owner=$2 AND finished_at IS NULL`, [claim.task.job_id, claim.owner]);
    await emit(client, group, 'interrupted', claim.task.spec.key);
    await checkLeaseDeadline(client, deadline);
  });
}
