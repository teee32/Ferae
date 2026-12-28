import { db, transaction, type PoolClient } from '../../../db.js';
import { HttpError } from '../../../errors.js';
import { checkClientExpiry, lockWorkflow } from '../../../external/guard.js';
import type { User } from '../../../types.js';
import { inProject } from '../../science/evidence.js';
import type { Command } from './definition.js';
import { preparePermission, reviewPermission, type Preview } from './permission.js';
import { checkParentDeadline, lockParent } from './parent.js';
import type { VisualJob } from './store.js';

type Wait = { stage: 'waiting_approval'; node: string; operation_hash: string; preview: Preview }
  | { stage: 'waiting_job'; node: string; child: string; status: string }
  | { stage: 'retrying'; node: string; reason: string };

const conflict = () => new HttpError(409, 'workflow_changed', '任务状态已改变，请重新查看后操作');

export async function park(job: VisualJob, progress: Wait) {
  await transaction(async client => {
    const deadline = await lockParent(client, job, job.user_id, job.project_id);
    if (progress.stage === 'waiting_approval') await preparePermission(client, job, progress.preview);
    if (progress.stage === 'waiting_job') {
      // A newly admitted child cannot start before the step is durable and
      // the owner has released its lease. Preserve executor backoff on replay.
      await client.query(`UPDATE research_jobs SET available_at=now()
        WHERE id=$1 AND parent_workflow_id=$2 AND status='queued'
        AND available_at='infinity' AND NOT cancel_requested`, [progress.child, job.id]);
    }
    const wait = progress.stage === 'waiting_approval' ? null :
      progress.stage === 'retrying' ? 1 : Math.min(15, Math.max(1, job.attempts - 1));
    await suspend(client, job, progress, wait);
    // The child release, parent transition and attempt/step closures commit
    // together. Each may wait past the original lease or delegation.
    if (job.payload.external_client_id) await checkClientExpiry(client, job.payload.external_client_id);
    await checkParentDeadline(client, deadline);
  });
}

async function suspend(client: PoolClient, current: VisualJob, progress: Wait | { stage: 'paused' }, seconds: number | null) {
  const job = current.id;
  const delegated = current.payload.external_client_id;
  if (delegated) await lockWorkflow(client, delegated, current.user_id, current.project_id, current.payload);
  // A bearer wait needs no polling. At the grant's expiry the existing worker
  // will recheck the grant and close the job without executing a new step.
  // A manual pause holds the user's control lock and may pause queued work
  // without a lease. Only a live owner may park work on behalf of a worker.
  const changed = await client.query(`UPDATE research_jobs SET status='queued',lease_owner=NULL,lease_until=NULL,
    progress=$2,updated_at=clock_timestamp(),
    available_at=COALESCE(clock_timestamp()+interval '1 second' * $3::int,
      (SELECT expires_at FROM external_clients WHERE id=$4::uuid),'infinity'::timestamptz)
    WHERE id=$1 AND NOT cancel_requested AND ($5::boolean OR
      (status='running' AND lease_owner=$6 AND lease_until>clock_timestamp()))`,
  [job, progress, seconds, delegated, progress.stage === 'paused', current.lease_owner]);
  if (!changed.rowCount) throw new HttpError(409, 'job_cancelled', '工作流已停止或租约失效');
  await client.query(`UPDATE research_job_attempts SET status=$2,finished_at=clock_timestamp()
    WHERE job_id=$1 AND finished_at IS NULL`, [job, progress.stage]);
  await client.query(`UPDATE task_steps SET status='interrupted',reason_code=$2,
    finished_at=clock_timestamp(),usage=reserved WHERE job_id=$1 AND status='started'`, [job, progress.stage]);
}

export async function decisions(job: VisualJob) {
  return (await db.query(`SELECT action,node_id,operation_hash,created_at,actor_id,revoked_at,child_id,approval_id FROM workflow_decisions
    WHERE job_id=$1 AND actor_id=$2 ORDER BY id DESC LIMIT 100`, [job.id, job.user_id])).rows;
}

