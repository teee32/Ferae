import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { openExecutionKey, sealExecutionKey, type Ciphertext } from '../credentials/store.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { uuid } from '../validation.js';
import { abortInstallation } from './inflight.js';
import { clearSecrets, rememberSecret, temporarySecret } from './secret-grants.js';
import { enabled, installation, requirePlugins, stale, type Installation } from './store.js';

export { clearSecrets } from './secret-grants.js';

const versioned = z.strictObject({ version: z.int().positive() });
const binding = versioned.extend({
  vault_id: z.uuid(),
  ciphertext: z.strictObject({
    version: z.literal(1), iv: z.base64url().length(16), ciphertext: z.base64url().min(23).max(32768),
  }),
  mode: z.enum(['temporary', 'full']),
  api_key: z.string().min(1).max(4089).regex(/^[\x21-\x7e]+$/u),
  ttl_seconds: z.int().min(1).max(86400).optional(),
});
type Binding = z.infer<typeof binding>;
const unauthorized = () => new HttpError(409, 'authorization_required', '插件执行授权不可用，请管理员重新授权');
const missing = () => new HttpError(404, 'plugin_secret_not_found', '未找到授权的插件密钥');
const context = (id: string, server: string, vault: string, grant: string) =>
  ['plugin', id, server, vault, grant].join(':');

// The route has already checked the caller's session. Lock and check again
// after any wait for another secret write, account recovery or vault change.
async function requireVaultManager(client: PoolClient, user: User, vaultId: string) {
  const vault = (await client.query<{ owner_id: string }>(
    "SELECT owner_id FROM vaults WHERE id=$1 AND workspace_id=$2 AND scope='workspace' FOR SHARE",
    [vaultId, user.workspace_id])).rows[0];
  if (!vault || (vault.owner_id !== user.id && !(await client.query(
    "SELECT 1 FROM vault_members WHERE vault_id=$1 AND user_id=$2 AND role='manager' FOR SHARE",
    [vaultId, user.id])).rowCount)) throw missing();
}

async function current(client: PoolClient, request: FastifyRequest, user: User, version?: number) {
  const { id, server } = request.params as { id: string; server: string };
  const item = await installation(user, uuid(id), client);
  if (!item.model.tool_servers.some(s => s.name === server && s.transport === 'streamable-http')) throw missing();
  if (version !== undefined && item.version !== version) throw stale();
  if (!(await client.query(`SELECT 1 FROM users WHERE id=$1 AND workspace_id=$2 AND active
    AND role IN ('owner','admin') FOR SHARE`, [user.id, user.workspace_id])).rowCount) throw missing();
  if (!(await client.query(`SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL
    AND expires_at>clock_timestamp() FOR SHARE`, [request.session?.id, user.id])).rowCount) throw missing();
  const saved = (await client.query<{ vault_id: string; ciphertext: Ciphertext }>(
    'SELECT vault_id,ciphertext FROM plugin_secrets WHERE installation_id=$1 AND server=$2', [id, server])).rows[0];
  if (saved) await requireVaultManager(client, user, saved.vault_id);
  return { item, server, saved };
}

async function change(request: FastifyRequest, user: User, version: number, input?: Binding) {
  const grant = randomUUID();
  const expires = input?.mode === 'temporary' ? new Date(Date.now() + (input.ttl_seconds ?? 3600) * 1000) : null;
  const { id, server } = await transaction(async client => {
    const { item, server, saved } = await current(client, request, user, version);
    if (!saved && !input) throw missing();
    if (input && input.vault_id !== saved?.vault_id) await requireVaultManager(client, user, input.vault_id);
    // Removing the bound secret also deletes the grant through its FK.
    await client.query('DELETE FROM plugin_secrets WHERE installation_id=$1 AND server=$2', [item.id, server]);
    if (input) {
      const secret = randomUUID();
      await client.query(`INSERT INTO plugin_secrets(id,installation_id,server,vault_id,ciphertext,created_by)
        VALUES($1,$2,$3,$4,$5,$6)`, [secret, item.id, server, input.vault_id, input.ciphertext, user.id]);
      const encrypted = expires ? null : sealExecutionKey(input.api_key, context(item.id, server, input.vault_id, grant));
      await client.query(`INSERT INTO plugin_secret_grants(id,secret_id,mode,encrypted_key,expires_at,created_by)
        VALUES($1,$2,$3,$4,$5,$6)`, [grant, secret, input.mode, encrypted, expires, user.id]);
    }
    const permissions = item.permissions;
    for (const p of Object.values(permissions.servers ?? {})) {
      p.tools = [];
      p.idempotent_tools = [];
    }
    await client.query(`UPDATE plugin_installations SET state='approved',version=version+1,grant_revision=grant_revision+1,
      permissions=$2,catalog='[]',catalog_digest=NULL,server_status='{}',updated_at=now() WHERE id=$1`, [item.id, permissions]);
    return { id: item.id, server };
  });
  abortInstallation(id);
  clearSecrets(id, server);
  if (expires && input) rememberSecret(grant, id, server, input.api_key, expires.getTime());
  return { ok: true };
}

