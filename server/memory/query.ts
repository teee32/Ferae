import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { likePattern, normalizeSearch, tokenize } from '../research/text.js';
import type { User } from '../types.js';
import { scope } from './access.js';
import { read, view } from './read.js';
import { invalid, parse, search, type Search, type Settings } from './schema.js';
import { expiredAtReturn, type SourceRef } from './sources.js';
import { visibleSources } from './source-batch.js';

export type VectorQuery = { space: string; revision: string; vector: number[] };
export type Candidates = {
  q: string; projectId?: string; agentId?: string; providerRevisionId?: string;
  settings: Settings; mode: 'fulltext' | 'hybrid' | 'semantic'; vector?: VectorQuery;
};

const stop = new Set([
  '的 了 和 是 在 与 我 我们 什么 怎样 怎么 这 个 请 帮 根据 一下 需要 可以 进行 请问 能否 使用 关于 解释 告诉',
  'a an my how what about this that it is are of to in the please for i tell your use with do from on and or can me',
  'was were did does be been being has have had could would should may might will shall which who where when why',
  'much many some these those their its we you our they',
].join(' ').split(' '));
export function words(q: string) {
  return [...new Set(tokenize(q).filter(w => !stop.has(w) && w.length <= 100 && (w.length > 1 || /[\p{Script=Han}\p{N}]/u.test(w))))].slice(0,32);
}

// These builders accept only internal SQL fragments. All user inputs are
// parameters including the search terms, document identifiers and vectors.
class Filter {
  readonly values: unknown[];
  readonly clauses = ['m.workspace_id=$2', 'm.deleted_at IS NULL'];
  constructor(user: User) { this.values = [user.id, user.workspace_id]; }
  add(value: unknown) { return '$' + this.values.push(value); }
  where() { return this.clauses.join(' AND '); }
  private(project?: string, agent?: string, combine = false, global = false, alias: 'm'|'v' = 'm') {
    const match = (name: string, id: string | undefined, allowNull: boolean) => !id
      ? name+' IS NULL' : '('+name+'='+this.add(id)+(allowNull ? ' OR '+name+' IS NULL' : '')+')';
    return '('+alias+'.user_id=$1 AND '+match(alias+'.project_id', project, combine && global)
      +' AND '+match(alias+'.agent_id', agent, combine)+')';
  }
  shared(project: string, revision?: string) {
    return `(m.user_id<>$1 AND m.project_id=${this.add(project)} AND m.agent_id IS NULL AND m.origin='manual'
      AND m.source->>'kind'='manual' AND m.status='confirmed' AND m.policy<>'local'
      AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp())
      AND EXISTS (SELECT FROM memory_shares s JOIN projects p ON p.id=s.project_id
        JOIN users author ON author.id=m.user_id AND author.workspace_id=p.workspace_id AND author.active
        WHERE s.item_id=m.id AND s.version=m.version AND s.project_id=m.project_id AND p.status='active'
          AND author.role<>'viewer' AND (p.owner_id=author.id OR (p.visibility='workspace' AND author.role IN ('admin','owner'))
             OR EXISTS(SELECT FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=author.id AND pm.role='editor'))
          ${revision ? 'AND '+this.add(revision)+'=ANY(s.provider_revision_ids)' : ''}))`;
  }
  // Dynamic provenance is evaluated against the owner's live source tables,
  // never against a stale index flag. Exclude inaccessible IDs before ranking.
  async sources(client: PoolClient, user: User, matches = 'true') {
    const dynamic = `m.source->>'kind' NOT IN ('manual','import','agent')`;
    const { rows } = await client.query<SourceRef & { id:string }>(
      `SELECT m.id,m.source,m.project_id FROM memory_items m WHERE ${this.where()} AND ${dynamic} AND (${matches}) ORDER BY m.id`, this.values);
    const allowed = await visibleSources(client,user,rows);
    this.clauses.push(`(m.source->>'kind' IN ('manual','import','agent')${allowed.length ? ' OR m.id=ANY('+this.add(allowed)+'::uuid[])' : ''})`);
    return allowed;
  }
  text(q: string, any: boolean) {
    const terms = this.add(any ? words(q).map(w => '"' + w.replaceAll('"', '') + '"').join(' OR ') : tokenize(q).join(' '));
    const query = (any ? 'websearch_to_tsquery' : 'plainto_tsquery') + "('simple',"+terms+")";
    const contains = `m.normalized_text LIKE ${this.add(likePattern(normalizeSearch(q)))} ESCAPE '\\'`;
    return { match: `(${contains} OR m.search_vector @@ ${query})`,
      rank: `(ts_rank(m.search_vector,${query}) + CASE WHEN ${contains} THEN 1 ELSE 0 END)::float8` };
  }
}

