// Local Node client. These checks protect the user's working copy; the
// service independently validates content, access, versions and publication.
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const maxBytes = 8 * 1024 * 1024;
export const id = z.string().uuid();
export const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const filename = z.string().max(180).refine(name => Buffer.byteLength(name) <= 240 &&
  /\.(?:md|markdown|ipynb)$/iu.test(name) && !/^[.~#]|[\\/\p{Cc}~#]|(?:^|[._-])(?:bak|backup|tmp|temp|autosave|swp|checkpoint)\./iu.test(name));
const object = z.record(z.string(), z.unknown());
const lines = z.union([z.string(), z.array(z.string())]);
const count = z.number().int().nonnegative().nullable();
const output = z.discriminatedUnion('output_type', [
  z.object({ output_type: z.literal('stream'), name: z.enum(['stdout', 'stderr']), text: lines }),
  z.object({ output_type: z.literal('error'), ename: z.string(), evalue: z.string(), traceback: z.array(z.string()) }),
  z.object({ output_type: z.literal('execute_result'), data: object, metadata: object, execution_count: count }),
  z.object({ output_type: z.literal('display_data'), data: object, metadata: object }),
]);
const cell = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  metadata: object, source: lines, attachments: z.record(z.string(), object).optional(),
});
const notebook = z.object({
  nbformat: z.literal(4), nbformat_minor: z.number().int().nonnegative(), metadata: object,
  cells: z.array(z.discriminatedUnion('cell_type', [
    cell.extend({ cell_type: z.literal('code'), execution_count: count, outputs: z.array(output) }),
    cell.extend({ cell_type: z.literal('markdown') }), cell.extend({ cell_type: z.literal('raw') }),
  ])),
}).refine(book => {
  const ids = book.cells.map(c => c.id).filter(value => value !== undefined);
  return new Set(ids).size === ids.length && (book.nbformat_minor < 5 || ids.length === book.cells.length);
});

// Validate without ever replacing the user's exact bytes with serialized JSON.
export function validateSource(name, data) {
  try {
    filename.parse(name);
    if (!data.length || data.length > maxBytes || data.includes(0)) throw Error();
    const text = new TextDecoder('utf8', { fatal: true }).decode(data);
    if (/\.ipynb$/iu.test(name)) notebook.parse(JSON.parse(text));
  } catch { throw Error('INVALID_SOURCE'); }
}

export async function downloadSource(response) {
  if (!response?.ok || !response.body) throw Error('SOURCE_UNAVAILABLE');
  let total = 0;
  const blocks = [];
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) throw Error('SOURCE_TOO_LARGE');
    blocks.push(chunk);
  }
  return Buffer.concat(blocks, total);
}

// Resolve a basename from a pinned directory descriptor. Reopen the name on
// every read so that atomic-renaming editors are supported. Reject links,
// nonregular files, changing bytes and oversized receipts without following.
async function readLocal(directory, name, limit) {
  const darwin = process.platform === 'darwin';
  // O_NOFOLLOW_ANY in Darwin sys/fcntl.h also checks intermediate components.
  const noLinks = darwin ? 0x20000000 : constants.O_NOFOLLOW;
  const dir = await open(directory, constants.O_DIRECTORY | noLinks);
  try {
    const location = join(darwin ? directory : join('/proc/self/fd', String(dir.fd)), name);
    const file = await open(location, noLinks | constants.O_NONBLOCK);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.size <= 0n || stat.size > limit) throw Error();
      if (darwin) {
        const pinned = await dir.stat({ bigint: true });
        const parent = await lstat(directory, { bigint: true });
        const entry = await lstat(location, { bigint: true });
        if (pinned.dev !== parent.dev || pinned.ino !== parent.ino ||
          stat.dev !== entry.dev || stat.ino !== entry.ino) throw Error();
      }
      const data = Buffer.alloc(Number(stat.size));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (!bytesRead) throw Error();
        offset += bytesRead;
      }
      const end = await file.stat({ bigint: true });
      if (stat.mtimeNs !== end.mtimeNs || stat.ctimeNs !== end.ctimeNs || stat.size !== end.size) throw Error();
      return { data, stamp: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('-') };
    } finally { await file.close(); }
  } finally { await dir.close(); }
}

export async function readReceipt(directory) {
  try { return JSON.parse((await readLocal(directory, 'handoff.json', 16 * 1024)).data.toString('utf8')); }
  catch { throw Error('INVALID_HANDOFF'); }
}

export async function stableSource(directory, name) {
  if (!filename.safeParse(name).success) throw Error('INVALID_FILENAME');
  try {
    const before = await readLocal(directory, name, maxBytes);
    await delay(500);
    const after = await readLocal(directory, name, maxBytes);
    if (before.stamp !== after.stamp || !before.data.equals(after.data)) throw Error();
    validateSource(name, after.data);
    return after.data;
  } catch { throw Error('SAVE_PENDING'); }
}
