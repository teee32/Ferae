import { db } from '../db.js';
import { filterDocumentIds, getDocument, getProject, type DocumentFilters } from '../access.js';
import { HttpError } from '../errors.js';
import { resolveProvider, embedTexts } from '../credentials/runtime.js';
import type { User } from '../types.js';
import { embeddingFingerprint } from './indexer.js';
import { digest, likePattern, normalizeSearch, prepareSearchText } from './text.js';
import type { SearchHit } from './types.js';
import { LEXICAL_VERSION, questionSearchEnabled, type QueryMode } from './enrichment-config.js';
import { questionTerms } from './question-query.js';

export interface RetrievalInfo { query_mode: QueryMode; index_version: string | null; degraded: boolean; missing_revisions: number; reason: 'disabled' | 'index_pending' | null }

export interface SearchOptions extends Pick<DocumentFilters, 'author' | 'tag' | 'year_from' | 'year_to' | 'format' | 'status'> {
  q: string;
  mode: 'fulltext' | 'semantic' | 'hybrid';
  project_id?: string;
  document_id?: string;
  document_ids?: string[];
  include_archived?: boolean;
  provider_id?: string;
  limit?: number;
  annotations?: boolean;
  revision_ids?: string[];
  provider_revision_id?: string;
  job_id?: string;
  signal?: AbortSignal;
  query_mode?: QueryMode;
  onRetrievalInfo?: (info: RetrievalInfo) => void;
}

/** Scope documents before retrieval, including explicit selections. */
export async function searchScope(user: User, options: SearchOptions): Promise<string[]> {
  if (options.project_id) await getProject(user, options.project_id);
  const visible = await filterDocumentIds(user, {
    project_id: options.project_id, include_archived: options.include_archived ?? false,
    author: options.author, tag: options.tag, year_from: options.year_from, year_to: options.year_to,
    format: options.format, status: options.status,
  });
  if (options.document_id) await getDocument(user, options.document_id);
  const selection = options.document_ids ?? (options.document_id ? [options.document_id] : undefined);
  if (selection) {
    const allowed = new Set(visible);
    if (selection.some((id) => !allowed.has(id))) throw new HttpError(403, 'search_scope', '检索范围包含无权访问或不在当前项目中的资料');
    return selection;
  }
  return visible;
}

/** Per Fastify instance. Store only IDs and scores, never titles, text or a grant. */
export type KeywordPages = Map<string, {
  until: number; stamp: string; ids: string[]; scores: number[];
}>;

// Computed once per SQL statement, in the same snapshot as ranking or hydration.
// Including *all* currently authorized documents invalidates a previously full
// page even when a new top hit comes from outside the old result list.
// Older documents without an index fingerprint always take the uncached path.
// PostgreSQL's binary record format includes field types and lengths. Avoid
// building JSON for every index. This stamp never leaves the process cache.
const scopeStamp = `(SELECT CASE WHEN count(i.revision_id)=count(*) THEN
    encode(sha256(string_agg(record_send(ROW(d.id,d.current_revision_id,
      i.fingerprint,i.parser_version,i.indexed_at)),''::bytea ORDER BY d.id)),'hex') END
  FROM documents d LEFT JOIN document_indexes i ON i.revision_id=d.current_revision_id
  WHERE d.id=ANY($1::uuid[]))`;

