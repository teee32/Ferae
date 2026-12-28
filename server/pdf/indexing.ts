import { createHash } from 'node:crypto';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { blockId, digest, normalizeSearch, tokenize } from '../research/text.js';
import type { ResearchJob, Revision, WorkerContext } from '../research/types.js';
import { ensurePdfSource, fetchPageText, type PdfSource } from './client.js';
import { MAX_PDF_BLOCKS, MAX_TEXT_BYTES } from './config.js';
import { pdfPageBlocks } from '../processing/pdf.js';
import { currentPdfUser, inactivePdfAccount, lockPdfAccess } from './render.js';
import { assertPublishLease, publishSourceIndex } from '../research/publication-lease.js';
import { enqueueEnrichments, lockPublishAccess } from '../research/enrichment.js';

async function lockLease(client: PoolClient, job: ResearchJob): Promise<void> {
  const lease = await client.query(`SELECT id FROM research_jobs WHERE id=$1 AND lease_owner=$2 AND status='running'
    AND cancel_requested=false FOR UPDATE`, [job.id, job.lease_owner]);
  if (!lease.rowCount) throw new HttpError(409, 'job_cancelled', '任务已取消或租约已失效');
  // WHERE may be evaluated before waiting for an unchanged locked row. Recheck
  // against wall-clock time after acquiring it, not transaction-start now().
  await assertLockedLease(client,job);
}

async function assertLockedLease(client:PoolClient,job:ResearchJob):Promise<void>{
  const active=await client.query(`SELECT id FROM research_jobs WHERE id=$1 AND lease_owner=$2 AND status='running'
    AND NOT cancel_requested AND lease_until>clock_timestamp()`,[job.id,job.lease_owner]);
  if(!active.rowCount)throw new HttpError(409,'job_cancelled','任务已取消或租约已失效');
}

/** A retry may reuse pages, but may never adopt a different parser/source identity. */
export async function pinPdfSource(job:ResearchJob,revision:Revision,source:PdfSource):Promise<void>{
  const identity={version:1,source_revision_id:revision.id,target_revision_id:job.revision_id,source_hash:revision.hash,engine_version:source.engine_version,page_count:source.page_count};
  await transaction(async client=>{
    await lockLease(client,job);
    const current=(await client.query<{pdf_processing_source:unknown;compatible:boolean}>('SELECT pdf_processing_source,pdf_processing_source=$2::jsonb AS compatible FROM research_jobs WHERE id=$1',[job.id,JSON.stringify(identity)])).rows[0]!;
    if(current.pdf_processing_source!==null&&!current.compatible)throw new HttpError(409,'pdf_engine_changed','该任务固定的 PDF 原件或处理引擎已变化，请创建新的解析任务');
    // Older jobs may have staged rows before durable source pins were introduced.
    // Incompatibility is an error; it must not delete their previously completed work.
    const incompatible=await client.query('SELECT 1 FROM pdf_index_pages WHERE job_id=$1 AND (source_hash<>$2 OR engine_version<>$3 OR revision_id<>$4 OR page>$5) LIMIT 1',[job.id,revision.hash,source.engine_version,job.revision_id,source.page_count]);
    if(incompatible.rowCount)throw new HttpError(409,'pdf_engine_changed','已暂存页面使用不同的 PDF 原件或引擎，请创建新的解析任务');
    if(current.pdf_processing_source===null)await client.query('UPDATE research_jobs SET pdf_processing_source=$2 WHERE id=$1',[job.id,identity]);
    await assertLockedLease(client,job);
  });
}

