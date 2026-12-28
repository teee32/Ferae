import { randomUUID } from 'node:crypto';
import { embedTexts, lockInteractiveGrant, resolveProvider, type ResolvedProvider } from '../credentials/runtime.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { embeddingFingerprint } from '../research/indexer.js';
import { localBudget } from '../scheduling/budget.js';
import type { User } from '../types.js';
import { destinations, preferences, scope } from './access.js';
import { checkText } from './privacy.js';
import { hasVectors, type VectorQuery } from './query.js';
import { deadlines, expiredAtReturn } from './sources.js';
import { assemble } from './rank.js';
import { read } from './read.js';
import { conflict, indexItem, invalid, parse, recall, stale, type Recall } from './schema.js';

const notIndexed = () => new HttpError(409, 'memory_index_missing', '所选范围没有当前修订的记忆向量');
type Destination = { revision: string; provider: string; version: number; project?: string };
async function consent(client: PoolClient, user: User, revision: string, project?: string): Promise<Destination> {
  const settings = await preferences(user, client, true);
  if (!settings.enabled || !settings.provider_revision_ids.includes(revision)) throw stale();
  const [target] = (await destinations(client, user, [revision]))!;
  if (target.purpose !== 'embedding') throw invalid();
  return { revision, provider:target.provider_id, version:settings.version, project };
}

function model(user: User, target: Destination, grantId?: string) {
  return resolveProvider(user.id, { purpose:'embedding',provider_id:target.provider,revision_id:target.revision,
    project_id:target.project,grant_id:grantId });
}

function vector(values: number[]) {
  const v = values.map(Math.fround);
  if (v.length>8192 || !v.every(Number.isFinite) || !v.some(n => n!==0)) throw new HttpError(502,'embedding_shape','模型没有返回可用向量');
  return v;
}

type Pin = {id:string;version:number};
export type Indexed = { id:string;version:number;space_id:string;dimensions:number };
export type IndexPlan = { target: Destination; items: Pin[] };
export async function indexPlan(client: PoolClient, user: User, items: Pin[], revision: string): Promise<IndexPlan> {
  if (!items.length || new Set(items.map(i=>i.id)).size !== items.length) throw invalid();
  const first = await read(client,user,items[0].id,'read',true);
  const target = await consent(client,user,revision,first.row.project_id ?? undefined);
  const plan = { target, items:[...items].sort((a,b) => a.id.localeCompare(b.id)) };
  await currentItems(client,user,plan);
  return plan;
}
async function currentItems(client: PoolClient, user: User, plan: IndexPlan) {
  const { target } = plan;
  const grant = await consent(client,user,target.revision,target.project);
  if (grant.version !== target.version || grant.provider !== target.provider) throw stale();
  const rows = [];
  for (const pin of plan.items) {
    const { row } = await read(client,user,pin.id,'read',true);
    if (row.version !== pin.version) throw conflict();
    if (row.status !== 'confirmed' || row.expired || row.policy !== 'auto' || (row.project_id ?? undefined) !== target.project) throw stale();
    rows.push(row);
  }
  return rows;
}

export type IndexFence = {
  grantId: string;
  signal: AbortSignal;
  lock(client: PoolClient, phase: 'send'|'commit'):Promise<void>;
  publish(client: PoolClient, count:number):Promise<void>;
  verify(client: PoolClient):Promise<void>;
};

export async function indexPlanWithGrant(user: User, plan: IndexPlan, fence?: IndexFence) {
  const { target } = plan;
  const provider = await model(user,target,fence?.grantId);
  const rows = await transaction(client => currentItems(client,user,plan));
  const guard = async (client: PoolClient) => {
    const now = await currentItems(client,user,plan);
    if (!await lockInteractiveGrant(client,user.workspace_id,provider,(await deadlines(client,now)).map(d => d.time))) throw stale();
    fence?.signal.throwIfAborted();
  };
  const raw = await embedTexts(provider, rows.map(row => row.content), fence?.signal, () => transaction(async client => {
    await guard(client);
    if (fence) { await fence.lock(client,'send'); await guard(client); await fence.verify(client); }
  }));
  const vectors = raw.map(vector);
  return transaction(async client => {
    await guard(client);
    await fence?.lock(client,'commit');
    const dimensions = vectors[0].length;
    const result = await client.query<{id:string}>(`INSERT INTO embedding_spaces
      (id,workspace_id,fingerprint,provider_id,provider_revision_id,model,dimensions)
      VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(workspace_id,fingerprint,dimensions) DO UPDATE SET model=EXCLUDED.model RETURNING id`,
    [randomUUID(),user.workspace_id,embeddingFingerprint(provider),provider.profile_id,provider.revision_id,provider.model,dimensions]);
    const space_id = result.rows[0].id;
    const indexed: Indexed[] = [];
    for (const [i, row] of rows.entries()) {
      await client.query(`INSERT INTO memory_embeddings(item_id,version,space_id,provider_revision_id,embedding)
        VALUES ($1,$2,$3,$4,$5::vector) ON CONFLICT(item_id,space_id) DO UPDATE SET
        version=excluded.version,provider_revision_id=excluded.provider_revision_id,embedding=excluded.embedding,created_at=clock_timestamp()`,
      [row.id,row.version,space_id,provider.revision_id,JSON.stringify(vectors[i])]);
      indexed.push({ id:row.id,version:row.version,space_id,dimensions });
    }
    await fence?.publish(client,indexed.length);
    await guard(client);
    await fence?.verify(client);
    return indexed;
  });
}

