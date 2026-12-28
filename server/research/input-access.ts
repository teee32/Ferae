import { projectReadSql } from '../access.js';
import type { PoolClient } from '../db.js';
import type { User } from '../types.js';

type Actor = Pick<User, 'id' | 'workspace_id'>;
type Input = { document_id: string; revision_id: string; hash?: string };
type Source = Input & { owner_id: string; current_revision_id: string | null };
type Project = { id: string; parent_id: string | null; status: string; readable: boolean };

/** The same scope as visibleDocumentIds, limited to the pinned inputs. Lock
 * the actual revision, links, project paths and membership only for the
 * duration of the check or publication, never while calling a model/tool.
 * Explicitly selected workflow revisions can predate the current head. */
export async function readableInputs(
  client: PoolClient, actor: Actor, project: string | undefined,
  inputs: readonly Input[], includeArchived: boolean, current?: ReadonlySet<string>, lock = true,
): Promise<boolean> {
  if (!inputs.length) return true;
  const permitted = await inputPermissions(client,actor,project,inputs,includeArchived,current,lock);
  return inputs.every(permitted);
}

/** Use one permission graph for a batch of independent source sets in the
 * same scope. Missing revisions deny the corresponding set only. The
 * predicate must never survive this transaction. */
export async function inputPermissions(
  client: PoolClient, actor: Actor, project: string | undefined,
  inputs: readonly Input[], includeArchived: boolean, current?: ReadonlySet<string>, lock = true,
): Promise<(input:Input)=>boolean> {
  const revisions = [...new Set(inputs.map(item => item.revision_id))];
  const { rows } = await client.query<Source>(`SELECT r.id AS revision_id,r.hash,d.id AS document_id,d.owner_id,d.current_revision_id
    FROM users u JOIN documents d ON d.workspace_id=u.workspace_id JOIN document_revisions r ON r.document_id=d.id
    WHERE u.id=$1 AND u.workspace_id=$2 AND u.active AND r.id=ANY($3::uuid[]) AND ($4 OR d.status='active')
    ORDER BY d.id,r.id ${lock ? 'FOR SHARE OF u,d,r' : ''}`, [actor.id, actor.workspace_id, revisions, includeArchived]);
  const documents = [...new Set(rows.map(row => row.document_id))];

  const edges = await client.query<{ document_id: string; project_id: string }>(`SELECT document_id,project_id
    FROM project_documents WHERE document_id=ANY($1::uuid[]) ORDER BY document_id,project_id ${lock ? 'FOR SHARE' : ''}`,
  [documents]);
  const linked = new Map<string, string[]>();
  for (const edge of edges.rows) {
    const list = linked.get(edge.document_id) ?? [];
    list.push(edge.project_id);
    linked.set(edge.document_id, list);
  }
  // Walk upward from the selected links. A private project elsewhere in the
  // workspace must not turn a small prompt into a workspace-wide lock.
  const ids = [...new Set(edges.rows.map(edge => edge.project_id))];
  const paths = await client.query<Project>(`WITH RECURSIVE paths(id) AS (
      SELECT unnest($3::uuid[])
      UNION SELECT p.parent_id FROM projects p JOIN paths ON paths.id=p.id
        WHERE p.workspace_id=$2 AND p.parent_id IS NOT NULL AND p.id IS DISTINCT FROM $4::uuid
    ) SELECT p.id,p.parent_id,p.status,${projectReadSql('p', '$1', lock)} AS readable
      FROM paths JOIN projects p ON p.id=paths.id WHERE p.workspace_id=$2
      ORDER BY p.id ${lock ? 'FOR SHARE OF p' : ''}`, [actor.id, actor.workspace_id, ids, project ?? null]);
  const projects = new Map(paths.rows.map(row => [row.id, row]));
  function allows(start: string) {
    const seen = new Set<string>();
    for (let id: string | null = start; id && !seen.has(id);) {
      const row = projects.get(id);
      if (!row || (!includeArchived && row.status !== 'active')) return false;
      if ((project || start === id) && !row.readable) return false;
      if (id === project || (!project && (includeArchived || !row.parent_id))) return true;
      seen.add(id);
      id = row.parent_id;
    }
    return false;
  }
  const byRevision = new Map(rows.filter(row => {
    const links = linked.get(row.document_id) ?? [];
    return (!project && row.owner_id === actor.id && (includeArchived || !links.length)) || links.some(allows);
  }).map(row=>[row.revision_id,row]));
  return input => {
    const row = byRevision.get(input.revision_id);
    return !!row && row.document_id === input.document_id && (input.hash === undefined || row.hash === input.hash)
      && (!current?.has(input.revision_id) || row.current_revision_id === input.revision_id);
  };
}