/** CJK substring matching complements consistently tokenized full-text search. */
async function keywordSearch(ids: string[], query: string, limit: number, revisions?: string[],
  pages?: KeywordPages, user?: User): Promise<SearchHit[]> {
  const key = pages && user && !revisions && ids.length <= 4096 ? digest(JSON.stringify([user.workspace_id,user.id,query,limit])) : null;
  if (pages && key) {
    const page = pages.get(key);
    if (page && performance.now() < page.until) {
      const hits = await db.query<SearchHit>(`SELECT b.*,b.id AS source_block_id,d.title,'document' AS source,h.score
        FROM unnest($2::uuid[],$3::float8[]) WITH ORDINALITY h(id,score,n)
        JOIN source_blocks b ON b.id=h.id JOIN documents d ON d.id=b.document_id AND d.current_revision_id=b.revision_id
        WHERE b.document_id=ANY($1::uuid[]) AND ${scopeStamp}=$4
        ORDER BY h.n`, [ids, page.ids, page.scores, page.stamp]);
      if (hits.rows.length === page.ids.length) return hits.rows;
    }
  }
  const { normalized, terms } = prepareSearchText(query);
  const result = await db.query<SearchHit & { scope_stamp?: string | null }>(`SELECT b.*,b.id AS source_block_id,d.title,'document' AS source,
    (ts_rank_cd(b.search_vector,plainto_tsquery('simple',$3))+
      CASE WHEN b.normalized_text LIKE $2 ESCAPE '\\' THEN 1 ELSE 0 END)::float AS score
    ${key ? ', ' + scopeStamp + ' AS scope_stamp' : ''}
    FROM source_blocks b JOIN documents d ON d.id=b.document_id
      AND (CASE WHEN $5::uuid[] IS NULL THEN d.current_revision_id=b.revision_id ELSE b.revision_id=ANY($5) END)
    WHERE b.document_id=ANY($1::uuid[]) AND (b.normalized_text LIKE $2 ESCAPE '\\' OR b.search_vector @@ plainto_tsquery('simple',$3))
    ORDER BY score DESC,b.ordinal LIMIT $4`, [ids, likePattern(normalized), terms, limit, revisions ?? null]);
  const stamp = result.rows[0]?.scope_stamp;
  if (pages && key && stamp) {
    pages.delete(key);
    if (pages.size >= 128) pages.delete(pages.keys().next().value!);
    pages.set(key, { stamp, until: performance.now()+15_000,
      ids: result.rows.map(r=>r.id), scores: result.rows.map(r=>r.score) });
  }
  for (const row of result.rows) delete row.scope_stamp;
  return result.rows;
}

async function questionSearch(ids: string[], options: SearchOptions, limit: number): Promise<SearchHit[]> {
  const terms = questionTerms(options.q);
  const missing = (await db.query<{ count: string }>(`SELECT count(*) FROM document_revisions r JOIN documents d ON d.id=r.document_id
    LEFT JOIN document_indexes i ON i.revision_id=r.id
    LEFT JOIN document_enrichments e ON e.revision_id=r.id AND e.target='lexical' AND e.index_version=$3 AND e.source_fingerprint=i.fingerprint
    WHERE d.id=ANY($1::uuid[]) AND (CASE WHEN $2::uuid[] IS NULL THEN d.current_revision_id=r.id ELSE r.id=ANY($2) END) AND e.revision_id IS NULL`, [ids, options.revision_ids ?? null, LEXICAL_VERSION])).rows[0];
  const count = Number(missing?.count ?? 0);
  options.onRetrievalInfo?.({ query_mode: 'question', index_version: LEXICAL_VERSION, degraded: count > 0, missing_revisions: count, reason: count ? 'index_pending' : null });
  if (!terms.length) return [];
  // Exact hits have always preceded expanded hits. Once they fill the page,
  // expansion cannot change the result and should not scan frequent terms.
  const exact = await keywordSearch(ids, options.q, limit, options.revision_ids);
  if (exact.length >= limit) return exact;
  const result = await db.query<SearchHit>(`WITH words AS (
      SELECT tsvector_to_array(to_tsvector('english',$3)) AS items
    ), query AS (
      SELECT items,cardinality(items) AS total,
        (SELECT string_agg(quote_literal(word),' | ')::tsquery FROM unnest(items) word) AS any_term
      FROM words
    ), candidates AS (
      SELECT b.*,b.id AS source_block_id,d.title,'document' AS source,q.total,
        (SELECT count(*)::int FROM unnest(q.items) word WHERE l.terms @@ quote_literal(word)::tsquery) AS matched,
        ts_rank_cd(l.terms,q.any_term) AS rank
      FROM query q CROSS JOIN source_lexical_indexes l JOIN source_blocks b ON b.id=l.block_id AND b.content_hash=l.content_hash
      JOIN documents d ON d.id=b.document_id
      JOIN document_indexes i ON i.revision_id=b.revision_id
      JOIN document_enrichments e ON e.revision_id=b.revision_id AND e.target='lexical' AND e.index_version=$4 AND e.source_fingerprint=i.fingerprint
      WHERE l.index_version=$4 AND d.id=ANY($1::uuid[]) AND l.terms @@ q.any_term
        AND (CASE WHEN $2::uuid[] IS NULL THEN d.current_revision_id=b.revision_id ELSE b.revision_id=ANY($2) END)
    ), ranked AS (SELECT *,max(matched) OVER() AS maximum FROM candidates)
    SELECT *, (matched::float/total + rank)::float AS score FROM ranked
      WHERE matched=total OR (maximum<total AND matched>=greatest(2,ceil(total::float/2)))
      ORDER BY matched DESC,rank DESC,document_id,ordinal LIMIT $5`, [ids, options.revision_ids ?? null, terms.join(' '), LEXICAL_VERSION, limit]);
  // Legacy indexes remain useful during incremental backfill. Exact matches
  // precede expanded results; neither path widens the authorized source scope.
  const merged = new Map(exact.map(hit => [hit.id, hit]));
  for (const hit of result.rows) if (!merged.has(hit.id)) merged.set(hit.id, hit);
  return [...merged.values()].slice(0, limit);
}

