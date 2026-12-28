import { transaction } from '../db.js';
import { HttpError } from '../errors.js';
import { search } from '../research/search.js';
import { lockWriter, type Version } from '../runs/versions.js';
import type { AgentRequest } from './orchestration/types.js';
import { asText, pinnedVersion, textLimit, versionBytes } from './versions.js';

export const denied = () => new HttpError(409, 'tool_unavailable', '工具、执行环境或选定的输入不可用');
export interface Input { version: Version; bytes: Buffer }

export function inputIds({ task, upstream }: Pick<AgentRequest, 'task' | 'upstream'>) {
  const ids = new Set(task.input_version_ids);
  for (const { result } of upstream) {
    if (result.version_id) ids.add(result.version_id);
    for (const id of result.version_ids ?? []) ids.add(id);
  }
  if (ids.size > 64) throw denied();
  return [...ids];
}

export async function inputs(request: AgentRequest, limit = textLimit): Promise<Input[]> {
  const ids = inputIds(request);
  if (!ids.length) return [];
  return transaction(async client => {
    await lockWriter(client, request.user_id, request.project_id);
    const result: Input[] = [];
    for (const id of ids) {
      request.signal.throwIfAborted();
      const version = await pinnedVersion(client, request.project_id, id);
      result.push({ version, bytes: await versionBytes(client, version, limit) });
      limit -= version.byte_size;
    }
    return result;
  });
}

/** Match only pinned editions. Do not return personal annotations or project notes. */
export async function pinnedHits(request: AgentRequest, query: string, signal: AbortSignal) {
  // Exact block selections also pin their parent revisions for ongoing ACL
  // checks. Those pins never grant authority to search the other blocks.
  if (!request.task.document_ids?.length || request.task.source_blocks) return [];
  const sources = request.pin.sources ?? [];
  if (!sources.length) return [];
  const hits = await search(request.user, {
    q: query, mode: 'fulltext', annotations: false, project_id: request.project_id,
    document_ids: sources.map(s => s.document_id), revision_ids: sources.map(s => s.revision_id),
    signal, limit: 8,
  });
  return hits.filter(b => b.source === 'document' &&
    sources.some(s => s.document_id === b.document_id && s.revision_id === b.revision_id));
}

export async function evidence(request: AgentRequest) {
  return (await pinnedHits(request, request.task.goal, request.signal))
    .map(b => ({ source_block_id: b.source_block_id, document_id: b.document_id, revision_id: b.revision_id,
      title: b.title, locator: b.locator, quote: Array.from(b.text).slice(0, 1200).join('') }));
}

export function textInputs(files: Input[]) {
  return files.map(({ version, bytes }) => ({ id: version.id, kind: version.kind, text: asText(bytes) }));
}

export { versionReference as reference } from '../runs/version-reference.js';
