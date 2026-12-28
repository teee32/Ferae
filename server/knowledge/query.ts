import { HttpError } from '../errors.js';
import type { Scope } from '../research/science/evidence.js';
import { likePattern, normalizeSearch, tokenize } from '../research/text.js';
import type { KnowledgeRecord, Search } from './contracts.js';
import { permitted, sourceStatus, type KnowledgeAccess } from './sources.js';

export interface SemanticQuery { space: string; vector: number[] }

const status = `CASE
  WHEN e.archived_at IS NOT NULL AND r.version=e.head_version THEN 'archived'
  WHEN r.decision='rejected' THEN 'rejected'
  WHEN e.confirmed_version=r.version AND e.archived_at IS NULL THEN 'confirmed'
  WHEN r.version=e.head_version THEN 'proposed'
  ELSE 'superseded' END`;
const valid = "p.status='active' AND e.archived_at IS NULL AND r.version=e.confirmed_version AND r.decision='approved'";
const expired = 'coalesce(r.expires_at <= statement_timestamp(),false)';
const filters: Record<NonNullable<Search['status']>, string> = {
  confirmed: `${valid} AND NOT evidence.stale AND NOT ${expired} AND r.conflict=''`,
  proposed: 'e.archived_at IS NULL AND r.version=e.head_version AND r.decision IS NULL',
  rejected: "e.archived_at IS NULL AND r.decision='rejected'",
  archived: 'e.archived_at IS NOT NULL AND r.version=e.head_version',
  superseded: `(${status})='superseded'`,
  conflict: `e.archived_at IS NULL AND r.conflict<>'' AND r.version IN (e.head_version,e.confirmed_version)`,
  stale: 'e.archived_at IS NULL AND evidence.stale AND r.version IN (e.head_version,e.confirmed_version)',
  expired: `e.archived_at IS NULL AND ${expired} AND r.version IN (e.head_version,e.confirmed_version)`,
  latest: 'e.archived_at IS NULL AND r.version=e.head_version',
  history: 'true',
};

export function forClient(row: KnowledgeRecord, access?: KnowledgeAccess): KnowledgeRecord {
  if (!access) return row;
  const sources = row.sources.filter(pin => permitted(pin, access));
  return { ...row, sources, sources_redacted: sources.length !== row.sources.length,
    review_note: null, client_id: row.client_id === access.client_id ? row.client_id : null };
}

/** Called only within inProject(). SQL scopes the candidate set before either
 * ranking step. Both ranks are computed on the same authorization snapshot. */
