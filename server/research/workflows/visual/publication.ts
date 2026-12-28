import { HttpError } from '../../../errors.js';
import { checkClientExpiry, denied, lockWorkflow } from '../../../external/guard.js';
import { beginVersion, insertChunk, seal } from '../../../runs/versions.js';
import type { User } from '../../../types.js';
import { inProject } from '../../science/evidence.js';
import { digest } from '../../text.js';
import { checkPlanFiles } from '../files.js';
import { approved } from './control.js';
import type { Output } from './operations.js';
import { checkParentDeadline, lockParent, policyHash } from './parent.js';
import type { VisualJob } from './store.js';
import { checkReferences, lockReferences } from '../../../knowledge/references.js';

export interface Publication { output: Output; policy: string; node: string; operation: string }

export async function finishDiagram(
  user: User, job: VisualJob, artifacts: unknown[], publication?: Publication,
) {
  await inProject(user, job.project_id, !!publication, async scope => {
    const { client } = scope;
    const deadline = await lockParent(client, job, user.id, job.project_id);
    if (job.payload.external_client_id) {
      if (publication) throw denied();
      await lockWorkflow(client,job.payload.external_client_id,user.id,job.project_id,job.payload);
    }
    await checkPlanFiles(client, user, job.project_id, job.payload.files);
    const knowledge = job.payload.visual.nodes.some(n => n.op.kind === 'knowledge');
    if (knowledge) await lockReferences(job, scope);
    let published;
    if (publication) {
      const files = Object.values(job.payload.files);
      if (files.length) {
        // A report shared with this project must never derive from a private
        // descendant. Require direct links at final publication.
        const permitted = await client.query(`SELECT r.id FROM project_documents pd
          JOIN document_revisions r ON r.document_id=pd.document_id
          WHERE pd.project_id=$1 AND r.id=ANY($2::uuid[]) FOR SHARE OF r,pd`,
        [job.project_id, files.map(f => f.revision_id)]);
        if (permitted.rowCount !== new Set(files.map(f => f.revision_id)).size) {
          throw new HttpError(403, 'workflow_file_denied', '公开报告需要本项目直接共享的资料');
        }
      }
      const bytes = Buffer.from(publication.output.report!);
      const sha256 = digest(bytes);
      const draft = await beginVersion(client, user.id, {
        project_id: job.project_id, kind: 'workflow-report', artifact_id: null, expected_version_id: null,
        input_version_ids: publication.output.versions ?? [],
      }, { byte_size: bytes.length, sha256 }, { run: job.id });
      await insertChunk(client, draft.id, 0, sha256, bytes);
      // seal rechecks current constraints and holds the policy lock through commit.
      const version = await seal(client, draft, true);
      if (await policyHash(job.project_id, client) !== publication.policy) {
        throw new HttpError(409, 'approval_changed', '审批或项目约束已变化，请重新确认');
      }
      published = { artifact_id: version.artifact_id, version_id: version.id };
    }
    // The public file, terminal state and attempt close all commit together.
    const done = await client.query(`UPDATE research_jobs SET status='succeeded',result=$3,
      progress='{"stage":"succeeded"}',lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
      WHERE id=$1 AND lease_owner=$2 AND status='running' AND NOT cancel_requested AND lease_until>clock_timestamp()`,
    [job.id, job.lease_owner, { artifacts, published }]);
    if (!done.rowCount) throw new HttpError(409, 'job_cancelled', '运行已取消或租约失效');
    await client.query(`UPDATE research_job_attempts SET status='succeeded',finished_at=clock_timestamp()
      WHERE job_id=$1 AND lease_owner=$2 AND finished_at IS NULL`, [job.id, job.lease_owner]);
    // Even the final attempt update can wait. The locks still protect all
    // identities, but none of them stop the clock. Throwing here rolls back
    // the file, head, terminal event and attempt as one unit.
    if (knowledge) await checkReferences(job, client, true);
    if (job.payload.external_client_id) await checkClientExpiry(client, job.payload.external_client_id);
    if (publication && !await approved(job, publication.node, publication.operation, client)) {
      throw new HttpError(409, 'approval_changed', '发布审批已失效，请重新确认');
    }
    await checkParentDeadline(client, deadline);
  });
}