export async function registerSecretRoutes(app: FastifyInstance) {
  const path = '/api/v1/plugins/:id/secrets/:server';
  const manager = (request: FastifyRequest) => {
    const user = requireUser(request);
    requirePlugins(user, true);
    return user;
  };
  const invalid = () => new HttpError(400, 'invalid_plugin_secret', '请检查保险箱、密文及执行授权');
  app.get(path, async request => {
    const user = manager(request);
    const { saved } = await transaction(client => current(client, request, user));
    if (!saved) throw missing();
    return saved;
  });
  app.put(path, async request => {
    const user = manager(request);
    const parsed = binding.safeParse(request.body);
    if (!parsed.success) throw invalid();
    const input = parsed.data;
    if ((input.mode === 'full' && input.ttl_seconds !== undefined) ||
        (input.api_key.length >= 8 && JSON.stringify(input.ciphertext).includes(input.api_key))) throw invalid();
    return change(request, user, input.version, input);
  });
  app.delete(path, async request => {
    const user = manager(request);
    const parsed = versioned.safeParse(request.body);
    if (!parsed.success) throw invalid();
    return change(request, user, parsed.data.version);
  });
}

interface Grant { id: string; mode: 'temporary' | 'full'; vault_id: string; encrypted: Ciphertext | null }
type SecretScope = Pick<Installation,'id'|'workspace_id'|'version'|'grant_revision'>;
// Readiness is a projection only. The list query never selects usable keys.
const liveBindings = `
    FROM plugin_installations i JOIN plugin_secrets s ON s.installation_id=i.id
    JOIN plugin_secret_grants g ON g.secret_id=s.id AND g.created_by=s.created_by
    JOIN users u ON u.id=g.created_by AND u.workspace_id=i.workspace_id
    JOIN vaults v ON v.id=s.vault_id AND v.workspace_id=i.workspace_id
    WHERE i.state NOT IN ('staged','removed') AND u.active AND u.role IN ('owner','admin')
      AND v.scope='workspace' AND (v.owner_id=u.id OR EXISTS (
        SELECT 1 FROM vault_members m WHERE m.user_id=u.id AND m.vault_id=v.id AND m.role='manager'))
      AND (g.expires_at IS NULL OR g.expires_at>clock_timestamp())`;

export async function readyServers(items: SecretScope[]) {
  const ready = new Set<string>();
  if (!enabled() || !items.length) return ready;
  const pins = new Map(items.map(item => [item.id,item]));
  type Row = SecretScope & { server:string; grant_id:string; mode:Grant['mode'] };
  const result = await db.query<Row>(`SELECT i.id,i.workspace_id,i.version,i.grant_revision,s.server,g.id AS grant_id,g.mode
    ${liveBindings} AND i.workspace_id=$1 AND i.id=ANY($2::uuid[])`,[items[0].workspace_id,[...pins.keys()]]);
  for (const row of result.rows) {
    const pin = pins.get(row.id);
    if (pin && pin.workspace_id===row.workspace_id && pin.version===row.version && pin.grant_revision===row.grant_revision &&
        (row.mode==='full' || temporarySecret(row.grant_id,row.id,row.server))) ready.add(row.id+':'+row.server);
  }
  return ready;
}

async function liveGrant(item: SecretScope, server: string, decrypt: boolean) {
  if (!enabled()) return;
  return (await db.query<Grant>(`
    SELECT g.id,g.mode,s.vault_id,CASE WHEN $6 THEN g.encrypted_key END AS encrypted
    ${liveBindings} AND i.id=$1 AND i.workspace_id=$2 AND s.server=$3 AND i.version=$4 AND i.grant_revision=$5`,
  [item.id, item.workspace_id, server, item.version, item.grant_revision, decrypt])).rows[0];
}

export async function secretReady(item: SecretScope, server: string): Promise<boolean> {
  const grant = await liveGrant(item, server, false);
  return !!grant && (grant.mode === 'full' || !!temporarySecret(grant.id, item.id, server));
}

export async function resolveSecret(item: Installation, server: string): Promise<string> {
  const grant = await liveGrant(item, server, true);
  if (grant) {
    const key = grant.mode === 'full' && grant.encrypted
      ? openExecutionKey(grant.encrypted, context(item.id, server, grant.vault_id, grant.id))
      : temporarySecret(grant.id, item.id, server);
    if (key) return key;
  }
  throw unauthorized();
}
