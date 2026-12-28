import { createHash } from 'node:crypto';
import { HttpError } from '../errors.js';
import { processingContext } from './context.js';

/** The immutable revision hash is an authority; a fresh hash is only a comparison. */
export function expectedSourceFingerprint(revisionHash?: string): string | undefined {
  const pinned = processingContext()?.sourceFingerprint;
  const expected = pinned ?? revisionHash;
  if (expected !== undefined && !/^[a-f0-9]{64}$/u.test(expected)) throw new HttpError(409, 'source_fingerprint_invalid', '原件版本校验记录无效，已停止处理');
  if (pinned !== undefined && revisionHash !== undefined && pinned !== revisionHash) throw new HttpError(409, 'source_changed', '任务的原件版本已变化，未发布处理结果');
  return expected;
}

export function assertSourceFingerprint(bytes: Uint8Array, revisionHash?: string): void {
  const expected = expectedSourceFingerprint(revisionHash);
  if (expected !== undefined && createHash('sha256').update(bytes).digest('hex') !== expected) throw new HttpError(409, 'source_changed', '原件内容与版本记录不符，未发布处理结果');
}
