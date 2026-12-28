import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { Installation } from '../plugins/store.js';
import { canonicalJson, digest } from '../research/text.js';
import type { User } from '../types.js';
import { text } from '../validation.js';
import { actOnGroup, createGroup, readGroup, type AgentGroup, type AgentHost } from './orchestration/index.js';
import { wakeAgentWorkers } from './orchestration/worker.js';
import { pluginDenied } from './plugin-grants.js';
import { kindOf, programOptions } from './programs.js';
import { pinnedVersion } from './versions.js';

export interface FrontendIdentity { id: string; package_id: string; grant_revision: number; sha256: string }
type Check = (client: PoolClient) => Promise<{ inputs: string[]; outputs: string[] }>;
type Binding = { tool: string; environment: string; version: string };
type Target = Binding & { kind: string; base_id: string | null; input_version_ids: string[] };

const media = new Map(Object.entries({
  md: 'text/markdown', markdown: 'text/markdown', draft: 'text/markdown', csv: 'text/csv',
  svg: 'image/svg+xml', json: 'application/json', txt: 'text/plain', text: 'text/plain',
}));
export const denied = () => new HttpError(403, 'plugin_capability_denied', '此界面未获授权使用该版本、格式或工具');
export function permitted(kind: string, allowed: string[]) {
  if (!allowed.includes(media.get(kind) ?? '')) throw denied();
}

/** Binding names never cross installations. A bundled program reserves its
 * name even when it loses execution rights, so it cannot fall back to a
 * trusted tool of the same name. The Worker protocol returns one artifact. */
export function bundledTools(i: Installation) {
  const names = new Set<string>(), granted = new Set<string>();
  for (const tool of i.model.execution?.tools ?? []) {
    names.add(tool.name);
    if (i.permissions.frontend?.tools.includes(tool.name) && i.permissions.execution?.tools.includes(tool.name)
      && !tool.stdio && tool.outputs.length === 1
      && i.model.domain?.outputs.includes(media.get(kindOf(tool.outputs[0])) ?? '')) granted.add(tool.name);
  }
  return { names, granted };
}

export async function programBindings(user: User, project: string, i: Installation, granted: Set<string>): Promise<Binding[]> {
  if (!granted.size) return [];
  return (await programOptions(user, project, i.id)).filter(t => t.version === i.digest && granted.has(t.tool))
    .map(({ tool, environment, version }) => ({ tool, environment, version }));
}

// Never return private task text, diagnostics or other group members to a Worker.
function observe(group: AgentGroup, run: string) {
  const task = group.tasks.find(t => t.run_id === run);
  if (!task) throw denied();
  const result = task.result;
  return { run: {
    id: run, project_id: group.project_id, event_cursor: group.event_cursor, status: task.status, stage: task.stage,
    error_code: task.error_code, result: result?.version_id && result.artifact_id
      ? { version_id: result.version_id, artifact_id: result.artifact_id } : null,
  } };
}

// A client-supplied agent run ID or matching tool name cannot manufacture
// a Worker grant. Only this host adapter may add the private frontend pin.
export async function submitProgram(
  host: AgentHost, user: User, project: string, pin: FrontendIdentity, request: Target, key: unknown, check: Check,
) {
  if (request.base_id !== null) throw denied();
  const scoped: AgentHost = {
    ...host,
    async pin(selection) {
      const binding = await host.pin(selection);
      if (binding.plugin_revision !== pin.grant_revision || binding.package_id !== pin.package_id) throw pluginDenied();
      return { ...binding, frontend_sha256: pin.sha256 };
    },
    async authorize(selection) {
      const client = selection.client;
      if (!client) throw pluginDenied();
      const { inputs, outputs } = await check(client);
      permitted(request.kind, outputs);
      for (const id of request.input_version_ids) permitted((await pinnedVersion(client, project, id)).kind, inputs);
      await host.authorize(selection);
    },
  };
  const goal = '工作台 · ' + request.tool;
  const token = digest(canonicalJson(['frontend', project, pin, text(key, 'Idempotency-Key')]));
  const group = await createGroup(scoped, user, project, {
    goal, max_concurrency: 1, tasks: [{ kind: 'tool', key: 'program', goal, installation_id: pin.id,
      tool: request.tool, version: request.version, environment: request.environment, output_kind: request.kind,
      input_version_ids: request.input_version_ids }],
  }, token);
  wakeAgentWorkers();
  const run = group.tasks.find(t => t.key === 'program')?.run_id;
  if (!run) throw denied();
  const result = await observeProgram(host, user, project, pin, run, false, check);
  if (!result) throw denied();
  return result;
}

export async function observeProgram(
  host: AgentHost, user: User, project: string, pin: FrontendIdentity, run: string, cancel: boolean, check: Check,
) {
  const row = (await db.query<{ group_id: string; task_key: string }>(`SELECT t.group_id,t.task_key
    FROM agent_tasks t JOIN agent_groups g ON t.group_id=g.id
    WHERE t.job_id=$1 AND g.user_id=$2 AND g.project_id=$3 AND t.spec->>'installation_id'=$4
      AND t.pin->>'package_id'=$5 AND t.pin->>'plugin_revision'=$6 AND t.pin->>'frontend_sha256'=$7`,
  [run, user.id, project, pin.id, pin.package_id, String(pin.grant_revision), pin.sha256])).rows[0];
  if (!row) return;
  let group = await readGroup(user, row.group_id);
  const task = group.tasks.find(t => t.run_id === run);
  if (!task) throw denied();
  if (cancel && !['succeeded', 'failed', 'cancelled'].includes(task.status)) {
    group = await actOnGroup(host, user, row.group_id, {
      action: 'cancel', task_key: row.task_key, revision: group.revision,
    }, async client => { await check(client); });
    wakeAgentWorkers();
  }
  await transaction(check);
  return observe(group, run);
}
