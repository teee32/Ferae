import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { HttpError } from '../errors.js';

/** Upload capacity and the capacity of an in-process decoder are different limits. */
export const NATIVE_INPUT_LIMIT_BYTES = 256 * 1024 * 1024;

export async function assertNativeInput(path: string, declaredSize?: string | number): Promise<number> {
  const declared = declaredSize === undefined ? undefined : Number(declaredSize);
  if (declared !== undefined && (!Number.isSafeInteger(declared) || declared < 0)) {
    throw new HttpError(422, 'invalid_file_size', '文件大小记录无效，请检查原件');
  }
  if (declared !== undefined && declared > NATIVE_INPUT_LIMIT_BYTES) {
    throw new HttpError(413, 'native_processing_limit', '原件已保存；此处理方式最多支持 256 MiB。大 PDF 请使用隔离阅读服务，其他格式请下载或拆分后处理');
  }
  const file = await stat(path);
  if (!file.isFile()) throw new HttpError(404, 'file_not_found', '原件不可用');
  if (file.size > NATIVE_INPUT_LIMIT_BYTES) {
    throw new HttpError(413, 'native_processing_limit', '原件已保存；此处理方式最多支持 256 MiB。大 PDF 请使用隔离阅读服务，其他格式请下载或拆分后处理');
  }
  if (declared !== undefined && declared !== file.size) throw new HttpError(422, 'file_size_mismatch', '原件大小与版本记录不符，已停止处理');
  return file.size;
}

/** Pin an immutable native source without retaining a book-sized buffer.
 * Verify the revision's digest, not the parent job's hash: a compiled PDF
 * has its own immutable identity even when the job is bound to TeX. */
export async function withVerifiedNativeFile<T>(path: string, expected: string, signal: AbortSignal | undefined,
  read: (file: string) => Promise<T>): Promise<T> {
  if (!/^[a-f0-9]{64}$/u.test(expected)) throw new HttpError(409, 'source_fingerprint_invalid', '原件版本校验记录无效，已停止处理');
  signal?.throwIfAborted();
  const size = await assertNativeInput(path);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const original = await handle.stat({ bigint: true });
    const changed = () => new HttpError(409, 'source_changed', '原件内容与版本记录不符，未发布处理结果');
    if (!original.isFile() || original.size !== BigInt(size)) throw changed();
    const same = (value: BigIntStats) => value.dev === original.dev && value.ino === original.ino &&
      value.size === original.size && value.mtimeNs === original.mtimeNs && value.ctimeNs === original.ctimeNs;
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
    for (let offset = 0; offset < size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
      if (!bytesRead) throw changed();
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.digest('hex') !== expected || !same(await lstat(path, { bigint:true }))) throw changed();
    // On Linux let the native range reader reopen the pinned inode. A host
    // without procfs still checks the path and open handle around the read.
    let file = path;
    if (process.platform === 'linux') {
      const descriptor = '/proc/self/fd/' + handle.fd;
      const target = await stat(descriptor, { bigint:true }).catch(() => undefined);
      if (target && same(target)) file = descriptor;
    }
    signal?.throwIfAborted();
    const value = await read(file);
    signal?.throwIfAborted();
    if (!same(await handle.stat({ bigint:true })) || !same(await lstat(path, { bigint:true }))) throw changed();
    return value;
  } finally { await handle.close(); }
}
