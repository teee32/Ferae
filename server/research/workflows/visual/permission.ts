import { authorizeRun, checkRunExpiry, parseRun, requestInProject } from '../../../constraints/approvals.js';
import { enforceConstraints } from '../../../constraints/enforce.js';
import type { PoolClient } from '../../../db.js';
import { HttpError } from '../../../errors.js';
import { lockWriter } from '../../../runs/versions.js';
import type { Scope } from '../../science/evidence.js';
import type { Binding, Command } from './definition.js';
import type { Inputs } from './operations.js';
import { policyHash } from './parent.js';
import type { VisualJob } from './store.js';

type Executor = Extract<Binding, { kind: 'executor' }>;
export type Preview = {
  op: { kind: string };
  binding: Binding | null;
  inputs: Inputs;
  policy: string;
  execution_approval?: { mode: string; request_id?: string };
};

export function executorTarget(project: string, binding: Executor, inputs: Inputs) {
  return {
    project_id: project, tool: binding.tool, version: binding.version, environment: binding.environment,
    kind: binding.output_kind, input_version_ids: inputs.map(i => i.output.version_id),
  };
}

// Only local, manually reviewed executor nodes can request an additional
// permission. Delegations must already have all their grants at admission.
export async function preparePermission(client: PoolClient, job: VisualJob, preview: Preview) {
  const { binding, inputs } = preview;
  if (job.payload.external_client_id || binding?.kind !== 'executor' || binding.approval_id) return;
  await lockWriter(client, job.user_id, job.project_id);
  const target = parseRun(executorTarget(job.project_id, binding, inputs));
  const { approval } = await enforceConstraints(client, target, true);
  if (approval) preview.execution_approval = { mode: approval };
}

const missing = () => new HttpError(403, 'approval_required', '请为当前输入申请并取得项目执行许可');

/** Called with the workflow locked at the exact reviewed operation. Asking
 * never dispatches a child. Checking a permission never consumes its budget. */
export async function reviewPermission(
  scope: Scope, job: VisualJob, preview: Preview,
  command: Extract<Command, { action: 'request_approval' | 'approve' }>,
) {
  const { client, user, projectId } = scope;
  const { binding, execution_approval: permit } = preview;
  if (!permit) {
    if (command.action === 'request_approval' || command.approval_id) throw missing();
    return 'ready';
  }
  if (job.payload.external_client_id || binding?.kind !== 'executor' || binding.approval_id) throw missing();
  if (await policyHash(projectId, client) !== preview.policy) return 'refresh';
  const target = parseRun(executorTarget(projectId, binding, preview.inputs));
  if (command.action === 'request_approval') {
    if (permit.request_id && (await client.query(`SELECT id FROM run_approvals
      WHERE id=$1 AND project_id=$2 AND user_id=$3 AND client_id IS NULL AND operation=$4::jsonb
        AND (status='pending' OR (status='approved' AND expires_at>clock_timestamp() AND used_runs<max_runs))
      FOR SHARE`, [permit.request_id, projectId, user.id, target])).rowCount) return 'requested';
    const request = await requestInProject(scope, target);
    await client.query(`UPDATE research_jobs SET progress=jsonb_set(progress,
      '{preview,execution_approval,request_id}',to_jsonb($2::uuid)),updated_at=clock_timestamp() WHERE id=$1`,
    [job.id, request.id]);
    return 'requested';
  }
  if (!command.approval_id || (permit.request_id && command.approval_id !== permit.request_id)) throw missing();
  const grant = { approval_id: command.approval_id };
  await authorizeRun(client, user.id, target, grant, { previewUses: 1 });
  await checkRunExpiry(client, grant);
  return 'ready';
}
