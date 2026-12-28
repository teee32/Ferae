import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, statfs, type FileHandle } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { localQueues } from '../research/availability.js';
import { assembleUpload } from '../processing/files.js';
import { processingPlan, legacyProcessingPlan, withProcessingContext, type ProcessingPlan } from '../processing/context.js';
import { PassThrough, Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { db, transaction, transactionOn, type PoolClient } from '../db.js';
import { getDocument, getProject } from '../access.js';
import { HttpError } from '../errors.js';
import { documentMetadata, object, text, uuid } from '../validation.js';
import type { User } from '../types.js';
import { bindImportUpload } from '../imports/store.js';
import { uploadConfig } from './config.js';
import { uploadFormat, validateUploadHeader, type UploadFormat } from './formats.js';

type Status = 'uploading' | 'assembling' | 'completed' | 'failed' | 'cancelled' | 'expired';
interface Session {
  id: string; user_id: string; workspace_id: string; import_item_id: string | null; project_id: string | null; document_id: string | null;
  base_revision_id: string | null; result_document_id: string; revision_id: string; filename: string;
  format: UploadFormat; mime: string; title: string; metadata: Record<string, unknown>;
  byte_size: string; sha256: string; chunk_bytes: number; total_chunks: number; status: Status;
  result: Record<string, unknown> | null; error_code: string | null; error_message: string | null;
  processing_plan: ProcessingPlan | null; processing_attempts: number;
  created_at: Date; expires_at: Date; lease_owner: string | null; request_fingerprint: string;
}
interface Chunk { index: number; byte_size: number; sha256: string; state: 'writing' | 'ready'; attempt: string }
const activeStatuses = ['uploading', 'assembling'];
const globalLock = 7631012;
export const uploadDirectory = (id: string) => join(uploadConfig.dataDir, 'uploads', uuid(id).toLowerCase());
const assetPath = (row: Session) => join(uploadConfig.dataDir, 'assets', `${row.revision_id}${extname(row.filename).toLowerCase()}`);
const chunkPath = (id: string, index: number, attempt: string) => join(uploadDirectory(id), `${index}-${attempt}.chunk`);
const notFound = () => new HttpError(404, 'UPLOAD_NOT_FOUND', '上传会话不存在');

export function sha256Value(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new HttpError(400, 'INVALID_SHA256', '需要小写十六进制 SHA-256 校验值');
  return value;
}
function writable(user: User): void { if (user.role === 'viewer') throw new HttpError(403, 'READ_ONLY', '当前账号不能上传资料'); }

async function currentUser(id: string, client: PoolClient | typeof db = db): Promise<User> {
  const row = (await client.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active', [id])).rows[0];
  if (!row) throw new HttpError(401, 'AUTH_REQUIRED', '账号已停用或不存在');
  writable(row); return row;
}
async function checkTarget(user: User, row: Pick<Session, 'project_id' | 'document_id'>, client: PoolClient | typeof db = db): Promise<void> {
  writable(user);
  if (row.document_id) await getDocument(user, row.document_id, true, client);
  if (row.project_id) await getProject(user, row.project_id, true, client);
}
async function owned(user: User, id: string): Promise<Session> {
  const row = (await db.query<Session>('SELECT * FROM upload_sessions WHERE id=$1 AND user_id=$2 AND workspace_id=$3', [uuid(id), user.id, user.workspace_id])).rows[0];
  if (!row) throw notFound();
  return row;
}

export async function uploadDto(user: User, id: string): Promise<Record<string, unknown>> {
  const row = await owned(user, id);
  // A completed response can reveal a document identifier only while it remains readable.
  if (row.status === 'completed' && row.result) await getDocument(user, row.result_document_id);
  const chunks = (await db.query<Chunk>("SELECT index,byte_size FROM upload_chunks WHERE upload_id=$1 AND state='ready' ORDER BY index", [id])).rows;
  return {
    id: row.id, filename: row.filename, byte_size: Number(row.byte_size), sha256: row.sha256,
    chunk_bytes: row.chunk_bytes, total_chunks: row.total_chunks, received_chunks: chunks.map(chunk => chunk.index),
    received_bytes: chunks.reduce((size, chunk) => size + chunk.byte_size, 0), status: row.status,
    project_id: row.project_id, document_id: row.document_id, import_item_id: row.import_item_id, created_at: row.created_at, expires_at: row.expires_at,
    error: row.error_code ? { code: row.error_code, message: row.error_message } : null, result: row.result,
  };
}
export async function listUploads(user: User, includeCompleted = false): Promise<{ items: Record<string, unknown>[] }> {
  const rows = (await db.query<{ id: string }>("SELECT id FROM upload_sessions WHERE user_id=$1 AND workspace_id=$2 AND ($3 OR status IN ('uploading','assembling','failed')) ORDER BY created_at DESC LIMIT 100", [user.id, user.workspace_id, includeCompleted])).rows;
  const items = [];
  for (const row of rows) {
    try { items.push(await uploadDto(user, row.id)); }
    catch (error) { if (!(error instanceof HttpError) || error.statusCode !== 404) throw error; }
  }
  return { items };
}

export async function createUpload(user: User, input: unknown, key?: string): Promise<Record<string, unknown>> {
  writable(user);
  const body = object(input);
  const format = uploadFormat(text(body.filename, 'filename', 1024));
  const bytes = body.byte_size;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0) throw new HttpError(400, 'INVALID_FILE_SIZE', '文件大小必须为正整数字节数');
  if (bytes > uploadConfig.maxFileBytes) throw new HttpError(413, 'FILE_TOO_LARGE', `单文件上限为 ${uploadConfig.maxFileBytes} 字节`);
  const sha256 = sha256Value(body.sha256);
  if (key !== undefined && (!key.trim() || key.length > 200)) throw new HttpError(400, 'INVALID_IDEMPOTENCY_KEY', '幂等键长度应为 1–200 个字符');
  const importItemId = body.import_item_id ? uuid(body.import_item_id, 'import_item_id') : null;
  if (importItemId && body.document_id) throw new HttpError(400, 'UPLOAD_TARGET', '批量导入不能覆盖已有资料');
  const documentId = body.document_id ? uuid(body.document_id, 'document_id') : null;
  const projectId = body.project_id ? uuid(body.project_id, 'project_id') : null;
  if (documentId && projectId) throw new HttpError(400, 'UPLOAD_TARGET', '新版本不能同时指定项目');
  await checkTarget(user, { document_id: documentId, project_id: projectId });
  const target = documentId ? await getDocument(user, documentId, true) : null;
  if (target && target.format !== format.format) throw new HttpError(400, 'FORMAT_MISMATCH', '新版本必须使用相同资料格式');
  const title = body.title ? text(body.title, 'title') : format.filename.replace(/\.[^.]+$/, '');
  const metadata = documentMetadata(body.metadata ?? {});
  const fingerprint = createHash('sha256').update(JSON.stringify({ filename: format.filename, bytes, sha256, documentId, projectId, title, metadata, ...(importItemId ? {importItemId} : {}) })).digest('hex');
  await mkdir(join(uploadConfig.dataDir, 'uploads'), { recursive: true, mode: 0o700 });
  const id = await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [globalLock]);
    if (importItemId) {
      const previous = await bindImportUpload(client, user, importItemId, format.filename, bytes, sha256, projectId);
      if (previous) return previous;
    }
    if (key) {
      const old = (await client.query<Session>('SELECT * FROM upload_sessions WHERE user_id=$1 AND idempotency_key=$2', [user.id, key])).rows[0];
      if (old) {
        if (old.request_fingerprint !== fingerprint) throw new HttpError(409, 'IDEMPOTENCY_CONFLICT', '此幂等键已用于另一份上传');
        return old.id;
      }
    }
    const count = (await client.query<{ count: string }>('SELECT count(*) FROM upload_sessions WHERE user_id=$1 AND status=ANY($2)', [user.id, activeStatuses])).rows[0]!;
    if (Number(count.count) >= uploadConfig.maxActivePerUser) throw new HttpError(429, 'UPLOAD_LIMIT', '未完成上传过多，请完成或取消后重试');
    const reserved = Number((await client.query<{ bytes: string }>('SELECT COALESCE(sum(reserved_bytes),0) AS bytes FROM upload_sessions')).rows[0]!.bytes);
    const reserve = bytes * 2;
    if (reserved + reserve > uploadConfig.temporaryBudget) throw new HttpError(507, 'UPLOAD_STORAGE_BUDGET', '上传临时空间已被占用，请稍后重试');
    try {
      const space = await statfs(uploadConfig.dataDir);
      if (space.bavail * space.bsize < reserved + reserve + uploadConfig.reserveFreeBytes) throw new HttpError(507, 'UPLOAD_STORAGE_FULL', '磁盘可用空间不足，无法安全保存上传文件');
    } catch (error) {
      if (!['ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
    const id = randomUUID();
    await client.query(`INSERT INTO upload_sessions(id,user_id,workspace_id,project_id,document_id,base_revision_id,result_document_id,revision_id,filename,format,mime,title,metadata,byte_size,sha256,chunk_bytes,total_chunks,reserved_bytes,idempotency_key,request_fingerprint,import_item_id,processing_plan)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [id, user.id, user.workspace_id, projectId, documentId, target?.current_revision_id ?? null, documentId ?? randomUUID(), randomUUID(), format.filename, format.format, format.mime, title, metadata, bytes, sha256, uploadConfig.chunkBytes, Math.ceil(bytes / uploadConfig.chunkBytes), reserve, key ?? null, fingerprint, importItemId, JSON.stringify(processingPlan({ format: format.format, bytes }))]);
    if (importItemId) await client.query('UPDATE import_batch_items SET upload_id=$2 WHERE id=$1', [importItemId,id]);
    return id;
  });
  return uploadDto(user, id);
}

function available(row: Session): void {
  if (row.status !== 'uploading') throw new HttpError(409, 'UPLOAD_NOT_WRITABLE', '上传已提交、终止或过期');
  if (new Date(row.expires_at).getTime() <= Date.now()) throw new HttpError(410, 'UPLOAD_EXPIRED', '上传会话已过期，请重新创建');
}
export async function verifyChunk(input: Readable, output: Writable, expected: number, sha256: string, signal?: AbortSignal): Promise<string> {
  let bytes = 0;
  const hash = createHash('sha256');
  const meter = new Transform({ transform(chunk: Buffer, _encoding, done) {
    bytes += chunk.length;
    if (bytes > expected) return done(new HttpError(413, 'CHUNK_TOO_LARGE', '分块超出预期字节数'));
    hash.update(chunk); done(null, chunk);
  } });
  // pipeline destroys its source on validation errors. Keep the HTTP request
  // outside that pipeline so Fastify can still return an actionable 413/422.
  const bridge = new PassThrough();
  const sourceFailed = (error: Error) => bridge.destroy(error);
  input.once('error', sourceFailed); input.pipe(bridge);
  try { await pipeline(bridge, meter, output, { signal }); }
  finally {
    input.unpipe(bridge); input.off('error', sourceFailed);
    if (!input.readableEnded && !input.destroyed) input.resume();
  }
  const actual = hash.digest('hex');
  if (bytes !== expected) throw new HttpError(400, 'CHUNK_SIZE_MISMATCH', `此分块应为 ${expected} 字节`);
  if (actual !== sha256) throw new HttpError(422, 'CHUNK_HASH_MISMATCH', '分块校验失败，请重传');
  return actual;
}

export async function receiveChunk(user: User, id: string, index: number, sha256: string, input: Readable, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let row = await owned(user, id);
  available(row); await checkTarget(await currentUser(user.id), row);
  if (!Number.isSafeInteger(index) || index < 0 || index >= row.total_chunks) throw new HttpError(400, 'INVALID_CHUNK', '分块编号无效');
  sha256Value(sha256);
  const expected = Math.min(row.chunk_bytes, Number(row.byte_size) - index * row.chunk_bytes);
  const attempt = randomUUID();
  let abandoned: string | undefined;
  const previous = await transaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [globalLock]);
    row = (await client.query<Session>('SELECT * FROM upload_sessions WHERE id=$1 FOR UPDATE', [id])).rows[0]!;
    available(row);
    const old = (await client.query<Chunk & { live: boolean }>("SELECT *,lease_until>now() AS live FROM upload_chunks WHERE upload_id=$1 AND index=$2", [id, index])).rows[0];
    if (old?.state === 'ready') return old;
    if (old?.live) throw new HttpError(409, 'CHUNK_BUSY', '此分块正在传输，请稍后查询状态');
    abandoned = old?.attempt;
    const writers = Number((await client.query<{ count: string }>("SELECT count(*) FROM upload_chunks WHERE state='writing' AND lease_until>now()")).rows[0]!.count);
    if (writers >= uploadConfig.maxWriters) throw new HttpError(429, 'UPLOAD_BUSY', '上传通道已满，请稍后重试');
    await client.query(`INSERT INTO upload_chunks(upload_id,index,byte_size,sha256,state,attempt,lease_until) VALUES($1,$2,$3,$4,'writing',$5,now()+interval '6 minutes')
      ON CONFLICT(upload_id,index) DO UPDATE SET byte_size=$3,sha256=$4,state='writing',attempt=$5,lease_until=now()+interval '6 minutes'`, [id, index, expected, sha256, attempt]);
    return undefined;
  });
  const directory = uploadDirectory(id); const temporary = join(directory, `${index}-${attempt}.part`); const final = chunkPath(id, index, attempt);
  let committed = false;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (abandoned) {
      await rm(chunkPath(id, index, abandoned), { force: true });
      await rm(join(directory, `${index}-${abandoned}.part`), { force: true });
    }
    // Replayed ready chunks are checked without another on-disk copy.
    const output = previous ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true });
    const actual = await verifyChunk(input, output, expected, sha256, signal);
    if (previous) {
      if (previous.sha256 !== actual) throw new HttpError(409, 'CHUNK_CONFLICT', '此编号已有不同内容，不能覆盖');
      return await uploadDto(user, id);
    }
    await checkTarget(await currentUser(user.id), row);
    await rename(temporary, final);
    await transaction(async client => {
      const locked = (await client.query<Session>('SELECT * FROM upload_sessions WHERE id=$1 FOR UPDATE', [id])).rows[0]!;
      available(locked);
      // A row lock wait can outlast the writer. Check real time after acquiring it.
      const accepted = await client.query(`WITH held AS MATERIALIZED (
        SELECT lease_until FROM upload_chunks WHERE upload_id=$1 AND index=$2 AND attempt=$3 AND state='writing' FOR UPDATE
      ) UPDATE upload_chunks SET state='ready',lease_until=NULL FROM held
        WHERE upload_id=$1 AND index=$2 AND attempt=$3 AND held.lease_until>clock_timestamp()`, [id, index, attempt]);
      if (!accepted.rowCount) throw new HttpError(409, 'CHUNK_LEASE_LOST', '分块传输已失效，请重新查询进度');
      await client.query("UPDATE upload_sessions SET updated_at=now(),expires_at=now()+interval '24 hours' WHERE id=$1", [id]);
    });
    committed = true;
    return await uploadDto(user, id);
  } catch (error) {
    // A failed COMMIT response can hide a successful transition to ready.
    // Remove the renamed chunk only after reclaiming this exact writer.
    // If PostgreSQL is unavailable, leave it for recovery or session cleanup.
    if (!committed && !previous) {
      const cleared = await db.query("DELETE FROM upload_chunks WHERE upload_id=$1 AND index=$2 AND attempt=$3 AND state='writing'", [id, index, attempt]).catch(() => undefined);
      if (cleared?.rowCount === 1) await rm(final, { force: true }).catch(() => undefined);
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') throw new HttpError(507, 'UPLOAD_STORAGE_FULL', '磁盘空间不足，请释放空间后续传');
    throw error;
  } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

export async function completeUpload(user: User, id: string): Promise<Record<string, unknown>> {
  const row = await owned(user, id);
  if (row.status === 'completed') return uploadDto(user, id);
  await checkTarget(await currentUser(user.id), row);
  await transaction(async client => {
    const locked = (await client.query<Session>('SELECT * FROM upload_sessions WHERE id=$1 FOR UPDATE', [id])).rows[0]!;
    if (locked.status === 'assembling' || locked.status === 'completed') return;
    available(locked);
    const count = Number((await client.query<{ count: string }>("SELECT count(*) FROM upload_chunks WHERE upload_id=$1 AND state='ready'", [id])).rows[0]!.count);
    if (count !== locked.total_chunks) throw new HttpError(409, 'UPLOAD_INCOMPLETE', '仍有分块未上传完成');
    await client.query("UPDATE upload_sessions SET status='assembling',updated_at=now(),expires_at=now()+interval '24 hours' WHERE id=$1", [id]);
  });
  return uploadDto(user, id);
}

export async function cancelUpload(user: User, id: string): Promise<Record<string, unknown>> {
  await owned(user, id);
  const changed = await db.query("UPDATE upload_sessions SET status='cancelled',updated_at=now() WHERE id=$1 AND user_id=$2 AND status IN ('uploading','assembling','failed')", [id, user.id]);
  if (!changed.rowCount) {
    const row = await owned(user, id);
    if (row.status === 'completed') throw new HttpError(409, 'UPLOAD_COMPLETED', '资料已经保存，请通过资料管理操作删除');
  }
  return uploadDto(user, id);
}

async function lockedTarget(client: PoolClient, row: Session): Promise<void> {
  const user = (await client.query<User>('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active FOR SHARE', [row.user_id])).rows[0];
  if (!user || user.workspace_id !== row.workspace_id) throw new HttpError(403, 'UPLOAD_ACCESS_REVOKED', '上传者已无权限');
  writable(user);
  if (row.document_id) {
    const document = (await client.query<{ owner_id: string; workspace_id: string; current_revision_id: string | null }>('SELECT owner_id,workspace_id,current_revision_id FROM documents WHERE id=$1 FOR UPDATE', [row.document_id])).rows[0];
    if (!document || document.owner_id !== row.user_id || document.workspace_id !== row.workspace_id) throw new HttpError(403, 'UPLOAD_ACCESS_REVOKED', '资料已删除或无写入权限');
    if (document.current_revision_id !== row.base_revision_id) throw new HttpError(409, 'REVISION_CONFLICT', '资料已有更新版本，请重新选择上传目标');
  }
  if (row.project_id) {
    const project = (await client.query<{ owner_id: string; workspace_id: string; visibility: string }>('SELECT owner_id,workspace_id,visibility FROM projects WHERE id=$1 FOR SHARE', [row.project_id])).rows[0];
    const membership = (await client.query<{ role: string }>('SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE', [row.project_id, row.user_id])).rows[0];
    const manager = project && (project.owner_id === row.user_id || (project.visibility === 'workspace' && ['owner','admin'].includes(user.role)));
    if (!project || project.workspace_id !== row.workspace_id || (!manager && membership?.role !== 'editor')) throw new HttpError(403, 'UPLOAD_ACCESS_REVOKED', '项目已删除或无写入权限');
  }
}

async function claimUpload(token: string): Promise<{ row: Session; client: PoolClient } | null> {
  const client = await db.connect(); let lockedId: string | undefined;
  try {
    await client.query('BEGIN');
    const next = (await client.query<Session>("SELECT * FROM upload_sessions WHERE status='assembling' AND (lease_until IS NULL OR lease_until<now()) ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1")).rows[0];
    if (!next) { await client.query('COMMIT'); client.release(); return null; }
    // Keep an independent connection lock for filesystem ownership. A delayed
    // heartbeat must not allow two live processes to write whole-file copies.
    const lock = (await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,7631012)) AS acquired', [next.id])).rows[0];
    if (!lock?.acquired) { await client.query('COMMIT'); client.release(); return null; }
    lockedId = next.id;
    const plan = next.processing_plan ?? legacyProcessingPlan();
    const claimed = (await client.query<Session>("UPDATE upload_sessions SET lease_owner=$2,lease_until=now()+interval '90 seconds',processing_plan=$3::jsonb,processing_attempts=processing_attempts+1 WHERE id=$1 RETURNING *", [next.id, token, JSON.stringify(plan)])).rows[0]!;
    await client.query('COMMIT'); return { row: claimed, client };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (lockedId) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,7631012))', [lockedId]).catch(() => undefined);
    client.release(); throw error;
  }
}

const invalidOriginal = () => new HttpError(422, 'UPLOAD_HASH_MISMATCH', '完整文件校验失败，请重新选择原文件上传');

function sameFile(file: BigIntStats, original: BigIntStats, moved = false) {
  return file.isFile() && file.nlink === 1n && file.ino === original.ino && file.dev === original.dev &&
    file.size === original.size && file.mtimeNs === original.mtimeNs && (moved || file.ctimeNs === original.ctimeNs);
}

async function readOriginal(handle: FileHandle, size: number, signal: AbortSignal) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(128 * 1024, size));
  let leading = Buffer.alloc(0);
  let offset = 0;
  while (offset < size) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset));
    if (!bytesRead) throw invalidChunk();
    const data = buffer.subarray(0, bytesRead);
    hash.update(data);
    if (leading.length < 512) leading = Buffer.concat([leading, data.subarray(0, 512 - leading.length)]);
    offset += bytesRead;
  }
  return { sha256: hash.digest('hex'), leading };
}

/** Only called while holding the upload's filesystem ownership lock. */
async function recoverAssembly(row: Session, chunks: Chunk[], signal: AbortSignal, client: PoolClient): Promise<BigIntStats | undefined> {
  const directory = uploadDirectory(row.id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const retained = new Set(chunks.map(chunk => `${chunk.index}-${chunk.attempt}.chunk`));
  for (const name of await readdir(directory)) {
    const generated = /^(?:assembled-[0-9a-f-]{36}|\d+-[0-9a-f-]{36})\.(?:part|chunk)$/u.test(name);
    if (generated && !retained.has(name)) await rm(join(directory, name), { force: true });
  }
  const path = assetPath(row);
  const file = await lstat(path, { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return;
  // A persisted revision never belongs to recovery or temporary-file cleanup.
  if ((await client.query('SELECT 1 FROM document_revisions WHERE id=$1 OR storage_path=$2 LIMIT 1', [row.revision_id, path])).rowCount) {
    throw new HttpError(409, 'UPLOAD_ALREADY_PERSISTED', '修订已存在，请重新查询资料状态');
  }
  if (file.isFile() && file.nlink === 1n && file.size === BigInt(row.byte_size)) {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!sameFile(await handle.stat({ bigint: true }), file)) throw invalidOriginal();
      const { sha256, leading } = await readOriginal(handle, Number(file.size), signal);
      if (!sameFile(await lstat(path, { bigint: true }), file)) throw invalidOriginal();
      if (sha256 === row.sha256) {
        validateUploadHeader(row.format, extname(row.filename).toLowerCase(), leading, Number(file.size));
        return file;
      }
    } finally { await handle.close(); }
  }
  // An invalid, uncommitted output is removed before creating its replacement,
  // keeping chunks + one assembly within the reserved two-file budget.
  await rm(path, { force: true });
}

const invalidChunk = () => new HttpError(422, 'CHUNK_HASH_MISMATCH', '保存的分块校验失败，请重新上传');
async function checkedChunk(path: string, bytes: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) throw invalidChunk();
  return stat;
}

/** A ready part is private and has only one name. Bound the read-ahead of
 * the stream and the downstream writer independently of the file size. */
async function* streamChunk(path: string, bytes: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const prior = await checkedChunk(path, bytes);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = await file.stat();
    if (opened.dev !== prior.dev || opened.ino !== prior.ino || opened.nlink !== 1 ||
        !opened.isFile() || opened.size !== bytes) throw invalidChunk();
    for await (const part of file.createReadStream({ signal, highWaterMark: 256 * 1024 })) yield part as Buffer;
  } finally { await file.close(); }
}

/** A single ready chunk has been flushed during receive. Hold the descriptor
 * under the upload lock until the final name and file identity are checked.
 * A v1 worker can validate the same inode or write its usual separate output. */
async function promoteChunk(row: Session, chunk: Chunk, signal: AbortSignal, nativeOutput?: string) {
  const path = chunkPath(row.id, chunk.index, chunk.attempt);
  const prior = await lstat(path, { bigint: true });
  const size = chunk.byte_size;
  if (chunk.index !== 0 || size !== Number(row.byte_size) || size > row.chunk_bytes ||
      !prior.isFile() || prior.nlink !== 1n || prior.size !== BigInt(size)) throw invalidChunk();
  signal.throwIfAborted();
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(await handle.stat({ bigint: true }), prior)) throw invalidChunk();

    let leading: Buffer;
    let source = path;
    let outgoing = prior;
    if (nativeOutput) {
      const result = await assembleUpload({
        chunks: [{ path: resolve(path), bytes: size, sha256: chunk.sha256 }],
        output: resolve(nativeOutput), bytes: size, sha256: row.sha256,
        verified_chunk_v1: {
          dev: String(prior.dev), ino: String(prior.ino),
          mtime_ns: String(prior.mtimeNs), ctime_ns: String(prior.ctimeNs),
        },
      }, signal);
      const part = await lstat(nativeOutput, { bigint: true }).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      // A receipt and a separate file are mutually exclusive.
      if (result.promote ? part : !part) throw new HttpError(502, 'processing_output_invalid', '文件处理结果无效');
      if (part) { source = nativeOutput; outgoing = part; }
      leading = result.leading;
    } else {
      const checked = await readOriginal(handle, size, signal);
      leading = checked.leading;
      const actual = checked.sha256;
      if (actual !== chunk.sha256) throw invalidChunk();
      if (actual !== row.sha256) throw invalidOriginal();
    }
    validateUploadHeader(row.format, extname(row.filename).toLowerCase(), leading, size);
    if (!outgoing.isFile() || outgoing.nlink !== 1n || outgoing.size !== prior.size ||
        !sameFile(await lstat(path, { bigint: true }), prior)) throw invalidChunk();
    signal.throwIfAborted();
    await rename(source, assetPath(row));
    // rename changes ctime. The inode, contents, size and mtime must survive.
    const installed = await lstat(assetPath(row), { bigint: true });
    if (!sameFile(installed, outgoing, true) ||
        (nativeOutput && source === path && !sameFile(await handle.stat({ bigint: true }), installed))) throw invalidChunk();
    return installed;
  } finally { await handle.close(); }
}

async function syncAssets() {
  if (process.platform !== 'linux') return;
  const dir = await open(join(uploadConfig.dataDir, 'assets'), constants.O_DIRECTORY | constants.O_RDONLY);
  try { await dir.sync(); } finally { await dir.close(); }
}

// A lock wait may outlive the lease without changing the row. Both renewal
// and failure must evaluate the database clock after acquiring that lock.
const heldAssembly = `WITH held AS MATERIALIZED (
  SELECT id,lease_until FROM upload_sessions WHERE id=$1 AND lease_owner=$2 AND status='assembling' FOR UPDATE
)`;

/** One leased upload at a time per process; other processes use SKIP LOCKED. */
export async function processNextUpload(signal?: AbortSignal): Promise<boolean> {
  const token = randomUUID();
  const claimed = await claimUpload(token);
  if (!claimed) return false;
  const { row, client: filesystemLock } = claimed;
  const abort = new AbortController();
  const connectionFailed = (error: Error) => abort.abort(error);
  filesystemLock.on('error', connectionFailed);
  const stop = () => abort.abort(signal?.reason); signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  let heartbeatPending = Promise.resolve();
  const heartbeat = setInterval(() => {
    heartbeatPending = heartbeatPending.then(async () => {
      const result = await filesystemLock.query(`${heldAssembly}
        UPDATE upload_sessions s SET lease_until=clock_timestamp()+interval '90 seconds',updated_at=now()
        FROM held WHERE s.id=held.id AND held.lease_until>clock_timestamp()`, [row.id, token]);
      if (!result.rowCount) abort.abort(new HttpError(409, 'UPLOAD_LEASE_LOST', '上传处理已取消或转移'));
    }).catch(error => { abort.abort(error); });
  }, 15_000);
  heartbeat.unref();
  const temporary = join(uploadDirectory(row.id), `assembled-${token}.part`);
  try {
    // This connection owns the filesystem lock. Do not wait for a second
    // idle pool client when imports and indexing share a two-connection pool.
    await checkTarget(await currentUser(row.user_id, filesystemLock), row, filesystemLock);
    const chunks = (await filesystemLock.query<Chunk>("SELECT * FROM upload_chunks WHERE upload_id=$1 AND state='ready' ORDER BY index", [row.id])).rows;
    const hash = createHash('sha256'); let bytes = 0; let leading = Buffer.alloc(0);
    async function* contents() {
      for (const chunk of chunks) {
        const chunkHash = createHash('sha256'); let chunkBytes = 0;
        for await (const buffer of streamChunk(chunkPath(row!.id, chunk.index, chunk.attempt), chunk.byte_size, abort.signal)) {
          abort.signal.throwIfAborted();
          bytes += buffer.length; chunkBytes += buffer.length;
          if (bytes > Number(row!.byte_size) || chunkBytes > chunk.byte_size) throw new HttpError(422, 'UPLOAD_SIZE_MISMATCH', '保存的分块大小不符');
          hash.update(buffer); chunkHash.update(buffer);
          if (leading.length < 512) leading = Buffer.concat([leading, buffer.subarray(0, 512 - leading.length)]);
          yield buffer;
        }
        if (chunkBytes !== chunk.byte_size || chunkHash.digest('hex') !== chunk.sha256) throw new HttpError(422, 'CHUNK_HASH_MISMATCH', '保存的分块校验失败，请重新上传');
      }
    }
    const installed = await withProcessingContext(row.processing_attempts, row.sha256, async () => {
      const route = row.processing_plan?.processors.file === 'rust' ? 'native' : row.total_chunks === 1 ? 'promote' : 'stream';
      if (row.processing_plan?.assembly !== undefined && row.processing_plan.assembly !== route)
        throw new HttpError(409, 'processing_version_unavailable', '任务固定的装配方式与分块不符');
      const recovered = await recoverAssembly(row, chunks, abort.signal, filesystemLock);
      if (recovered) return recovered;
      if (chunks.length !== row.total_chunks) throw new HttpError(409, 'UPLOAD_INCOMPLETE', '上传分块缺失，请重新上传');
      await mkdir(join(uploadConfig.dataDir, 'assets'), { recursive: true, mode: 0o700 });
      if (route === 'promote') return promoteChunk(row, chunks[0]!, abort.signal);
      if (route === 'native' && process.platform === 'linux' && chunks.length === 1) {
        return promoteChunk(row, chunks[0]!, abort.signal, temporary);
      }
      if (route === 'native') {
        const parts = chunks.map(chunk => ({
          path: resolve(chunkPath(row.id, chunk.index, chunk.attempt)), bytes: chunk.byte_size, sha256: chunk.sha256,
        }));
        for (const part of parts) {
          abort.signal.throwIfAborted();
          await checkedChunk(part.path, part.bytes);
        }
        const result = await assembleUpload({ chunks: parts, output: resolve(temporary), bytes: Number(row.byte_size), sha256: row.sha256 }, abort.signal);
        bytes = result.bytes; leading = Buffer.from(result.leading);
      } else {
        await pipeline(Readable.from(contents()), createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true }), { signal: abort.signal });
        if (bytes !== Number(row.byte_size) || hash.digest('hex') !== row.sha256) throw new HttpError(422, 'UPLOAD_HASH_MISMATCH', '完整文件校验失败，请重新选择原文件上传');
      }
      validateUploadHeader(row.format, extname(row.filename).toLowerCase(), leading, bytes);
      abort.signal.throwIfAborted();
      const outgoing = await lstat(temporary, { bigint: true });
      if (!outgoing.isFile() || outgoing.nlink !== 1n || outgoing.size !== BigInt(bytes)) throw invalidOriginal();
      await rename(temporary, assetPath(row));
      const asset = await lstat(assetPath(row), { bigint: true });
      if (!sameFile(asset, outgoing, true)) throw invalidOriginal();
      return asset;
    }, row.processing_plan ?? legacyProcessingPlan());
    await syncAssets();
    clearInterval(heartbeat);
    await heartbeatPending;
    abort.signal.throwIfAborted();
    await transactionOn(filesystemLock, async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [globalLock]);
      const lease = (await client.query<Session>("SELECT * FROM upload_sessions WHERE id=$1 AND lease_owner=$2 AND status='assembling' AND lease_until>clock_timestamp() FOR UPDATE", [row.id, token])).rows[0];
      if (!lease) throw new HttpError(409, 'UPLOAD_LEASE_LOST', '上传处理已取消或转移');
      await lockedTarget(client, row);
      if (row.import_item_id) {
        const item = (await client.query<{cancelled:boolean;saved_at:Date|null;status:string;upload_id:string}>("SELECT i.cancelled,i.saved_at,i.upload_id,b.status FROM import_batch_items i JOIN import_batches b ON b.id=i.batch_id WHERE i.id=$1 FOR UPDATE OF i",[row.import_item_id])).rows[0];
        if (!item || item.cancelled || item.status !== 'active' || item.saved_at || item.upload_id !== row.id) throw new HttpError(409,'IMPORT_CANCELLED','导入条目已取消、保存或转移');
      }
      if (!row.document_id) await client.query('INSERT INTO documents(id,workspace_id,owner_id,title,format,metadata) VALUES($1,$2,$3,$4,$5,$6)', [row.result_document_id, row.workspace_id, row.user_id, row.title, row.format, row.metadata]);
      await client.query('INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,$3,$4,$5,$6,$7)', [row.revision_id, row.result_document_id, row.sha256, row.filename, row.mime, assetPath(row), row.byte_size]);
      await client.query('UPDATE documents SET current_revision_id=$2,updated_at=now(),version=version+1 WHERE id=$1', [row.result_document_id, row.revision_id]);
      if (row.project_id) await client.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [row.project_id, row.result_document_id]);
      const jobId = randomUUID();
      await client.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,processing_plan) VALUES($1,$2,$3,'parse',$4,$5,$6)", [jobId, row.user_id, row.workspace_id, row.result_document_id, row.revision_id, JSON.stringify(row.processing_plan ?? legacyProcessingPlan())]);
      const result = { id: row.result_document_id, revision_id: row.revision_id, job_id: jobId, parse_status: 'queued' };
      if (row.import_item_id) await client.query('UPDATE import_batch_items SET document_id=$2,revision_id=$3,job_id=$4,saved_at=now() WHERE id=$1', [row.import_item_id,row.result_document_id,row.revision_id,jobId]);
      // Target and publication locks may have blocked since assembly. Recheck
      // the verified inode before making the revision and parse job visible.
      if (!sameFile(await lstat(assetPath(row), { bigint: true }), installed)) throw invalidOriginal();
      abort.signal.throwIfAborted();
      const completed = await client.query("UPDATE upload_sessions SET status='completed',result=$3,lease_owner=NULL,lease_until=NULL,updated_at=now() WHERE id=$1 AND lease_owner=$2 AND status='assembling' AND lease_until>clock_timestamp()", [row.id, token, result]);
      if (!completed.rowCount) throw new HttpError(409, 'UPLOAD_LEASE_LOST', '上传处理已取消或转移');
    });
    localQueues.batch.notify();
  } catch (error) {
    if (signal?.aborted || (error instanceof HttpError && error.code === 'UPLOAD_LEASE_LOST')) {
      await filesystemLock.query("UPDATE upload_sessions SET lease_owner=NULL,lease_until=NULL WHERE id=$1 AND lease_owner=$2 AND status='assembling'", [row.id, token]);
    } else {
      const failure = error instanceof HttpError ? error : new HttpError(500, 'UPLOAD_PROCESSING_FAILED', '文件合并失败，原有资料未改变；请检查磁盘空间后重新上传');
      // A moved chunk may be the only copy. Leave it for recovery if the
      // failing worker lost its lease before it could record the error.
      await filesystemLock.query(`${heldAssembly}
        UPDATE upload_sessions s SET status='failed',error_code=$3,error_message=$4,
          lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp()
        FROM held WHERE s.id=held.id AND held.lease_until>clock_timestamp()`, [row.id, token, failure.code, failure.message]);
    }
  } finally {
    try {
      clearInterval(heartbeat); await heartbeatPending; signal?.removeEventListener('abort', stop);
      await rm(temporary, { force: true }).catch(() => undefined);
      await filesystemLock.query("UPDATE upload_sessions SET lease_owner=NULL,lease_until=NULL,cleaned_at=NULL WHERE id=$1 AND lease_owner=$2 AND status<>'assembling'", [row.id, token]);
    } finally {
      filesystemLock.off('error', connectionFailed);
      await filesystemLock.query('SELECT pg_advisory_unlock(hashtextextended($1,7631012))', [row.id]).catch(() => undefined);
      filesystemLock.release();
    }
  }
  return true;
}

/** Terminal sessions retain a small receipt; only their own temporary bytes are removed. */
export async function cleanupUploads(): Promise<void> {
  await db.query("UPDATE upload_sessions SET status='expired',updated_at=now() WHERE status='uploading' AND expires_at<now()");
  const rows = (await db.query<Session>("SELECT * FROM upload_sessions WHERE status IN ('completed','failed','cancelled','expired') AND cleaned_at IS NULL AND (lease_owner IS NULL OR lease_until<now()) ORDER BY updated_at LIMIT 20")).rows;
  for (const row of rows) {
    const client = await db.connect(); let locked = false;
    try {
      locked = Boolean((await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1,7631012)) AS acquired', [row.id])).rows[0]?.acquired);
      if (!locked) continue;
      // Wait for in-flight receive streams to end before dropping their reserved budget.
      const writing = (await client.query("SELECT 1 FROM upload_chunks WHERE upload_id=$1 AND state='writing' AND lease_until>now() LIMIT 1", [row.id])).rowCount;
      if (writing) continue;
      await rm(uploadDirectory(row.id), { recursive: true, force: true });
      if (row.status !== 'completed') {
        const persisted = (await client.query('SELECT 1 FROM document_revisions WHERE id=$1 OR storage_path=$2 LIMIT 1', [row.revision_id, assetPath(row)])).rowCount;
        if (!persisted) await rm(assetPath(row), { force: true });
      }
      // A worker killed after moving its output cannot release its own lease.
      await client.query(`UPDATE upload_sessions SET reserved_bytes=0,cleaned_at=now(),lease_owner=NULL,lease_until=NULL
        WHERE id=$1 AND cleaned_at IS NULL AND status IN ('completed','failed','cancelled','expired')
          AND (lease_owner IS NULL OR lease_until<clock_timestamp())`, [row.id]);
    } finally {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtextextended($1,7631012))', [row.id]).catch(() => undefined);
      client.release();
    }
  }
}