export async function queryKnowledge(scope: Scope, query: Search, options: {
  details?: boolean;
  semantic?: SemanticQuery;
  access?: KnowledgeAccess;
} = {}) {
  const values: unknown[] = [scope.projectId, options.details ?? false];
  const add = (value: unknown) => '$' + values.push(value);
  const where = ['e.project_id=$1', 'evidence.readable', filters[query.status ?? 'confirmed']];
  if (query.scope) where.push('r.scope=' + add(query.scope));
  if (query.entry_ids) where.push('r.entry_id=ANY(' + add(query.entry_ids) + '::uuid[])');
  if (query.min_version) where.push('r.version>=' + add(query.min_version));
  if (query.max_version !== undefined) where.push('r.version<=' + add(query.max_version));
  let lexical = '0::float8';
  let match = 'true';
  if (query.q && query.mode !== 'semantic') {
    const contains = `r.normalized_text LIKE ${add(likePattern(normalizeSearch(query.q)))} ESCAPE '\\'`;
    const terms = `plainto_tsquery('simple',${add(tokenize(query.q).join(' '))})`;
    match = `(${contains} OR r.search_vector @@ ${terms})`;
    lexical = `(ts_rank_cd(r.search_vector,${terms}) + CASE WHEN ${contains} THEN 1 ELSE 0 END)::float8`;
  }
  let join = '';
  let cosine = 'NULL::float8';
  let score = 'lexical';
  if (options.semantic) {
    const space = add(options.semantic.space);
    const vector = add(JSON.stringify(options.semantic.vector));
    join = `LEFT JOIN knowledge_embeddings m ON m.entry_id=r.entry_id AND m.version=r.version
      AND m.space_id=${space} AND m.content_hash=r.content_hash`;
    cosine = `1 - (m.embedding <=> ${vector}::vector)`;
    if (query.mode === 'hybrid') {
      where.push(`(${match} OR m.space_id IS NOT NULL)`);
      // Reciprocal ranks combine the two lists without mixing their units.
      score = `(CASE WHEN lexical>0 THEN 1.0::float8/(60 + row_number() OVER (ORDER BY lexical DESC,entry_id)) ELSE 0 END
        + CASE WHEN cosine IS NOT NULL THEN 1.0::float8/(60 + row_number() OVER (ORDER BY cosine DESC NULLS LAST,entry_id)) ELSE 0 END)`;
    } else {
      where.push('m.space_id IS NOT NULL');
      score = 'cosine';
    }
  } else where.push(match);
  const limit = query.limit ?? 20;
  type Dates = 'created_at' | 'expires_at' | 'reviewed_at' | 'archived_at';
  type Row = Omit<KnowledgeRecord, Dates> & {
    created_at: Date; expires_at: Date | null; reviewed_at: Date | null; archived_at: Date | null;
    lexical: number; cosine: number | null; has_index?: boolean;
  };
  const order = 'score DESC,created_at DESC,entry_id,version DESC';
  const page = `SELECT *,${score} AS score FROM candidates
    ORDER BY ${order} LIMIT ${add(limit + 1)} OFFSET ${add(query.offset ?? 0)}`;
  // Check index availability on exactly the same authorized, current
  // candidates as the ranking. An empty page can still have a valid index.
  const select = options.semantic ? `, ranked AS (${page})
    SELECT ranked.*, availability.has_index
    FROM (SELECT EXISTS(SELECT 1 FROM candidates WHERE cosine IS NOT NULL) AS has_index) availability
    LEFT JOIN ranked ON true ORDER BY ${order}` : page;
  const { rows } = await scope.client.query<Row>(`
    WITH candidates AS (
      SELECT e.project_id,r.entry_id,r.version,e.head_version,e.confirmed_version,r.author_id,r.client_id,
        r.created_at,r.title,r.content,r.scope,r.content_hash,${status} AS status,
        evidence.sources,false AS sources_redacted,r.conflict,r.expires_at,${expired} AS expired,evidence.stale,
        r.decision,r.reviewed_by,r.reviewed_at,r.review_note,e.archived_at,e.archived_by,
        EXISTS (SELECT FROM knowledge_embeddings k WHERE k.entry_id=r.entry_id
          AND k.version=r.version AND k.content_hash=r.content_hash) AS indexed,
        ${lexical} AS lexical,${cosine} AS cosine
      FROM knowledge_entries e JOIN projects p ON p.id=e.project_id
      JOIN knowledge_revisions r ON r.entry_id=e.id
      ${join}
      ${sourceStatus}
      WHERE ${where.join(' AND ')}
    ) ${select}`, values);
  if (options.semantic && !rows[0]?.has_index)
    throw new HttpError(409, 'embedding_index_missing', '所选范围内没有可用的知识向量索引');
  if (options.semantic && rows[0].entry_id === null) return { items: [], has_more: false };
  const items = rows.slice(0, limit).map(({ lexical, cosine, has_index, ...record }) => {
    void lexical; void cosine; void has_index;
    return forClient({ ...record, created_at: record.created_at.toISOString(), expires_at: record.expires_at?.toISOString() ?? null,
      reviewed_at: record.reviewed_at?.toISOString() ?? null, archived_at: record.archived_at?.toISOString() ?? null }, options.access);
  });
  return { items, has_more: rows.length > limit };
}
