import { getProject } from '../access.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { checkText } from './privacy.js';
import { conflict, invalid, missing, parse, stale, configure, createAgent, editAgent, type Agent, type Settings } from './schema.js';

export type Reader = PoolClient | typeof db;
export const disabled: Settings = {
  enabled: false, auto_capture: false, background: false, learn_from_tasks: false,
  across_projects: false, include_shared: false, version: 0, token_budget: 512, provider_revision_ids: [],
};
const columns = 'version,enabled,auto_capture,background,learn_from_tasks,across_projects,include_shared,token_budget,provider_revision_ids';
const publicAgent = 'id,name,role,template_key,template_version,version,created_at,updated_at';

export async function active(client: Reader, user: User, lock = true) {
  const { rows } = await client.query<User>(`SELECT id,workspace_id,role,name FROM users
    WHERE id=$1 AND workspace_id=$2 AND active ` + (lock ? 'FOR SHARE' : ''), [user.id, user.workspace_id]);
  if (!rows.length) throw new HttpError(403, 'ACCESS_REVOKED', '账号已不可用');
  return rows[0];
}

export async function project(client: Reader, user: User, projectId: string, write = false, lock = true) {
  if (lock) {
    await client.query('SELECT id FROM projects WHERE id=$1 AND workspace_id=$2 FOR SHARE', [projectId, user.workspace_id]);
    await client.query('SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE', [projectId, user.id]);
  }
  const p = await getProject(user, projectId, write, client);
  if (p.status !== 'active') throw missing();
  return p;
}

export async function persona(client: Reader, user: User, agentId: string, lock: 'read' | 'write' | 'none' = 'read') {
  const { rows } = await client.query<Agent>(`SELECT ${publicAgent} FROM memory_agents
    WHERE id=$1 AND user_id=$2 AND workspace_id=$3 AND deleted_at IS NULL
    ${lock === 'write' ? 'FOR UPDATE' : lock === 'read' ? 'FOR SHARE' : ''}`, [agentId, user.id, user.workspace_id]);
  if (!rows.length) throw missing();
  return rows[0];
}

export async function scope(client: Reader, user: User, projectId?: string | null, agentId?: string | null, lock = true) {
  const actor = await active(client, user, lock);
  if (projectId) await project(client, actor, projectId, false, lock);
  if (agentId) await persona(client, actor, agentId, lock ? 'read' : 'none');
  return actor;
}

export async function preferences(user: User, client: Reader = db, lock = false) {
  const { rows } = await client.query<Settings>(`SELECT ${columns} FROM memory_settings
    WHERE user_id=$1 AND workspace_id=$2 ` + (lock ? 'FOR SHARE' : ''), [user.id, user.workspace_id]);
  return rows[0] ?? disabled;
}

// The memory consent list contains immutable provider revision IDs only.
// This authorizes a data destination, never use of the underlying credential.
export async function destinations(client: Reader, user: User, ids: string[], shared = false) {
  if (!ids.length) return;
  const { rows } = await client.query<{ id: string; provider_id: string; purpose: string }>(`
    SELECT r.id,r.provider_id,r.purpose FROM provider_revisions r JOIN provider_profiles p ON p.id=r.provider_id
    WHERE r.id=ANY($1) AND p.workspace_id=$2 AND (p.scope='workspace' OR (NOT $4 AND p.owner_id=$3))
      AND p.deleted_at IS NULL ORDER BY p.id,r.id FOR SHARE OF p,r`, [ids, user.workspace_id, user.id, shared]);
  if (rows.length !== ids.length) throw stale();
  return rows;
}

export async function changeSettings(user: User, raw: unknown) {
  const { expected_version, ...patch } = parse(configure, raw);
  if (!Object.keys(patch).length) throw invalid();
  return transaction(async client => {
    await active(client, user);
    const current = await preferences(user, client);
    if (expected_version !== current.version) throw conflict();
    const next = { ...current, ...patch };
    if (patch.provider_revision_ids) await destinations(client, user, patch.provider_revision_ids);
    const values = [user.id, user.workspace_id, expected_version + 1, next.enabled, next.auto_capture, next.background,
      next.learn_from_tasks, next.across_projects, next.include_shared, next.token_budget, next.provider_revision_ids];
    const { rows } = await client.query<Settings>(expected_version === 0
      ? `INSERT INTO memory_settings(user_id,workspace_id,${columns}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          ON CONFLICT DO NOTHING RETURNING ${columns}`
      : `UPDATE memory_settings SET version=$3,enabled=$4,auto_capture=$5,background=$6,learn_from_tasks=$7,
          across_projects=$8,include_shared=$9,token_budget=$10,provider_revision_ids=$11,updated_at=clock_timestamp()
          WHERE user_id=$1 AND workspace_id=$2 AND version=$3-1 RETURNING ${columns}`, values);
    if (!rows.length) throw conflict();
    return rows[0];
  });
}

export async function agents(user: User, client: Reader = db) {
  const { rows } = await client.query<Agent>(`SELECT ${publicAgent} FROM memory_agents
    WHERE user_id=$1 AND workspace_id=$2 AND deleted_at IS NULL ORDER BY created_at DESC,id`, [user.id, user.workspace_id]);
  return rows;
}

export async function newAgent(user: User, raw: unknown) {
  const input = parse(createAgent, raw);
  return transaction(async client => {
    await active(client, user);
    const prior = input.copy_from && await persona(client, user, input.copy_from.id);
    if (prior && prior.version !== input.copy_from?.version) throw conflict();
    const role = input.role ?? prior?.role ?? 'assistant';
    const key = input.template_key ?? prior?.template_key;
    const rev = input.template_version ?? prior?.template_version;
    if (rev && !key) throw invalid();
    checkText(input.name, role, key, rev);
    const { rows } = await client.query<Agent>(`INSERT INTO memory_agents
      (user_id,workspace_id,name,role,template_key,template_version) VALUES ($1,$2,$3,$4,$5,$6)
      RETURNING ${publicAgent}`, [user.id, user.workspace_id, input.name, role, key, rev]);
    return rows[0];
  });
}

export async function updateAgent(user: User, agentId: string, raw: unknown) {
  const { expected_version, ...input } = parse(editAgent, raw);
  if (!Object.keys(input).length) throw invalid();
  return transaction(async client => {
    await active(client, user);
    const prior = await persona(client, user, agentId, 'write');
    if (prior.version !== expected_version) throw conflict();
    const next = { ...prior, ...input };
    if (next.template_version && !next.template_key) throw invalid();
    checkText(next.name, next.role, next.template_key, next.template_version);
    const { rows } = await client.query<Agent>(`UPDATE memory_agents SET name=$2,role=$3,template_key=$4,template_version=$5,
      version=version+1,updated_at=clock_timestamp() WHERE id=$1 RETURNING ${publicAgent}`,
    [agentId, next.name, next.role, next.template_key, next.template_version]);
    return rows[0];
  });
}
