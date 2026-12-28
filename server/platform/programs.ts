import { db, type PoolClient } from '../db.js';
import { execute } from '../execution/client.js';
import { HttpError } from '../errors.js';
import { trackComponent } from '../plugins/inflight.js';
import { enabled, installation, requirePlugins, type Installation } from '../plugins/store.js';
import type { User } from '../types.js';
import type { ToolOption } from './builtins.js';
import { denied, inputs } from './context.js';
import { selectEnvironment, userEnvironments } from './environments.js';
import { supportsLinuxTool, type ExecutionTool } from './execution/schema.js';
import type { AgentAuthorization, AgentHandle, AgentPin, AgentReport, AgentRequest, AgentSelection } from './orchestration/types.js';
import { pluginDenied, type PlatformGrants } from './plugin-grants.js';

export function kindOf(name?: string) {
  if (!name) return '';
  const ext = name.includes('.') && name.split('.').at(-1)!.toLowerCase();
  return ext && /^[a-z0-9][a-z0-9_+-]{0,31}$/.test(ext) ? ext : 'binary';
}

export async function programOptions(user: User, project: string, installationId?: string): Promise<ToolOption[]> {
  if (!enabled()) return [];
  const { rows } = await db.query<{
    id: string; package_id: string; grant_revision: number; digest: string; slug: string; tools: ExecutionTool[]; grant: NonNullable<PlatformGrants['execution']>;
  }>(`SELECT i.id,i.package_id,i.grant_revision,p.digest,i.slug,p.model->'execution'->'tools' AS tools,i.permissions->'execution' AS grant
    FROM plugin_installations i JOIN plugin_packages p ON p.id=i.package_id AND i.workspace_id=p.workspace_id
    WHERE i.workspace_id=$1 AND i.state='enabled' AND i.permissions ? 'execution'
      AND ($2::uuid IS NULL OR i.id=$2) ORDER BY i.slug`, [user.workspace_id, installationId]);
  if (!rows.length) return [];
  const bindings = await userEnvironments(user, project);
  return rows.flatMap(row => row.tools.filter(t => row.grant.tools.includes(t.name)).flatMap(t =>
    bindings.filter(b => row.grant.environments.includes(b.mode) && (b.mode === 'bubblewrap' || supportsLinuxTool(t))).map(b => ({
      tool: t.name, version: row.digest, environment: b.id,
      installation_id: row.id, package_id: row.package_id, grant_revision: row.grant_revision,
      inputs: t.inputs, outputs: t.outputs, output_kind: kindOf(t.outputs[0]), stdio: t.stdio,
      description: [row.slug, t.runtime, b.mode, t.stdio && 'MCP stdio'].filter(Boolean).join(' · '),
    }))));
}

type Selection = AgentSelection & Partial<AgentAuthorization> & Partial<Pick<AgentRequest, 'assertActive'>>;
type GrantRow = Pick<Installation, 'state' | 'permissions' | 'digest' | 'grant_revision' | 'package_id'>;

// The same grant, scope and pin checks apply during every lease renewal,
// final publication, full package load and remote receipt lookup.
async function verifyProgram(request: Selection, i: GrantRow, tool: ExecutionTool | null | undefined) {
  const { task, user, project_id, client, pin } = request;
  if (!task.environment) throw denied();
  const grant = i.permissions.execution;
  if (i.state !== 'enabled' || !grant || i.digest !== task.version ||
      (pin && (i.grant_revision !== pin.plugin_revision || i.package_id !== pin.package_id ||
        i.digest !== pin.installation_digest))) throw pluginDenied();
  if (!tool || !grant.tools.includes(tool.name) || tool.stdio !== !!task.mcp ||
      (task.output_kind && kindOf(tool.outputs[0]) !== task.output_kind) ||
      (task.edit_version_id && (tool.outputs.length !== 1 || !['md', 'markdown'].includes(kindOf(tool.outputs[0])))) ||
      (!task.share_from?.length && (task.input_version_ids?.length ?? 0) !== tool.inputs.length)) throw denied();
  if (pin?.frontend_sha256 && (
    !i.permissions.domain || i.permissions.frontend?.sha256 !== pin.frontend_sha256 ||
    !i.permissions.frontend.tools.includes(tool.name) || tool.stdio || tool.outputs.length !== 1 ||
    task.edit_version_id || task.share_from?.length || task.output_kind !== kindOf(tool.outputs[0])
  )) throw pluginDenied();
  const environment = await selectEnvironment(user, project_id, task.environment, request.run_id ?? '', grant, tool, client, request.assertActive);
  return { tool, environment };
}

async function authorized(request: Selection) {
  const { task, user } = request;
  requirePlugins(user);
  if (!task.installation_id) throw denied();
  const i = await installation(user, task.installation_id, request.client);
  const tool = i.model.execution?.tools.find(t => t.name === task.tool);
  return { i, ...await verifyProgram(request, i, tool) };
}

export async function pinProgram(request: AgentSelection): Promise<AgentPin> {
  const { i, environment } = await authorized(request);
  // A local launch can affect only ephemeral files. The external adapter
  // deduplicates the full input fingerprint and run ID across reconnects.
  return { installation_digest: i.digest, plugin_revision: i.grant_revision, package_id: i.package_id,
    idempotent: true, external: environment.kind === 'linux' };
}

