import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { getProject } from '../access.js';
import { hashToken } from '../auth.js';
import { db, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { inProject } from '../research/science/evidence.js';
import { validTaskJson } from '../research/task-json.js';
import { availableExecutors } from '../runs/bindings.js';
import type { Executor } from '../runs/executor.js';
import type { User } from '../types.js';
import { checkClientExpiry, denied, grantedTools, matchesTool, type Grant, type ToolBinding } from './guard.js';
import { issueSchema } from './schemas.js';

const visible = 'id,project_id,user_id,label,scopes,version_ids,output_kinds,tools,workflows,created_at,expires_at,revoked_at';
export type Principal = { user: User; grant: Grant };
export type Source = 'api' | 'mcp';

export async function audit(
  client: PoolClient | typeof db, grant: Pick<Grant, 'id' | 'user_id'>,
  source: Source | 'session', operation: string, status: string,
  details: { target?: string; inputs?: string[]; hash?: string; actor?: string } = {},
) {
  await client.query(`INSERT INTO external_audit(client_id,actor_id,source,operation,status,input_version_ids,target_id,request_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
  [grant.id, details.actor ?? grant.user_id, source, operation, status, details.inputs ?? [], details.target, details.hash]);
}

export async function availableTools(
  executors: readonly Executor[], userId: string, projectId: string, client?: PoolClient,
): Promise<ToolBinding[]> {
  return (await availableExecutors(executors, userId, projectId, client))
    .map(({ tool, version, environment }) => ({ tool, version, environment }));
}

export async function createClient(user: User, projectId: string, body: unknown, executors: readonly Executor[]) {
  const parsed = issueSchema.safeParse(body);
  if (!parsed.success || !validTaskJson(body))
    throw new HttpError(400, 'invalid_client', '请指定客户端名称、权限和到期时间');
  const { label, expires_at, scopes, version_ids = [], output_kinds = [], tools = [], workflows = [] } = parsed.data;
  if (new Set(scopes).size !== scopes.length || new Set(version_ids).size !== version_ids.length ||
      scopes.includes('run.submit') !== Boolean(tools.length) ||
      (scopes.includes('file.propose') && (!scopes.includes('file.read') || !version_ids.length)) ||
      scopes.includes('workflow.run') !== Boolean(workflows.length) ||
      (scopes.includes('approval.request') && !scopes.includes('run.submit')) ||
      ((scopes.includes('run.submit') || scopes.includes('file.publish')) && (!version_ids.length || !output_kinds.length)))
    throw new HttpError(400, 'invalid_client', '提交任务须指定工具和输入，发布须指定输入和产物类型，请勿重复授权');
  return inProject(user, projectId, true, async ({ client }) => {
    const project = await getProject(user, projectId, true, client);
    if (project.status !== 'active') throw denied();
    const available = tools.length ? await availableExecutors(executors, user.id, projectId, client) : [];
    if (tools.some(tool => !matchesTool(available, tool))) throw denied();
    const pins = available.flatMap(e => e.binding?.environment_id && matchesTool(tools, e)
      ? [[e.tool, e.version, e.environment, e.binding.environment_id.toLowerCase()]] : []);
    const versions = await client.query(`SELECT v.id FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL FOR SHARE OF v`, [projectId, version_ids]);
    if (versions.rowCount !== version_ids.length) throw denied();
    if (workflows.length) {
      const { readDelegated } = await import('./workflows.js');
      const diagrams = await readDelegated(client, user.id, projectId, workflows);
      for (const { visual } of diagrams) {
        if (visual.nodes.some(n=>n.op.kind==='executor') && !scopes.includes('run.submit')) throw denied();
        if (visual.nodes.some(n=>n.op.kind==='version') && !version_ids.length) throw denied();
      }
    }

    // A one-time return to the issuing session. Only a digest is stored.
    const token = 'vrc_' + randomBytes(32).toString('base64url');
    const record = (await client.query(`INSERT INTO external_clients(id,project_id,user_id,label,token_hash,
        scopes,version_ids,output_kinds,tools,expires_at,workflows,executor_pins)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12 WHERE $10::timestamptz>clock_timestamp()
      RETURNING ${visible}`,
    [randomUUID(), projectId, user.id, label, hashToken(token), scopes, version_ids, output_kinds, JSON.stringify(tools),
      expires_at, JSON.stringify(workflows), JSON.stringify(pins)])).rows[0];
    if (!record) throw new HttpError(400, 'invalid_expiry', '到期时间必须晚于当前时间');
    await audit(client, record, 'session', 'issue', 'ok', { inputs: version_ids });
    await checkClientExpiry(client, record.id);
    return { client: record, token };
  });
}

export async function listClients(user: User, projectId: string) {
  const project = await getProject(user, projectId);
  const result = await db.query(`SELECT ${visible} FROM external_clients
    WHERE project_id=$1 AND (user_id=$2 OR $3) ORDER BY created_at DESC`, [projectId, user.id, project.can_manage]);
  return { items: result.rows };
}

export async function revokeClient(user: User, projectId: string, clientId: string) {
  return inProject(user, projectId, false, async ({ client, user: current }) => {
    const project = await getProject(current, projectId, false, client);
    const record = (await client.query(`UPDATE external_clients SET revoked_at=coalesce(revoked_at,clock_timestamp())
      WHERE id=$1 AND project_id=$2 AND (user_id=$3 OR $4) RETURNING id,user_id`,
    [clientId, projectId, current.id, project.can_manage])).rows[0];
    if (!record) throw denied();
    await audit(client, record, 'session', 'revoke', 'ok', { actor: current.id });
    return { ok: true };
  });
}

export async function listAudit(user: User, projectId: string, clientId: string, before?: string) {
  const project = await getProject(user, projectId);
  const record = await db.query(`SELECT id FROM external_clients WHERE id=$1 AND project_id=$2
    AND (user_id=$3 OR $4)`, [clientId, projectId, user.id, project.can_manage]);
  if (!record.rowCount) throw denied();
  if (before !== undefined && (typeof before !== 'string' || !/^[1-9][0-9]{0,18}$/.test(before) || BigInt(before) > 9223372036854775807n))
    throw new HttpError(400, 'invalid_cursor', '审计游标无效');
  const result = await db.query(`SELECT id::text AS id,client_id,actor_id,source,operation,status,
      input_version_ids,target_id,request_hash,created_at FROM external_audit
    WHERE client_id=$1 AND ($2::bigint IS NULL OR id<$2) ORDER BY external_audit.id DESC LIMIT 100`, [clientId, before]);
  return { items: result.rows };
}

const invalid = () => new HttpError(401, 'external_auth_required', '需要有效的外部客户端令牌');
export async function authenticateExternal(request: FastifyRequest): Promise<Principal> {
  const token = /^Bearer (vrc_[a-zA-Z0-9_-]{43})$/i.exec(request.headers.authorization ?? '')?.[1];
  if (!token || request.headers.cookie !== undefined) throw invalid();
  const row = (await db.query<Grant & Pick<User, 'workspace_id' | 'role'> & { user_name: string }>(`SELECT c.id,c.user_id,c.project_id,c.scopes,
    c.version_ids,c.output_kinds,${grantedTools},c.workflows,u.workspace_id,u.name AS user_name,u.role
    FROM external_clients c JOIN users u ON u.id=c.user_id AND u.active
    JOIN projects p ON p.id=c.project_id AND p.workspace_id=u.workspace_id AND p.status='active'
    WHERE c.token_hash=$1 AND c.revoked_at IS NULL AND c.expires_at>clock_timestamp()`, [hashToken(token)])).rows[0];
  if (!row) throw invalid();
  const user = { id: row.user_id, workspace_id: row.workspace_id, name: row.user_name, role: row.role };
  await getProject(user, row.project_id, true);
  return { user, grant: row };
}
