import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { preferences, scope } from './access.js';
import { resetProjections, writer } from './erase.js';
import { learn, type Activity } from './experience.js';
import type { Claim, Progress } from './jobs.js';
import { read, view } from './read.js';
import { stale } from './schema.js';
import { validSource, type SourceRef } from './sources.js';
import { rememberVersion } from './write.js';

export const batch = 32;
export const emptyProgress = (): Progress => ({processed:0,candidates:0,merged:0,linked:0,retired:0,indexed:0});

type Ref = SourceRef & {id:string;version:number;agent_id:string|null};
type Related = Ref & {from_id:string;relation:'similar'|'conflict'|'related'};
const invisible = (error:unknown) => error instanceof HttpError && [403,404,409].includes(error.statusCode);

// Reading the recent window once per scope matters on large project banks.
// Only the most recent 64 peers compete for each item (one extra if the item
// itself is in the window). A link suggests review, never an automatic merge.
async function related(client:PoolClient, user:User, refs:Ref[]) {
  const {project_id,agent_id} = refs[0];
  await scope(client,user,project_id,agent_id);
  const ids = [];
  for (const item of refs) if (await validSource(client,user,item,true)) ids.push(item.id);
  if (!ids.length) return { ids, edges: [] };
  // Each item compares at most 64 texts. Compute each trigram score once
  // for the filter, the ordering and the relation. Keep the tie-breaks.
  const { rows } = await client.query<Related>(`WITH recent AS MATERIALIZED (
      SELECT id,version,source,project_id,agent_id,slot,normalized_text,updated_at FROM memory_items
      WHERE user_id=$1 AND workspace_id=$2 AND project_id IS NOT DISTINCT FROM $3 AND agent_id IS NOT DISTINCT FROM $4
        AND status IN ('pending','confirmed') AND deleted_at IS NULL
        AND (expires_at IS NULL OR expires_at>statement_timestamp()) ORDER BY updated_at DESC,id LIMIT 65
    )
    SELECT m.id AS from_id,p.id,p.version,p.source,p.project_id,p.agent_id,p.relation FROM memory_items m
    CROSS JOIN LATERAL (
      WITH scored AS MATERIALIZED (
        SELECT id, version, source, project_id, agent_id, slot=m.slot AS same,
          similarity(normalized_text,m.normalized_text) AS score
        FROM recent WHERE id<>m.id ORDER BY updated_at DESC,id LIMIT 64
      )
      SELECT s.*, CASE WHEN same THEN 'conflict' WHEN score>=0.8 THEN 'similar' ELSE 'related' END AS relation
      FROM scored s WHERE same OR score>=0.42
      ORDER BY same DESC NULLS LAST,score DESC,id LIMIT 4
    ) p WHERE m.id=ANY($5) AND m.user_id=$1 AND m.workspace_id=$2`,
  [user.id,user.workspace_id,project_id,agent_id,ids]);
  const allowed = new Map<string,boolean>();
  const edges = [];
  for (const row of rows) {
    if (!allowed.has(row.id)) allowed.set(row.id,await validSource(client,user,row,true));
    if (allowed.get(row.id)) edges.push(row);
  }
  return { ids, edges };
}

async function markChanges(client: PoolClient, user: User, rows: Ref[], progress: Progress) {
  if (!rows.length) return;
  const edges: Related[] = [];
  const reviewed = new Set<string>();
  const groups = new Map<string,Ref[]>();
  for (const item of rows) {
    const key = [item.project_id,item.agent_id].join('/');
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key,[item]);
  }
  for (const group of groups.values()) {
    try {
      const result = await related(client,user,group);
      for (const id of result.ids) reviewed.add(id);
      edges.push(...result.edges);
    } catch (error) { if (!invisible(error)) throw error; }
  }
  // Unreadable sources stay invisible. Put them at the end of the manual
  // queue so that a denied item cannot keep waking a background worker or
  // starve other restored items in a subsequent manual batch.
  const deferred = rows.filter(row => !reviewed.has(row.id));
  if (deferred.length) {
    const held = await client.query(`UPDATE memory_changes SET deferred_at=clock_timestamp()
      WHERE user_id=$1 AND item_id=ANY($2)`, [user.id,deferred.map(row => row.id)]);
    progress.processed += held.rowCount ?? 0;
  }
  if (!reviewed.size) return;
  // The initial FOR SHARE pin protects these versions for this transaction.
  // Consume their narrow queue entries without upgrading body locks. A
  // concurrent reader can finish even while the links are being inserted.
  const marked = await client.query<{id:string;version:number}>(`DELETE FROM memory_changes c USING memory_items m
    WHERE c.item_id=ANY($1) AND c.user_id=$2 AND c.item_id=m.id AND c.version=m.version
      AND m.user_id=$2 AND m.workspace_id=$3 AND (m.expires_at IS NULL OR m.expires_at>clock_timestamp())
    RETURNING c.item_id AS id,c.version`,[[...reviewed],user.id,user.workspace_id]);
  progress.processed += marked.rows.length;
  if (!edges.length || !marked.rows.length) return;
  const versions = new Map(marked.rows.map(r=>[r.id,r.version]));
  const links = [];
  for (const {from_id,id,version,relation} of edges) {
    const from = versions.get(from_id);
    if (!from) continue;
    const [a,b,v,w] = from_id<id ? [from_id,id,from,version] : [id,from_id,version,from];
    links.push({a,b,v,w,relation});
  }
  if (links.length) {
    const result = await client.query(`INSERT INTO memory_links(item_id,version,other_id,other_version,relation)
      SELECT a,v,b,w,relation FROM jsonb_to_recordset($1) AS x(a uuid,b uuid,v int,w int,relation text)
      ON CONFLICT DO NOTHING`,[JSON.stringify(links)]);
    progress.linked += result.rowCount ?? 0;
  }
}

