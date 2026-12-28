import { db } from '../db.js';
import { getProject, projectReadSql } from '../access.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import type { SearchOptions } from './search.js';
import { likePattern, prepareSearchText } from './text.js';

export interface ProjectNoteHit { id: string; project_id: string; title: string; text: string; source: 'project_note'; score: number }

/** Shared notes are a separate result kind, never fabricated source-block evidence. */
export async function searchProjectNotes(user: User, options: SearchOptions): Promise<ProjectNoteHit[]> {
  if (options.mode === 'semantic' || options.document_id || options.document_ids || options.revision_ids
    || options.author || options.tag || options.format || options.year_from || options.year_to || options.status) return [];
  const query = options.q.trim();
  if (!query || query.length > 1000) throw new HttpError(400, 'invalid_query', '检索词长度应为 1–1000 个字符');
  if (options.project_id) await getProject(user, options.project_id);
  options.signal?.throwIfAborted();
  const { normalized, terms } = prepareSearchText(query);
  const result = await db.query<ProjectNoteHit>(`WITH RECURSIVE archived AS (
      SELECT id FROM projects WHERE workspace_id=$2 AND status='archived'
      UNION SELECT p.id FROM projects p JOIN archived a ON p.parent_id=a.id WHERE p.workspace_id=$2
    ), scope AS (
      SELECT p.id FROM projects p WHERE p.workspace_id=$2 AND ($3::uuid IS NULL OR p.id=$3)
        AND ($4 OR p.id NOT IN(SELECT id FROM archived)) AND ${projectReadSql('p')}
      UNION SELECT child.id FROM projects child JOIN scope ON child.parent_id=scope.id
        WHERE child.workspace_id=$2 AND ($4 OR child.id NOT IN(SELECT id FROM archived)) AND ${projectReadSql('child')}
    ) SELECT n.id,n.project_id,n.title,left(n.body,4000) AS text,'project_note' AS source,
      (CASE WHEN regexp_replace(lower(normalize(n.title,NFKC)), '[[:space:]]+', ' ', 'g') LIKE $5 ESCAPE '\\' THEN 2 ELSE 1 END)::float AS score
    FROM project_notes n JOIN scope ON scope.id=n.project_id
    WHERE regexp_replace(lower(normalize(n.title || ' ' || n.body,NFKC)), '[[:space:]]+', ' ', 'g') LIKE $5 ESCAPE '\\'
      OR to_tsvector('simple',n.title || ' ' || n.body) @@ plainto_tsquery('simple',$6)
    ORDER BY score DESC,n.updated_at DESC,n.id LIMIT $7`, [user.id, user.workspace_id, options.project_id ?? null, options.include_archived ?? false,
    likePattern(normalized), terms, Math.max(1, Math.min(options.limit ?? 30, 100))]);
  options.signal?.throwIfAborted();
  // Recheck after retrieval as with source search; attachment bodies are deliberately
  // neither searched nor returned, including attachments whose source was revoked.
  const allowed = new Map<string, boolean>();
  for (const hit of result.rows) {
    if (allowed.has(hit.project_id)) continue;
    try { await getProject(user, hit.project_id); allowed.set(hit.project_id, true); }
    catch (error) { if (!(error instanceof HttpError) || ![403,404].includes(error.statusCode)) throw error; allowed.set(hit.project_id, false); }
  }
  return result.rows.filter(hit => allowed.get(hit.project_id));
}
