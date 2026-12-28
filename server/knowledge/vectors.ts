import { randomUUID } from 'node:crypto';
import { getProject } from '../access.js';
import { assertProviderAccess, embedTexts, lockInteractiveGrant, resolveProvider, type ResolvedProvider } from '../credentials/runtime.js';
import { HttpError } from '../errors.js';
import { embeddingFingerprint } from '../research/indexer.js';
import { inProject, type Scope } from '../research/science/evidence.js';
import type { User } from '../types.js';
import type { KnowledgeRecord, Search } from './contracts.js';
import { queryKnowledge } from './query.js';

async function embed(provider: ResolvedProvider, text: string) {
  const [values] = await embedTexts(provider, [text]);
  const vector = values.map(Math.fround);
  if (vector.length > 8192 || !vector.every(Number.isFinite) || !vector.some(n => n !== 0)) {
    throw new HttpError(502, 'embedding_shape', '模型没有返回可用向量');
  }
  await assertProviderAccess(provider);
  return vector;
}

// Recheck the exact grant in the publication transaction too. A revoked
// provider, project membership or grant must invalidate an in-flight response.
async function checkGrant({ client, user }: Scope, provider: ResolvedProvider, records: KnowledgeRecord[] = []) {
  if (!await lockInteractiveGrant(client, user.workspace_id, provider, records.map(row => row.expires_at))) {
    throw new HttpError(409, 'knowledge_stale', '知识已过期，请重新检索');
  }
}

export async function indexRevision(user: User, projectId: string, providerId: string | undefined,
  checked: (scope: Scope) => Promise<KnowledgeRecord>) {
  const provider = await resolveProvider(user.id, { purpose: 'embedding', project_id: projectId, provider_id: providerId });
  const selected = await inProject(user, projectId, true, checked);
  const vector = await embed(provider, selected.title + '\n' + selected.content);
  return inProject(user, projectId, true, async scope => {
    const { client } = scope;
    const row = await checked(scope);
    if (row.content_hash !== selected.content_hash) throw new HttpError(409, 'version_conflict', '知识版本已更新');
    await checkGrant(scope, provider);
    const { rows } = await client.query<{ id: string }>(`INSERT INTO embedding_spaces
      (id,workspace_id,fingerprint,provider_id,provider_revision_id,model,dimensions)
      VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(workspace_id,fingerprint,dimensions) DO UPDATE SET model=EXCLUDED.model RETURNING id`,
    [randomUUID(), user.workspace_id, embeddingFingerprint(provider), provider.profile_id,
      provider.revision_id, provider.model, vector.length]);
    const space = rows[0].id;
    await client.query(`INSERT INTO knowledge_embeddings
      (entry_id,version,space_id,content_hash,embedding,indexed_by,provider_revision_id)
      VALUES($1,$2,$3,$4,$5::vector,$6,$7)
      ON CONFLICT(entry_id,version,space_id) DO UPDATE SET embedding=EXCLUDED.embedding,
        content_hash=EXCLUDED.content_hash,indexed_by=EXCLUDED.indexed_by,
        provider_revision_id=EXCLUDED.provider_revision_id,indexed_at=clock_timestamp()`,
    [row.entry_id, row.version, space, row.content_hash, JSON.stringify(vector), user.id, provider.revision_id]);
    // Row locks protect the revision and grant against edits. Their deadlines
    // can still pass while this transaction waits for a shared vector space.
    await checkGrant(scope, provider, [row]);
    return { entry_id: row.entry_id, version: row.version, space_id: space, dimensions: vector.length };
  });
}

export async function semanticSearch(user: User, projectId: string, query: Search) {
  // Never send even the query to a provider for an unauthorized project.
  await getProject(user, projectId);
  const provider = await resolveProvider(user.id, { purpose: 'embedding', project_id: projectId, provider_id: query.provider_id });
  const vector = await embed(provider, query.q!);
  return inProject(user, projectId, false, async scope => {
    await checkGrant(scope, provider);
    const { rows } = await scope.client.query<{ id: string }>(`SELECT s.id FROM embedding_spaces s
      WHERE s.workspace_id=$1 AND s.fingerprint=$2 AND s.dimensions=$3`,
    [user.workspace_id, embeddingFingerprint(provider), vector.length]);
    if (!rows.length) throw new HttpError(409, 'embedding_index_missing', '本项目尚未用此模型建立知识索引');
    const page = await queryKnowledge(scope, query, { semantic: { space: rows[0].id, vector } });
    await checkGrant(scope, provider, page.items);
    return page;
  });
}
