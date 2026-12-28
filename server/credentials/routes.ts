import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db, transaction, type PoolClient } from '../db.js';
import { requireUser } from '../auth.js';
import { getProject, projectReadSql, requireManager } from '../access.js';
import { HttpError } from '../errors.js';
import { revokePluginGrants } from '../plugins/secret-grants.js';
import type { User } from '../types.js';
import { getProfile, getVault, listExecutionGrants, sealExecutionKey, temporaryKeys, validateEndpoint } from './store.js';
import { callModel, discoverModels, embedTexts, resolveProvider } from './runtime.js';

const idSchema = z.string().uuid();
const grantQuery = z.object({
  provider_id: idSchema.optional(), revision_id: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(500),
  cursor: z.string().length(64).transform(value => value.split('_')).pipe(z.tuple([
    z.string().datetime({ precision: 6 }).refine(value => !value.startsWith('0000-')), idSchema,
  ])).optional(),
});
const cipherSchema = z.object({ version: z.literal(1), iv: z.string().min(12).max(128), ciphertext: z.string().min(16).max(128_000) });
const envelopeSchema = z.object({ id: z.string().min(1).max(100), user_id: idSchema.optional(), kind: z.enum(['password','recovery','passkey','member']), salt: z.string().max(256).optional(), credential_id: z.string().max(4096).optional(), iv: z.string().min(12).max(128), ciphertext: z.string().min(16).max(128_000), parameters: z.record(z.string(), z.unknown()).optional(), version: z.literal(1).optional() });
const profileSchema = z.object({ vault_id: idSchema, name: z.string().trim().min(1).max(120), scope: z.enum(['personal','workspace']), protocol: z.enum(['openai','openai-responses','anthropic','ollama']), base_url: z.string().min(1).max(2048), model: z.string().trim().min(1).max(200), purpose: z.enum(['chat','embedding']), secret: cipherSchema });

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(400, 'invalid_request', result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).slice(0, 4).join('; '));
  return result.data;
}
function param(request: FastifyRequest, key = 'id'): string { return parse(idSchema, (request.params as Record<string, string>)[key]); }
async function profileView(user: User, id: string, revisionId?: string) {
  const profile = await getProfile(user, id, revisionId);
  const access = await getVault(user, profile.vault_id).catch(() => null);
  const { secret: encrypted, ...metadata } = profile;
  return { ...metadata, can_decrypt: Boolean(access?.can_decrypt), can_manage: Boolean(access?.can_manage), ...(access?.can_decrypt ? { secret: encrypted } : {}) };
}

// Identity rotation locks the recipient's account. Serialize grants with it
// and serialize all membership writes with personal envelope updates. Read
// management rights again after waiting for either lock under READ COMMITTED.
async function lockMembership(client: PoolClient, request: FastifyRequest, vaultId: string, recipient: string) {
  const user = requireUser(request);
  const accounts = (await client.query<{ id: string; active: boolean }>(
    'SELECT id,active FROM users WHERE workspace_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR SHARE',
    [user.workspace_id, [user.id, recipient]],
  )).rows;
  if (!accounts.some(row => row.id === user.id && row.active))
    throw new HttpError(401, 'authentication_required', '请重新登录');
  await client.query('SELECT 1 FROM vaults WHERE id=$1 AND workspace_id=$2 FOR UPDATE', [vaultId, user.workspace_id]);
  await getVault(user, vaultId, 'manage', client);
  const session = await client.query(`SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2
    AND revoked_at IS NULL AND expires_at>clock_timestamp() FOR SHARE`, [request.session!.id, user.id]);
  if (!session.rowCount) throw new HttpError(401, 'SESSION_CHANGED', '请重新登录');
  return accounts.find(row => row.id === recipient);
}

