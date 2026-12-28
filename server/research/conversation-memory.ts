import { lockInteractiveGrant, type ResolvedProvider } from '../credentials/runtime.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { checkMemory, memoryDeadlines, saveMemoryUse, type MemoryContext } from '../memory/bridge.js';
import type { MemoryTarget } from '../memory/schema.js';
import type { User } from '../types.js';
import { readableInputs } from './input-access.js';
import { matchesInputs, type Dependency } from './conversation-sources.js';
import type { SourceBlock } from './types.js';
import { questionAfterPreference } from '../memory/privacy.js';
import { search, type SearchOptions } from './search.js';

/** Preserve the original query and its matches. If a leading preference
 * swamped the lexical terms, retry just the question once in the same
 * authorized scope. No additional embedding or generative call. */
export async function conversationEvidence(user: User, options: SearchOptions) {
  const hits = await search(user, options);
  if (hits.length || options.query_mode !== 'question' || options.mode === 'semantic') return hits;
  const q = questionAfterPreference(options.q);
  return q ? search(user, { ...options, q, mode: 'fulltext' }) : hits;
}

type Attempt = { messageId: string; owner: string };
type Publication = { targets: MemoryTarget[]; capture?: { question: string; target: MemoryTarget } };
const expired = () => new HttpError(409, 'request_inactive', '请求已取消或服务执行权已失效');

/** Use a short transaction immediately before sending and again when saving
 * the response. A message/checkpoint write may itself wait past a deadline. */
export async function withConversationInputs(
  user: User, provider: ResolvedProvider, inputs: Dependency[],
  options: { memory: MemoryContext; signal?: AbortSignal; attempt?: Attempt; includeArchived?: boolean; current?: Set<string> },
  save?: (client: PoolClient) => Promise<Publication>,
) {
  const { signal, attempt, memory } = options;
  signal?.throwIfAborted();
  await transaction(async client => {
    let deadline: string | undefined;
    if (attempt) {
      const row = (await client.query<{ deadline: string }>(`WITH held AS MATERIALIZED (
        SELECT lease_until FROM research_messages WHERE id=$1 AND status='running' AND lease_owner=$2 FOR UPDATE
      ) SELECT lease_until::text AS deadline FROM held WHERE lease_until>clock_timestamp()`,
      [attempt.messageId, attempt.owner])).rows[0];
      if (!row) throw expired();
      deadline = row.deadline;
    }
    if (!await readableInputs(client, user, provider.project_id, inputs, !!options.includeArchived, options.current)) {
      throw new HttpError(403, 'scope_changed', '资料权限或当前修订已变化，回答未发布');
    }
    const current = (await client.query<SourceBlock>(`SELECT id,document_id,revision_id,text,heading,locator FROM source_blocks
      WHERE id=ANY($1::uuid[]) ORDER BY id FOR SHARE`, [inputs.map(pin => pin.source_block_id)])).rows;
    if (!inputs.every(matchesInputs(current))) {
      throw new HttpError(409, 'source_index_changed', '原文解析已变化，回答未发布，请重新提问');
    }
    if (save) {
      const { targets, capture } = await save(client);
      // This also locks and checks memory after any wait for the actual
      // answer/checkpoint write. Uncommitted targets now carry their sources.
      await saveMemoryUse(client, user, memory, targets, capture);
    } else await checkMemory(client, user, memory);
    const deadlines = [...memoryDeadlines(memory), ...(deadline ? [deadline] : [])];
    if (!await lockInteractiveGrant(client, user.workspace_id, provider, deadlines)) throw expired();
    signal?.throwIfAborted();
  });
}
