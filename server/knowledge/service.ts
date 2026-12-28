import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getProject } from '../access.js';
import { HttpError } from '../errors.js';
import { inProject, type Scope } from '../research/science/evidence.js';
import { canonicalJson, digest, normalizeSearch, tokenize } from '../research/text.js';
import type { User } from '../types.js';
import { uuid } from '../validation.js';
import { history, indexing, parse, proposal, review, search, type KnowledgeRecord } from './contracts.js';
import { forClient, queryKnowledge } from './query.js';
import { permitted, pinSources, type KnowledgeAccess } from './sources.js';

export type { KnowledgeAccess } from './sources.js';
export type { KnowledgeRecord } from './contracts.js';

const missing = () => new HttpError(404, 'knowledge_not_found', '没有可查看的知识记录');
const conflict = () => new HttpError(409, 'version_conflict', '知识或审批状态已发生变化，请重新查看差异');
const invalid = () => new HttpError(400, 'invalid_knowledge', '请核对知识版本和检索范围');

async function checkProject(scope: Scope, manage = false) {
  const project = await getProject(scope.user, scope.projectId, true, scope.client);
  if (manage && !project.can_manage) throw new HttpError(403, 'PROJECT_MANAGER_REQUIRED', '请由项目负责人审阅');
  if (project.status !== 'active') throw new HttpError(409, 'project_archived', '项目已归档');
}

async function lockEntry(scope: Scope, entryId: string, expected: number, confirmed = false) {
  const { rows } = await scope.client.query(`SELECT head_version,confirmed_version,archived_at
    FROM knowledge_entries WHERE id=$1 AND project_id=$2 FOR UPDATE`, [entryId, scope.projectId]);
  if (!rows.length) throw missing();
  const entry = rows[0];
  if (entry.archived_at || (confirmed ? entry.confirmed_version : entry.head_version) !== expected) throw conflict();
}

async function revision(scope: Scope, entryId: string, version: number) {
  const item = (await queryKnowledge(scope, {
    status: 'history', entry_ids: [entryId], min_version: version, max_version: version, limit: 1,
  })).items[0];
  if (!item) throw missing();
  return item;
}

// Lock the source identities before checking freshness again. No network work
// happens while a database transaction or a publication lock is held.
async function verified(scope: Scope, row: KnowledgeRecord) {
  const pinned = await pinSources(scope, row.sources);
  if (!isDeepStrictEqual(pinned, row.sources)) throw conflict();
  const current = await revision(scope, row.entry_id, row.version);
  requireCurrent(current);
  return current;
}

function requireCurrent(row: KnowledgeRecord) {
  if (row.stale || row.expired) throw new HttpError(409, 'knowledge_stale', '知识已过期或引用了旧数据，请更新后再确认');
}

export async function proposeKnowledge(user: User, projectId: string, body: unknown, access?: KnowledgeAccess) {
  const input = parse(proposal, body);
  if (Boolean(input.entry_id) !== Boolean(input.expected_version)) throw invalid();
  if (input.expected_version === 2147483647) throw conflict();
  return inProject(user, uuid(projectId), true, async scope => {
    const { client } = scope;
    if (access) await access.authorize(client);
    await checkProject(scope);
    const entry = input.entry_id ?? randomUUID();
    const version = (input.expected_version ?? 0) + 1;
    if (input.expected_version) {
      await lockEntry(scope, entry, input.expected_version);
      const previous = await revision(scope, entry, input.expected_version);
      if (access) {
        // A pending or rejected edit can omit sources. It must not widen a
        // delegate's authority over the confirmed revision it would replace.
        const confirmed = previous.confirmed_version;
        const current = confirmed && confirmed !== previous.version ? await revision(scope, entry, confirmed) : previous;
        if ([previous, current].some(row => row.sources.some(source => !permitted(source, access)))) {
          throw new HttpError(403, 'knowledge_source_denied', '不能替换含未授权来源的条目');
        }
      }
      await client.query('UPDATE knowledge_entries SET head_version=$2 WHERE id=$1', [entry, version]);
    } else {
      await client.query('INSERT INTO knowledge_entries(id,project_id,head_version) VALUES($1,$2,1)', [entry, projectId]);
    }
    const sources = await pinSources(scope, input.sources ?? [], access);
    const text = input.title + '\n' + input.content;
    const label = input.scope ?? 'general';
    const hash = digest(canonicalJson({ title: input.title, content: input.content, scope: label,
      conflict: input.conflict ?? '', expires_at: input.expires_at ?? null, sources }));
    await client.query(`INSERT INTO knowledge_revisions(entry_id,version,author_id,client_id,title,content,
        scope,conflict,expires_at,sources,content_hash,normalized_text,search_vector)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,to_tsvector('simple',$13))`,
    [entry, version, scope.user.id, access?.client_id ?? null, input.title, input.content, label,
      input.conflict ?? '', input.expires_at ?? null, JSON.stringify(sources), hash, normalizeSearch(text), tokenize(text).join(' ')]);
    const row = await revision(scope, entry, version);
    if (access) await access.authorize(client);
    return forClient(row, access);
  });
}