/** Persist bounded pages and publish one complete index, never half a book. */
async function processLargePdf(job: ResearchJob, revision: Revision, context: WorkerContext): Promise<{ block_count: number; fingerprint: string }> {
  if (!job.revision_id || !job.document_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  await context.assertActive();
  await currentPdfUser(job.user_id, job.document_id);
  const deadline = AbortSignal.any([context.signal, AbortSignal.timeout(2 * 60 * 60_000)]);
  let source = await ensurePdfSource(revision, deadline);
  // Component bytes fence caches/attempts; the legacy evidence fingerprint still
  // uses the upstream parser version, so identical output preserves references.
  const parserVersion = `poppler-bbox-v1:${source.engine_release_version??source.engine_version}`;
  await pinPdfSource(job,revision,source);
  const completed = (await db.query<{ page: number; block_count: number; text_bytes: number; fingerprint: string }>('SELECT page,block_count,text_bytes,fingerprint FROM pdf_index_pages WHERE job_id=$1 ORDER BY page', [job.id])).rows;
  const byPage = new Map(completed.map(row => [row.page, row]));
  let ordinal = 0; let textBytes = 0;
  const fingerprint = createHash('sha256');
  fingerprint.update(parserVersion);
  for (let pageNumber = 1; pageNumber <= source.page_count; pageNumber++) {
    deadline.throwIfAborted(); await context.assertActive(); await currentPdfUser(job.user_id, job.document_id);
    const previous = byPage.get(pageNumber);
    if (previous) { ordinal += previous.block_count; textBytes += previous.text_bytes; fingerprint.update(previous.fingerprint); continue; }
    let page;
    try { page = await fetchPageText(source, pageNumber, deadline); }
    catch (error) {
      if (!(error instanceof HttpError) || error.code !== 'pdf_source_expired') throw error;
      const recovered = await ensurePdfSource(revision, deadline);
      if (recovered.engine_version !== source.engine_version || recovered.page_count !== source.page_count) throw new HttpError(409, 'pdf_engine_changed', 'PDF 服务版本发生变化，请重新解析');
      source = recovered; page = await fetchPageText(source, pageNumber, deadline);
    }
    const blocks = await pdfPageBlocks(page, revision.id, deadline);
    const serialized = JSON.stringify(blocks);
    const pageBytes = Buffer.byteLength(serialized);
    if (ordinal + blocks.length > MAX_PDF_BLOCKS || textBytes + pageBytes > MAX_TEXT_BYTES) throw new HttpError(413, 'pdf_index_limit', 'PDF 文字索引超过安全限制；原件和页面预览仍可使用');
    const hash = digest(serialized);
    const rows = blocks.map((block, index) => ({ id: blockId(job.revision_id!, ordinal + index, block.text), ordinal: ordinal + index, page_ordinal: index, text: block.text, normalized_text: normalizeSearch(block.text), tokenized_text: tokenize(block.text).join(' '), heading: block.heading, locator: block.locator, content_hash: digest(block.text) }));
    await context.assertActive();
    await transaction(async client => {
      await lockLease(client, job);
      await client.query('INSERT INTO pdf_index_pages(job_id,revision_id,source_hash,engine_version,page,block_count,text_bytes,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [job.id, job.revision_id, revision.hash, source.engine_version, pageNumber, blocks.length, pageBytes, hash]);
      if (rows.length) await client.query(`INSERT INTO pdf_index_blocks(job_id,page,page_ordinal,id,ordinal,text,normalized_text,tokenized_text,heading,locator,content_hash)
        SELECT $1,$2,x.page_ordinal,x.id,x.ordinal,x.text,x.normalized_text,x.tokenized_text,x.heading,x.locator,x.content_hash
        FROM jsonb_to_recordset($3::jsonb) AS x(page_ordinal integer,id uuid,ordinal integer,text text,normalized_text text,tokenized_text text,heading text,locator jsonb,content_hash text)`, [job.id, pageNumber, JSON.stringify(rows)]);
      deadline.throwIfAborted();await assertLockedLease(client,job);
    });
    ordinal += blocks.length; textBytes += pageBytes; fingerprint.update(hash);
    await context.checkpoint({ stage: 'parsing', page: pageNumber, total_pages: source.page_count, block_count: ordinal });
  }
  await context.assertActive();
  await currentPdfUser(job.user_id, job.document_id);
  const value = fingerprint.digest('hex');
  await transaction(async client => {
    await assertPublishLease(client, job, true);
    // A viewer may still read this source after losing the editor grant.
    // Lock the publication authority as well as the exact PDF revision.
    await lockPublishAccess(client, job, inactivePdfAccount);
    await lockPdfAccess(client, job.user_id, revision, { lockRevision: true });
    if (job.revision_id !== revision.id) await client.query('SELECT id FROM document_revisions WHERE id=$1 FOR UPDATE', [job.revision_id]);
    deadline.throwIfAborted();await assertLockedLease(client,job);
    const pages = await client.query<{ count: string }>('SELECT count(*) FROM pdf_index_pages WHERE job_id=$1 AND engine_version=$2 AND source_hash=$3', [job.id, source.engine_version, revision.hash]);
    if (Number(pages.rows[0]?.count) !== source.page_count) throw new HttpError(409, 'pdf_index_incomplete', 'PDF 索引尚未完成');
    const old = (await client.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rows[0];
    if (old?.fingerprint !== value) {
      await client.query('SET LOCAL statement_timeout = 120000');
      await client.query('DELETE FROM document_embedding_indexes WHERE revision_id=$1', [job.revision_id]);
      await client.query('DELETE FROM source_blocks WHERE revision_id=$1', [job.revision_id]);
      await client.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
        SELECT id,$2,$3,ordinal,text,normalized_text,to_tsvector('simple',tokenized_text),heading,locator,content_hash,$4
        FROM pdf_index_blocks WHERE job_id=$1 ORDER BY ordinal`, [job.id, job.document_id, job.revision_id, parserVersion]);
    }
    await publishSourceIndex(client, job, parserVersion, value, ordinal, ordinal ? [] : ['未提取到可检索文本；扫描文档需要启用 OCR']);
    await client.query("UPDATE document_revisions SET parse_status='ready',error=NULL WHERE id=$1", [job.revision_id]);
    await client.query('DELETE FROM pdf_index_pages WHERE job_id=$1', [job.id]);
    await enqueueEnrichments(client, job, value);
    deadline.throwIfAborted();await assertLockedLease(client,job);
  });
  return { block_count: ordinal, fingerprint: value };
}

export async function runLargePdfParse(job: ResearchJob, revision: Revision, context: WorkerContext): Promise<{ block_count: number; fingerprint: string }> {
  if (!job.document_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  const controller = new AbortController(); let checking = false;
  const timer = setInterval(() => {
    if (checking) return; checking = true;
    void (async () => { await context.assertActive(); await currentPdfUser(job.user_id, job.document_id!); })()
      .catch(error => controller.abort(error)).finally(() => { checking = false; });
  }, 2000);
  try { return await processLargePdf(job, revision, { ...context, signal: AbortSignal.any([context.signal, controller.signal]) }); }
  finally { clearInterval(timer); }
}
