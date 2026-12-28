import { isDeepStrictEqual } from 'node:util';
import { getProject, projectReadSql } from '../../access.js';
import { transaction, type PoolClient } from '../../db.js';
import { HttpError } from '../../errors.js';
import type { User } from '../../types.js';
import { canonicalJson, digest } from '../text.js';
import type { Citation, Draft, Source } from './contracts.js';

export interface Scope { client: PoolClient; user: User; projectId: string }

/** Recheck the user's current role, project and membership under the same locks as publication. */
export async function inProject<T>(actor: User, projectId: string, write: boolean, run: (scope: Scope) => Promise<T>) {
  return transaction(async client => {
    const user = (await client.query<User>(`SELECT id,workspace_id,name,role FROM users
      WHERE id=$1 AND workspace_id=$2 AND active FOR SHARE`, [actor.id, actor.workspace_id])).rows[0];
    if (!user) throw new HttpError(403, 'ACCESS_REVOKED', '账号已不可用');
    await client.query('SELECT id FROM projects WHERE id=$1 AND workspace_id=$2 FOR SHARE', [projectId, user.workspace_id]);
    await client.query('SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE', [projectId, user.id]);
    await getProject(user, projectId, write, client);
    return run({ client, user, projectId });
  });
}

/** Only follow readable descendants, as in visibleDocumentIds. Owning a file or
 * reading it in another project is insufficient once the project link is gone. */
async function currentBlocks({ client, user, projectId }: Scope, ids: string[]) {
  if (!ids.length) return new Map<string, Source>();
  // Lock the readable tree and this user's membership edges first. Re-evaluate
  // the path after waiting for locks, excluding newly linked, unlocked projects.
  const tree = `WITH RECURSIVE scope AS (
    SELECT $3::uuid AS id
    UNION
    SELECT child.id FROM projects child JOIN scope ON child.parent_id=scope.id
      WHERE child.workspace_id=$2 AND ${projectReadSql('child')}
        AND ($4::uuid[] IS NULL OR child.id=ANY($4))
  )`;
  const params = [user.id, user.workspace_id, projectId];
  const projects = await client.query<{id: string}>(`${tree} SELECT p.id FROM projects p
    JOIN scope ON scope.id=p.id ORDER BY p.id FOR SHARE OF p`, [...params, null]);
  const locked = projects.rows.map(row => row.id);
  await client.query(`SELECT role FROM project_members WHERE user_id=$1 AND project_id=ANY($2::uuid[])
    ORDER BY project_id FOR SHARE`, [user.id, locked]);
  const { rows } = await client.query<Source>(`${tree}
  SELECT b.id AS source_block_id,b.document_id,b.revision_id,b.text AS quote,b.locator,b.content_hash,
    i.fingerprint AS source_fingerprint,d.title
  FROM source_blocks b
    JOIN documents d ON d.id=b.document_id AND d.current_revision_id=b.revision_id AND d.workspace_id=$2
    JOIN document_revisions r ON r.document_id=d.id AND r.id=b.revision_id
    JOIN document_indexes i ON i.revision_id=r.id
    JOIN project_documents pd ON pd.document_id=d.id
    JOIN scope ON scope.id=pd.project_id
  WHERE b.id=ANY($5::uuid[])
  ORDER BY b.id FOR SHARE OF d,r,b,i,pd`, [...params, locked, ids]);
  return new Map(rows.filter(row => row.content_hash === digest(row.quote)).map(row => [row.source_block_id, row]));
}

function unavailable(): never {
  throw new HttpError(409, 'SCIENCE_SOURCE_CHANGED', '引用失效或与原文不符，请重新检索并关联原文');
}

function checkCitation(citation: Citation, current: Source | undefined): Source {
  if (!current || citation.document_id !== current.document_id || citation.revision_id !== current.revision_id
    || citation.quote !== current.quote || !isDeepStrictEqual(citation.locator, current.locator)) unavailable();
  return current;
}

export async function pinCitations(scope: Scope, citations: Citation[]): Promise<Source[]> {
  const blocks = await currentBlocks(scope, citations.map(item => item.source_block_id));
  return citations.map(item => checkCitation(item, blocks.get(item.source_block_id)));
}

// No source snapshots in personal drafts. The locator may itself contain a full
// quote, so pin its digest and rebuild it only from the current authorized row.
function pin({ document_id, revision_id, source_block_id, content_hash, source_fingerprint, locator }: Source) {
  return { document_id, revision_id, source_block_id, content_hash, source_fingerprint, locator_hash: digest(canonicalJson(locator)) };
}
type StoredEvidence = Omit<Draft['evidence'][number], 'source'> & { source: ReturnType<typeof pin> };
export type StoredDraft = Omit<Draft, 'evidence'> & { evidence: StoredEvidence[] };

function resolve(blocks: Map<string, Source>, ref: StoredEvidence['source']) {
  const block = blocks.get(ref.source_block_id);
  return block && isDeepStrictEqual(pin(block), ref) ? block : null;
}

export async function restore(scope: Scope, stored: StoredDraft): Promise<Draft> {
  const blocks = await currentBlocks(scope, stored.evidence.map(row => row.source.source_block_id));
  return { ...stored, evidence: stored.evidence.map(row => ({ ...row, source: resolve(blocks, row.source) })) };
}

export async function verifySources(scope: Scope, sources: (Source | null)[]): Promise<boolean[]> {
  const blocks = await currentBlocks(scope, sources.flatMap(source => source ? [source.source_block_id] : []));
  return sources.map(source => !!source && isDeepStrictEqual(source, blocks.get(source.source_block_id)));
}

export async function prepareSave(scope: Scope, draft: Draft, previous: StoredDraft): Promise<StoredDraft> {
  const prior = new Map(previous.evidence.map(row => [row.id, row.source]));
  const ids = draft.evidence.map(row => (row.source ?? prior.get(row.id) ?? unavailable()).source_block_id);
  const blocks = await currentBlocks(scope, ids);
  const evidence = draft.evidence.map(row => {
    if (!row.source) {
      // Keep a redacted pin only while it is still unavailable. An invalidated
      // replacement must never silently fall back to a different, readable pin.
      const old = prior.get(row.id);
      if (!old || resolve(blocks, old)) unavailable();
      return { ...row, source: old };
    }
    if (!isDeepStrictEqual(row.source, blocks.get(row.source.source_block_id))) unavailable();
    return { ...row, source: pin(row.source) };
  });
  return { ...draft, evidence };
}