// Bind a fresh confirmation to the last stop or withdrawn decision. An old
// browser tab cannot approve a new attempt by replaying its original POST.
export async function reviewCheckpoint(job: VisualJob, node: string) {
  const { rows: [row] } = await db.query<{ stop: string | null; invalidated: string | null }>(`
    SELECT (SELECT max(cursor) FROM job_outcomes WHERE job_id=$1 AND status IN ('failed','cancelled')) AS stop,
      max(id) AS invalidated FROM workflow_decisions
    WHERE job_id=$1 AND actor_id=$2 AND node_id=$3 AND action='approve'
      AND (revoked_at IS NOT NULL OR created_at<=clock_timestamp()-interval '15 minutes')`,
  [job.id, job.user_id, node]);
  return row.stop || row.invalidated ? { checkpoint: row } : {};
}

export async function approved(job: VisualJob, node: string, hash: string, client: PoolClient | typeof db = db) {
  // A stopped workflow may be retried with its original ID. A matching
  // operation from before the stop cannot approve a new dispatch.
  const result = await client.query<{ approval_id: string | null }>(
    `SELECT approval_id FROM workflow_decisions WHERE job_id=$1 AND actor_id=$2 AND action='approve'
    AND revoked_at IS NULL AND node_id=$3 AND operation_hash=$4 AND created_at>clock_timestamp()-interval '15 minutes'
    AND NOT EXISTS (SELECT 1 FROM job_outcomes o WHERE o.job_id=$1 AND o.status IN ('failed','cancelled')
      AND o.recorded_at>=workflow_decisions.created_at) ORDER BY id DESC LIMIT 1`,
  [job.id, job.user_id, node, hash]);
  return result.rows[0];
}

export async function control(user: User, job: VisualJob, command: Command) {
  const review = command.action === 'approve' || command.action === 'request_approval';
  const write = review && job.payload.visual.nodes.some(n =>
    n.op.kind === 'executor' || n.op.kind === 'publish');
  await inProject(user, job.project_id, write, async scope => {
    const { client } = scope;
    if (review && !(await client.query(
      "SELECT 1 FROM projects WHERE id=$1 AND status='active'", [job.project_id],
    )).rowCount) throw conflict();
    const current = (await client.query(`SELECT status,progress FROM research_jobs
      WHERE id=$1 AND user_id=$2 AND status IN ('running','queued') AND NOT cancel_requested FOR UPDATE`,
    [job.id, user.id])).rows[0];
    if (job.payload.external_client_id && command.action !== 'pause') {
      await lockWorkflow(client,job.payload.external_client_id,user.id,job.project_id,job.payload);
    }
    if (!current) throw conflict();
    const p = current.progress;
    let refresh = false;
    if (command.action === 'pause') {
      if (['paused', 'waiting_approval'].includes(p.stage)) throw conflict();
      if ((await client.query(`SELECT 1 FROM research_jobs WHERE parent_workflow_id=$1
        AND status IN ('queued','running','waiting_authorization')`, [job.id])).rowCount) {
        throw new HttpError(409, 'child_active', '已派发的工作不能安全暂停，可取消整个工作流');
      }
      await suspend(client, job, { stage: 'paused' }, null);
    } else {
      if (current.status !== 'queued') throw conflict();
      if (review) {
        if (p.stage !== 'waiting_approval' || p.node !== command.node || p.operation_hash !== command.operation_hash) throw conflict();
        const outcome = await reviewPermission(scope, job, p.preview, command);
        if (outcome === 'requested') return;
        refresh = outcome === 'refresh';
      } else if (p.stage !== 'paused') throw conflict();
      await client.query(`UPDATE research_jobs SET available_at=now(),updated_at=now(),progress='{"stage":"queued"}'
        WHERE id=$1`, [job.id]);
    }
    // If policy changed, let the worker issue a fresh preview. Never record
    // the old decision as consent to the new policy.
    if (refresh) return;
    const approval = command.action === 'approve' ? command : null;
    await client.query(`INSERT INTO workflow_decisions(job_id,actor_id,action,node_id,operation_hash,approval_id)
      VALUES($1,$2,$3,$4,$5,$6)`, [job.id, user.id, command.action, approval?.node, approval?.operation_hash, approval?.approval_id]);
  });
}
