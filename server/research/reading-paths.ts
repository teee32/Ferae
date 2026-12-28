import { z } from 'zod';
import { db, transaction } from '../db.js';
import { getDocument, getProject, visibleDocumentIds } from '../access.js';
import { HttpError } from '../errors.js';
import { callModel, resolveProvider } from '../credentials/runtime.js';
import type { User } from '../types.js';
import type { EnqueueOptions } from './enqueue.js';
import type { Evidence, ResearchJob, WorkerContext } from './types.js';
import { search, reciprocalRank } from './search.js';
import { tokenize } from './text.js';
import { citedEvidence, EVIDENCE_SYSTEM, evidencePrompt, parseModelJson } from './model-output.js';

export interface PathSource { document_id: string; revision_id: string; source_fingerprint: string }
export interface PathStep { id: string; title: string; reason: string; status: 'unread' | 'read' | 'skipped'; evidence: Evidence[] }
export interface ReadingPath { id: string; job_id: string; user_id: string; document_id: string | null; project_id: string | null; question: string; sources: PathSource[]; steps: PathStep[]; version: number; created_at: string }
const inputSchema = z.object({ query_mode: z.enum(['keywords','question']).optional(), question: z.string().trim().min(1).max(1000), retrieval_mode: z.enum(['fulltext','hybrid']).default('fulltext') });
const outputSchema = z.object({ steps: z.array(z.object({ reason: z.string().min(1).max(2000), source_block_ids: z.array(z.string().uuid()).min(1).max(6) })).min(1).max(5) });

export async function prepareReadingPath(user: User, options: EnqueueOptions): Promise<Record<string, unknown>> {
  const parsed = inputSchema.safeParse(options.payload);
  if (!parsed.success) throw new HttpError(400, 'invalid_reading_path', '请输入研究问题与有效检索方式');
  if (!options.document_id && !options.project_id) throw new HttpError(400, 'scope_required', '阅读路径需要当前资料或项目范围');
  let ids: string[];
  if (options.document_id) { await getDocument(user, options.document_id); ids = [options.document_id]; }
  else ids = await visibleDocumentIds(user, options.project_id);
  if (ids.length > 1000) throw new HttpError(400, 'scope_too_large', '请缩小到不超过 1000 份资料的子课题');
  const sources = (await db.query<PathSource>(`SELECT d.id AS document_id,r.id AS revision_id,i.fingerprint AS source_fingerprint
    FROM documents d JOIN document_revisions r ON r.document_id=d.id
      AND r.id=coalesce($2::uuid,d.current_revision_id) JOIN document_indexes i ON i.revision_id=r.id
    WHERE d.id=ANY($1::uuid[]) ORDER BY d.id`, [ids, options.document_id ? options.revision_id ?? null : null])).rows;
  if (!sources.length) throw new HttpError(409, 'index_not_ready', '当前范围没有已解析原文，请先完成解析');
  return { ...parsed.data, query_mode: parsed.data.query_mode ?? 'question', sources, unindexed_count: ids.length - sources.length };
}

async function checkSources(user: User, projectId: string | null, sources: PathSource[]): Promise<boolean> {
  if (projectId) await getProject(user, projectId);
  const allowed = projectId ? new Set(await visibleDocumentIds(user, projectId, true)) : null;
  let stale = false;
  for (const source of sources) {
    const document = await getDocument(user, source.document_id);
    if (allowed && !allowed.has(source.document_id)) throw new HttpError(404, 'path_source_unavailable', '阅读路径包含已离开项目的资料');
    const current = (await db.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [source.revision_id])).rows[0];
    if (!current || current.fingerprint !== source.source_fingerprint || document.current_revision_id !== source.revision_id) stale = true;
  }
  return stale;
}

export async function getReadingPath(user: User, id: string): Promise<ReadingPath & { stale: boolean }> {
  const path = (await db.query<ReadingPath>(`SELECT p.* FROM reading_paths p JOIN research_jobs j ON j.id=p.job_id
    WHERE p.id=$1 AND p.user_id=$2 AND j.status='succeeded'`, [id, user.id])).rows[0];
  if (!path) throw new HttpError(404, 'reading_path_not_found', '找不到阅读路径');
  return { ...path, stale: await checkSources(user, path.project_id, path.sources) };
}

export async function updatePathStep(user: User, id: string, stepId: string, status: PathStep['status'], version: number): Promise<ReadingPath & { stale: boolean }> {
  const path = await getReadingPath(user, id);
  if (!path.steps.some(step => step.id === stepId)) throw new HttpError(404, 'step_not_found', '找不到阅读步骤');
  const steps = path.steps.map(step => step.id === stepId ? { ...step, status } : step);
  const saved = await db.query('UPDATE reading_paths SET steps=$3,version=version+1,updated_at=now() WHERE id=$1 AND user_id=$2 AND version=$4 RETURNING id', [id, user.id, JSON.stringify(steps), version]);
  if (!saved.rowCount) throw new HttpError(409, 'VERSION_CONFLICT', '阅读路径已被其他窗口修改，请刷新');
  return getReadingPath(user, id);
}

