import { randomUUID } from 'node:crypto';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { callModel, resolveProvider } from '../credentials/runtime.js';
import { lockPublishAccess } from './enrichment.js';
import { readableInputs } from './input-access.js';
import { lockJobGrant, withLiveJobGrant } from './model-grant.js';
import { assertPublishLease } from './publication-lease.js';
import { digest } from './text.js';
import { citedEvidence, conceptsSchema, EVIDENCE_SYSTEM, evidencePrompt, parseModelJson, summarySchema, translationSchema, treeSchema } from './model-output.js';
import type { ResearchJob, SourceBlock, WorkerContext } from './types.js';
import { selectedSourceBlocks } from './selection.js';

type AnalysisKind = 'thought_tree' | 'summary' | 'translation' | 'concepts';

function instruction(kind: AnalysisKind, target: string): string {
  if (kind === 'thought_tree') return '提取论证树（不是目录），区分问题、论点、证据、方法、局限。返回 {"nodes":[{"id":"唯一短ID","title":"标题","summary":"说明","parent_id":"可省略的父ID","source_block_ids":["真实ID"]}]}。';
  if (kind === 'concepts') return '提取有研究价值的概念及它们在本文中的定义。返回 {"concepts":[{"name":"概念","definition":"定义","source_block_ids":["真实ID"]}]}。';
  if (kind === 'translation') return `将原文忠实翻译为 ${target}，保留数学和技术术语。返回 {"translation":"译文","target_language":"${target}","source_block_ids":["真实ID"]}。`;
  return '概括原文的主要论点、方法、结论和限制。返回 {"summary":"摘要","source_block_ids":["真实ID"]}。';
}

function validateResult(kind: AnalysisKind, text: string): Record<string, unknown> {
  if (kind === 'thought_tree') return parseModelJson(text, treeSchema);
  if (kind === 'concepts') return parseModelJson(text, conceptsSchema);
  if (kind === 'translation') return parseModelJson(text, translationSchema);
  return parseModelJson(text, summarySchema);
}

function combine(kind: AnalysisKind, results: Record<string, unknown>[]): Record<string, unknown> {
  if (kind === 'thought_tree') return { nodes: results.flatMap((result, index) => Array.isArray(result.nodes) ? result.nodes.map((value: unknown) => {
    const node = value as Record<string, unknown>;
    return { ...node, id: `${index}-${String(node.id)}`, ...(node.parent_id ? { parent_id: `${index}-${String(node.parent_id)}` } : {}) };
  }) : []) };
  if (kind === 'concepts') return { concepts: results.flatMap((result) => Array.isArray(result.concepts) ? result.concepts : []) };
  return { [kind === 'translation' ? 'translation' : 'summary']: results.map((result) => String(result[kind === 'translation' ? 'translation' : 'summary'] ?? '')).join('\n\n'), source_block_ids: [...new Set(results.flatMap((result) => Array.isArray(result.source_block_ids) ? result.source_block_ids : []))], ...(kind === 'translation' ? { target_language: results[0]?.target_language } : {}) };
}

async function publicationVisibility(client: PoolClient, job: ResearchJob): Promise<'document' | 'private'> {
  try {
    await lockPublishAccess(client, job, () => new HttpError(403, 'requester_inactive', '任务请求用户已停用'));
    return 'document';
  } catch (error) {
    // Readers may keep personal analyses. A job requiring shared reparsing
    // still needs write access, and a lost project scope cannot be bypassed.
    if (!(error instanceof HttpError) || error.code !== 'DOCUMENT_READ_ONLY' || job.payload.parser !== undefined) throw error;
    const actor = { id: job.user_id, workspace_id: job.workspace_id };
    const input = { document_id: job.document_id!, revision_id: job.revision_id! };
    if (!await readableInputs(client, actor, job.project_id ?? undefined, [input], true)) {
      throw new HttpError(403, 'job_scope_changed', '任务资料已不在授权项目范围内');
    }
    return 'private';
  }
}

