import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { db } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../errors.js';
import { getDocument } from '../access.js';
import type { User } from '../types.js';
import { decodeSource, safeArchivePath, sourceFiles } from './sources.js';
import { digest } from './text.js';
import { getRevision, PARSER_VERSION } from './parsers.js';
import { parsePdf } from './pdf-parser.js';
import { runLocalLatex } from '../tools/latex.js';
import { saveBlocks } from './indexer.js';
import { editableSource, editTransaction, lockSource, saveSnapshot, snapshot, stale } from '../edits/source.js';
import { fetchDocumentService } from './connector-fetch.js';
import type { ResearchJob, WorkerContext } from './types.js';
import { assertNativeInput } from './input-limits.js';

/** Return the authorized source snapshot, keeping binary resources out of text APIs. */
export async function getSources(user: User, documentId: string, revisionId?: string): Promise<{ revision_id: string; main_file?: string; items: { path: string; size: number; text: boolean }[] }> {
  await getDocument(user, documentId);
  const revision = await getRevision(documentId, revisionId);
  if (!['latex', 'markdown'].includes(revision.format)) throw new HttpError(400, 'not_source_document', '该资料不是源码项目');
  await assertNativeInput(revision.storage_path, revision.byte_size);
  const files = sourceFiles(await readFile(revision.storage_path), revision.filename);
  const stored = (await db.query<{ main_file: string }>('SELECT main_file FROM latex_compilations WHERE revision_id=$1', [revision.id])).rows[0];
  const main = stored?.main_file ?? Object.keys(files).find((name) => name.toLowerCase().endsWith('.tex') && new TextDecoder().decode(files[name]).includes('\\documentclass')) ?? Object.keys(files).find((name) => name.toLowerCase().endsWith('.tex'));
  return { revision_id: revision.id, ...(main ? { main_file: main } : {}), items: Object.entries(files).map(([name, bytes]) => ({ path: name, size: bytes.byteLength, text: editableSource(name) })) };
}

/** Read one source file only from the requested document's archive. */
export async function getSource(user: User, documentId: string, filename: string, revisionId?: string): Promise<unknown> {
  await getDocument(user, documentId);
  const revision = await getRevision(documentId, revisionId);
  if (!['latex', 'markdown'].includes(revision.format)) throw new HttpError(400, 'not_source_document', '该资料不是源码项目');
  const clean = safeArchivePath(filename);
  if (!editableSource(clean)) throw new HttpError(400, 'binary_source', '该资源不是文本文件');
  await assertNativeInput(revision.storage_path, revision.byte_size);
  const files = sourceFiles(await readFile(revision.storage_path), revision.filename);
  if (!Object.hasOwn(files, clean)) throw new HttpError(404, 'source_not_found', '找不到源码文件');
  return { path: clean, content: decodeSource(files[clean]), revision_id: revision.id };
}

/** Editing creates a new immutable snapshot, guarded against lost updates. */
export async function putSource(user: User, documentId: string, revisionId: string, filename: string, content: string): Promise<unknown> {
  await getDocument(user, documentId, true);
  return editTransaction(async tx => {
    const head = await lockSource(tx.client, user.id, documentId);
    if (head.current_revision_id !== revisionId) stale();
    const source = await snapshot(tx.client, head);
    return saveSnapshot(tx, source, new Map([[safeArchivePath(filename), content]]));
  });
}