/** Deliberately unavailable to delegated clients. Approval binds the exact
 * proposal version; there is no editable content in the approval request. */
export async function reviewKnowledge(user: User, projectId: string, entryId: string, body: unknown) {
  const { expected_version: version, action, note } = parse(review, body);
  return inProject(user, uuid(projectId), true, async scope => {
    await checkProject(scope, true);
    const { client } = scope;
    await lockEntry(scope, uuid(entryId), version);
    // A withdrawn source may hide a pending edit while the approved version
    // remains searchable. Archive the entire entry against the locked head.
    // Return only a revision this manager can actually read.
    const current = action === 'archive'
      ? (await queryKnowledge(scope, { status: 'history', entry_ids: [entryId], limit: 1 })).items[0]
      : await revision(scope, entryId, version);
    if (!current) throw missing();
    if (action === 'archive') {
      if (note) throw invalid();
      await client.query('UPDATE knowledge_entries SET archived_at=clock_timestamp(),archived_by=$2 WHERE id=$1',
        [entryId, scope.user.id]);
    } else {
      if (current.status !== 'proposed') throw conflict();
      if (action === 'approve') {
        await verified(scope, current);
        await client.query('UPDATE knowledge_entries SET confirmed_version=$2 WHERE id=$1', [entryId, version]);
      }
      await client.query(`UPDATE knowledge_revisions SET decision=$3,reviewed_at=clock_timestamp(),
        reviewed_by=$4,review_note=$5 WHERE entry_id=$1 AND version=$2`,
      [entryId, version, action === 'approve' ? 'approved' : 'rejected', scope.user.id, note ?? null]);
    }
    // A pending or rejected edit must preserve the prior confirmed index.
    if (action !== 'reject') await client.query('DELETE FROM knowledge_embeddings WHERE entry_id=$1', [entryId]);
    const result = await revision(scope, entryId, current.version);
    // Clearing the previous index can wait on another transaction. Preserve
    // both the old confirmed version and its vectors if the new one expired.
    if (action === 'approve') requireCurrent(result);
    return result;
  });
}

export async function knowledgeHistory(user: User, projectId: string, entryId: string, query: unknown) {
  const { before } = parse(history, query);
  return inProject(user, uuid(projectId), false, async scope => {
    const id = uuid(entryId);
    const page = await queryKnowledge(scope, {
      status: 'history', entry_ids: [id], ...(before && { max_version: before - 1 }),
    }, { details: true });
    if (!page.items.length && !before) throw missing();
    return page;
  });
}

export async function searchKnowledge(user: User, projectId: string, input: unknown, access?: KnowledgeAccess) {
  const query = parse(search, input);
  const mode = query.mode ?? 'fulltext';
  if (access && (mode !== 'fulltext' || query.provider_id ||
    !['confirmed', 'proposed'].includes(query.status ?? 'confirmed'))) {
    throw new HttpError(403, 'knowledge_scope_denied', '该客户端仅允许检索已确认或待确认的知识');
  }
  if ((query.min_version ?? 1) > (query.max_version ?? 2147483647) ||
    (mode === 'fulltext' ? query.provider_id : !query.q || (query.status ?? 'confirmed') !== 'confirmed')) throw invalid();
  const project = uuid(projectId);
  if (mode !== 'fulltext') {
    const { semanticSearch } = await import('./vectors.js');
    return semanticSearch(user, project, query);
  }
  return inProject(user, project, false, async scope => {
    if (access) await access.authorize(scope.client);
    const page = await queryKnowledge(scope, query, { access });
    if (access) await access.authorize(scope.client);
    return page;
  });
}

export async function indexKnowledge(user: User, projectId: string, entryId: string, input: unknown) {
  const { version, provider_id } = parse(indexing, input);
  const checked = async (scope: Scope) => {
    await checkProject(scope);
    await lockEntry(scope, uuid(entryId), version, true);
    const row = await verified(scope, await revision(scope, entryId, version));
    if (row.conflict || row.status !== 'confirmed') throw conflict();
    return row;
  };
  const { indexRevision } = await import('./vectors.js');
  return indexRevision(user, uuid(projectId), provider_id, checked);
}