// Profiles and grants use the same lock order as member removal. A manager
// who was removed while waiting cannot create a new persistent execution copy.
async function lockProfile(client: PoolClient, request: FastifyRequest, vaultId: string, id: string) {
  await lockMembership(client, request, vaultId, requireUser(request).id);
  const current = (await client.query<{ current_revision_id: string }>(
    'SELECT current_revision_id FROM provider_profiles WHERE id=$1 AND vault_id=$2 AND deleted_at IS NULL FOR UPDATE',
    [id, vaultId],
  )).rows[0];
  if (!current) throw new HttpError(404, 'provider_not_found', '模型配置不存在或无权访问');
  return current.current_revision_id;
}

async function revokeMemberGrants(client: PoolClient, user: string, vault: string) {
  await revokePluginGrants(client, user, vault);
  return (await client.query<{ id: string }>(`UPDATE execution_grants SET revoked_at=now(), encrypted_key=NULL
    WHERE created_by=$2 AND provider_id IN (SELECT id FROM provider_profiles WHERE vault_id=$1)
    AND revoked_at IS NULL RETURNING id`, [vault, user])).rows;
}

export async function registerCredentials(app: FastifyInstance): Promise<void> {
  const p = '/api/v1';
  app.get(`${p}/vaults`, async request => {
    const user = requireUser(request);
    const result = await db.query(`SELECT v.*,CASE WHEN v.owner_id=$1 THEN 'owner' ELSE m.role END AS role,
      (v.owner_id=$1 OR m.role='manager') AS can_manage,true AS can_decrypt
      FROM vaults v LEFT JOIN vault_members m ON m.vault_id=v.id AND m.user_id=$1
      WHERE v.workspace_id=$2 AND (v.owner_id=$1 OR m.user_id IS NOT NULL) ORDER BY v.created_at`, [user.id, user.workspace_id]);
    return { items: result.rows };
  });
  app.post(`${p}/vaults`, async (request, reply) => {
    const user = requireUser(request);
    const body = parse(z.object({ name: z.string().trim().min(1).max(120), scope: z.enum(['personal','workspace']), envelopes: z.array(envelopeSchema).min(1).max(30) }), request.body);
    if (body.scope === 'workspace') requireManager(user);
    if (body.envelopes.some(e => e.user_id && e.user_id !== user.id)) throw new HttpError(400, 'invalid_envelope_owner', '创建时只能提交本人的密钥封装');
    const id = randomUUID();
    await transaction(async client => {
      await client.query('INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,$4,$5)', [id, user.workspace_id, user.id, body.name, body.scope]);
      for (const env of body.envelopes) await client.query('INSERT INTO vault_envelopes(id,vault_id,user_id,kind,payload) VALUES($1,$2,$3,$4,$5)', [env.id, id, user.id, env.kind, { ...env, user_id: user.id }]);
    });
    reply.code(201);
    return { ...(await getVault(user, id)), envelopes: body.envelopes.map(e => ({ ...e, user_id: user.id })) };
  });
  app.get(`${p}/vaults/:id`, async request => {
    const user = requireUser(request), id = param(request);
    const vault = await getVault(user, id);
    const envelopes = (await db.query<{ payload: unknown }>('SELECT payload FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2 ORDER BY created_at', [id, user.id])).rows.map(r => r.payload);
    return { ...vault, envelopes };
  });
  app.get(`${p}/vaults/:id/envelopes`, async request => {
    const user = requireUser(request), id = param(request);
    await getVault(user, id);
    return { items: (await db.query<{ payload: unknown }>('SELECT payload FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2', [id, user.id])).rows.map(r => r.payload) };
  });
  app.put(`${p}/vaults/:id/envelopes`, async request => {
    const user = requireUser(request), id = param(request);
    await getVault(user, id);
    const body = parse(z.object({ envelopes: z.array(envelopeSchema).min(1).max(30), version: z.number().int().positive() }), request.body);
    if (body.envelopes.some(e => e.user_id && e.user_id !== user.id)) throw new HttpError(403, 'invalid_envelope_owner', '只能更新本人的解锁方式');
    await transaction(async client => {
      const current = (await client.query<{version:number;owner_id:string}>('SELECT version,owner_id FROM vaults WHERE id=$1 AND workspace_id=$2 FOR UPDATE', [id, user.workspace_id])).rows[0];
      // Read in its own statement after the lock: a removal that committed while this request waited is then visible.
      const member = current && (current.owner_id === user.id || (await client.query('SELECT 1 FROM vault_members WHERE vault_id=$1 AND user_id=$2', [id, user.id])).rowCount);
      if (!current || !member) throw new HttpError(404, 'vault_not_found', '保险箱不存在或无权访问');
      if (current.version !== body.version) throw new HttpError(409, 'version_conflict', '保险箱解锁方式已更新，请重新载入后合并');
      await client.query('DELETE FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2', [id, user.id]);
      for (const env of body.envelopes) await client.query('INSERT INTO vault_envelopes(id,vault_id,user_id,kind,payload) VALUES($1,$2,$3,$4,$5)', [env.id, id, user.id, env.kind, { ...env, user_id: user.id }]);
      await client.query('UPDATE vaults SET version=version+1 WHERE id=$1', [id]);
    });
    return { ok: true };
  });
  app.get(`${p}/vaults/:id/members`, async request => {
    const user = requireUser(request), id = param(request);
    const vault = await getVault(user, id);
    return { items: (await db.query(`SELECT u.id AS user_id,u.name,CASE WHEN u.id=$2 THEN 'owner' ELSE m.role END AS role,
      i.fingerprint FROM users u LEFT JOIN vault_members m ON m.user_id=u.id AND m.vault_id=$1
      LEFT JOIN encryption_identities i ON i.user_id=u.id WHERE u.id=$2 OR m.vault_id=$1`, [id, vault.owner_id])).rows };
  });
  app.post(`${p}/vaults/:id/members`, async request => {
    const user = requireUser(request), id = param(request);
    const vault = await getVault(user, id, 'manage');
    if (vault.scope !== 'workspace') throw new HttpError(400, 'personal_vault', '个人保险箱不能添加工作区成员');
    const body = parse(z.object({ user_id: idSchema, role: z.enum(['manager','decrypt']), envelope: envelopeSchema }), request.body);
    const recipient = body.user_id.toLowerCase();
    if (recipient === vault.owner_id || recipient === user.id) throw new HttpError(400, 'invalid_member_change', '此接口不能修改本人或所有者权限');
    if (body.envelope.kind !== 'member' || (body.envelope.user_id && body.envelope.user_id.toLowerCase() !== recipient))
      throw new HttpError(400, 'invalid_envelope', '需要目标成员的公钥封装');
    const revoked = await transaction(async client => {
      const member = await lockMembership(client, request, id, recipient);
      if (!member?.active) throw new HttpError(404, 'member_not_found', '成员不存在');
      const identity = (await client.query<{ fingerprint: string }>('SELECT fingerprint FROM encryption_identities WHERE user_id=$1', [recipient])).rows[0];
      if (!identity || body.envelope.parameters?.recipient_fingerprint !== identity.fingerprint || body.envelope.parameters?.sender_user_id !== user.id)
        throw new HttpError(409, 'identity_changed', '成员加密身份已更改，请重新核对指纹');
      await client.query('INSERT INTO vault_members(vault_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT(vault_id,user_id) DO UPDATE SET role=EXCLUDED.role', [id, recipient, body.role]);
      await client.query("DELETE FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2 AND kind='member'", [id, recipient]);
      await client.query('INSERT INTO vault_envelopes(id,vault_id,user_id,kind,payload) VALUES($1,$2,$3,$4,$5)', [body.envelope.id, id, recipient, 'member', { ...body.envelope, user_id: recipient }]);
      await client.query('UPDATE vaults SET version=version+1 WHERE id=$1', [id]);
      return body.role === 'manager' ? [] : revokeMemberGrants(client, recipient, id);
    });
    for (const row of revoked) temporaryKeys.delete(row.id);
    return { ok: true };
  });
  app.delete(`${p}/vaults/:id/members/:userId`, async request => {
    const user = requireUser(request), id = param(request), memberId = param(request, 'userId').toLowerCase();
    const vault = await getVault(user, id, 'manage');
    if (memberId === vault.owner_id) throw new HttpError(400, 'owner_required', '不能移除保险箱所有者');
    const revoked = await transaction(async client => {
      await lockMembership(client, request, id, memberId);
      const removed = await client.query('DELETE FROM vault_members WHERE vault_id=$1 AND user_id=$2', [id, memberId]);
      const envelopes = await client.query('DELETE FROM vault_envelopes WHERE vault_id=$1 AND user_id=$2', [id, memberId]);
      if (removed.rowCount || envelopes.rowCount) await client.query('UPDATE vaults SET version=version+1 WHERE id=$1', [id]);
      return revokeMemberGrants(client, memberId, id);
    });
    for (const row of revoked) temporaryKeys.delete(row.id);
    return { ok: true, rotation_recommended: true };
  });
  app.get(`${p}/encryption-identity`, async request => {
    const user = requireUser(request);
    const row = (await db.query('SELECT * FROM encryption_identities WHERE user_id=$1', [user.id])).rows[0];
    if (!row) throw new HttpError(404, 'identity_not_found', '尚未建立加密身份');
    return row;
  });
  app.put(`${p}/encryption-identity`, async request => {
    const user = requireUser(request);
    const body = parse(z.object({ vault_id: idSchema, public_jwk: z.object({ kty: z.literal('EC'), crv: z.literal('P-256'), x: z.string().min(40).max(50), y: z.string().min(40).max(50), d: z.never().optional() }), encrypted_private: cipherSchema, version: z.number().int().positive().optional(), rotate: z.boolean().optional() }), request.body);
    const vault = await getVault(user, body.vault_id);
    if (vault.scope !== 'personal' || vault.owner_id !== user.id) throw new HttpError(400, 'personal_vault_required', '加密身份必须保存在本人的个人保险箱');
    const fingerprint = createHash('sha256').update(JSON.stringify({ crv: body.public_jwk.crv, kty: body.public_jwk.kty, x: body.public_jwk.x, y: body.public_jwk.y })).digest('hex');
    try { createPublicKey({ key: body.public_jwk, format: 'jwk' }); } catch { throw new HttpError(400, 'invalid_public_key', '加密公钥不是有效 P-256 密钥'); }
    return transaction(async client => {
      // Serialize first publication and rotation for this identity, including the absent-row case.
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id]);
      const previous = (await client.query<{ version: number; fingerprint: string }>('SELECT version,fingerprint FROM encryption_identities WHERE user_id=$1', [user.id])).rows[0];
      if (previous && (body.version !== previous.version || (previous.fingerprint !== fingerprint && !body.rotate))) throw new HttpError(409, 'identity_rotation_required', '加密身份已存在；轮换需要当前版本及显式确认，并为共享保险箱重新封装');
      return (await client.query(`INSERT INTO encryption_identities(user_id,vault_id,public_jwk,encrypted_private,fingerprint) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(user_id) DO UPDATE SET vault_id=EXCLUDED.vault_id,public_jwk=EXCLUDED.public_jwk,encrypted_private=EXCLUDED.encrypted_private,fingerprint=EXCLUDED.fingerprint,version=encryption_identities.version+1,updated_at=now() RETURNING *`, [user.id, body.vault_id, body.public_jwk, body.encrypted_private, fingerprint])).rows[0];
    });
  });
  app.get(`${p}/members/:id/encryption-identity`, async request => {
    const user = requireUser(request), id = param(request);
    const row = (await db.query('SELECT i.user_id,i.public_jwk,i.fingerprint,i.version FROM encryption_identities i JOIN users u ON u.id=i.user_id WHERE i.user_id=$1 AND u.workspace_id=$2', [id, user.workspace_id])).rows[0];
    if (!row) throw new HttpError(404, 'identity_not_found', '成员尚未发布加密身份');
    return row;
  });
  app.get(`${p}/providers`, async request => {
    const user = requireUser(request);
    // Listing metadata must neither fetch per-profile ciphertext nor queue
    // a pair of extra queries for every provider in this workspace.
    const { rows } = await db.query(`SELECT p.id,p.workspace_id,p.owner_id,p.vault_id,p.name,p.scope,p.created_at,
      r.id AS revision_id,r.protocol,r.base_url,r.model,r.purpose,
      (v.owner_id=$2 OR m.user_id IS NOT NULL) AS can_decrypt,
      (v.owner_id=$2 OR COALESCE(m.role='manager',false)) AS can_manage
      FROM provider_profiles p JOIN provider_revisions r ON r.provider_id=p.id AND r.id=p.current_revision_id
      JOIN vaults v ON v.id=p.vault_id AND v.workspace_id=p.workspace_id
      LEFT JOIN vault_members m ON m.vault_id=v.id AND m.user_id=$2
      WHERE p.workspace_id=$1 AND p.deleted_at IS NULL AND (p.owner_id=$2 OR p.scope='workspace')
      ORDER BY p.created_at,p.id`, [user.workspace_id, user.id]);
    return { items: rows };
  });
  app.get(`${p}/providers/:id`, async request => {
    const query = parse(z.object({revision_id:idSchema.optional()}),request.query);
    return profileView(requireUser(request), param(request), query.revision_id);
  });
  app.post(`${p}/providers`, async (request, reply) => {
    const user = requireUser(request);
    const body = parse(profileSchema, request.body);
    const vault = await getVault(user, body.vault_id, 'manage');
    if (body.scope !== vault.scope) throw new HttpError(400, 'scope_mismatch', '配置范围必须与保险箱一致');
    validateEndpoint(body.base_url);
    const id = randomUUID(), revision = randomUUID();
    await transaction(async client => {
      await lockMembership(client, request, body.vault_id, user.id);
      await client.query('INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,$5,$6)', [id, user.workspace_id, user.id, body.vault_id, body.name, body.scope]);
      await client.query('INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,$3,$4,$5,$6,$7)', [revision, id, body.protocol, body.base_url, body.model, body.purpose, body.secret]);
      await client.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [id, revision]);
    });
    reply.code(201);
    return profileView(user, id);
  });
  app.patch(`${p}/providers/:id`, async request => {
    const user = requireUser(request), id = param(request);
    const previous = await getProfile(user, id);
    await getVault(user, previous.vault_id, 'manage');
    const body = parse(profileSchema.extend({ revision_id: idSchema }), request.body);
    if (body.vault_id !== previous.vault_id || body.scope !== previous.scope) throw new HttpError(400, 'scope_immutable', '请建立新配置以改变保险箱或共享范围');
    validateEndpoint(body.base_url);
    const revision = randomUUID();
    await transaction(async client => {
      const current = await lockProfile(client, request, previous.vault_id, id);
      if (current !== body.revision_id) throw new HttpError(409, 'version_conflict', '配置已更新，请重新载入');
      await client.query('INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,$3,$4,$5,$6,$7)', [revision, id, body.protocol, body.base_url, body.model, body.purpose, body.secret]);
      await client.query('UPDATE provider_profiles SET name=$2,current_revision_id=$3 WHERE id=$1', [id, body.name, revision]);
    });
    return profileView(user, id);
  });
  app.delete(`${p}/providers/:id`, async request => {
    const user = requireUser(request), id = param(request);
    const profile = await getProfile(user, id);
    await getVault(user, profile.vault_id, 'manage');
    const revoked = await transaction(async client => {
      await lockProfile(client, request, profile.vault_id, id);
      await client.query('UPDATE provider_profiles SET deleted_at=now() WHERE id=$1', [id]);
      await client.query('DELETE FROM provider_defaults WHERE provider_id=$1', [id]);
      return client.query<{ id: string }>('UPDATE execution_grants SET revoked_at=now(),encrypted_key=NULL WHERE provider_id=$1 AND revoked_at IS NULL RETURNING id', [id]);
    });
    for (const row of revoked.rows) temporaryKeys.delete(row.id);
    return { ok: true };
  });
  app.post(`${p}/providers/:id/grants`, async (request, reply) => {
    const user = requireUser(request), id = param(request);
    const body = parse(z.object({ mode: z.enum(['temporary','full']), api_key: z.string().max(16_384), expires_at: z.string().datetime().optional(), job_id: idSchema.optional(), revision_id:idSchema.optional() }), request.body);
    let selectedRevision = body.revision_id;
    if (body.job_id) {
      const job = (await db.query<{provider_id:string|null;provider_revision_id:string|null;embedding_provider_id:string|null;embedding_revision_id:string|null}>('SELECT provider_id,provider_revision_id,embedding_provider_id,embedding_revision_id FROM research_jobs WHERE id=$1 AND user_id=$2', [body.job_id,user.id])).rows[0];
      if (!job) throw new HttpError(404,'job_not_found','任务不存在或无权授权');
      const pinned = job.provider_id===id ? job.provider_revision_id : job.embedding_provider_id===id ? job.embedding_revision_id : null;
      if (!pinned || (selectedRevision && selectedRevision!==pinned)) throw new HttpError(409,'job_provider_mismatch','授权必须匹配任务已绑定的模型配置版本');
      selectedRevision = pinned;
    }
    const profile = await getProfile(user, id, selectedRevision);
    await getVault(user, profile.vault_id, 'manage');
    const grantId = randomUUID();
    const expiry = body.mode === 'temporary' ? new Date(body.expires_at ?? Date.now() + 3_600_000) : null;
    if (expiry && expiry.getTime() <= Date.now()) throw new HttpError(400, 'invalid_expiry', '临时授权截止时间必须在未来');
    if (body.mode === 'full' && (body.job_id || body.expires_at)) throw new HttpError(400, 'invalid_full_access', 'Full access 无到期时间或任务限制，请使用临时授权');
    try {
      await transaction(async client => {
        const current = await lockProfile(client, request, profile.vault_id, id);
        // An explicit older pin (e.g. reauthorizing a queued job) remains valid.
        if (!selectedRevision && current !== profile.revision_id)
          throw new HttpError(409, 'version_conflict', '配置已更新，请重新核对执行授权');
        if (expiry && expiry.getTime() <= Date.now()) throw new HttpError(400, 'invalid_expiry', '临时授权已过期');
        const sealed = body.mode === 'full' ? sealExecutionKey(body.api_key, grantId) : null;
        await client.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,expires_at,job_id,encrypted_key)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [grantId, id, profile.revision_id, user.id, body.mode, expiry, body.job_id ?? null, sealed]);
        // A concurrent revocation must never race a late, post-commit map insertion.
        if (expiry) temporaryKeys.set(grantId, { key: body.api_key, expires: expiry.getTime() });
      });
    } catch (error) {
      temporaryKeys.delete(grantId);
      throw error;
    }
    reply.code(201);
    return { id: grantId, provider_id: id, revision_id: profile.revision_id, mode: body.mode, expires_at: expiry?.toISOString() ?? null, job_id: body.job_id ?? null };
  });
  app.get(`${p}/grants`, async request => listExecutionGrants(requireUser(request), parse(grantQuery, request.query)));
  app.delete(`${p}/grants/:id`, async request => {
    const user = requireUser(request), id = param(request);
    const grant = (await db.query<{ provider_id: string; created_by: string }>('SELECT provider_id,created_by FROM execution_grants WHERE id=$1', [id])).rows[0];
    if (!grant) throw new HttpError(404, 'grant_not_found', '授权不存在');
    const profile = await getProfile(user, grant.provider_id);
    await transaction(async client => {
      if (grant.created_by !== user.id) await lockProfile(client, request, profile.vault_id, grant.provider_id);
      await client.query('UPDATE execution_grants SET revoked_at=now(),encrypted_key=NULL WHERE id=$1', [id]);
    });
    temporaryKeys.delete(id);
    return { ok: true };
  });
  app.get(`${p}/provider-defaults`, async request => {
    const user = requireUser(request);
    const { rows } = await db.query(`SELECT d.* FROM provider_defaults d
      WHERE d.workspace_id=$1 AND (d.user_id IS NULL OR d.user_id=$2)
      AND (d.project_id IS NULL OR EXISTS(SELECT 1 FROM projects p
        WHERE p.id=d.project_id AND p.workspace_id=d.workspace_id AND ${projectReadSql('p', '$2')}))`,
    [user.workspace_id, user.id]);
    return { items: rows };
  });
  app.put(`${p}/provider-defaults`, async request => {
    const user = requireUser(request);
    const body = parse(z.object({ purpose: z.enum(['chat','embedding']), provider_id: idSchema, scope: z.enum(['personal','workspace','project','personal_project']), project_id: idSchema.optional() }), request.body);
    const profile = await getProfile(user, body.provider_id);
    if (profile.purpose !== body.purpose) throw new HttpError(400, 'purpose_mismatch', '模型用途不匹配');
    const shared = body.scope === 'workspace' || body.scope === 'project';
    if (shared && profile.scope !== 'workspace') throw new HttpError(400, 'shared_provider_required', '共享默认必须使用工作区配置');
    if (body.scope === 'workspace') requireManager(user);
    const projectScope = body.scope === 'project' || body.scope === 'personal_project';
    if (projectScope && !body.project_id) throw new HttpError(400, 'project_required', '请选择项目');
    if (body.project_id) await getProject(user, body.project_id, body.scope === 'project');
    const key = `${body.scope}:${shared ? user.workspace_id : user.id}:${projectScope ? body.project_id : '-'}:${body.purpose}`;
    return (await db.query(`INSERT INTO provider_defaults(scope_key,scope,user_id,workspace_id,project_id,purpose,provider_id) VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(scope_key) DO UPDATE SET provider_id=EXCLUDED.provider_id,updated_at=now() RETURNING *`, [key, body.scope, shared ? null : user.id, user.workspace_id, projectScope ? body.project_id : null, body.purpose, body.provider_id])).rows[0];
  });
  app.post(`${p}/providers/:id/test`, async request => {
    const user = requireUser(request), id = param(request);
    const profile = await getProfile(user, id);
    const provider = await resolveProvider(user.id, { provider_id: id, purpose: profile.purpose });
    if (profile.purpose === 'embedding') {
      const vectors = await embedTexts(provider, ['connection test']);
      return { reachable: true, authenticated: true, capability: true, dimensions: vectors[0]?.length, message: '向量接口已验证' };
    }
    const result = await callModel(provider, { messages: [{ role: 'user', content: 'Reply with OK only.' }] });
    return { reachable: true, authenticated: true, capability: true, message: result.text.slice(0, 200), usage: result.usage };
  });
  app.get(`${p}/providers/:id/models`, async request => {
    const user = requireUser(request), id = param(request);
    const profile = await getProfile(user, id);
    return { items: await discoverModels(await resolveProvider(user.id, { provider_id: id, purpose: profile.purpose })) };
  });
  app.get(`${p}/usage`, async request => {
    const user = requireUser(request);
    return { items: (await db.query('SELECT u.*,p.name AS provider_name FROM model_usage u JOIN provider_profiles p ON p.id=u.provider_id WHERE u.user_id=$1 ORDER BY u.created_at DESC LIMIT 200', [user.id])).rows };
  });
}