async function annotationSearch(user: User, ids: string[], query: string, limit: number): Promise<SearchHit[]> {
  const result = await db.query<SearchHit>(`SELECT a.id,a.id AS source_block_id,a.document_id,a.revision_id,0 AS ordinal,
    a.quote || E'\n' || a.note AS text,'' AS content_hash,'我的批注' AS heading,a.locator,d.title,1::float AS score,'annotation' AS source
    FROM annotations a JOIN documents d ON d.id=a.document_id
    WHERE a.user_id=$1 AND a.deleted_at IS NULL AND a.document_id=ANY($2::uuid[])
      AND regexp_replace(lower(normalize(a.quote || ' ' || a.note || ' ' || coalesce(a.analysis_snapshot->'data','{}'::jsonb)::text,NFKC)), '[[:space:]]+', ' ', 'g') LIKE $3 ESCAPE '\\' ORDER BY a.updated_at DESC LIMIT $4`, [user.id, ids, likePattern(normalizeSearch(query)), limit]);
  return result.rows;
}

async function semanticSearch(user: User, ids: string[], options: SearchOptions, limit: number): Promise<SearchHit[]> {
  const provider = await resolveProvider(user.id, { ...(options.provider_id ? { provider_id: options.provider_id } : {}), ...(options.project_id ? { project_id: options.project_id } : {}), revision_id: options.provider_revision_id, job_id: options.job_id, purpose: 'embedding' });
  const vector = (await embedTexts(provider, [options.q], options.signal))[0];
  if (!vector?.length || vector.length > 8192 || !vector.some((value) => value !== 0)) throw new HttpError(502, 'embedding_shape', '模型没有返回有效查询向量');
  const space = (await db.query<{ id: string }>(`SELECT id FROM embedding_spaces WHERE workspace_id=$1 AND fingerprint=$2 AND dimensions=$3`, [user.workspace_id, embeddingFingerprint(provider), vector.length])).rows[0];
  if (!space) throw new HttpError(409, 'embedding_index_missing', '所选嵌入模型尚未建立索引，请先运行资料嵌入任务');
  const ready = await db.query(`SELECT 1 FROM document_embedding_indexes e JOIN document_indexes i ON i.revision_id=e.revision_id AND i.fingerprint=e.source_fingerprint
    JOIN document_revisions r ON r.id=i.revision_id JOIN documents d ON d.id=r.document_id
    WHERE e.space_id=$1 AND d.id=ANY($2::uuid[]) AND (CASE WHEN $3::uuid[] IS NULL THEN d.current_revision_id=i.revision_id ELSE i.revision_id=ANY($3) END) LIMIT 1`, [space.id, ids, options.revision_ids ?? null]);
  if (!ready.rowCount) throw new HttpError(409, 'embedding_index_missing', '当前范围的嵌入索引尚未完成，请等待或重试嵌入任务');
  const result = await db.query<SearchHit>(`SELECT b.*,b.id AS source_block_id,d.title,'document' AS source,
    (1-(e.embedding <=> $3::vector))::float AS score FROM source_embeddings e
    JOIN source_blocks b ON b.id=e.block_id AND b.content_hash=e.content_hash
    JOIN documents d ON d.id=b.document_id AND (CASE WHEN $5::uuid[] IS NULL THEN d.current_revision_id=b.revision_id ELSE b.revision_id=ANY($5) END)
    JOIN document_embedding_indexes ready ON ready.revision_id=b.revision_id AND ready.space_id=e.space_id
    JOIN document_indexes i ON i.revision_id=b.revision_id AND i.fingerprint=ready.source_fingerprint
    WHERE e.space_id=$1 AND b.document_id=ANY($2::uuid[])
    ORDER BY e.embedding <=> $3::vector LIMIT $4`, [space.id, ids, JSON.stringify(vector), limit, options.revision_ids ?? null]);
  return result.rows;
}

