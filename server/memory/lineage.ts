import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { preferences, scope, type Reader } from './access.js';
import { allowed, type Selection, type Used } from './rank.js';
import { read } from './read.js';
import { stale, type MemoryAudience, type MemoryKind, type MemoryTarget, type Settings } from './schema.js';

type Receipt = {
  target_id: string; target_kind: MemoryKind; item_id: string; version: number; share_id: string | null;
  relation: Used['relation']; reason: Used['reason']; tokens: number; position: number;
  agent_id: string | null; project_id: string | null;
};

export function selection(audience: MemoryAudience, settings: Settings): Selection {
  return { settings, agentId: audience.selection?.agent_id, projectId: audience.projectId,
    providerRevisionId: audience.providerRevisionId, items: audience.selection?.items };
}

async function receipts(client: Reader, user: User, targets: MemoryTarget[]) {
  if (!targets.length) return [];
  const { rows } = await client.query<Receipt>(`SELECT u.target_kind,u.target_id,u.item_id,u.version,u.share_id,u.agent_id,
    u.project_id,u.relation,u.reason,u.tokens,u.position
    FROM memory_uses u JOIN unnest($2::text[],$3::uuid[]) AS t(kind,id) ON t.kind=u.target_kind AND t.id=u.target_id
    WHERE u.user_id=$1 ORDER BY u.target_kind,u.target_id,u.position,u.item_id`,
  [user.id, targets.map(t => t.kind), targets.map(t => t.id)]);
  return rows;
}

export async function hasMemoryTargets(user: User, kind: MemoryKind, ids: string[], client: Reader = db) {
  if (!ids.length) return new Set<string>();
  const { rows } = await client.query<{target_id:string}>(`SELECT DISTINCT target_id FROM memory_uses
    WHERE user_id=$1 AND target_kind=$2 AND target_id=ANY($3)`, [user.id,kind,ids]);
  return new Set(rows.map(row => row.target_id));
}

// A display check permits reading one's original candidate. Re-sending a
// history or summary is a new use and requires the current destination, exact
// scope, confirmed head and any explicit allow-list. No circular history reads.
async function resolve(client: PoolClient, user: User, rows: Receipt[], audience?: MemoryAudience, config?: Settings) {
  const blocked = new Set<string>();
  const pins = new Map<string, Used>();
  if (!rows.length) return { blocked, pins };
  const settings = audience && (config ?? await preferences(user, client));
  if (audience && (audience.selection?.mode === 'off' || !settings?.enabled ||
    !settings.provider_revision_ids.includes(audience.providerRevisionId))) {
    for (const row of rows) blocked.add(row.target_id);
    return { blocked, pins };
  }
  const seen = new Map<string, Used | null>();
  for (const row of rows) {
    const key = [row.item_id,row.version,row.share_id,row.project_id,row.agent_id,row.relation === 'capture'].join('/');
    if (!seen.has(key)) {
      try {
        if (audience && (row.project_id !== (audience.projectId ?? null)
          || row.agent_id !== (audience.selection?.agent_id ?? null))) throw stale();
        await scope(client, user, row.project_id, row.agent_id, false);
        const value = await read(client, user, row.item_id, 'none');
        const item = value.row;
        if (item.version !== row.version || item.expired || (value.own ? null : value.share?.id) !== row.share_id
          || (item.status !== 'confirmed' && !(row.relation === 'capture' && item.status === 'pending'))
          || (audience && settings && !allowed(value, selection(audience, settings)))) throw stale();
        seen.set(key, { id:item.id, version:item.version, shareId:row.share_id, expires:item.expires_at?.toISOString() ?? null,
          relation:'inherited',reason:'inherited',position:0,tokens:0 });
      } catch (error) {
        if (!(error instanceof HttpError && [403,404,409].includes(error.statusCode))) throw error;
        seen.set(key, null);
      }
    }
    const pin = seen.get(key);
    if (!pin) blocked.add(row.target_id);
    else pins.set(pin.id, pin);
  }
  return { blocked, pins };
}

export async function unavailableTargets(user: User, kind: MemoryKind, ids: string[], audience?: MemoryAudience, client?: PoolClient): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const run = async (tx: PoolClient) => {
    const rows = await receipts(tx, user, ids.map(id => ({kind,id})));
    return (await resolve(tx, user, rows, audience)).blocked;
  };
  if (client) return run(client);
  return transaction(run);
}

export async function inherited(client: PoolClient, user: User, targets: MemoryTarget[], audience: MemoryAudience, settings: Settings) {
  const rows = await receipts(client, user, targets);
  const result = await resolve(client, user, rows, audience, settings);
  if (result.blocked.size) throw stale();
  return result.pins;
}

export async function record(client: PoolClient, user: User, audience: MemoryAudience, targets: MemoryTarget[], pins: Used[]) {
  if (!pins.length || !targets.length) return;
  const ordered = [...pins].sort((a,b) => a.id.localeCompare(b.id));
  const data = ordered.map(({ id,version,shareId,relation,reason,tokens,position }) =>
    ({ id,version,share_id:shareId,relation,reason,tokens,position }));
  await client.query(`INSERT INTO memory_uses(user_id,target_kind,target_id,item_id,version,share_id,agent_id,project_id,
    provider_revision_id,relation,reason,tokens,position)
    SELECT $1,t.kind,t.id,p.id,p.version,p.share_id,$2,$3,$4,p.relation,p.reason,p.tokens,p.position
    FROM jsonb_to_recordset($5) AS t(kind text,id uuid)
    CROSS JOIN jsonb_to_recordset($6) AS p(id uuid,version int,share_id uuid,relation text,reason text,tokens int,position int)`,
  [user.id,audience.selection?.agent_id,audience.projectId,audience.providerRevisionId,JSON.stringify(targets),JSON.stringify(data)]);
  const used = ordered.filter(p => p.relation === 'direct').map(p => p.id);
  if (used.length) await client.query(`INSERT INTO memory_frequency(user_id,item_id) SELECT $1,unnest($2::uuid[])
    ON CONFLICT(user_id,item_id) DO UPDATE SET uses=memory_frequency.uses+1,last_used_at=clock_timestamp()`, [user.id,used]);
}

export async function uses(user: User, target: MemoryTarget) {
  return transaction(async client => {
    const rows = await receipts(client, user, [target]);
    const { blocked } = await resolve(client, user, rows);
    return { items: blocked.size ? [] : rows.map(({item_id:id,version,relation,reason,position,tokens}) => ({id,version,relation,reason,position,tokens})) };
  });
}