export async function runReadingPath(user: User, job: ResearchJob, context: WorkerContext): Promise<unknown> {
  const { question, retrieval_mode: mode, query_mode } = inputSchema.parse(job.payload);
  if (!job.provider_revision_id || (mode === 'hybrid' && !job.embedding_revision_id)) throw new HttpError(409, 'provider_configuration_required', '阅读路径需要已固定版本的模型配置');
  const sources = job.payload.sources as PathSource[];
  if (!sources?.length) throw new HttpError(400, 'scope_required', '缺少固定版本的资料范围');
  await context.assertActive(); await checkSources(user, job.project_id, sources);
  const revisions = sources.map(source => source.revision_id);
  const indexes = (await db.query<{ revision_id: string; fingerprint: string }>('SELECT revision_id,fingerprint FROM document_indexes WHERE revision_id=ANY($1::uuid[])', [revisions])).rows;
  if (sources.some(source => !indexes.some(index => index.revision_id === source.revision_id && index.fingerprint === source.source_fingerprint))) throw new HttpError(409, 'source_index_changed', '原文解析已更新，请重新生成阅读路径');
  const previous = (await db.query<ReadingPath>('SELECT * FROM reading_paths WHERE job_id=$1 AND user_id=$2', [job.id, user.id])).rows[0];
  if (previous) { await context.assertActive(); return { reading_path_id: previous.id, steps: previous.steps.length, unindexed_count: job.payload.unindexed_count }; }
  const options = { q: question, mode, query_mode, document_ids: sources.map(source => source.document_id), revision_ids: revisions,
    project_id: job.project_id ?? undefined, provider_id: job.embedding_provider_id ?? undefined, provider_revision_id: job.embedding_revision_id ?? undefined,
    job_id: job.id, include_archived: true, annotations: false, limit: 24 };
  await context.checkpoint({ stage: 'retrieving' });
  let hits = await search(user, options);
  if (!query_mode && mode === 'fulltext' && hits.length < 5) {
    // Natural questions contain function words absent from a relevant source. Search bounded terms as well.
    const stop = new Set(['what','which','where','when','why','how','the','this','that','does','is','are','of','to','in','a','an','and','or','什么','如何','为什么','哪些','这个','我们','是否','的']);
    const terms = [...new Set(tokenize(question))].filter(term => term.length > 1 && !stop.has(term)).slice(0, 8);
    const lists = [hits];
    for (const term of terms) { await context.assertActive(); lists.push(await search(user, { ...options, q: term })); }
    hits = reciprocalRank(lists, 24);
  }
  if (!hits.length) throw new HttpError(409, 'insufficient_evidence', '当前资料中未找到相关原文，请调整问题或检索方式');
  const provider = await resolveProvider(user.id, { provider_id: job.provider_id ?? undefined, revision_id: job.provider_revision_id ?? undefined, project_id: job.project_id ?? undefined, purpose: 'chat', job_id: job.id });
  await context.checkpoint({ stage: 'generating', matched_blocks: hits.length, unindexed_count: job.payload.unindexed_count });
  const response = await callModel(provider, { signal: context.signal, messages: [
    { role: 'system', content: EVIDENCE_SYSTEM },
    { role: 'user', content: `为研究问题 ${JSON.stringify(question)} 安排 1–5 个有帮助的阅读步骤，按阅读顺序排列，不凑数量。
返回 {"steps":[{"reason":"为什么这段值得读，保留不确定性","source_block_ids":["ID"]}]}。
每个步骤只引用同一文档同一页或章节的连续片段，步骤之间不可重复引用。推荐理由使用中文，依据当前片段，不假装读过整本书。
原文证据：${evidencePrompt(hits)}` },
  ] });
  const output = parseModelJson(response.text, outputSchema);
  const used = new Set<string>();
  const steps = output.steps.map((step, index): PathStep => {
    const evidence = citedEvidence(step, hits);
    const blocks = evidence.map(item => hits.find(hit => hit.id === item.source_block_id)!);
    const first = blocks[0]!;
    if (blocks.some(block => block.document_id !== first.document_id || block.locator.page !== first.locator.page || block.locator.href !== first.locator.href || block.heading !== first.heading || used.has(block.id))) throw new HttpError(502, 'invalid_reading_step', '模型返回的阅读步骤跨越了不相关位置或重复片段');
    const ordered = [...blocks].sort((a, b) => a.ordinal - b.ordinal);
    if (ordered.some((block, i) => i > 0 && block.ordinal !== ordered[i - 1]!.ordinal + 1)) throw new HttpError(502, 'invalid_reading_step', '阅读步骤没有引用连续片段');
    blocks.forEach(block => used.add(block.id));
    return { id: String(index + 1), title: `${first.title} · ${first.heading || '原文片段'}`, reason: step.reason, status: 'unread', evidence };
  });
  await context.checkpoint({ stage: 'validating' });
  await context.assertActive(); await checkSources(user, job.project_id, sources);
  await transaction(async client => {
    const indexes = (await client.query<{ revision_id: string; fingerprint: string }>('SELECT revision_id,fingerprint FROM document_indexes WHERE revision_id=ANY($1::uuid[]) FOR SHARE', [revisions])).rows;
    if (sources.some(source => !indexes.some(index => index.revision_id === source.revision_id && index.fingerprint === source.source_fingerprint))) throw new HttpError(409, 'source_index_changed', '原文解析已更新，请重新生成阅读路径');
    const active = await client.query("SELECT id FROM research_jobs WHERE id=$1 AND lease_owner=$2 AND status='running' AND NOT cancel_requested FOR UPDATE", [job.id, job.lease_owner]);
    if (!active.rowCount) throw new HttpError(409, 'job_cancelled', '任务已取消');
    await client.query(`INSERT INTO reading_paths(id,job_id,user_id,project_id,document_id,question,sources,steps) VALUES($1,$1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(job_id) DO NOTHING`, [job.id, user.id, job.project_id, job.document_id, question, JSON.stringify(sources), JSON.stringify(steps)]);
  });
  return { reading_path_id: job.id, steps: steps.length, unindexed_count: job.payload.unindexed_count };
}