/** Merge independently ranked retrieval lists without comparing unrelated scores. */
export function reciprocalRank(lists: SearchHit[][], limit: number): SearchHit[] {
  const merged = new Map<string, SearchHit>();
  for (const list of lists) list.forEach((hit, index) => {
    const old = merged.get(`${hit.source}:${hit.id}`);
    merged.set(`${hit.source}:${hit.id}`, { ...hit, score: (old?.score ?? 0) + 1 / (60 + index + 1) });
  });
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Search server-side evidence; clients never need to download the whole library. */
export async function search(user: User, options: SearchOptions, pages?: KeywordPages): Promise<SearchHit[]> {
  options.signal?.throwIfAborted();
  const query = options.q.trim();
  if (!query || query.length > 1000) throw new HttpError(400, 'invalid_query', '检索词长度应为 1–1000 个字符');
  const ids = await searchScope(user, options);
  const question = options.query_mode === 'question' && options.mode !== 'semantic' && questionSearchEnabled();
  options.onRetrievalInfo?.({ query_mode: question ? 'question' : 'keywords', index_version: question ? LEXICAL_VERSION : null,
    degraded: options.query_mode === 'question' && !questionSearchEnabled(), missing_revisions: 0,
    reason: options.query_mode === 'question' && !questionSearchEnabled() ? 'disabled' : null });
  if (!ids.length) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const lists: SearchHit[][] = [];
  if (options.mode !== 'semantic') lists.push(question ? await questionSearch(ids, { ...options, q: query }, limit) : await keywordSearch(
    ids, query, limit, options.revision_ids, options.mode === 'fulltext' ? pages : undefined, user));
  if (options.mode !== 'fulltext') lists.push(await semanticSearch(user, ids, { ...options, q: query }, limit));
  if (options.annotations !== false && options.mode === 'fulltext') lists.push(await annotationSearch(user, ids, query, limit));
  const result = lists.length === 1 ? lists[0] ?? [] : reciprocalRank(lists, limit);
  const allowedNow = new Set(await searchScope(user, options));
  options.signal?.throwIfAborted();
  return result.filter((hit) => allowedNow.has(hit.document_id));
}
