import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { embedTexts, resolveProvider } from '../credentials/runtime.js';
import { parseRevision, getRevision, PARSER_VERSION } from './parsers.js';
import { parseWithDocling } from './docling.js';
import { blockId, digest, prepareSearchText } from './text.js';
import type { ParsedBlock, ResearchJob, SourceBlock, WorkerContext } from './types.js';
import { derivedPdf, parseWithLocalOcr, runOfficeConversion } from '../tools/documents.js';
import { NATIVE_PDF_BYTES } from '../pdf/config.js';
import { runLargePdfParse } from '../pdf/indexing.js';
import { enqueueEnrichments, lockPublishAccess } from './enrichment.js';
import { assertPublishLease, publishSourceIndex } from './publication-lease.js';

type BlockBatch = { json: string; count: number; bytes: number };
const batchLimit = 1024 * 1024;

/** Prepare at most one chunk before opening a transaction. Preserve the
 * 256-row / 1 MiB boundaries, including a lone oversized parser result. */
async function* blockBatches(revisionId: string, blocks: ParsedBlock[], signal: AbortSignal): AsyncGenerator<BlockBatch, void> {
  let batch: string[] = [], bytes = 2;
  for (const [ordinal, block] of blocks.entries()) {
    if (ordinal % 16 === 15) { signal.throwIfAborted(); await yieldToEventLoop(); }
    const { normalized, terms } = prepareSearchText(block.text);
    const row = { id: blockId(revisionId, ordinal, block.text), ordinal, text: block.text,
      normalized_text: normalized, tokenized_text: terms,
      heading: block.heading, locator: block.locator, content_hash: digest(block.text) };
    const encoded = JSON.stringify(row);
    const size = Buffer.byteLength(encoded);
    if (batch.length && (batch.length >= 256 || bytes + size + 1 > batchLimit)) {
      yield { json: '[' + batch.join(',') + ']', count: batch.length, bytes };
      batch = []; bytes = 2;
    }
    bytes += size + (batch.length ? 1 : 0);
    batch.push(encoded);
  }
  if (batch.length) yield { json: '[' + batch.join(',') + ']', count: batch.length, bytes };
}

const incomplete = () => new HttpError(409, 'index_incomplete', '原文块尚未完整，保留旧索引');
const sourceColumns = 'id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version';

async function insertBatch(client: PoolClient, job: ResearchJob, parser: string, batch: BlockBatch, temporary: boolean): Promise<void> {
  const target = temporary ? 'pg_temp.processing_source_blocks' : 'source_blocks';
  const inserted = await client.query(`INSERT INTO ${target}(${sourceColumns})
    SELECT x.id,$2,$3,x.ordinal,x.text,x.normalized_text,to_tsvector('simple',x.tokenized_text),x.heading,x.locator,x.content_hash,$4
    FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,ordinal integer,text text,normalized_text text,tokenized_text text,heading text,locator jsonb,content_hash text)`,
  [batch.json, job.document_id, job.revision_id, parser]);
  if (inserted.rowCount !== batch.count) throw incomplete();
}