async function management(client: PoolClient, user: User, input: Search) {
  await scope(client, user, input.project_id, input.agent_id);
  const filter = new Filter(user);
  if (input.shared) {
    if (!input.project_id || input.agent_id) throw invalid();
    filter.clauses.push(filter.shared(input.project_id));
  } else filter.clauses.push(filter.private(input.project_id, input.agent_id));
  if (input.status) filter.clauses.push('m.status='+filter.add(input.status));
  if (input.category) filter.clauses.push('m.category='+filter.add(input.category));
  if (input.q) filter.clauses.push(filter.text(input.q, false).match);
  if (input.expired !== undefined) filter.clauses.push('coalesce(m.expires_at<=statement_timestamp(),false)='+filter.add(input.expired));
  await filter.sources(client, user);
  return filter;
}

export async function searchItems(user: User, raw: unknown) {
  const input = parse(search, raw);
  return transaction(async client => {
    const filter = await management(client, user, input);
    const limit = input.limit ?? 20;
    const { rows } = await client.query<{id:string}>(`SELECT m.id FROM memory_items m WHERE ${filter.where()}
      ORDER BY m.updated_at DESC,m.id LIMIT ${filter.add(limit+1)} OFFSET ${filter.add(input.offset ?? 0)}`, filter.values);
    const items = [];
    for (const {id} of rows.slice(0,limit)) {
      try { items.push(await view(client, user, await read(client, user, id))); }
      catch (error) { if (!(error instanceof HttpError && error.code === 'memory_not_found')) throw error; }
    }
    const expired = await expiredAtReturn(client,items);
    const visible = items.filter(item=>{
      if (!expired.has(item.id)) return true;
      if (input.shared || expired.get(item.id) || input.expired===false) return false;
      item.expired = true;
      return true;
    });
    return {items:visible,has_more:rows.length>limit};
  });
}

