import type { PoolClient } from '../db.js';
import { abortRemoteCalls } from './inflight.js';

// Execution copies are isolated from model grants. A replacement gets a fresh
// grant UUID, so even delayed cleanup cannot remove a newly authorized key.
const temporary = new Map<string, {
  installation: string; server: string; key: string; expires: number; timer: NodeJS.Timeout;
}>();

function forget(id: string) {
  const copy = temporary.get(id);
  if (copy) clearTimeout(copy.timer);
  temporary.delete(id);
}

export function clearSecrets(installation: string, server?: string): void {
  for (const [id, copy] of temporary) {
    if (copy.installation === installation && (server === undefined || copy.server === server)) forget(id);
  }
}

export function rememberSecret(id: string, installation: string, server: string, key: string, expires: number) {
  const timer = setTimeout(() => forget(id), Math.max(1, expires - Date.now())).unref();
  temporary.set(id, { installation, server, key, expires, timer });
}

export function temporarySecret(id: string, installation: string, server: string) {
  const copy = temporary.get(id);
  if (copy?.installation === installation && copy.server === server && copy.expires > Date.now()) return copy.key;
  return undefined;
}

// Perform permanent revocation inside the same transaction as the permission
// change. Restoring a membership must not resurrect a previous execution copy.
export async function revokePluginGrants(client: PoolClient, userId: string, vaultId?: string) {
  const rows = await client.query<{ id: string; installation_id: string }>(`
    DELETE FROM plugin_secret_grants g USING plugin_secrets s
    WHERE g.secret_id=s.id AND g.created_by=$1 AND ($2::uuid IS NULL OR s.vault_id=$2)
    RETURNING g.id,s.installation_id`, [userId, vaultId ?? null]);
  for (const row of rows.rows) {
    forget(row.id);
    abortRemoteCalls(row.installation_id);
  }
}