/** Commit a complete index atomically; stale leases cannot publish partial data. */
export async function saveBlocks(job: ResearchJob, blocks: ParsedBlock[], warnings: string[], context: WorkerContext, parserVersion = PARSER_VERSION, onPublish?: (client: PoolClient) => Promise<void>): Promise<{ block_count: number; fingerprint: string }> {
  if (!job.revision_id || !job.document_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  await context.assertActive();
  // Identical bytes to JSON.stringify(blocks), without retaining another giant
  // book-sized string or monopolizing the API event loop during preparation.
  const sourceHash = createHash('sha256').update('[');
  for (const [ordinal, block] of blocks.entries()) {
    if (ordinal) sourceHash.update(',');
    sourceHash.update(JSON.stringify(block));
    if (ordinal % 16 === 15) { context.signal.throwIfAborted(); await yieldToEventLoop(); }
  }
  const fingerprint = sourceHash.update(']').digest('hex');
  const observed = await db.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id]);
  const changed = observed.rows[0]?.fingerprint !== fingerprint;
  const batches = blockBatches(job.revision_id, blocks, context.signal);
  let first = changed ? (await batches.next()).value : undefined;
  const staged = Boolean(first && (first.count < blocks.length || first.bytes > batchLimit));
  if (first && !staged) await batches.return(undefined);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (first && staged) {
      // No job, ACL or revision locks during staging. The server owns the
      // session-local table, so rollback, reconnect and DISCARD TEMP need no
      // application cache invalidation. A committed transaction keeps no rows.
      await client.query('CREATE TEMP TABLE IF NOT EXISTS processing_source_blocks (LIKE source_blocks INCLUDING DEFAULTS) ON COMMIT DELETE ROWS');
      const stage = async (batch: BlockBatch) => {
        context.signal.throwIfAborted();
        await context.assertActive(client);
        await insertBatch(client, job, parserVersion, batch, true);
      };
      await stage(first);
      first = undefined;
      for await (const batch of batches) await stage(batch);
    }
    await context.assertActive(client);
    context.signal.throwIfAborted();
    await assertPublishLease(client, job, true);
    await lockPublishAccess(client, job);
    const revision = (await client.query<{ format: string }>('SELECT d.format FROM document_revisions r JOIN documents d ON d.id=r.document_id WHERE r.id=$1 AND r.document_id=$2 FOR UPDATE OF r', [job.revision_id, job.document_id])).rows[0];
    if (!revision) throw new HttpError(409, 'source_revision_changed', '任务的原文修订已不存在或不属于此资料');
    if (job.kind === 'parse' && revision.format === 'latex') {
      const compiled = (await client.query<{ status: string; pdf_revision_id: string | null }>('SELECT status,pdf_revision_id FROM latex_compilations WHERE revision_id=$1', [job.revision_id])).rows[0];
      if (compiled?.status === 'running' || (compiled?.pdf_revision_id ?? job.revision_id) !== (blocks[0]?.locator.revision_id ?? job.revision_id)) {
        throw new HttpError(409, 'compilation_changed', '编译结果正在变化，请在编译完成后重新解析');
      }
    }
    const existing = await client.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id]);
    if (existing.rows[0]?.fingerprint !== fingerprint) {
      if (!changed) throw new HttpError(409, 'source_index_changed', '原文索引已变化，请重新执行当前任务');
      await client.query(`WITH invalidated AS (DELETE FROM document_embedding_indexes WHERE revision_id=$1)
        DELETE FROM source_blocks WHERE revision_id=$1`, [job.revision_id]);
      if (staged) {
        const published = await client.query(`INSERT INTO source_blocks(${sourceColumns})
          SELECT ${sourceColumns} FROM pg_temp.processing_source_blocks ORDER BY ordinal`);
        if (published.rowCount !== blocks.length) throw incomplete();
      } else if (first) {
        // A bounded, single batch needs no intermediate table or table scan.
        await insertBatch(client, job, parserVersion, first, false);
      }
    }
    await publishSourceIndex(client, job, parserVersion, fingerprint, blocks.length, warnings);
    await client.query("UPDATE document_revisions SET parse_status='ready',error=NULL WHERE id=$1", [job.revision_id]);
    await onPublish?.(client);
    await enqueueEnrichments(client, job, fingerprint, revision.format);
    context.signal.throwIfAborted();
    // Office conversions and compound jobs append data to the result after
    // saving blocks. They still close at their outermost completion point.
    if (job.kind === 'parse' && !onPublish && context.completeSource) {
      await context.completeSource(client, { block_count: blocks.length, fingerprint });
    } else await assertPublishLease(client, job);
    context.signal.throwIfAborted();
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  return { block_count: blocks.length, fingerprint };
}

