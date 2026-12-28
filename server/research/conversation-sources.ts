import { lockInteractiveGrant, type ResolvedProvider } from '../credentials/runtime.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { readableInputs } from './input-access.js';
import { canonicalJson, digest } from './text.js';
import type { Evidence, SourceBlock } from './types.js';

// The model controls citation selection, never the authorization boundary.
// Earlier threads saved full quoted evidence. New private dependencies don't
// duplicate the text of up to twelve blocks in every subsequent turn.
interface PromptInput {
  source_block_id: string;
  document_id: string;
  revision_id: string;
  fingerprint: string;
}
export type Dependency = PromptInput | Evidence;
const fingerprint = (block: SourceBlock) => digest(canonicalJson([block.text, block.heading, block.locator]));
export function promptInputs(blocks: SourceBlock[]): PromptInput[] {
  return blocks.map(block => ({
    source_block_id: block.id, document_id: block.document_id, revision_id: block.revision_id,
    fingerprint: fingerprint(block),
  }));
}

export function matchesInputs(current: SourceBlock[]) {
  const blocks = new Map(current.map(block => [block.id, block]));
  const hashes = new Map<string, string>();
  return (entry: Dependency) => {
    const block = blocks.get(entry.source_block_id);
    if (!block || block.document_id !== entry.document_id || block.revision_id !== entry.revision_id) return false;
    if ('fingerprint' in entry) {
      if (!hashes.has(block.id)) hashes.set(block.id, fingerprint(block));
      return hashes.get(block.id) === entry.fingerprint;
    }
    return block.text === entry.quote && canonicalJson(block.locator) === canonicalJson(entry.locator);
  };
}

type Attempt = { messageId: string; owner: string };
const expired = () => new HttpError(409, 'request_inactive', '请求已取消或服务执行权已失效');

/** Use a short transaction immediately before sending and again when saving
 * the response. A message/checkpoint write may itself wait past a deadline. */
export async function withConversationInputs(
  user: User, provider: ResolvedProvider, inputs: Dependency[],
  options: { signal?: AbortSignal; attempt?: Attempt; includeArchived?: boolean; current?: Set<string> },
  save?: (client: PoolClient) => Promise<void>,
) {
  const { signal, attempt } = options;
  signal?.throwIfAborted();
  await transaction(async client => {
    let deadline: string | undefined;
    if (attempt) {
      const row = (await client.query<{ deadline: string }>(`SELECT lease_until::text AS deadline FROM research_messages
        WHERE id=$1 AND status='running' AND lease_owner=$2 AND lease_until>clock_timestamp() FOR UPDATE`,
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
    if (save) await save(client);
    if (!await lockInteractiveGrant(client, user.workspace_id, provider, deadline ? [deadline] : [])) throw expired();
    signal?.throwIfAborted();
  });
}