/** Process all selected source blocks in bounded, cached batches. */
export async function runAnalysis(job: ResearchJob, context: WorkerContext, kind: AnalysisKind): Promise<unknown> {
  if (!job.document_id || !job.revision_id) throw new HttpError(400, 'job_input', '任务缺少资料版本');
  if (!job.provider_revision_id) throw new HttpError(409, 'provider_configuration_required', '任务尚未绑定分析模型版本，请配置后重试');
  const provider = await resolveProvider(job.user_id, { ...(job.provider_id ? { provider_id: job.provider_id } : {}), ...(job.provider_revision_id ? { revision_id: job.provider_revision_id } : {}), ...(job.project_id ? { project_id: job.project_id } : {}), purpose: 'chat', job_id: job.id });
  // Read the fingerprint and its evidence in the same snapshot. Do not hold
  // locks or an open transaction across model calls.
  const source = (await db.query<SourceBlock & { fingerprint: string }>(`SELECT i.fingerprint,
      b.id,b.document_id,b.revision_id,b.ordinal,b.text,b.heading,b.locator,b.content_hash
    FROM document_indexes i LEFT JOIN source_blocks b ON b.revision_id=i.revision_id AND b.document_id=$2
    WHERE i.revision_id=$1 ORDER BY b.ordinal`, [job.revision_id, job.document_id])).rows;
  const sourceIndex = source[0];
  if (!sourceIndex) throw new HttpError(409, 'index_not_ready', '资料尚未完成原文解析');
  let blocks: SourceBlock[] = sourceIndex.id ? source : [];
  // Cached fragments are replayable on a retry. Apply the same checks to
  // each fragment and to the final artifact, never across network I/O.
  const persist = async <T>(write: (client: PoolClient, visibility: 'document' | 'private') => Promise<T>) => {
    await context.assertActive();
    return transaction(async client => {
      context.signal.throwIfAborted();
      await assertPublishLease(client, job, true);
      const visibility = await publicationVisibility(client, job);
      const current = (await client.query<{ fingerprint: string }>(`SELECT i.fingerprint
        FROM document_revisions r JOIN document_indexes i ON i.revision_id=r.id
        WHERE r.id=$1 AND r.document_id=$2 FOR SHARE OF r,i`, [job.revision_id, job.document_id])).rows[0];
      if (current?.fingerprint !== sourceIndex.fingerprint) throw new HttpError(409, 'source_index_changed', '原文解析版本已变化，请重新创建分析任务');
      const result = await write(client, visibility);
      // An insert or upsert can itself wait. Never make stale output reusable.
      await lockJobGrant(client, job.id, provider);
      await assertPublishLease(client, job);
      context.signal.throwIfAborted();
      return result;
    });
  };
  const selected = job.payload.source_block_ids;
  if (Array.isArray(selected) && selected.length) {
    const available = new Set(blocks.map((block) => block.id));
    if (selected.some((id) => typeof id !== 'string' || !available.has(id))) throw new HttpError(400, 'invalid_selection', '选区不属于当前文件版本');
    blocks = blocks.filter((block) => selected.includes(block.id));
  }
  if (!blocks.length) throw new HttpError(409, 'no_source_text', '没有可用于分析的原文，扫描文档需先 OCR');
  const selectedText = job.payload.text;
  if (typeof selectedText === 'string' && selectedText.trim()) {
    blocks = selectedSourceBlocks(blocks, selectedText);
  }
  const target = typeof job.payload.target_language === 'string' ? job.payload.target_language.slice(0, 100) : 'zh-CN';
  const results: Record<string, unknown>[] = [];
  const batchSize = kind === 'translation' ? 1 : 8;
  for (let offset = 0; offset < blocks.length; offset += batchSize) {
    await context.assertActive();
    const batch = blocks.slice(offset, offset + batchSize);
    const key = digest(JSON.stringify([kind, provider.revision_id, target, batch.map((block) => [block.id, block.text])]));
    const cached = (await db.query<{ result: Record<string, unknown> }>('SELECT result FROM analysis_fragments WHERE job_id=$1 AND fragment_key=$2', [job.id, key])).rows[0];
    let result = cached?.result;
    if (result) citedEvidence(result, batch);
    else {
      const response = await withLiveJobGrant(provider, context.signal, signal =>
        callModel(provider, { messages: [{ role: 'system', content: EVIDENCE_SYSTEM }, { role: 'user', content: `${instruction(kind, target)}\n原文证据：${evidencePrompt(batch)}` }], signal }));
      result = validateResult(kind, response.text);
      citedEvidence(result, batch);
      const fragment = JSON.stringify(result);
      await persist(client => client.query(
        'INSERT INTO analysis_fragments(job_id,fragment_key,result) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [job.id, key, fragment],
      ));
    }
    results.push(result);
    await context.checkpoint({ stage: kind, completed: Math.min(offset + batch.length, blocks.length), total: blocks.length });
  }
  const combined = combine(kind, results);
  const evidence = citedEvidence(combined, blocks);
  const stored = { ...combined, evidence, coverage: { processed_blocks: blocks.length, total_blocks: blocks.length }, generated: true };
  const serialized = JSON.stringify(stored);
  return persist(async (client, visibility) => {
    await client.query(`INSERT INTO analysis_artifacts(id,job_id,user_id,document_id,revision_id,kind,source_fingerprint,provider_revision_id,result,visibility)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(job_id,kind) DO UPDATE SET result=EXCLUDED.result,visibility=EXCLUDED.visibility,
        source_fingerprint=EXCLUDED.source_fingerprint,provider_revision_id=EXCLUDED.provider_revision_id`,
    [randomUUID(), job.id, job.user_id, job.document_id, job.revision_id, kind, sourceIndex.fingerprint, provider.revision_id, serialized, visibility]);
    return { ...stored, visibility };
  });
}
