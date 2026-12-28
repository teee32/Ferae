import { transaction, type PoolClient } from '../db.js';
import type { User } from '../types.js';
import { active, persona } from './access.js';
import { conflict, missing } from './schema.js';

// Writers to an owner's bank serialize brief changes to slots and tombstones.
// Readers never take this lock. Do not hold it over a network request.
export async function writer(client: PoolClient, user: User) {
  await active(client, user);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('ferae.memory.'||$1,0))", [user.id]);
}

export async function clearDerived(client: PoolClient, ids: string[], shareId?: string) {
  if (!ids.length) return;
  // Invalidate the full transitive closure, including older checkpoints.
  // Keep dependency rows to prevent a later rebuild from using the original
  // user message or answer, which still belong to the research archive.
  const from = `SELECT target_id FROM memory_uses WHERE item_id=ANY($1) AND ($2::uuid IS NULL OR share_id=$2)`;
  await client.query(`UPDATE research_jobs SET result=NULL WHERE kind='agent_task' AND result IS NOT NULL
    AND id IN (${from} AND target_kind='agent_job')`, [ids,shareId]);
  await client.query(`UPDATE thread_context_checkpoints SET summary='' WHERE summary<>''
    AND id IN (${from} AND target_kind='checkpoint')`, [ids,shareId]);
}

export async function resetProjections(client: PoolClient, ids: string[]) {
  if (!ids.length) return;
  await client.query('DELETE FROM memory_shares WHERE item_id=ANY($1)', [ids]);
  await client.query('DELETE FROM memory_embeddings WHERE item_id=ANY($1)', [ids]);
  await client.query('DELETE FROM memory_frequency WHERE item_id=ANY($1)', [ids]);
  await clearDerived(client, ids);
}

type Gone = { id: string; version: number; status: 'forgotten' | 'rejected' };
export async function erase(client: PoolClient, user: User, ids: string[], status: Gone['status']) {
  if (!ids.length) return [];
  const { rows } = await client.query<Gone>(`UPDATE memory_items SET status=$4,content='',content_hash='',normalized_text='',
    slot=NULL,source='{}',search_vector=''::tsvector,expires_at=NULL,replaces=NULL,confidence=0,importance=1,occurrences=0,
    deleted_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1
    WHERE id=ANY($1) AND user_id=$2 AND workspace_id=$3 AND deleted_at IS NULL RETURNING id,version,status`,
  [ids, user.id, user.workspace_id, status]);
  const changed = rows.map(r => r.id);
  await client.query('DELETE FROM memory_versions WHERE item_id=ANY($1)', [changed]);
  await resetProjections(client, changed);
  return rows;
}

// Losing access to a project/source never prevents deleting one's own item.
// Do not read or return the body, source, scope or revision history here.
export async function forget(user: User, itemId: string, version: number) {
  return transaction(async client => {
    await writer(client, user);
    const { rows: [row] } = await client.query<Gone>(`SELECT id,version,status FROM memory_items WHERE id=$1
      AND user_id=$2 AND workspace_id=$3 FOR UPDATE`, [itemId,user.id,user.workspace_id]);
    if (!row) throw missing();
    if (row.status === 'forgotten' || row.status === 'rejected') return row;
    if (row.version !== version) throw conflict();
    return (await erase(client, user, [itemId], 'forgotten'))[0];
  });
}

export async function deleteAgent(user: User, agentId: string, version: number) {
  return transaction(async client => {
    await writer(client, user);
    const current = await persona(client, user, agentId, 'write');
    if (current.version !== version) throw conflict();
    const { rows } = await client.query<{id:string}>(`SELECT id FROM memory_items WHERE user_id=$1 AND agent_id=$2
      AND deleted_at IS NULL ORDER BY id FOR UPDATE`, [user.id,agentId]);
    await erase(client, user, rows.map(r => r.id), 'forgotten');
    await client.query(`UPDATE memory_agents SET deleted_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1,
      name='',role='',template_key=NULL,template_version=NULL WHERE id=$1`, [agentId]);
    return { id: agentId, version: version + 1, forgotten: rows.length };
  });
}