export async function reflect(user: User, client: PoolClient, id: string) {
  const value = await read(client,user,id,'read',true);
  const current = await view(client,user,value);
  const { rows } = await client.query<{id:string;version:number;relation:Related['relation']}>(`
    SELECT other_id AS id,other_version AS version,relation FROM memory_links WHERE item_id=$1 AND version=$2
    UNION ALL SELECT item_id,version,relation FROM memory_links WHERE other_id=$1 AND other_version=$2
    ORDER BY id LIMIT 16`,[id,current.version]);
  const linked = [];
  for (const row of rows) {
    try {
      const {row:item} = await read(client,user,row.id,'read',true);
      if (item.version===row.version && !item.expired && item.status!=='superseded') linked.push(row);
    } catch (error) { if (!invisible(error)) throw error; }
  }
  const can_propose = !current.expired && current.status==='confirmed' && current.occurrences>=2
    && current.source.kind==='outcome' && current.source.result==='succeeded';
  return { item:current, linked, can_propose };
}

export async function organize(client: PoolClient, user: User, claim: Claim) {
  await writer(client,user);
  const config = await preferences(user,client,true);
  if (!config.enabled || config.version!==claim.settings_version || (claim.automatic && !config.background)) throw stale();
  const progress = emptyProgress();
  if (config.background && config.learn_from_tasks) {
    const { rows } = await client.query<Activity & {sequence:string}>(`SELECT a.sequence,a.job_id,a.event_cursor::text,j.project_id
      FROM memory_activity a LEFT JOIN research_jobs j ON j.id=a.job_id AND j.user_id=a.user_id
      WHERE a.user_id=$1 AND a.settings_version=$2 ORDER BY a.sequence LIMIT $3 FOR UPDATE OF a`,[user.id,config.version,batch]);
    for (const event of rows) {
      if (!event.project_id) continue;
      try {
        const result = await learn(client,user,event);
        if (result?.merged) progress.merged++;
        else if (result) progress.candidates++;
      } catch (error) { if (!invisible(error)) throw error; }
    }
    if (rows.length) await client.query('DELETE FROM memory_activity WHERE sequence=ANY($1)',[rows.map(r=>r.sequence)]);
    progress.processed += rows.length;
  }
  // Interactive readers can hold item locks in ranked order. Never wait on
  // them in chronological order. Skipped changes keep their original cursor
  // and are still eligible in the next small batch.
  // Expiration already blocks all uses by database clock. Housekeeping also
  // drops old vectors and materialized summaries. No historical rescanning.
  const { rows: expired } = await client.query<{id:string}>(`SELECT id FROM memory_items
    WHERE user_id=$1 AND workspace_id=$2 AND deleted_at IS NULL AND status IN ('pending','confirmed') AND expires_at<=statement_timestamp()
    ORDER BY expires_at,id LIMIT $3 FOR UPDATE SKIP LOCKED`,[user.id,user.workspace_id,batch-progress.processed]);
  for (const {id} of expired) {
    await client.query(`UPDATE memory_items SET status='superseded',version=version+1,updated_at=clock_timestamp() WHERE id=$1`,[id]);
    await rememberVersion(client,id);
  }
  await resetProjections(client,expired.map(e=>e.id));
  progress.processed += expired.length;
  progress.retired = expired.length;
  const { rows } = await client.query<Ref>(`SELECT m.id,m.version,m.source,m.project_id,m.agent_id
    FROM memory_changes c JOIN memory_items m ON m.id=c.item_id AND m.version=c.version AND m.user_id=c.user_id
    WHERE c.user_id=$1 AND m.workspace_id=$2 AND m.status IN ('pending','confirmed')
      AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())
    ${claim.automatic ? 'AND c.deferred_at IS NULL' : ''}
    ORDER BY c.deferred_at NULLS FIRST,c.updated_at,c.item_id LIMIT $3 FOR SHARE OF m SKIP LOCKED`,
  [user.id,user.workspace_id,batch-progress.processed]);
  await markChanges(client,user,rows,progress);
  return progress;
}
