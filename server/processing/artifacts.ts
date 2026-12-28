import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, relative, isAbsolute } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { HttpError } from '../errors.js';
import { measure } from './diagnostics.js';

export interface StringRef { offset: number; length: number }
export interface Artifact { path: string; sha256: string; bytes: number }
const CHUNK = 64 * 1024;
const MAX_UNITS = 256 * 1024 * 1024;
// This is an encoding bound, not a new document limit: at most 200,000 source
// blocks/ranges, each referring to strings from an existing 256 MiB source.
const MAX_POOL_BYTES = 2 * MAX_UNITS * 200_000;
const invalid = () => new HttpError(502, 'processing_output_invalid', '处理暂存结果无效');
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function reference(value: unknown): StringRef {
  if (!record(value) || !Number.isSafeInteger(value.offset) || !Number.isSafeInteger(value.length) || Number(value.offset) < 0 || Number(value.offset) % 2 || Number(value.length) < 0 || Number(value.length) > MAX_UNITS) throw invalid();
  return { offset: Number(value.offset), length: Number(value.length) };
}
async function io<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try { return await action(); } catch (error) { signal?.throwIfAborted(); throw error instanceof HttpError ? error : invalid(); }
}
async function closeAll(actions: (Promise<void> | undefined)[]): Promise<void> {
  const closed = await Promise.allSettled(actions);
  for (const result of closed) if (result.status === 'rejected') throw result.reason;
}
async function writeAll(file: FileHandle, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  for (let at = 0; at < bytes.length;) { signal?.throwIfAborted(); const { bytesWritten } = await io(() => file.write(bytes, at, bytes.length - at), signal); if (!bytesWritten) throw invalid(); at += bytesWritten; }
}
/** A 1 MiB binary frame is independent of the JSON control frame. */
export const PIPE_LIMIT = 1024 * 1024;

/** Avoid retaining the entire expanded UTF-16 copy in Node for large sources. */
export async function writeUtf16Input(path: string, text: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const file = await io(() => open(path, 'wx', 0o600), signal);
  const buffer = Buffer.allocUnsafe(CHUNK);
  const hash = createHash('sha256');
  try {
    for (let at = 0; at < text.length; at += CHUNK / 2) {
      signal.throwIfAborted();
      const n = buffer.write(text.slice(at, at + CHUNK / 2), 'utf16le');
      const bytes = buffer.subarray(0, n);
      hash.update(bytes);
      await writeAll(file, bytes, signal);
    }
    return hash.digest('hex');
  } finally { await io(() => file.close(), signal); }
}

/** Small inputs can stay in the bounded buffer until the worker accepts them.
 * Once it spills, only this attempt's exclusively created file is used. */
