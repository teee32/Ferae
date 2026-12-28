import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { zipSync } from 'fflate';
import { config } from '../config.js';
import type { PoolClient } from '../db.js';
import { revisionTransaction, type RevisionFile } from '../uploads/revision-transaction.js';
import { HttpError } from '../errors.js';
import { processingPlan } from '../processing/context.js';
import { assertNativeInput } from '../research/input-limits.js';
import { decodeSource, isTextSource, MAX_SOURCE_BYTES, safeArchivePath, sourceFiles } from '../research/sources.js';
import { digest } from '../research/text.js';
import type { Revision } from '../research/types.js';
import { catalog, domainTextSource } from './objects.js';

export function editableSource(path: string) {
  return isTextSource(path) || domainTextSource(path);
}

export type EditTransaction = { client: PoolClient; assets: RevisionFile[] };

export async function editTransaction<T>(run: (tx: EditTransaction) => Promise<T>) {
  const assets: RevisionFile[] = [];
  return revisionTransaction(assets, client => run({ client, assets }));
}

export function stale(): never {
  throw new HttpError(409, 'revision_conflict', '源码已被更新，请刷新后重试');
}

// Mirrors getDocument(..., true), including after waiting on a concurrent save.
// Never use a role or an owner ID from a proposal or a worker's cached session.
export async function lockSource(client: PoolClient, user: string, document: string) {
  const row = (await client.query<{ current_revision_id: string; workspace_id: string; format: string }>(
    `SELECT d.current_revision_id,d.workspace_id,d.format FROM documents d
     JOIN users u ON u.id=d.owner_id AND u.workspace_id=d.workspace_id
     WHERE d.id=$1 AND u.id=$2 AND u.active AND u.role<>'viewer' FOR UPDATE OF d FOR SHARE OF u`,
    [document, user])).rows[0];
  if (!row) throw new HttpError(403, 'DOCUMENT_READ_ONLY', '只有资料所有者可以编辑源码');
  if (!['latex','markdown'].includes(row.format)) throw new HttpError(400, 'not_source_document', '该资料不是源码项目');
  return { ...row, user, document };
}
export type Head = Awaited<ReturnType<typeof lockSource>>;

export async function snapshot(client: PoolClient, head: Head, revisionId = head.current_revision_id) {
  const revision = (await client.query<Revision>('SELECT * FROM document_revisions WHERE document_id=$1 AND id=$2',
    [head.document, revisionId])).rows[0];
  if (!revision) throw new HttpError(404, 'revision_not_found', '找不到源码版本');
  await assertNativeInput(revision.storage_path, revision.byte_size);
  const data = await readFile(revision.storage_path);
  if (digest(data) !== revision.hash) throw new HttpError(409, 'source_changed', '源码文件与版本不匹配');
  const files = sourceFiles(data, revision.filename);
  const cache = new Map<string, { text: string; objects: ReturnType<typeof catalog> }>();
  function file(name: string) {
    if (name !== safeArchivePath(name) || !Object.hasOwn(files, name)) throw new HttpError(404, 'source_not_found', '找不到源码文件');
    if (!editableSource(name)) throw new HttpError(400, 'binary_source', '只能编辑文本源码');
    return files[name];
  }
  function inspect(name: string) {
    const cached = cache.get(name);
    if (cached) return cached;
    const bytes = file(name);
    if (bytes.length > 2097152) throw new HttpError(413, 'source_too_large', '源码文件过大');
    const text = decodeSource(bytes);
    if (text.includes('\0')) throw new HttpError(422, 'source_encoding', '源码包含空字符');
    const result = { text, objects: catalog(name, text) };
    cache.set(name, result);
    return result;
  }
  return { head, revision, files, file, inspect };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;

/** Internal sink for one validated selection, or an authenticated manual save.
 * The parse job, immutable revision and new head share the caller's transaction. */
export async function saveSnapshot({ client, assets }: EditTransaction, source: Snapshot, changes: Map<string,string>) {
  const { head, revision, files } = source;
  if (head.current_revision_id !== revision.id) stale();
  const next = { ...files };
  for (const [name, value] of changes) {
    const previous = source.file(name);
    // decodeSource strips a UTF-8 BOM. Preserve it on re-encoding the file.
    const bom = previous[0] === 0xef && previous[1] === 0xbb && previous[2] === 0xbf;
    const encoded = Buffer.from(bom && !value.startsWith('\uFEFF') ? '\uFEFF' + value : value);
    if (encoded.length > 2097152) throw new HttpError(413, 'source_too_large', '源码文件过大');
    next[name] = encoded;
  }
  if (Object.values(next).reduce((sum, file) => sum + file.length, 0) > MAX_SOURCE_BYTES) {
    throw new HttpError(413, 'archive_too_large', '源码项目过大');
  }
  const zip = head.format === 'latex';
  const archive = zip ? zipSync(next) : Object.values(next)[0];
  const id = randomUUID(), job = randomUUID();
  const asset = path.join(config.dataDir, 'assets', id + (zip ? '.zip' : '.md'));
  await mkdir(path.dirname(asset), { recursive: true });
  const hash = digest(archive);
  const output = await open(asset, 'wx', 0o600);
  assets.push({ id, document_id: head.document, storage_path: asset, hash });
  try { await output.writeFile(archive); } finally { await output.close(); }
  await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,'queued')`, [id, head.document, hash,
    zip ? path.parse(revision.filename).name + '.zip' : revision.filename,
    zip ? 'application/zip' : 'text/markdown', asset, archive.byteLength]);
  const updated = await client.query(`UPDATE documents SET current_revision_id=$2,version=version+1,updated_at=now()
    WHERE id=$1 AND current_revision_id=$3`, [head.document, id, revision.id]);
  if (!updated.rowCount) stale();
  await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,processing_plan)
    VALUES($1,$2,$3,'parse',$4,$5,$6)`, [job, head.user, head.workspace_id, head.document, id, JSON.stringify(processingPlan())]);
  return { revision_id: id, job_id: job };
}
