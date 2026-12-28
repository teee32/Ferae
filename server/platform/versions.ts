import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest } from '../research/text.js';
import { beginVersion, insertChunk, seal, versionMetadata, type Target, type Version } from '../runs/versions.js';

export const textLimit = 512 * 1024;
export const missingVersion = () => new HttpError(404, 'version_not_found', '找不到项目内已封存的版本');

/** Caller holds the current project ACL in this transaction. Never resolve an arbitrary path. */
export async function pinnedVersion(client: PoolClient, project: string, id: string, viewer?: string | null): Promise<Version> {
  const version = await versionMetadata(client, id, viewer);
  if (!version.sealed_at || version.project_id !== project) throw missingVersion();
  return version;
}

export async function versionBytes(client: PoolClient, version: Version, limit = textLimit): Promise<Buffer> {
  if (version.byte_size > limit) throw new HttpError(413, 'version_too_large', '所选版本超出此工具的限制');
  const { rows } = await client.query<{ content: Buffer }>(
    'SELECT content FROM work_chunks WHERE version_id=$1 ORDER BY ordinal', [version.id],
  );
  const bytes = Buffer.concat(rows.map(row => row.content));
  if (bytes.length !== version.byte_size || digest(bytes) !== version.sha256) {
    throw new HttpError(409, 'version_corrupt', '文件与版本摘要不符');
  }
  return bytes;
}

export function asText(bytes: Uint8Array) {
  try {
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!value.includes('\0')) return value;
  } catch { /* Reject invalid UTF-8 instead of altering immutable input. */ }
  throw new HttpError(422, 'invalid_text', '此操作需要 UTF-8 文本');
}

/** Small, already bounded tool outputs can use the standard version service in one transaction.
 * lockWriter, lease verification and the final job transition belong to that same transaction. */
export async function publishBytes(
  client: PoolClient, author: string, target: Target, bytes: Uint8Array,
  provenance: { run: string } | { key: string; hash: string }, agentRun?: string,
): Promise<Version> {
  const draft = await beginVersion(client, author, target, { byte_size: bytes.byteLength, sha256: digest(bytes) }, provenance);
  for (let i = 0; i < bytes.byteLength; i += draft.chunk_bytes) {
    const part = Buffer.from(bytes.subarray(i, i + draft.chunk_bytes));
    await insertChunk(client, draft.id, i / draft.chunk_bytes, digest(part), part);
  }
  return seal(client, draft, true, agentRun);
}