export async function createUtf16Pool(directory: string, name = 'input-strings.utf16', signal?: AbortSignal, inline = false) {
  signal?.throwIfAborted();
  if (!/^[a-zA-Z0-9._-]+$/u.test(name)) throw invalid();
  const path = join(directory, name);
  const create = () => io(() => open(path, 'wx', 0o600), signal);
  let file = inline ? undefined : await create();
  const digest = createHash('sha256');
  const entries = new Map<string, StringRef>();
  const buffer = Buffer.allocUnsafe(inline ? PIPE_LIMIT : CHUNK);
  let bytes = 0; let used = 0; let closed = false; let calls = 0;
  async function flush() {
    signal?.throwIfAborted();
    file ??= await create();
    const pending = buffer.subarray(0, used);
    digest.update(pending);
    await writeAll(file, pending, signal);
    used = 0;
  }
  async function finish(): Promise<Artifact> {
    signal?.throwIfAborted();
    if (closed) throw invalid();
    await flush();
    const current = file!;
    const sync = measure('bind_structure_artifacts_v1', 'strings_sync');
    await io(() => current.sync(), signal);
    sync?.({ bytes });
    await io(() => current.close(), signal);
    closed = true;
    return { path, sha256: digest.digest('hex'), bytes };
  }
  return {
    async append(text: string): Promise<StringRef> {
      signal?.throwIfAborted();
      if (closed || text.length > MAX_UNITS) throw invalid();
      if (++calls % 256 === 0) await yieldTurn(undefined, { signal });
      // Short exact keys (including lone surrogates) cannot collide with a
      // 64-character digest. The full pool still gets its own SHA-256.
      let key = text;
      let encoded: Buffer | undefined;
      if (text.length >= 64) {
        const hash = createHash('sha256');
        if (text.length <= CHUNK / 2) {
          encoded = Buffer.from(text, 'utf16le');
          hash.update(encoded);
        } else {
          for (let at = 0; at < text.length; at += CHUNK / 2) {
            signal?.throwIfAborted();
            if (at % (CHUNK * 8) === 0) await yieldTurn(undefined, { signal });
            hash.update(text.slice(at, at + CHUNK / 2), 'utf16le');
          }
        }
        key = hash.digest('hex');
      }
      const old = entries.get(key);
      if (old) return old;
      const ref = { offset: bytes, length: text.length };
      if (bytes + text.length * 2 > MAX_POOL_BYTES) throw invalid();
      for (let at = 0; at < text.length; at += CHUNK / 2) {
        signal?.throwIfAborted();
        const units = Math.min(CHUNK / 2, text.length - at);
        if (used + units * 2 > buffer.length) await flush();
        used += encoded ? encoded.copy(buffer, used) : buffer.write(text.slice(at, at + units), used, 'utf16le');
      }
      bytes += text.length * 2;
      entries.set(key, ref);
      return ref;
    },
    finish,
    async finishInput(): Promise<{ artifact: Artifact; data?: Uint8Array }> {
      signal?.throwIfAborted();
      if (closed) throw invalid();
      if (file) return { artifact: await finish() };
      closed = true;
      const data = buffer.subarray(0, used);
      // A pipe-only pool never grants the child a path to fall back to.
      return { artifact: { path: '', sha256: digest.update(data).digest('hex'), bytes }, data };
    },
    async close() {
      if (!closed) {
        closed = true;
        const current = file;
        if (current) await io(() => current.close(), signal);
      }
    },
  };
}
async function verifiedFile(value: unknown, directory: string, maximum: number, signal?: AbortSignal, pageSize = CHUNK) {
  if (!record(value) || typeof value.path !== 'string' || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256) || !Number.isSafeInteger(value.bytes) || Number(value.bytes) < 0 || Number(value.bytes) > maximum) throw invalid();
  const expected = value.sha256;
  const root = await io(() => realpath(directory), signal); const path = await io(() => realpath(value.path as string), signal); const rel = relative(root, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw invalid();
  const file = await io(() => open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)), signal);
  try {
    const size = Number(value.bytes);
    const stat = await io(() => file.stat({ bigint: true }), signal);
    if (!stat.isFile() || stat.size !== BigInt(size)) throw invalid();
    const metadata = async () => {
      const current = await io(() => file.stat({ bigint: true }), signal);
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size ||
          current.mtimeNs !== stat.mtimeNs || current.ctimeNs !== stat.ctimeNs || current.nlink !== stat.nlink) throw invalid();
    };

    // Windows can defer timestamp updates while a handle is open. Authenticate
    // the exact bytes we decode, even for equal-sized writes within one tick.
    // Record page hashes as we go, never allocate from an untrusted byte count.
    const pages: Buffer[] = [];
    const page = async (at: number, buffer: Buffer) => {
      const wanted = Math.min(pageSize, size - at);
      let filled = 0;
      while (filled < wanted) {
        signal?.throwIfAborted();
        const { bytesRead } = await io(() => file.read(buffer, filled, wanted - filled, at + filled), signal);
        if (!bytesRead) throw invalid();
        filled += bytesRead;
      }
      return buffer.subarray(0, wanted);
    };
    const scan = async (index: boolean) => {
      const buffer = Buffer.alloc(Math.min(pageSize, size));
      const hash = createHash('sha256');
      for (let at = 0; at < size; at += pageSize) {
        const data = await page(at, buffer);
        hash.update(data);
        if (index) pages.push(createHash('sha256').update(data).digest());
      }
      if (hash.digest('hex') !== expected) throw invalid();
      await metadata();
    };
    await scan(true);
    return {
      bytes: size, metadata, pageSize,
      async readPage(at: number, buffer: Buffer) {
        const data = await page(at, buffer);
        if (!createHash('sha256').update(data).digest().equals(pages[at / pageSize]!)) throw invalid();
        return data;
      },
      // Also catch an overwrite of a page already consumed or never requested.
      async verify() { await metadata(); await scan(false); },
      async close() { await io(() => file.close(), signal); },
    };
  } catch (error) { await io(() => file.close(), signal); throw error; }
}
export async function openUtf16Pool(artifact: unknown, directory: string, signal?: AbortSignal) {
  if (!record(artifact) || typeof artifact.bytes !== 'number' || artifact.bytes % 2 !== 0) throw invalid();
  // Strings can be small and randomly addressed. Bound read amplification
  // separately from the sequential rows reader.
  const pool = await verifiedFile(artifact, directory, MAX_POOL_BYTES, signal, 8192);
  return {
    async read(value: unknown): Promise<string> {
      signal?.throwIfAborted();
      const ref = reference(value);
      const end = ref.offset + ref.length * 2;
      if (end > pool.bytes) throw invalid();
      await pool.metadata();
      if (!ref.length) return '';
      const buffer = Buffer.alloc(Math.min(pool.pageSize, pool.bytes));
      const chunks: string[] = [];
      for (let at = ref.offset - ref.offset % pool.pageSize; at < end; at += pool.pageSize) {
        const data = await pool.readPage(at, buffer);
        chunks.push(data.toString('utf16le', Math.max(0, ref.offset - at), Math.min(data.length, end - at)));
      }
      await pool.metadata();
      return chunks.join('');
    },
    async close() { try { await pool.verify(); } finally { await pool.close(); } },
  };
}
/** Verify whole artifacts before exposing a row; only one bounded JSON row is decoded at once. */
export async function* readArtifactRows(results: unknown[], directory: string, limits: { maxRecords: number; maxRowBytes: number; inlineRows?: boolean }, signal?: AbortSignal): AsyncGenerator<unknown> {
  if (results.length !== 1 || !record(results[0])) throw invalid();
  const manifest = results[0];
  if (manifest.format !== 'artifact-rows-v1' || !Number.isSafeInteger(manifest.count) || Number(manifest.count) < 0 || Number(manifest.count) > limits.maxRecords) throw invalid();
  const maximum = limits.maxRecords * (limits.maxRowBytes + 1);
  const operation = manifest.strings ? 'epub_artifacts_v1' : 'bind_structure_artifacts_v1';
  const checkedRows = measure(operation, 'rows_verify');
  let inline: Buffer | undefined;
  let rows: Awaited<ReturnType<typeof verifiedFile>> | undefined;
  if (record(manifest.rows) && 'inline_utf8' in manifest.rows) {
    const { inline_utf8: text, sha256, bytes } = manifest.rows;
    if (!limits.inlineRows || manifest.strings || 'path' in manifest.rows || typeof text !== 'string' || text.length > CHUNK ||
        typeof bytes !== 'number' || bytes > Math.min(CHUNK, maximum) || Buffer.byteLength(text) !== bytes) throw invalid();
    inline = Buffer.from(text);
    if (createHash('sha256').update(inline).digest('hex') !== sha256) throw invalid();
  } else rows = await verifiedFile(manifest.rows, directory, maximum, signal);
  const bytes = inline?.length ?? rows!.bytes;
  const closeRows = () => rows?.close();
  checkedRows?.({ bytes, files: rows ? 1 : 0, inline: Boolean(inline) });
  let pool: Awaited<ReturnType<typeof openUtf16Pool>> | undefined;
  try {
    if (manifest.strings) {
      const checkedStrings = measure(operation, 'strings_verify');
      pool = await openUtf16Pool(manifest.strings, directory, signal);
      checkedStrings?.({ bytes: (manifest.strings as Artifact).bytes, files: 1 });
    }
  } catch (error) { await closeRows(); throw error; }
  const cache = new Map<string, string>();
  const containers: { offset: number; end: number; text: string }[] = [];
  let decoded = 0;
  let plainBytes = 0;
  async function decode(value: unknown): Promise<unknown> {
    signal?.throwIfAborted(); if (++decoded % 128 === 0) await yieldTurn(undefined, { signal });
    if (Array.isArray(value)) { const out: unknown[] = []; for (const item of value) out.push(await decode(item)); return out; }
    if (!record(value)) return value;
    if ('$utf16' in value) {
      if (!pool || Object.keys(value).length !== 1) throw invalid(); const ref = reference(value.$utf16); const key = `${ref.offset}:${ref.length}`;
      const old = cache.get(key); if (old !== undefined) return old;
      let low = 0; let high = containers.length;
      while (low < high) { const mid = (low + high) >>> 1; if (containers[mid]!.offset <= ref.offset) low = mid + 1; else high = mid; }
      const containing = containers[low - 1]; const end = ref.offset + ref.length * 2;
      const text = containing && containing.end >= end ? containing.text.slice((ref.offset - containing.offset) / 2, (end - containing.offset) / 2) : await pool.read(ref);
      if (!containing || containing.end < end) containers.splice(low, 0, { offset: ref.offset, end, text });
      cache.set(key, text); return text;
    }
    const out: Record<string, unknown> = {}; for (const [key, item] of Object.entries(value)) Object.defineProperty(out, key, { value: await decode(item), enumerable: true, writable: true, configurable: true }); return out;
  }
  try {
    // Parse complete rows directly from the read buffer. A large structure
    // row spanning many chunks is joined once, never recopied per chunk.
    const fragments: Buffer[] = [];
    let pending = 0; let count = 0;
    const chunk = inline ?? Buffer.alloc(CHUNK);
    for (let at = 0; at < bytes;) {
      signal?.throwIfAborted();
      const data = inline ?? await rows!.readPage(at, chunk);
      const bytesRead = data.length;
      at += bytesRead;
      let start = 0;
      for (;;) {
        const end = data.indexOf(10, start);
        if (end < 0) break;
        const size = pending + end - start;
        if (size > limits.maxRowBytes || ++count > limits.maxRecords) throw invalid();
        const last = data.subarray(start, end);
        const row = pending ? Buffer.concat([...fragments, last], size) : last;
        pending = 0; fragments.length = 0; start = end + 1;
        let value: unknown;
        try { value = JSON.parse(row.toString('utf8')); } catch { throw invalid(); }
        // Numeric structure rows contain no string references. A reserved
        // $utf16 key must include either '$' or a JSON escape, even when nested.
        // Keep the cooperative visitor for pooled or unusually large rows.
        if (!pool && size <= CHUNK && !row.includes('$') && !row.includes('\\')) {
          signal?.throwIfAborted();
          plainBytes += size;
          if (++decoded % 128 === 0 || plainBytes >= CHUNK) {
            await yieldTurn(undefined, { signal });
            plainBytes = 0;
          }
          yield value;
        } else yield await decode(value);
      }
      if (start < bytesRead) {
        pending += bytesRead - start;
        if (pending > limits.maxRowBytes) throw invalid();
        fragments.push(Buffer.from(data.subarray(start)));
      }
    }
    if (pending || count !== manifest.count) throw invalid();
    await rows?.verify();
  } finally { await closeAll([closeRows(), pool?.close()]); }
}