export async function indexMemory(user: User, itemId: string, raw: unknown) {
  const input = parse(indexItem,raw);
  const plan = await transaction(client => indexPlan(client,user,[{id:itemId,version:input.expected_version}],input.provider_revision_id));
  return (await indexPlanWithGrant(user,plan))[0];
}

async function queryVector(user: User, input: Recall, revision: string) {
  checkText(input.q);
  const check = async (client: PoolClient, provider?: ResolvedProvider, version?: number) => {
    await scope(client,user,input.project_id,input.agent_id);
    const target = await consent(client,user,revision,input.project_id);
    if (version && target.version !== version) throw stale();
    const settings = await preferences(user,client,true);
    if (!await hasVectors(client,user,input.project_id,input.agent_id,settings,revision)) throw notIndexed();
    if (provider) await lockInteractiveGrant(client,user.workspace_id,provider);
    return target;
  };
  const target = await transaction(client => check(client));
  const provider = await model(user,target);
  const [v] = await embedTexts(provider,[input.q],undefined,() => transaction(async client => {
    await check(client,provider,target.version);
  }));
  const values = vector(v);
  return { values,provider,version:target.version };
}

// Use only within a transaction. Keep concurrent exact scans from each
// recruiting several workers on a small host. Pool sessions stay unchanged.
export async function limitVectorWorkers(client: PoolClient) {
  if (localBudget().cpuCores<=2) await client.query('SET LOCAL max_parallel_workers_per_gather=0');
}

export async function recallMemory(user: User, raw: unknown) {
  const input = parse(recall,raw);
  const { items, provider_revision_id:revision } = input;
  let mode = input.mode ?? 'fulltext';
  if ((mode !== 'fulltext') !== !!revision || (items && (revision || new Set(items.map(i=>i.id)).size !== items.length
      || items.length > (input.limit ?? 8)))) throw invalid();
  let query: Awaited<ReturnType<typeof queryVector>> | undefined;
  if (revision) {
    try { query = await queryVector(user,input,revision); }
    catch (error) {
      if (mode !== 'hybrid' || !(error instanceof HttpError) || error.code !== 'memory_index_missing') throw error;
      mode = 'fulltext';
    }
  }
  return transaction(async client => {
    const settings = await preferences(user,client,true);
    if (!settings.enabled) throw new HttpError(409,'memory_disabled','长期记忆已暂停');
    let vector: VectorQuery | undefined;
    if (query && revision) {
      await limitVectorWorkers(client);
      const { provider,values } = query;
      if (settings.version !== query.version || !settings.provider_revision_ids.includes(revision)) throw stale();
      const { rows } = await client.query<{id:string}>(`SELECT id FROM embedding_spaces
        WHERE workspace_id=$1 AND fingerprint=$2 AND dimensions=$3`,[user.workspace_id,embeddingFingerprint(provider),values.length]);
      if (rows.length) vector = {space:rows[0].id,revision,vector:values};
    }
    const result = await assemble(client,user,{
      q:input.q,projectId:input.project_id,agentId:input.agent_id,settings,items,mode,vector,
      budget:input.token_budget ?? settings.token_budget,limit:input.limit,
    });
    const selected = result.hits.map(hit=>hit.item);
    if (query) {
      const times = (await deadlines(client,selected)).map(d=>d.time);
      if (!await lockInteractiveGrant(client,user.workspace_id,query.provider,times)) throw stale();
      // Model aliases can change dimensions. An embedding space may exist
      // only for other projects. Hybrid already ran the lexical pass.
      if (!result.hasEligibleVectors) {
        if (mode === 'semantic') throw notIndexed();
        mode = 'fulltext';
      }
    } else if ((await expiredAtReturn(client,selected)).size) throw stale();
    return { items:result.hits,tokens:result.tokens,mode:items ? 'selected' as const : mode };
  });
}
