import { db, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest } from '../research/text.js';
import { uuid } from '../validation.js';
import type { Executor } from './executor.js';

// Different personal connections may deliberately use the same tool label.
// A global adapter and a personal one must never compete for the same job.
export function checkBindings(executors: readonly Executor[]) {
  const scopes = new Map<string, Set<string>>();
  for (const { tool, version, environment, binding } of executors) {
    const key = JSON.stringify([tool, version, environment]);
    const seen = scopes.get(key) ?? new Set<string>();
    const identity = binding ? JSON.stringify([uuid(binding.user_id), uuid(binding.project_id)]).toLowerCase() : '*';
    if (seen.has('*') || seen.has(identity) || (!binding && seen.size)) throw new Error('Duplicate executor binding');
    seen.add(identity);
    scopes.set(key, seen);
  }
}

export function availableTo(executor: Executor, userId: string, projectId?: string) {
  const { binding } = executor;
  if (binding && (binding.user_id.toLowerCase() !== userId.toLowerCase() ||
      binding.project_id.toLowerCase() !== projectId?.toLowerCase())) return false;
  return executor.enabled();
}

// A restart may add a new deployment, but never silently change the meaning
// of an existing project approval, client scope or reconciliation receipt.
export async function registerBindings(executors: readonly Executor[], client?: PoolClient) {
  checkBindings(executors);
  const records = executors.flatMap(({ binding, tool, version, environment }) => {
    if (!binding?.environment_id) return [];
    const id = uuid(binding.environment_id).toLowerCase();
    return [{
      tool, version, environment, user_id: binding.user_id, project_id: binding.project_id,
      environment_id: id, configuration_hash: binding.configuration_hash ?? digest(id),
    }];
  });
  if (!records.length) return false;
  // Missing accounts/projects do not create grants. The connection itself
  // may be attached later; its ownership is checked again on every use.
  const inserted = await (client ?? db).query(`INSERT INTO executor_bindings(user_id,project_id,tool,version,environment,environment_id,configuration_hash)
    SELECT b.user_id,b.project_id,b.tool,b.version,b.environment,b.environment_id,b.configuration_hash
    FROM jsonb_populate_recordset(NULL::executor_bindings,$1) b
    JOIN users u ON u.id=b.user_id JOIN projects p ON p.id=b.project_id AND p.workspace_id=u.workspace_id
    ORDER BY b.user_id,b.project_id,b.tool,b.version,b.environment ON CONFLICT DO NOTHING`, [JSON.stringify(records)]);
  return Boolean(inserted.rowCount);
}

/** Only the server sees personal environment IDs. A public alias conveys no access. */
export async function availableExecutors(
  executors: readonly Executor[],
  user: string,
  project?: string,
  client?: PoolClient,
) {
  const scoped = executors.filter(e => availableTo(e, user, project));
  if (!project || !scoped.length) return scoped;
  const lookup = () => (client ?? db).query<{
    id: string | null; tool: string; version: string; environment: string; configuration_hash: string;
  }>(
    `SELECT e.id,b.tool,b.version,b.environment,b.configuration_hash FROM executor_bindings b
      LEFT JOIN research_environments e ON b.user_id=e.owner_id AND b.project_id=e.project_id
        AND b.environment_id=e.id AND e.deleted_at IS NULL
      WHERE b.user_id=$1 AND b.project_id=$2`, [user, project],
  );
  const label = (e: Pick<Executor, 'tool' | 'version' | 'environment'>) =>
    JSON.stringify([e.tool, e.version, e.environment]);
  const load = async () => new Map((await lookup()).rows.map(r => [label(r), r]));
  let labels = await load();
  // Some hosts create their project *after* starting the server. Only a
  // trusted configured adapter can reserve a previously unused name.
  const missing = scoped.filter(e => e.binding?.environment_id && !labels.has(label(e)));
  if (missing.length) {
    await registerBindings(missing, client);
    labels = await load();
  }
  const available = scoped.filter(e => {
    const row = labels.get(label(e));
    const id = e.binding?.environment_id?.toLowerCase();
    if (!id) return !row;
    return row?.id === id && row.configuration_hash === (e.binding?.configuration_hash ?? digest(id));
  });
  if (!client) return available;
  // Bindings are append-only. Lock only their live connections for the
  // current write, without holding a database connection during remote IO.
  const ids = available.flatMap(e => e.binding?.environment_id ?? []);
  if (!ids.length) return available;
  const { rows } = await client.query<{id: string}>(
    `SELECT id FROM research_environments WHERE owner_id=$1 AND project_id=$2 AND id=ANY($3::uuid[])
      AND deleted_at IS NULL ORDER BY id FOR SHARE`, [user, project, ids]);
  const live = new Set(rows.map(row => row.id));
  return available.filter(e => !e.binding?.environment_id || live.has(e.binding.environment_id.toLowerCase()));
}

export async function lockExecutor(client: PoolClient, executor: Executor | undefined, user: string, project: string) {
  // Global adapters need no extra lookup. Admission checks for a reserved
  // alias atomically in the INSERT and the run retains that identity.
  if (!executor || (executor.binding?.environment_id
    ? !(await availableExecutors([executor], user, project, client)).length
    : !availableTo(executor, user, project)))
    throw new HttpError(409, 'tool_unavailable', '所需工具版本或环境不可用');
  return executor;
}
