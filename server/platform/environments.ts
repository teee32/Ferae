import { feraeSetting } from '../environment.js';
import { z } from 'zod';
import type { PoolClient } from '../db.js';
import { db } from '../db.js';
import { enabled, invalid, unavailable, type Installation } from '../plugins/store.js';
import { readingEnvironment } from '../execution/reading.js';
import type { User } from '../types.js';
import type { EnvironmentProbe, ExecutionTool, PluginEnvironment } from './execution/index.js';
import { supportsLinuxTool } from './execution/schema.js';
import type { PlatformGrants } from './plugin-grants.js';

type Remote = Extract<PluginEnvironment, { kind: 'linux' }>;
type Mode = Remote['requireMode'];
async function remoteModes(existingRun = false): Promise<Mode[]> {
  // A socket is a transport prerequisite, not a grant. Hide unconfigured
  // bindings and refuse new pins. An already dispatched job still needs
  // reconciliation after a broker outage, under the same policy and ACL.
  if (!existingRun && !feraeSetting('EXECUTION_SOCKET')?.trim()) return [];
  const modes = feraeSetting('PLUGIN_REMOTE_MODES');
  if (!enabled() || !modes) return [];
  const selected = modes.split(',').map(s => s.trim());
  return (['workspace', 'container', 'vm'] as const).filter(mode => selected.includes(mode));
}

let cached: { until: number; result: Promise<EnvironmentProbe> } | undefined;
async function local() {
  if (!enabled() || feraeSetting('PLUGIN_SANDBOX') !== 'bubblewrap') return;
  if (!cached || cached.until < Date.now()) {
    cached = { until: Date.now() + 30_000, result: import('./execution/index.js').then(m => m.probePluginEnvironment()) };
  }
  return cached.result;
}

export async function executionCapabilities() {
  const [probe, modes] = await Promise.all([local(), remoteModes()]);
  const environments = [...(probe?.available ? ['bubblewrap' as const] : []), ...modes];
  return {
    l2: environments.length > 0, environments, programs: probe?.programs ?? [],
    runner: environments[0] ?? (probe ? 'unavailable' : 'not_configured'),
  };
}

function program(tool: ExecutionTool) { return tool.runtime === 'cli' ? tool.entry : tool.runtime; }
export async function verifyExecutionGrant(i: Installation, grant: NonNullable<PlatformGrants['execution']>) {
  const caps = await executionCapabilities();
  if (grant.environments.some(e => !caps.environments.includes(e))) throw unavailable();
  if (new Set(grant.tools).size !== grant.tools.length || new Set(grant.environments).size !== grant.environments.length) {
    throw invalid('执行授权不能含重复项');
  }
  for (const name of grant.tools) {
    const tool = i.model.execution?.tools.find(t => t.name === name);
    if (!tool) throw invalid('执行授权包含未知工具');
    if (!supportsLinuxTool(tool) && !grant.environments.includes('bubblewrap')) {
      throw invalid('MCP stdio、Shell 和本地命令需要本机离线沙箱');
    }
    if (grant.environments.includes('bubblewrap') && !caps.programs.includes(program(tool))) throw unavailable();
  }
}

export async function userEnvironments(user: User, project: string) {
  const caps = await executionCapabilities();
  const modes = caps.environments.filter(e => e !== 'bubblewrap');
  const environments = modes.length === 0 ? [] : (await db.query<{ id: string; mode: Mode }>(
    `SELECT id,mode FROM research_environments WHERE owner_id=$1 AND project_id=$2
      AND deleted_at IS NULL AND mode=ANY($3::text[]) ORDER BY id`, [user.id, project, modes],
  )).rows;
  return [...(caps.environments.includes('bubblewrap') ? [{ id: 'bubblewrap', mode: 'bubblewrap' as const }] : []), ...environments];
}

export async function selectEnvironment(
  user: User, project: string, selection: string, run: string,
  grant: NonNullable<PlatformGrants['execution']>, tool: ExecutionTool, client?: PoolClient,
  beforeSend?: () => Promise<void>,
): Promise<PluginEnvironment> {
  if (selection === 'bubblewrap') {
    if (!grant.environments.includes(selection) || feraeSetting('PLUGIN_SANDBOX') !== 'bubblewrap') throw unavailable();
    // At admission check the probe. During a lease or transaction, never
    // launch a subprocess from a DB lock. Every real run enforces the policy.
    if (!client) {
      const probe = await local();
      if (!probe?.available || !probe.programs.includes(program(tool))) throw unavailable();
    }
    return { kind: 'bubblewrap' };
  }
  if (!supportsLinuxTool(tool) || !z.uuid().safeParse(selection).success) throw unavailable();
  const modes = (await remoteModes(!!run)).filter(mode => grant.environments.includes(mode));
  if (!modes.length) throw unavailable();
  const row = (await (client ?? db).query<{ mode: Mode }>(
    `SELECT mode FROM research_environments WHERE id=$1 AND owner_id=$2 AND project_id=$3
      AND deleted_at IS NULL AND mode=ANY($4::text[]) FOR SHARE`, [selection, user.id, project, modes],
  )).rows[0];
  if (!row) throw unavailable();
  return { kind: 'linux', adapter: readingEnvironment(user, project, selection, beforeSend), id: selection, run_id: run, requireMode: row.mode };
}