/** Prefer the configured isolated service, otherwise use the local OS sandbox. */
export async function runCompile(job: ResearchJob, context: WorkerContext): Promise<unknown> {
  if (!job.document_id || !job.revision_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  const service = process.env.LATEX_SERVICE_URL;
  const token = process.env.LATEX_SERVICE_TOKEN_FILE ? (await readFile(process.env.LATEX_SERVICE_TOKEN_FILE, 'utf8')).trim() : process.env.LATEX_SERVICE_TOKEN;
  const revision = await getRevision(job.document_id, job.revision_id);
  if (revision.format !== 'latex') throw new HttpError(400, 'not_latex', '该资料不是 LaTeX 项目');
  await assertNativeInput(revision.storage_path, revision.byte_size);
  const files = sourceFiles(await readFile(revision.storage_path), revision.filename);
  const main = typeof job.payload.main_file === 'string' ? safeArchivePath(job.payload.main_file) : undefined;
  if (!main || !files[main] || !main.toLowerCase().endsWith('.tex')) throw new HttpError(400, 'main_file_required', '请选择存在的 .tex 主文件');
  await db.query(`INSERT INTO latex_compilations(revision_id,document_id,main_file,status)
    VALUES($1,$2,$3,'running') ON CONFLICT(revision_id) DO UPDATE SET main_file=$3,status='running',log='',updated_at=now()`, [revision.id, job.document_id, main]);
  await context.checkpoint({ stage: 'compiling', main_file: main });
  try {
    if (service && !token) throw new HttpError(503, 'compiler_unavailable', '隔离编译服务缺少访问令牌');
    const response = service ? await fetchDocumentService(`${service.replace(/\/$/u, '')}/compile`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ main_file: main, files: Object.entries(files).map(([filename, bytes]) => ({ path: filename, content_base64: Buffer.from(bytes).toString('base64') })) }), signal: AbortSignal.any([context.signal, AbortSignal.timeout(180000)]) }, 'compiler') : null;
    const raw: unknown = response ? await response.json() : await runLocalLatex(files, main, context.signal);
    if (!raw || typeof raw !== 'object') throw new HttpError(502, 'compiler_response', '编译服务返回格式错误');
    const output = raw as Record<string, unknown>;
    const log = typeof output.log === 'string' ? output.log.slice(-100000) : '';
    if (response && !response.ok || typeof output.pdf_base64 !== 'string') throw new HttpError(422, 'latex_compile_failed', log || 'LaTeX 编译失败');
    const pdf = Buffer.from(output.pdf_base64, 'base64');
    if (pdf.byteLength > 100 * 1024 * 1024 || pdf.subarray(0, 5).toString() !== '%PDF-') throw new HttpError(502, 'compiler_response', '编译服务未返回有效 PDF');
    await context.assertActive();
    const pdfId = randomUUID();
    const assetPath = path.join(config.dataDir, 'assets', `${pdfId}.pdf`);
    await mkdir(path.dirname(assetPath), { recursive: true });
    await writeFile(assetPath, pdf, { mode: 0o600 });
    const synctexPath = typeof output.synctex_base64 === 'string' ? path.join(config.dataDir, 'assets', `${pdfId}.synctex.gz`) : null;
    if (synctexPath && typeof output.synctex_base64 === 'string') await writeFile(synctexPath, Buffer.from(output.synctex_base64, 'base64'), { mode: 0o600 });
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
      VALUES($1,$2,$3,$4,'application/pdf',$5,$6,'ready')`, [pdfId, job.document_id, digest(pdf), path.basename(main, path.extname(main)) + '.pdf', assetPath, pdf.byteLength]);
    const blocks = (await parsePdf(pdf, context.signal)).map((block) => ({ ...block, locator: { ...block.locator, revision_id: pdfId } }));
    await saveBlocks(job, blocks, [], context, PARSER_VERSION, async (client) => {
      await client.query(`UPDATE latex_compilations SET status='succeeded',main_file=$5,pdf_revision_id=$2,synctex_path=$3,log=$4,updated_at=now() WHERE revision_id=$1`, [revision.id, pdfId, synctexPath, log, main]);
    });
    return { revision_id: revision.id, pdf_revision_id: pdfId, log };
  } catch (error) {
    await db.query("UPDATE latex_compilations SET status='failed',log=$2,updated_at=now() WHERE revision_id=$1 AND status='running'", [revision.id, error instanceof Error ? error.message.slice(-100000) : '编译失败']);
    throw error;
  }
}
