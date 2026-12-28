import { checkChildReview, lockChildScope } from './workflows/visual/parent.js';
import { checkReferences, lockReferences } from '../knowledge/references.js';
import { projectReadSql } from '../access.js';
import { editTransaction } from '../edits/source.js';
import { publishEdits } from '../edits/tools.js';
import { HttpError } from '../errors.js';
import { enabled } from '../plugins/store.js';
import type { ResearchJob } from './types.js';

// The worker checks each step, but a lease, source or permission can still
// change after the last check. Acquire the job lock in a separate statement
// so READ COMMITTED takes a fresh snapshot after any wait for the lock.
export async function publishTask(job: ResearchJob, result: unknown) {
  await editTransaction(async tx => {
    const { client } = tx;
    if (job.parent_workflow_id) await lockChildScope(client, job);
    const active = await client.query<ResearchJob>(`SELECT * FROM research_jobs WHERE id=$1 AND lease_owner=$2
      AND kind='research_task' AND status='running' AND NOT cancel_requested FOR UPDATE`, [job.id, job.lease_owner]);
    if (!active.rowCount) return;
    // Keep the job -> attempt lock order used by cancellation and reclaim.
    // Otherwise the final CTE could wait on its last UPDATE with a stale
    // grant snapshot and an already expired lease.
    await client.query(`SELECT 1 FROM research_job_attempts
      WHERE job_id=$1 AND lease_owner=$2 AND finished_at IS NULL FOR UPDATE`, [job.id, job.lease_owner]);
    if (job.payload.knowledge) {
      await lockReferences(job, { client, projectId: job.project_id!, user: { workspace_id: job.workspace_id } });
    }
    // An upstream condition can depend on knowledge that never went to the
    // model. Wait for those locks too, before the grant and lease snapshot.
    // The terminal check below still catches expiry during the write.
    if (job.parent_workflow_id) await checkChildReview(job, client);
    const edit = await publishEdits(tx, active.rows[0]);
    const output = edit ? { ...result as object, edit } : result;
    const finished = await client.query(`WITH RECURSIVE claim AS MATERIALIZED (
      SELECT * FROM research_jobs WHERE id=$1 AND kind='research_task' AND status='running'
        AND lease_owner=$2 AND NOT cancel_requested AND lease_until>clock_timestamp()
    ), scope AS (
      SELECT p.id FROM claim j JOIN projects p ON p.workspace_id=j.workspace_id
      WHERE ${projectReadSql('p','j.user_id')} AND (p.id=j.project_id OR
        (j.project_id IS NULL AND EXISTS (SELECT 1 FROM project_documents pd
          WHERE pd.document_id=j.document_id AND pd.project_id=p.id)))
      UNION
      SELECT p.id FROM scope s JOIN projects p ON p.parent_id=s.id JOIN claim j ON p.workspace_id=j.workspace_id
      WHERE j.project_id IS NOT NULL AND ${projectReadSql('p','j.user_id')}
    ), permitted AS MATERIALIZED (
      SELECT 1 FROM claim j JOIN users u ON u.id=j.user_id AND u.workspace_id=j.workspace_id AND u.active
        JOIN documents d ON d.id=j.document_id AND d.workspace_id=u.workspace_id
        JOIN document_revisions r ON r.id=j.revision_id AND r.document_id=d.id
        JOIN document_indexes x ON x.revision_id=r.id AND x.fingerprint=j.payload->>'source_fingerprint'
        JOIN provider_profiles p ON p.id=j.provider_id AND p.workspace_id=u.workspace_id AND p.deleted_at IS NULL
        JOIN provider_model_capabilities c ON c.user_id=u.id AND c.provider_revision_id=j.provider_revision_id
      WHERE ((j.project_id IS NULL AND d.owner_id=u.id) OR EXISTS (
          SELECT 1 FROM project_documents pd JOIN scope s ON pd.project_id=s.id WHERE pd.document_id=d.id))
        AND (p.owner_id=u.id OR p.scope='workspace')
        AND COALESCE(c.manual->'tools',c.discovered->'tools')='true'::jsonb
        AND EXISTS (SELECT 1 FROM execution_grants g JOIN users creator ON creator.id=g.created_by AND creator.active
          WHERE g.provider_id=p.id AND g.revision_id=j.provider_revision_id AND g.revoked_at IS NULL
            AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())
            AND (g.job_id IS NULL OR (g.job_id=j.id AND g.created_by=u.id)))
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(j.payload->'plugins') pin WHERE NOT EXISTS (
            SELECT 1 FROM plugin_installations i JOIN plugin_packages pkg ON pkg.id=i.package_id
            WHERE $4 AND i.workspace_id=u.workspace_id AND i.id=(pin->>'installation_id')::uuid AND i.state='enabled'
              AND i.grant_revision=(pin->>'grant_revision')::int AND pkg.digest=pin->>'digest'
              AND i.catalog_digest=pin->>'catalog_digest' AND i.prepared_digest IS NOT DISTINCT FROM (pin->>'prepared_digest')))
    ), finished AS (
      UPDATE research_jobs j SET
        status=CASE WHEN EXISTS(SELECT FROM permitted) THEN 'succeeded' ELSE 'failed' END,
        result=(SELECT $3::jsonb FROM permitted),
        error_code=CASE WHEN NOT EXISTS(SELECT FROM permitted) THEN 'access_changed' END,
        error=CASE WHEN NOT EXISTS(SELECT FROM permitted) THEN '发布前资料、模型或插件权限发生变化' END,
        lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
      FROM claim c WHERE j.id=c.id AND j.lease_until>clock_timestamp()
      RETURNING j.id,j.attempts,j.status,j.error_code
    )
    UPDATE research_job_attempts a SET status=f.status,error_code=f.error_code,finished_at=clock_timestamp()
    FROM finished f WHERE a.job_id=f.id AND a.attempt=f.attempts AND a.lease_owner=$2 AND a.finished_at IS NULL RETURNING f.status`,
    [job.id,job.lease_owner,JSON.stringify(output),enabled()]);
    if (edit && finished.rows[0]?.status !== 'succeeded') {
      throw new HttpError(409, 'access_changed', '发布前任务或访问权限发生变化');
    }
    if (job.parent_workflow_id) await checkChildReview(job, client);
    if (job.payload.knowledge) await checkReferences(job, client, true);
  });
}