export async function authorizeProgram(request: AgentAuthorization) {
  const { user, task, client } = request;
  requirePlugins(user);
  if (!task.installation_id) throw denied();
  // Do not pull the package file index, full manifest, skills or MCP catalog
  // over the wire on every heartbeat. A shared row lock still fences grant
  // changes until the current transaction commits, without serializing readers.
  const row = (await (client ?? db).query<GrantRow & { tool: ExecutionTool | null }>(`
    SELECT i.state,i.grant_revision,i.package_id,p.digest,
      i.permissions - 'servers' - 'skills' AS permissions,
      (SELECT data FROM jsonb_array_elements(p.model #> '{execution,tools}') AS tools(data)
        WHERE data->>'name'=$3) AS tool
    FROM plugin_installations i JOIN plugin_packages p ON p.id=i.package_id AND p.workspace_id=i.workspace_id
    WHERE i.workspace_id=$1 AND i.id=$2 AND i.state<>'removed' ${client ? 'FOR SHARE OF i' : ''}`,
  [user.workspace_id, task.installation_id, task.tool])).rows[0];
  if (!row) throw new HttpError(404, 'plugin_not_found', '未找到插件安装');
  return (await verifyProgram(request, row, row.tool)).tool;
}

export async function runProgram(request: AgentRequest, reconcile = false): Promise<AgentReport> {
  const { task } = request;
  const { i, tool, environment } = await authorized(request);
  if (reconcile) {
    if (environment.kind !== 'linux') throw denied();
    try {
      const state = await environment.adapter.status(environment.id, request.run_id);
      if (state === 'running') return { status: 'running' };
      if (state !== 'succeeded') return { status: 'failed', error_code: 'external_' + state, usage: { tool_calls: 1 } };
      // The lease guarantees the same run, pinned package and input versions.
      // A known remote run is never submitted again, even after an upgrade.
      environment.collectOnly = true;
    } catch (error) {
      if (error instanceof HttpError && error.code === 'run_unknown') return { status: 'missing' };
      throw error;
    }
  }
  await request.progress('checking_package');
  const { loadExecutionPackage, executePlugin, limits } = await import('./execution/index.js');
  const files = await loadExecutionPackage(i);
  const selected = await inputs(request, limits.inputBytes);
  if (selected.length !== tool.inputs.length) throw denied();
  const supplied = Object.fromEntries(tool.inputs.map((name, index) => [name, selected[index].bytes]));
  await request.progress(tool.stdio ? 'mcp_stdio' : 'sandbox');
  return trackComponent(i.id, request.signal, async signal => {
    const result = await executePlugin({ files, model: i.model, packageDigest: i.digest, tool: tool.name, inputs: supplied,
      signal, authorize: request.assertActive, environment, mcp: task.mcp });
    const { outputs, ...receipt } = result;
    const execution = { ...receipt, digest: i.digest, version: i.model.version, runtime: tool.runtime,
      inputs: selected.map(({ version }, index) => ({ name: tool.inputs[index], version_id: version.id, sha256: version.sha256 })) };
    const usage = { tool_calls: 1 };
    if (result.exit_code !== 0 || result.mcp?.error) {
      return { status: 'failed', error_code: result.mcp?.error ? 'plugin_tool_error' : 'plugin_nonzero_exit', execution, usage };
    }
    // Only the bounded result is shared with approved downstream tasks.
    // The full diagnostic receipt is always private to the requester.
    const text = result.mcp ? result.mcp.text : result.stdout;
    return { status: 'succeeded', execution, result: text ? { text: Array.from(text).slice(0, 16384).join('') } : {}, outputs, usage };
  });
}

export async function cancelProgram(handle: AgentHandle) {
  if (!handle.pin.external || !handle.task.installation_id) throw denied();
  // Revoked grants must stop publication AND allow cleanup. This server-only
  // operation has exactly one authority: cancel the original run on the
  // immutable owner binding recorded by an outstanding cancellation. No
  // user-supplied path, new work, collection, or result crosses this boundary.
  const binding = (await db.query<{ id: string; target: string; directory: string; mode: string; owner: string; deleted_at: Date | null }>(
    `SELECT e.id,e.target,e.directory,e.mode,e.owner_id AS owner,e.deleted_at FROM agent_tasks t
      JOIN agent_groups g ON g.id=t.group_id JOIN research_environments e
        ON e.id::text=t.spec->>'environment' AND e.project_id=g.project_id AND e.owner_id=g.user_id
      WHERE t.job_id=$1 AND t.group_id=$2 AND g.user_id=$3 AND g.project_id=$4 AND t.cancel_after IS NOT NULL
        AND t.phase IN ('cancelled','failed','unknown') AND t.pin->>'external'='true'
        AND t.spec->>'installation_id'=$5 AND e.id::text=$6`,
    [handle.run_id, handle.group_id, handle.user_id, handle.project_id, handle.task.installation_id, handle.task.environment])).rows[0];
  if (!binding) throw denied();
  const { deleted_at, ...target } = binding;
  if (deleted_at) {
    // Environment deletion clears both fields only after broker cleanup.
    if (!target.target && !target.directory) return;
    throw denied();
  }
  handle.signal.throwIfAborted();
  const { state } = await execute<{ state: string }>({ ...target, agent: true, op: 'cancel', task: handle.run_id });
  if (!['cancelled', 'succeeded', 'failed', 'interrupted'].includes(state))
    throw new HttpError(409, 'cancellation_pending', '执行环境尚未确认取消');
}

export async function recordProgram(client: PoolClient, { task, pin, run_id }: AgentRequest, report: AgentReport) {
  if (!task.installation_id || !report.execution) throw new HttpError(409, 'invalid_receipt', '执行记录和任务不匹配');
  await client.query(`INSERT INTO plugin_execution_receipts(job_id,attempt,installation_id,package_id,grant_revision,tool,environment,report)
    SELECT id,attempts,$2,$3,$4,$5,$6,$7 FROM research_jobs WHERE id=$1`,
  [run_id, task.installation_id, pin.package_id, pin.plugin_revision, task.tool, task.environment, JSON.stringify(report.execution)]);
}
