import { randomUUID } from 'node:crypto';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest, prepareSearchText } from '../research/text.js';
import type { User } from '../types.js';
import { destinations, preferences, project, scope } from './access.js';
import { clearDerived, erase, resetProjections, writer } from './erase.js';
import { checkText, inferredSlot, risky } from './privacy.js';
import { previousChoice, read, view, type Row } from './read.js';
import { conflict, edit, invalid, parse, retain, review, share, stale, type Edit, type Item, type Retain, type Source } from './schema.js';
import { pinSource, validSource } from './sources.js';

export async function rememberVersion(client: PoolClient, id: string) {
  await client.query(`INSERT INTO memory_versions(item_id,version,content,category,slot,policy,status,importance,expires_at,created_at)
    SELECT id,version,content,category,slot,policy,status,importance,expires_at,updated_at FROM memory_items WHERE id=$1`, [id]);
}

function values(input: Retain, origin: Item['origin']) {
  const { content, category } = input;
  checkText(content, input.slot);
  if (input.expires_at && Date.parse(input.expires_at) <= Date.now()) throw invalid();
  const slot = input.slot === undefined && category === 'preference' ? inferredSlot(content) : input.slot ?? null;
  const restricted = category === 'hypothesis' || ['source','agent','import'].includes(origin);
  const policy = risky(content) || input.policy === 'local' ? 'local'
    : restricted ? 'selected' : input.policy ?? 'auto';
  const { normalized, terms } = prepareSearchText(content);
  return { content, category, slot, policy, normalized, terms, hash: digest(normalized),
    importance: input.importance ?? 3, expires: input.expires_at ?? null };
}

export type Entry = {
  input: Retain; source: Source; origin: Item['origin']; confidence: number; occurrences?: number;
};
// Auto-capture never updates a trusted fact in place. Candidates with the
// same slot require the old ID and version in the confirmation transaction.
export async function insertItem(client: PoolClient, user: User, entry: Entry) {
  const { input, source, origin, confidence } = entry;
  const data = values(input, origin);
  const id = randomUUID();
  const confirmed = origin === 'manual' && input.confirmed && !risky(input.content) && input.category !== 'hypothesis';
  const prior = confirmed && data.slot && await previousChoice(client, {
    id, user_id: user.id, project_id: input.project_id ?? null, agent_id: input.agent_id ?? null, slot: data.slot,
  });
  const { rows } = await client.query<{id:string;version:number}>(`INSERT INTO memory_items
    (id,user_id,workspace_id,project_id,agent_id,category,origin,status,policy,content,content_hash,
     normalized_text,search_vector,slot,source,importance,confidence,expires_at,occurrences)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,to_tsvector('simple',$13),$14,$15,$16,$17,$18,$19)
    ON CONFLICT DO NOTHING RETURNING id,version`,
  [id,user.id,user.workspace_id,input.project_id,input.agent_id,data.category,origin,confirmed && !prior ? 'confirmed' : 'pending',
    data.policy,data.content,data.hash,data.normalized,data.terms,data.slot,source,data.importance,confidence,data.expires,entry.occurrences ?? 1]);
  if (!rows.length) return null;
  await rememberVersion(client, id);
  return rows[0];
}

export async function retainMemory(user: User, raw: unknown, fromAgent = false) {
  const input = parse(retain, raw);
  if (fromAgent && (!input.agent_id || input.confirmed || input.source)) throw invalid();
  return transaction(async client => {
    await writer(client, user);
    await scope(client, user, input.project_id, input.agent_id);
    if (fromAgent && !(await preferences(user,client,true)).enabled) throw stale();
    const source: Source = fromAgent ? {kind:'agent'} : await pinSource(client, user, input.project_id, input.source);
    const pin = await insertItem(client, user, { input, source, origin: fromAgent ? 'agent' : input.source ? 'source' : 'manual',
      confidence: fromAgent ? 30 : input.source ? 60 : 100 });
    if (!pin) throw new HttpError(409, 'memory_duplicate', '当前范围内已有相同内容，请检查现有记忆或候选');
    return view(client, user, await read(client, user, pin.id));
  });
}

function current(row: Row, version: number) {
  if (row.version !== version || row.status === 'superseded') throw conflict();
}

export async function editMemory(user: User, itemId: string, raw: unknown) {
  const { expected_version, ...patch } = parse(edit, raw);
  if (!Object.keys(patch).length) throw invalid();
  return transaction(async client => {
    await writer(client, user);
    const { row } = await read(client, user, itemId, 'write');
    current(row, expected_version);
    return editLocked(client,user,row,patch);
  });
}