export async function counts(user: User, input: Search) {
  return transaction(async client => {
    const filter = await management(client, user, input);
    const { rows: [row] } = await client.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE m.status='confirmed' AND (m.expires_at IS NULL OR m.expires_at>statement_timestamp()))::int AS confirmed,
      count(*) FILTER (WHERE m.status='pending')::int AS pending,
      count(*) FILTER (WHERE m.expires_at<=statement_timestamp())::int AS expired,
      count(*) FILTER (WHERE EXISTS(SELECT FROM memory_embeddings k WHERE k.item_id=m.id AND k.version=m.version))::int AS indexed,
      coalesce(sum(f.uses),0)::float8 AS uses
      FROM memory_items m LEFT JOIN memory_frequency f ON f.user_id=$1 AND f.item_id=m.id WHERE ${filter.where()}`, filter.values);
    return { ...row, indexed: input.shared ? 0 : row.indexed };
  });
}

export type Candidate = {id:string;version:number;lexical:number;cosine:number|null;preference:boolean};

// A vector is a private projection of one version. The trigger binds its
// scope to the item. The caller has already validated the project and
// persona. Dependent items also have to pass the live-source filter below.
function vectorFilter(user:User, project:string|undefined, agent:string|undefined, settings:Settings, revision:string) {
  const filter = new Filter(user);
  filter.clauses.splice(0,2,'v.workspace_id=$2',filter.private(project,agent,true,settings.across_projects,'v'),
    'v.provider_revision_id='+filter.add(revision),'(v.expires_at IS NULL OR v.expires_at>statement_timestamp())');
  return filter;
}

export async function candidates(client: PoolClient, user: User, options: Candidates) {
  const { settings, projectId, agentId, mode, q, vector } = options;
  const filter = new Filter(user);
  const own = filter.private(projectId,agentId,true,settings.across_projects);
  const shared = mode!=='semantic' && projectId && settings.include_shared ? filter.shared(projectId,options.providerRevisionId) : undefined;
  filter.clauses.push(shared ? '('+own+' OR '+shared+')' : own,
    "m.status='confirmed'", "m.policy='auto'", '(m.expires_at IS NULL OR m.expires_at>statement_timestamp())');
  const preference = "(m.category='preference' AND m.slot IN ('language','tone','format') AND m.user_id=$1)";
  const text = mode!=='semantic' ? filter.text(q,true) : undefined;
  const matches = text ? text.match+' OR '+preference : 'false';
  const embedded = vector ? ' OR EXISTS(SELECT FROM memory_embeddings em WHERE em.item_id=m.id AND em.version=m.version)' : '';
  const allowed = await filter.sources(client,user,matches+embedded);
  const list = new Map<string,Candidate>();
  if (text) {
    // Run bounded, independently indexable top-k queries. Computing text
    // ranks on every vector (or sorting every matched vector) is unnecessary.
    // Prefer exact numeric tokens over ambiguous substring prefixes.
    const numbers = words(q).filter(w=>/\p{N}/u.test(w));
    const same = numbers.length ? "(m.search_vector @@ plainto_tsquery('simple',"+filter.add(numbers.join(' '))+")) DESC," : '';
    const {rows} = await client.query<Candidate>(`(
        SELECT m.id,m.version,${text.rank} AS lexical,${preference} AS preference FROM memory_items m
        WHERE ${filter.where()} AND ${text.match}
        ORDER BY ${same} lexical DESC,m.importance DESC,m.updated_at DESC,m.id LIMIT 48
      ) UNION ALL (
        SELECT m.id,m.version,0::float8,true FROM memory_items m WHERE ${filter.where()} AND ${preference}
        ORDER BY m.importance DESC,m.id LIMIT 16
      )`,filter.values);
    for (const row of rows) if (!list.has(row.id)) list.set(row.id,{...row,cosine:null});
  }
  let hasEligibleVectors = false;
  if (vector) {
    const v = vectorFilter(user,projectId,agentId,settings,vector.revision);
    v.clauses.push('v.space_id='+v.add(vector.space),
      allowed.length ? '(NOT v.dependent OR v.item_id=ANY('+v.add(allowed)+'::uuid[]))' : 'NOT v.dependent');
    const {rows} = await client.query<Pick<Candidate,'id'|'cosine'|'version'>>(`SELECT v.item_id AS id,v.version,
        1-(v.embedding <=> ${v.add(JSON.stringify(vector.vector))}::vector) AS cosine
      FROM memory_embeddings v WHERE ${v.where()}
      ORDER BY cosine DESC,v.importance DESC,v.item_id LIMIT 32`,v.values);
    // A low cosine is a valid miss. Only an empty scoped scan means this
    // revision and vector space have no usable index for the caller.
    hasEligibleVectors = rows.length > 0;
    for (const row of rows) {
      if (row.cosine===null || !Number.isFinite(row.cosine) || row.cosine<0.45) continue;
      const prior = list.get(row.id);
      if (prior?.version===row.version) prior.cosine = row.cosine;
      else if (!prior) list.set(row.id,{...row,lexical:0,preference:false});
    }
  }
  return { matches: [...list.values()], hasEligibleVectors };
}

export async function hasVectors(client: PoolClient, user: User, projectId: string|undefined, agentId: string|undefined,
  settings: Settings, revision: string) {
  const filter = vectorFilter(user,projectId,agentId,settings,revision);
  if ((await client.query(`SELECT 1 FROM memory_embeddings v WHERE ${filter.where()} AND NOT v.dependent LIMIT 1`,
    filter.values)).rowCount) return true;
  const dynamic = new Filter(user);
  dynamic.clauses.push(dynamic.private(projectId,agentId,true,settings.across_projects),
    "m.status='confirmed'", "m.policy='auto'", '(m.expires_at IS NULL OR m.expires_at>statement_timestamp())',
    `EXISTS(SELECT FROM memory_embeddings v WHERE v.item_id=m.id AND v.version=m.version
      AND v.provider_revision_id=${dynamic.add(revision)} AND v.dependent)`);
  return (await dynamic.sources(client,user)).length>0;
}
