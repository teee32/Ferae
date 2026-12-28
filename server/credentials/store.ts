import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { db, type PoolClient } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { allowedModelOrigins } from '../model-origins.js';
import type { User } from '../types.js';

export type Ciphertext = { version: 1; iv: string; ciphertext: string; tag?: string };
export type Vault = { id: string; workspace_id: string; owner_id: string; name: string; scope: 'personal' | 'workspace'; version: number; role: string; can_manage: boolean; can_decrypt: boolean };
export type Profile = { id: string; workspace_id: string; owner_id: string; vault_id: string; name: string; scope: 'personal' | 'workspace'; revision_id: string; protocol: 'openai' | 'openai-responses' | 'anthropic' | 'ollama'; base_url: string; model: string; purpose: 'chat' | 'embedding'; secret?: Ciphertext; created_at: string };
export const temporaryKeys = new Map<string, { key: string; expires: number }>();

export async function userById(id: string): Promise<User> {
  const user = (await db.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active=true', [id])).rows[0];
  if (!user) throw new HttpError(401, 'authentication_required', '请重新登录');
  return user;
}

export async function getVault(user: User, id: string, permission: 'decrypt' | 'manage' = 'decrypt', client: PoolClient | typeof db = db): Promise<Vault> {
  const vault = (await client.query<Vault>(`SELECT v.*, CASE WHEN v.owner_id=$2 THEN 'owner' ELSE m.role END AS role,
    (v.owner_id=$2 OR m.role='manager') AS can_manage,
    (v.owner_id=$2 OR m.user_id IS NOT NULL) AS can_decrypt
    FROM vaults v LEFT JOIN vault_members m ON m.vault_id=v.id AND m.user_id=$2
    WHERE v.id=$1 AND v.workspace_id=$3 AND (v.owner_id=$2 OR m.user_id IS NOT NULL)`, [id, user.id, user.workspace_id])).rows[0];
  if (!vault || (permission === 'manage' && !vault.can_manage)) throw new HttpError(404, 'vault_not_found', '保险箱不存在或无权访问');
  return vault;
}

export async function getProfile(user: User, id: string, revisionId?: string): Promise<Profile> {
  const profile = (await db.query<Profile>(`SELECT p.id,p.workspace_id,p.owner_id,p.vault_id,p.name,p.scope,p.created_at,
    r.id AS revision_id,r.protocol,r.base_url,r.model,r.purpose,r.secret
    FROM provider_profiles p JOIN provider_revisions r ON r.provider_id=p.id AND r.id=COALESCE($3::uuid,p.current_revision_id)
    WHERE p.id=$1 AND p.deleted_at IS NULL AND p.workspace_id=$4 AND (p.owner_id=$2 OR p.scope='workspace')`, [id, user.id, revisionId ?? null, user.workspace_id])).rows[0];
  if (!profile) throw new HttpError(404, 'provider_not_found', '模型配置不存在或无权访问');
  return profile;
}

type GrantQuery = {
  limit: number;
  cursor?: [string, string];
  provider_id?: string;
  revision_id?: string;
};

/** Keep PostgreSQL microseconds and the UUID tiebreaker. A JS Date rounds
 * timestamps and can make grants disappear at the edge of a page. */
export async function listExecutionGrants(user: User, options: GrantQuery) {
  const { limit, cursor, provider_id, revision_id } = options;
  pruneTemporaryKeys();
  const { rows } = await db.query<{
    id: string; provider_id: string; revision_id: string; created_by: string; mode: 'full' | 'temporary';
    expires_at: Date | null; job_id: string | null; job_scoped: boolean; revoked_at: Date | null;
    created_at: Date; name: string; scope: Profile['scope']; can_revoke: boolean; usable: boolean; stamp: string;
  }>(`SELECT g.id,g.provider_id,g.revision_id,g.created_by,g.mode,g.expires_at,g.revoked_at,g.created_at,p.name,p.scope,
      CASE WHEN g.created_by=$2 THEN g.job_id END AS job_id, (g.job_id IS NOT NULL) AS job_scoped,
      (g.created_by=$2 OR v.owner_id=$2 OR COALESCE(m.role='manager',false)) AS can_revoke,
      (creator.active AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at>now())) AS usable,
      to_char(g.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS stamp
    FROM execution_grants g
    JOIN users creator ON creator.id=g.created_by
    JOIN provider_profiles p ON p.id=g.provider_id
    JOIN vaults v ON v.id=p.vault_id AND v.workspace_id=p.workspace_id
    LEFT JOIN vault_members m ON m.vault_id=v.id AND m.user_id=$2
    WHERE p.workspace_id=$1 AND p.deleted_at IS NULL AND (p.owner_id=$2 OR p.scope='workspace')
      AND ($3::uuid IS NULL OR g.provider_id=$3) AND ($4::uuid IS NULL OR g.revision_id=$4)
      AND ($5::timestamptz IS NULL OR (g.created_at,g.id)<($5,$6::uuid))
    ORDER BY g.created_at DESC,g.id DESC LIMIT $7`,
  [user.workspace_id, user.id, provider_id ?? null, revision_id ?? null, cursor?.[0] ?? null, cursor?.[1] ?? null, limit + 1]);
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  const items = rows.slice(0, limit).map(row => ({
    id: row.id, provider_id: row.provider_id, revision_id: row.revision_id, created_by: row.created_by,
    name: row.name, scope: row.scope, mode: row.mode, created_at: row.created_at, expires_at: row.expires_at,
    job_id: row.job_id, job_scoped: row.job_scoped, revoked_at: row.revoked_at, can_revoke: row.can_revoke,
    active: row.usable && (row.mode === 'full' || temporaryKeys.has(row.id)),
  }));
  return { items, next_cursor: last ? last.stamp + '_' + last.id : null };
}

// Immutable authenticated data for persisted version 1 grants, including
// grants backed up before this release. The grant ID is part of the binding.
function grantContext(grantId: string) {
  return Buffer.from(`vibe-execution-grant:v1:${grantId}`);
}

export function sealExecutionKey(key: string, grantId: string): Ciphertext {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(config.masterKey, 'base64'), iv);
  cipher.setAAD(grantContext(grantId));
  const encrypted = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
  return { version: 1, iv: iv.toString('base64'), ciphertext: encrypted.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}

export function openExecutionKey(value: Ciphertext, grantId: string): string {
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(config.masterKey, 'base64'), Buffer.from(value.iv, 'base64'));
    decipher.setAAD(grantContext(grantId));
    decipher.setAuthTag(Buffer.from(value.tag ?? '', 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(value.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  } catch { throw new HttpError(409, 'authorization_required', '持续授权无法解锁，请检查服务器主密钥或重新授权'); }
}

export function pruneTemporaryKeys(): void {
  for (const [id, value] of temporaryKeys) if (value.expires <= Date.now()) temporaryKeys.delete(id);
}

// The operator explicitly controls endpoints reachable with server credentials.
// Local model servers are supported by adding their exact origin to this list.
export function validateEndpoint(base: string): URL {
  let url: URL;
  try { url = new URL(base); } catch { throw new HttpError(400, 'invalid_endpoint', '模型地址必须是完整 URL'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) throw new HttpError(400, 'invalid_endpoint', '模型地址不能含凭据、查询参数或片段');
  if (['169.254.169.254', 'metadata.google.internal', 'metadata', '100.100.100.200'].includes(url.hostname)) throw new HttpError(400, 'invalid_endpoint', '该地址不可作为模型服务');
  return url;
}

export function allowExecutionEndpoint(base: string): void {
  const url = validateEndpoint(base);
  const allowed = new Set(allowedModelOrigins());
  if (!allowed.has(url.origin)) throw new HttpError(403, 'endpoint_not_allowed', config.localMode ? `请在模型设置中允许服务器地址 ${url.origin} 后使用服务器执行` : `请由部署管理员将 ${url.origin} 加入 MODEL_ALLOWED_ORIGINS 后使用服务器执行；浏览器私密直连不受此服务器设置影响`);
}
