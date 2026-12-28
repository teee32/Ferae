import { canonicalJson, digest } from '../../text.js';
import { db, type PoolClient } from '../../../db.js';
import { HttpError } from '../../../errors.js';
import type { FilePin } from '../files.js';
import type { ResearchJob } from '../../types.js';

export type WorkflowParent = Pick<ResearchJob, 'id' | 'lease_owner'> & {
  providerRevision?: string;
  policy?: string;
  review?: { node: string; operation: string };
};
const expired = () => new HttpError(409, 'job_cancelled', '工作流已停止或租约失效');

// Only trusted callers supply a parent. The same transaction inserts the
// child with an infinite available_at. Parking the parent releases it.
export async function lockParent(
  client: PoolClient, parent: WorkflowParent, user: string, project: string | undefined,
) {
  // A predicate on the locking SELECT itself can be evaluated before a
  // wait on an unchanged tuple. Check the deadline after acquiring the lock.
  const active = await client.query<{ deadline: string }>(`WITH held AS MATERIALIZED (
      SELECT lease_until FROM research_jobs
      WHERE id=$1 AND lease_owner=$2 AND user_id=$3 AND project_id=$4
        AND kind='workflow' AND payload ? 'visual' AND status='running'
        AND NOT cancel_requested FOR UPDATE
    ) SELECT lease_until::text AS deadline FROM held WHERE lease_until>clock_timestamp()`,
  [parent.id, parent.lease_owner, user, project]);
  if (!active.rowCount) throw expired();
  return active.rows[0].deadline;
}

// Keep the database's full timestamp precision. After the last possible
// lock wait, even a transaction that cleared its own lease must still be
// within the deadline it acquired. Throw to roll back all staged effects.
export async function checkParentDeadline(client: PoolClient, deadline: string) {
  if (!(await client.query('SELECT 1 WHERE $1::timestamptz>clock_timestamp()', [deadline])).rowCount) {
    throw expired();
  }
}

const approvalChanged = () => new HttpError(403, 'approval_changed', '工作流批准已失效，请从该步骤重新确认');

// Called only for a newly inserted child under the live parent's lock. The
// digest was computed by the worker from the reviewed plan and exact inputs.
export async function bindChildReview(
  client: PoolClient, parent: WorkflowParent, child: string, user: string, hasRunGrant = false,
) {
  if (!parent.policy && !parent.review && hasRunGrant) return;
  if (!parent.policy || !parent.review) throw approvalChanged();
  const bound = await client.query(`UPDATE workflow_decisions SET child_id=$1,child_policy=$2
    WHERE id=(SELECT d.id FROM workflow_decisions d WHERE d.job_id=$3 AND d.actor_id=$4
      AND d.action='approve' AND d.node_id=$5 AND d.operation_hash=$6
      AND NOT EXISTS (SELECT 1 FROM job_outcomes o WHERE o.job_id=d.job_id AND o.status IN ('failed','cancelled')
        AND o.recorded_at>=d.created_at) ORDER BY id DESC LIMIT 1)
      AND (approval_id IS NULL OR EXISTS (
        SELECT 1 FROM executor_runs r WHERE r.job_id=$1 AND r.approval_id=workflow_decisions.approval_id))
      AND revoked_at IS NULL AND child_policy IS NULL AND created_at>clock_timestamp()-interval '15 minutes'`,
  [child, parent.policy, parent.id, user, parent.review.node, parent.review.operation]);
  if (!bound.rowCount) throw approvalChanged();
}

/** A child can wait for an executor, key or model longer than the user's
 * review remains valid. Check before effects and publication, never while
 * settling a failure, which must still be able to release the lease. */
export async function checkChildReview(job: ResearchJob, client: PoolClient | typeof db = db) {
  if (!job.parent_workflow_id) return;
  if (!job.project_id) throw approvalChanged();
  const review = (await client.query<{ child_policy: string | null; knowledge: boolean; files: Record<string, FilePin> }>(`
    SELECT d.child_policy, j.payload->'files' AS files, (j.payload->'visual'->'nodes') @> '[{"op":{"kind":"knowledge"}}]' AS knowledge
    FROM research_jobs j LEFT JOIN workflow_decisions d
      ON d.child_id=$1 AND d.job_id=j.id AND d.actor_id=j.user_id
    WHERE j.id=$2 AND j.user_id=$3 AND j.project_id=$4 AND j.workspace_id=$5 AND j.kind='workflow'
      AND j.payload ? 'visual'`, [job.id, job.parent_workflow_id, job.user_id, job.project_id, job.workspace_id])).rows[0];
  if (!review || !review.files) throw approvalChanged();
  if (Object.keys(review.files).length) {
    const { checkPlanFiles } = await import('../files.js');
    await checkPlanFiles(client, { id: job.user_id, workspace_id: job.workspace_id }, job.project_id, review.files);
  }
  // A condition may be based on an earlier search. Both manual decisions
  // and independent run grants depend on the same current evidence. A
  // publication transaction must pin the sources through commit.
  if (review.knowledge) {
    const { lockReferences, checkReferences } = await import('../../../knowledge/references.js');
    const parent = { id: job.parent_workflow_id, project_id: job.project_id };
    if ('release' in client) {
      await lockReferences(parent, { client, projectId: job.project_id, user: { workspace_id: job.workspace_id } });
    } else {
      await checkReferences(parent, client, true);
    }
  }
  if (!review.child_policy) {
    // The alternative path requires an independently verified run approval.
    if (job.kind === 'external_run' && (await client.query(
      'SELECT 1 FROM executor_runs WHERE job_id=$1 AND approval_id IS NOT NULL', [job.id],
    )).rowCount) return;
    throw approvalChanged();
  }
  if (await policyHash(job.project_id, client) !== review.child_policy) throw approvalChanged();
  const valid = await client.query(`SELECT 1 FROM workflow_decisions d
    WHERE child_id=$1 AND revoked_at IS NULL AND created_at>clock_timestamp()-interval '15 minutes'
      AND NOT EXISTS (SELECT 1 FROM job_outcomes o WHERE o.job_id=d.job_id AND o.status IN ('failed','cancelled')
        AND o.recorded_at>=d.created_at)` + (client === db ? '' : ' FOR SHARE'), [job.id]);
  if (!valid.rowCount) throw approvalChanged();
}

// Lock the parent before the child, matching cancellation order. Ordinary
// tasks skip this query. A restarted worker can still observe the same child.
export async function lockChildScope(client: PoolClient, job: ResearchJob) {
  if (!job.parent_workflow_id) return;
  const row = await client.query(`SELECT id FROM research_jobs WHERE id=$1 AND user_id=$2 AND project_id=$3
    AND NOT cancel_requested AND progress->>'stage'='waiting_job' AND progress->>'child'=$4
    AND (status='queued' OR (status='running' AND lease_until>clock_timestamp())) FOR SHARE`,
  [job.parent_workflow_id, job.user_id, job.project_id, job.id]);
  if (!row.rowCount) throw expired();
}

// Compare the active revision set under the constraint service's shared lock
// when a manually reviewed operation is going to be committed.
export async function policyHash(project: string, client: PoolClient | typeof db = db) {
  if (client !== db) {
    await client.query('SELECT pg_advisory_xact_lock_shared(7631043,hashtext($1::uuid::text))', [project]);
  }
  const active = await client.query(`SELECT constraint_id,revision FROM constraint_revisions
    WHERE project_id=$1 AND status='active' ORDER BY constraint_id`, [project]);
  return digest(canonicalJson(active.rows));
}