/** Parse once and make full-text evidence available independently of AI jobs. */
export async function runParse(job: ResearchJob, context: WorkerContext): Promise<unknown> {
  if (!job.document_id || !job.revision_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  const sourceRevision = await getRevision(job.document_id, job.revision_id);
  const compiled = sourceRevision.format === 'latex' ? (await db.query<{ pdf_revision_id: string | null }>('SELECT pdf_revision_id FROM latex_compilations WHERE revision_id=$1', [job.revision_id])).rows[0] : undefined;
  let revision = compiled?.pdf_revision_id ? await getRevision(job.document_id, compiled.pdf_revision_id) : sourceRevision;
  // A revision writer may hold the last lock even after we own the job.
  // Acquire both rows before evaluating the expiry against the DB clock.
  const started = await db.query(`WITH active AS MATERIALIZED (
    SELECT j.lease_until,r.id FROM research_jobs j JOIN document_revisions r ON r.id=j.revision_id AND r.document_id=j.document_id
    WHERE r.id=$1 AND j.id=$2 AND j.lease_owner=$3 AND j.status='running' AND NOT j.cancel_requested FOR UPDATE OF j,r
  ) UPDATE document_revisions r SET parse_status='running',error=NULL FROM active
    WHERE r.id=active.id AND active.lease_until>clock_timestamp()`, [sourceRevision.id, job.id, job.lease_owner]);
  if (!started.rowCount) throw new HttpError(409, 'job_cancelled', '任务已取消或租约已失效');
  if (sourceRevision.format === 'office' && sourceRevision.mime !== 'application/pdf') {
    if (job.payload.parser !== 'ocr' && job.payload.parser !== 'docling') return runOfficeConversion(job, context);
    const converted = await derivedPdf(job.document_id, sourceRevision.id);
    if (!converted) throw new HttpError(409, 'office_conversion_required', '请先完成 Office 转 PDF，再运行增强解析');
    revision = converted;
  }
  await context.checkpoint({ stage: 'parsing', progress: 0 });
  const enhanced = job.payload.parser === 'docling';
  const ocr = job.payload.parser === 'ocr';
  if (!enhanced && !ocr && (revision.format === 'pdf' || revision.mime === 'application/pdf') && Number(revision.byte_size) > NATIVE_PDF_BYTES) {
    return runLargePdfParse(job, revision, context);
  }
  const result = enhanced ? { blocks: await parseWithDocling(revision, context.signal), warnings: [] } : ocr ? { blocks: await parseWithLocalOcr(revision, context.signal), warnings: [] } : await parseRevision(revision, context.signal, { forPublication: true });
  await context.checkpoint({ stage: 'indexing', block_count: result.blocks.length });
  return saveBlocks(job, result.blocks, result.warnings, context, enhanced ? 'docling-provenance-1' : ocr ? 'tesseract-tsv-1' : PARSER_VERSION);
}

/** Compatible embedding spaces include endpoint identity and model identity. */
export function embeddingFingerprint(provider: { protocol: string; base_url: string; model: string }): string {
  return digest(JSON.stringify([provider.protocol, provider.base_url.replace(/\/$/u, ''), provider.model]));
}

/** Build only missing vectors; no model key or raw credential is persisted. */
export async function runEmbedding(job: ResearchJob, context: WorkerContext): Promise<unknown> {
  if (!job.document_id || !job.revision_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  if (!job.embedding_revision_id) throw new HttpError(409, 'provider_configuration_required', '任务尚未绑定嵌入模型版本，请配置后重试');
  const provider = await resolveProvider(job.user_id, {
    ...(job.embedding_provider_id ? { provider_id: job.embedding_provider_id } : job.provider_id ? { provider_id: job.provider_id } : {}),
    ...(job.embedding_revision_id ? { revision_id: job.embedding_revision_id } : job.provider_revision_id ? { revision_id: job.provider_revision_id } : {}),
    ...(job.project_id ? { project_id: job.project_id } : {}), purpose: 'embedding', job_id: job.id,
  });
  const blocks = (await db.query<Pick<SourceBlock, 'id' | 'text' | 'content_hash'>>('SELECT id,text,content_hash FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [job.revision_id])).rows;
  if (!blocks.length) throw new HttpError(409, 'index_not_ready', '原文尚未完成解析，或文档需要 OCR');
  const index = (await db.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rows[0];
  if (!index) throw new HttpError(409, 'index_not_ready', '原文尚未完成解析');
  const fingerprint = embeddingFingerprint(provider);
  // Probe dimensions on every execution: mutable model aliases may change shape.
  // Key rotation can still reuse a compatible space and all of its stored vectors.
  await context.assertActive();
  const probe = await embedTexts(provider, [blocks[0]!.text], context.signal);
  const dimensions = probe[0]?.length ?? 0;
  if (!dimensions || dimensions > 8192 || !probe[0]?.some((value) => value !== 0)) throw new HttpError(502, 'embedding_shape', '模型返回无效向量');
  const space = (await db.query<{ id: string; dimensions: number }>(`INSERT INTO embedding_spaces(id,workspace_id,fingerprint,provider_id,provider_revision_id,model,dimensions)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,fingerprint,dimensions) DO UPDATE SET model=EXCLUDED.model RETURNING id,dimensions`,
  [randomUUID(), job.workspace_id, fingerprint, provider.profile_id, provider.revision_id, provider.model, dimensions])).rows[0];
  if (!space) throw new Error('Embedding space insertion returned no row');
  const cached = new Set((await db.query<{ block_id: string }>(`SELECT e.block_id FROM source_embeddings e JOIN source_blocks b ON b.id=e.block_id
    WHERE e.space_id=$1 AND b.revision_id=$2 AND e.content_hash=b.content_hash`, [space.id, job.revision_id])).rows.map((row) => row.block_id));
  const pending = blocks.filter((block) => !cached.has(block.id));
  for (let offset = 0; offset < pending.length; offset += 16) {
    await context.assertActive();
    const batch = pending.slice(offset, offset + 16);
    const vectors = await embedTexts(provider, batch.map((block) => block.text), context.signal);
    if (vectors.length !== batch.length) throw new HttpError(502, 'embedding_shape', '模型返回的向量数量不正确');
    if (vectors.some((vector) => vector.length !== dimensions || !vector.some((value) => value !== 0) || vector.some((value) => !Number.isFinite(value)))) {
      throw new HttpError(502, 'embedding_shape', '模型返回无效向量');
    }
    await context.assertActive();
    for (let index = 0; index < batch.length; index += 1) {
      const block = batch[index]; const vector = vectors[index];
      if (block && vector) await db.query(`INSERT INTO source_embeddings(space_id,block_id,content_hash,embedding)
        SELECT $1,b.id,$3,$4::vector FROM source_blocks b WHERE b.id=$2 AND b.content_hash=$3
        ON CONFLICT(space_id,block_id) DO UPDATE SET content_hash=$3,embedding=$4::vector,created_at=now()`, [space.id, block.id, block.content_hash, JSON.stringify(vector)]);
    }
    await context.checkpoint({ stage: 'embedding', completed: Math.min(offset + batch.length + cached.size, blocks.length), total: blocks.length });
  }
  await context.assertActive();
  await transaction(async client => {
    // The model can be used with read access. Fence the bound job and
    // revision without requiring permission to reparse the shared source.
    await assertPublishLease(client, job, true);
    const source = await client.query('SELECT id FROM document_revisions WHERE id=$1 AND document_id=$2 FOR SHARE', [job.revision_id, job.document_id]);
    if (!source.rowCount) throw new HttpError(409, 'source_index_changed', '原文解析版本已变化');
    const completed = await client.query(`INSERT INTO document_embedding_indexes(revision_id,space_id,source_fingerprint,block_count,provider_revision_id)
      SELECT i.revision_id,$2,i.fingerprint,i.block_count,$3 FROM document_indexes i
      WHERE i.revision_id=$1 AND i.fingerprint=$4
        AND i.block_count=(SELECT count(*) FROM source_embeddings e JOIN source_blocks b ON b.id=e.block_id
          WHERE e.space_id=$2 AND b.revision_id=$1 AND b.content_hash=e.content_hash)
      ON CONFLICT(revision_id,space_id) DO UPDATE SET source_fingerprint=EXCLUDED.source_fingerprint,block_count=EXCLUDED.block_count,provider_revision_id=$3,completed_at=now()
      RETURNING revision_id`, [job.revision_id, space.id, provider.revision_id, index.fingerprint]);
    if (!completed.rowCount) throw new HttpError(409, 'source_index_changed', '原文解析版本已变化或任务已取消，请重新运行嵌入任务');
    await assertPublishLease(client, job);
    context.signal.throwIfAborted();
  });
  return { block_count: blocks.length, reused: cached.size, space_id: space.id };
}
