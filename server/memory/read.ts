import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { active, project, scope } from './access.js';
import { missing, type Item, type Source } from './schema.js';
import { validSource } from './sources.js';

export type Row = Pick<Item,'id'|'version'|'category'|'status'|'policy'|'origin'|'content'|'slot'|'project_id'|'agent_id'|
  'confidence'|'importance'|'replaces'|'occurrences'|'expired'> & {
  user_id: string; sharing_version: number; source: Source; created_at: Date; updated_at: Date; expires_at: Date | null;
  last_used_at: Date | null; use_count: number; indexed: boolean; content_hash: string;
};
export type Read = { row: Row; share: Item['share']; own: boolean };
export type Lock = 'read' | 'write' | 'none';

export const columns = `m.id,m.user_id,m.version,m.sharing_version,m.category,m.status,m.policy,m.origin,m.content,m.content_hash,m.slot,m.project_id,m.agent_id,
  m.confidence,m.importance,m.replaces,m.occurrences,m.source,m.created_at,m.updated_at,m.expires_at,
  coalesce(m.expires_at<=clock_timestamp(),false) AS expired`;
const analytics = `f.last_used_at,coalesce(f.uses,0)::float8 AS use_count,
  EXISTS(SELECT FROM memory_embeddings k WHERE k.item_id=m.id AND k.version=m.version) AS indexed`;

async function projection(client: PoolClient, row: Row, lock: boolean) {
  const { rows } = await client.query<NonNullable<Item['share']>>(`
    SELECT id,version,project_id,provider_revision_ids,created_at FROM memory_shares
    WHERE item_id=$1 AND project_id=$2 AND version=$3 ${lock ? 'FOR SHARE' : ''}`, [row.id, row.project_id, row.version]);
  return rows[0] ?? null;
}

// Readers outside the owner's bank only ever see an active projection.
// Recheck both parties, including the author's continued publication rights.
export async function read(client: PoolClient, user: User, itemId: string, lock: Lock = 'read', privateOnly = false): Promise<Read> {
  const pin = lock !== 'none';
  // Deleting an Agent locks the persona before the items. Pin it in the
  // scan predicate, before the outer row lock, including GET by opaque ID.
  // Recheck the whole scope after any wait on the item itself.
  const persona = pin ? `AND (m.agent_id IS NULL OR EXISTS (
    SELECT FROM memory_agents a WHERE a.id=m.agent_id AND a.user_id=$1
      AND a.workspace_id=$2 AND a.deleted_at IS NULL FOR SHARE OF a))` : '';
  const { rows: [row] } = await client.query<Row>(`SELECT ${columns},${analytics} FROM memory_items m
    LEFT JOIN memory_frequency f ON f.item_id=m.id AND f.user_id=$1
    WHERE m.id=$3 AND m.workspace_id=$2 AND m.deleted_at IS NULL ${persona}
      AND (m.user_id=$1 OR (NOT $4::boolean AND EXISTS(
        SELECT FROM memory_shares s JOIN projects p ON p.id=s.project_id AND p.workspace_id=m.workspace_id
        WHERE s.item_id=m.id AND s.version=m.version AND s.project_id=m.project_id AND p.status='active'
          AND (p.owner_id=$1 OR p.visibility='workspace' OR EXISTS(
            SELECT FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=$1)))))
    ${lock === 'write' ? 'FOR UPDATE OF m' : pin ? 'FOR SHARE OF m' : ''}`,
  [user.id, user.workspace_id, itemId, privateOnly || lock === 'write']);
  if (!row) throw missing();
  const own = row.user_id === user.id;
  const share = row.project_id && !row.agent_id ? await projection(client, row, pin) : null;
  try {
    await scope(client, user, row.project_id, row.agent_id, pin);
    if (!own) {
      if (!share || !row.project_id || row.agent_id || row.origin !== 'manual' || row.source.kind !== 'manual'
        || row.policy === 'local' || row.status !== 'confirmed' || row.expired) throw missing();
      const author = await active(client, { ...user, id: row.user_id }, pin);
      await project(client, author, row.project_id, true, pin);
    }
    if (!await validSource(client, user, row, pin)) throw missing();
  } catch (error) {
    if (error instanceof HttpError && [403,404,409].includes(error.statusCode)) throw missing();
    throw error;
  }
  // Lock waits on other objects can outlive a short validity interval.
  if (row.expires_at && pin) {
    row.expired = (await client.query('SELECT expires_at<=clock_timestamp() AS expired FROM memory_items WHERE id=$1', [row.id])).rows[0].expired;
    if (row.expired && !own) throw missing();
  }
  return { row, share, own };
}

export async function previousChoice(client: PoolClient, row: Pick<Row,'user_id'|'id'|'agent_id'|'project_id'|'slot'>, lock = false) {
  if (!row.slot) return null;
  const { rows } = await client.query<{id: string;version: number;source: Source;project_id:string|null}>(`
    SELECT id,version,source,project_id FROM memory_items
    WHERE user_id=$1 AND project_id IS NOT DISTINCT FROM $2::uuid AND agent_id IS NOT DISTINCT FROM $3::uuid
      AND id<>$4 AND slot=$5 AND status='confirmed' ${lock ? 'FOR UPDATE' : ''}`,
  [row.user_id,row.project_id,row.agent_id,row.id,row.slot]);
  return rows[0] ?? null;
}

export async function view(client: PoolClient, user: User, { row, share, own }: Read): Promise<Item> {
  const { id,version,category,status,policy,origin,content,slot,project_id,agent_id,confidence,importance,source,expired } = row;
  const prior = own && status === 'pending' && await previousChoice(client, row);
  const conflict = prior && await validSource(client, user, prior, false) ? { id: prior.id, version: prior.version } : null;
  return {
    id,version,category,status,policy,origin,content,slot,project_id,agent_id,confidence,importance,source,expired,conflict,
    scope: !own ? 'shared' : project_id ? agent_id ? 'agent_project' : 'project' : agent_id ? 'agent' : 'user',
    created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString(), expires_at: row.expires_at?.toISOString() ?? null,
    last_used_at: row.last_used_at?.toISOString() ?? null, use_count: row.use_count, occurrences: own ? row.occurrences : 1,
    sharing_version: own ? row.sharing_version : null, share: own ? share : null, indexed: own && row.indexed, replaces: own ? row.replaces : null,
  };
}

export async function getItem(user: User, itemId: string) {
  return transaction(async client => view(client, user, await read(client, user, itemId)));
}

export async function history(user: User, itemId: string, before?: number) {
  return transaction(async client => {
    await read(client, user, itemId, 'read', true);
    const { rows } = await client.query(`SELECT version,content,category,slot,policy,status,importance,expires_at,created_at
      FROM memory_versions WHERE item_id=$1 AND ($2::integer IS NULL OR version<$2) ORDER BY version DESC LIMIT 51`, [itemId,before]);
    return { items: rows.slice(0,50), has_more: rows.length > 50 };
  });
}

// Only for the source-filtered shortlist. Re-read each final selection
// (including its dynamic sources) under the publication locks before use.
export async function privateRows(client: PoolClient, user: User, ids: string[]) {
  const { rows } = await client.query<Row>(`SELECT ${columns},${analytics} FROM memory_items m
    LEFT JOIN memory_frequency f ON f.item_id=m.id AND f.user_id=$1
    WHERE m.user_id=$1 AND m.workspace_id=$2 AND m.id=ANY($3)
      AND m.status='confirmed'`, [user.id,user.workspace_id,ids]);
  return new Map(rows.map(row => [row.id, { row, share: null, own: true }]));
}
