import { authorizeRun, type ApprovalOperation } from '../constraints/approvals.js';
import { enforceConstraints } from '../constraints/enforce.js';
import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { Target, Version } from '../runs/versions.js';
import { builtinDefaults } from './builtins.js';
import { denied, inputIds } from './context.js';
import type { AgentAuthorization, AgentPin, TaskSpec } from './orchestration/types.js';

/** Use server pins for policy scope. The operation contains no instructions,
 * credentials, command arguments or private model endpoint. */
function operation(target: Target, task: TaskSpec, pin: AgentPin): ApprovalOperation {
  const input: ApprovalOperation = {
    ...target, tool: task.model_tools ? 'model.agent' : task.tool ?? task.kind,
    environment: task.provider_id ?? task.environment ?? builtinDefaults.environment,
    version: pin.provider_revision_id ?? task.version ?? builtinDefaults.version,
  };
  if (task.approval_id) {
    if (task.installation_id) {
      if (!pin.package_id || !pin.plugin_revision || pin.installation_digest !== task.version) throw denied();
      input.agent = { kind: 'plugin', installation_id: task.installation_id,
        package_id: pin.package_id, grant_revision: pin.plugin_revision };
    } else input.agent = { kind: 'builtin' };
  }
  return input;
}

async function check(client: PoolClient, input: ApprovalOperation, planning = false) {
  const { approval } = await enforceConstraints(client, input, true, undefined, planning ? 'planning' : 'operation');
  if (approval) throw new HttpError(403, 'approval_required',
    '当前项目要求执行审批。请为固定输入、单份新产物的工具绑定 approval_id，其他节点不能使用该批准。');
}

/** Evaluate each actual output kind before dispatch. Shared inputs become
 * immutable version IDs only once the corresponding parent has succeeded. */
export async function authorizeAgentTask(request: AgentAuthorization, kinds: string[], base?: Version) {
  const { client, user, project_id, task, pin, upstream, run_id } = request;
  if (!client) throw denied();
  const input_version_ids = inputIds({ task, upstream: upstream ?? [] });
  const target: Target = {
    project_id, artifact_id: base?.artifact_id ?? null, expected_version_id: base?.id ?? null,
    input_version_ids, kind: base?.kind ?? kinds[0] ?? 'text',
  };
  if (task.approval_id) {
    if (kinds.length !== 1 || !kinds[0] || base || task.share_from?.length || task.mcp || !input_version_ids.length)
      throw new HttpError(400, 'invalid_agent_approval', '执行审批要求固定输入和单份新产物');
    // The pending ledger row is authoritative across a crash or a lost
    // acknowledgement. A definitive failure followed by retry is a new use.
    const stage = request.reserveOperation ? 'admit' : (await client.query(
      `SELECT 1 FROM task_steps WHERE job_id=$1 AND seq=1 AND status='started' AND pins->>'approval_id'=$2`,
      [run_id, task.approval_id],
    )).rowCount ? 'dispatch' : { previewUses: 1 };
    await authorizeRun(client, user.id, operation(target, task, pin), task, stage);
    return;
  }
  for (const kind of new Set(base || !kinds.length ? [target.kind] : kinds)) {
    await check(client, operation({ ...target, kind }, task, pin), !!task.share_from?.length && !upstream);
  }
  // The model may select a subset. Every advertised capability must be
  // authorized before sending any part of its context to the provider.
  for (const tool of task.model_tools ?? []) {
    const stats = tool === 'csv.stats';
    await check(client, { ...target, tool, ...builtinDefaults, kind: stats ? 'json' : 'text',
      input_version_ids: stats ? task.input_version_ids! : [] });
  }
}

/** Derive the tool and grant from the recorded task even for a later human
 * merge or an additional output that cannot occupy work_versions.run_id. */
export async function authorizeAgentPublication(client: PoolClient, run: string, draft: Version) {
  const saved = (await client.query<{ spec: TaskSpec; pin: AgentPin }>(
    'SELECT spec,pin FROM agent_tasks WHERE job_id=$1', [run],
  )).rows[0];
  if (!saved) throw denied();
  const input = operation({
    project_id: draft.project_id, kind: draft.kind, artifact_id: draft.parent_id ? draft.artifact_id : null,
    expected_version_id: draft.parent_id, input_version_ids: draft.input_version_ids,
  }, saved.spec, saved.pin);
  await authorizeRun(client, draft.author_id, input, saved.spec, 'publish', draft.id);
}