/** The caller holds the owner and item locks and has checked the version. */
export async function editLocked(client: PoolClient, user: User, row: Row, patch: Omit<Edit,'expected_version'>) {
  const itemId = row.id;
  const data = values({ content: row.content, category: row.category, slot: row.slot, policy: row.policy,
    importance: row.importance, expires_at: row.expires_at?.toISOString(), ...patch }, row.origin);
  if (row.status === 'confirmed' && await previousChoice(client, { ...row, slot: data.slot }, true)) throw conflict();
  const reviewNeeded = patch.content !== undefined && (risky(data.content) || row.origin !== 'manual' || data.category === 'hypothesis');
  try {
    await client.query(`UPDATE memory_items SET content=$2,category=$3,slot=$4,importance=$5,policy=$6,expires_at=$7,
      content_hash=$8,normalized_text=$9,search_vector=to_tsvector('simple',$10),version=version+1,
      updated_at=clock_timestamp(),status=CASE WHEN $11 THEN 'pending' ELSE status END WHERE id=$1`,
    [itemId,data.content,data.category,data.slot,data.importance,data.policy,data.expires,data.hash,data.normalized,data.terms,reviewNeeded]);
  } catch (error) {
    if ((error as {code?:string}).code === '23505') throw conflict();
    throw error;
  }
  await resetProjections(client, [itemId]);
  await rememberVersion(client, itemId);
  return view(client, user, await read(client, user, itemId));
}

export async function reviewMemory(user: User, itemId: string, raw: unknown) {
  const input = parse(review, raw);
  return transaction(async client => {
    await writer(client, user);
    const { row } = await read(client, user, itemId, 'write');
    current(row, input.expected_version);
    if (row.status !== 'pending') throw conflict();
    if (input.action === 'reject') {
      if (input.replace) throw invalid();
      return (await erase(client, user, [itemId], 'rejected'))[0];
    }
    if (row.expired) throw stale();
    const prior = await previousChoice(client, row, true);
    // Match the pin exposed by view(). If the old source has disappeared,
    // explicitly confirming this candidate retires the unavailable value as
    // well. Never disclose its ID or resurrect it when the source returns.
    const visible = prior && await validSource(client, user, prior, true) ? prior : null;
    if (input.replace?.id !== visible?.id || input.replace?.version !== visible?.version) throw conflict();
    if (prior) {
      await client.query(`UPDATE memory_items SET status='superseded',version=version+1,updated_at=clock_timestamp() WHERE id=$1`, [prior.id]);
      await rememberVersion(client, prior.id);
      await resetProjections(client, [prior.id]);
    }
    const approved = await client.query(`UPDATE memory_items SET status='confirmed',replaces=$2,version=version+1,updated_at=clock_timestamp()
      WHERE id=$1 AND (expires_at IS NULL OR expires_at>clock_timestamp()) RETURNING version`, [row.id,visible?.id]);
    if (!approved.rowCount) throw stale();
    // Confirmation of an unchanged user statement preserves its provenance.
    // An edit creates a different version and never rebinds an old answer.
    await client.query(`UPDATE memory_uses SET version=$3 WHERE item_id=$1 AND version=$2 AND relation='capture'`,
      [itemId, row.version, approved.rows[0].version]);
    await rememberVersion(client, itemId);
    return view(client, user, await read(client, user, itemId));
  });
}

export async function shareMemory(user: User, itemId: string, raw: unknown) {
  const input = parse(share, raw);
  return transaction(async client => {
    await writer(client, user);
    const { row, share: prior } = await read(client, user, itemId, 'write');
    current(row, input.expected_version);
    if ((input.expected_sharing_version ?? 0)!==row.sharing_version) throw conflict();
    if (input.action === 'withdraw') {
      if (input.provider_revision_ids || !row.project_id || row.agent_id) throw invalid();
      // Even if an earlier share request is still in flight, this withdrawal
      // must prevent it from being accepted after the user's decision.
      await client.query('UPDATE memory_items SET sharing_version=sharing_version+1 WHERE id=$1',[itemId]);
      if (prior) {
        await client.query('DELETE FROM memory_shares WHERE id=$1', [prior.id]);
        await clearDerived(client, [itemId], prior.id);
      }
    } else {
      if (prior) throw conflict();
      if (!row.project_id || row.agent_id || row.status !== 'confirmed' || row.expired || row.policy === 'local'
        || row.origin !== 'manual' || row.source.kind !== 'manual' || risky(row.content)) throw invalid();
      const actor = await scope(client, user, row.project_id);
      await project(client, actor, row.project_id, true);
      const allowed = input.provider_revision_ids ?? [];
      await destinations(client, user, allowed, true);
      await client.query(`INSERT INTO memory_shares(item_id,version,project_id,provider_revision_ids) VALUES ($1,$2,$3,$4)`,
        [itemId,row.version,row.project_id,allowed]);
    }
    return view(client, user, await read(client, user, itemId));
  });
}
