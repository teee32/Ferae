import { processingPlan } from '../processing/context.js';
import { assertSourceFingerprint } from '../processing/source.js';
import { parseEpubFile } from '../processing/epub.js';
import { bindSourceStructure } from '../processing/structure.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { db, transaction, type PoolClient } from '../db.js';
import { getDocument } from '../access.js';
import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import type { ResearchJob, WorkerContext } from './types.js';
import { getRevision } from './parsers.js';
import { assertPublishLease } from './publication-lease.js';
import { assertNativeInput } from './input-limits.js';
import { decodeSource } from './sources.js';
import { markdownStructure, type StructureBlock, type StructureNode, type StructureRange } from './structure.js';
import { enrichmentEnabled, enrichmentVersion, type EnrichmentTarget } from './enrichment-config.js';

export async function prepareEnrichment(user: User, documentId: string, revisionId: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!enrichmentEnabled()) throw new HttpError(409, 'enrichment_disabled', '索引增强已由实例配置关闭');
  if (!['structure', 'lexical'].includes(String(payload.target))) throw new HttpError(400, 'enrichment_target', '请选择 structure 或 lexical');
  const document = await getDocument(user, documentId);
  if (!document.can_reparse) throw new HttpError(403, 'DOCUMENT_READ_ONLY', '只有资料所有者或项目编辑者可以建立共享索引');
  const revision = await getRevision(documentId, revisionId);
  const target = payload.target as EnrichmentTarget;
  if (target === 'structure' && !['markdown','epub'].includes(revision.format)) throw new HttpError(422, 'structure_unsupported', '此格式继续使用阅读器的原生目录与页码');
  const index = (await db.query<{ fingerprint: string }>('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [revisionId])).rows[0];
  if (!index) throw new HttpError(409, 'index_not_ready', '请先完成原文解析');
  // Ignore client-supplied fingerprints and versions: bind to the actual input.
  return { target, source_fingerprint: index.fingerprint, index_version: enrichmentVersion(target) };
}

/** Schedule within the source-index transaction. Cancel and insert in separate
 * statements so the partial unique index observes the queued replacement. */
export async function enqueueEnrichments(client: PoolClient, job: ResearchJob, fingerprint: string, format?: string, cancelled: readonly string[] = []): Promise<void> {
  if (!enrichmentEnabled()) return;
  format ??= (await client.query<{ format: string }>('SELECT format FROM documents WHERE id=$1', [job.document_id])).rows[0]?.format;
  const supported: EnrichmentTarget[] = format === 'markdown' || format === 'epub' ? ['structure','lexical'] : ['lexical'];
  const targets = supported.filter(target => !cancelled.includes(target));
  if (!targets.length) return;
  const versions = targets.map(enrichmentVersion);
  await client.query(`UPDATE research_jobs j SET status='cancelled',cancel_requested=true,updated_at=now()
    FROM unnest($2::text[],$3::text[]) AS t(target,version)
    WHERE j.revision_id=$1 AND j.kind='index_enrichment' AND j.status='queued' AND j.payload->>'target'=t.target
      AND (j.payload->>'source_fingerprint' IS DISTINCT FROM $4 OR j.payload->>'index_version' IS DISTINCT FROM t.version)`,
  [job.revision_id, targets, versions, fingerprint]);
  // A staging transaction may have started before other work was queued.
  // Its own tasks must be dated after publication, with a common ready time.
  await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,payload,processing_plan,project_id,
      created_at,updated_at,available_at)
    SELECT t.id,$1,$2,'index_enrichment',$3,$4,
      jsonb_build_object('target',t.target,'source_fingerprint',$5::text,'index_version',t.version),$6::jsonb,$10,
      statement_timestamp(),statement_timestamp(),statement_timestamp()
    FROM unnest($7::uuid[],$8::text[],$9::text[]) AS t(id,target,version)
    WHERE NOT EXISTS (SELECT 1 FROM document_enrichments e
      WHERE e.revision_id=$4 AND e.target=t.target AND e.source_fingerprint=$5 AND e.index_version=t.version)
    ON CONFLICT DO NOTHING`, [job.user_id, job.workspace_id, job.document_id, job.revision_id, fingerprint,
    JSON.stringify(job.processing_plan ?? processingPlan()), targets.map(() => randomUUID()), targets, versions, job.project_id]);
}

/** A reparse can commit between publishing an enhancement and closing its
 * running job. A plain snapshot could miss an in-flight reparse whose insert
 * lost to that job. Only skip repair when we lock the matching generation and
 * every required target is complete or scheduled. Contention takes the full
 * revision lock path, with a fresh snapshot after the wait. */
export async function reconcileEnrichments(job: ResearchJob, lostAccess = false): Promise<void> {
  if (!enrichmentEnabled()) return;
  const covered = await db.query(`SELECT 1 FROM document_revisions r
    JOIN document_indexes i ON i.revision_id=r.id JOIN documents d ON d.id=r.document_id
    WHERE r.id=$1 AND r.document_id=$2 AND d.workspace_id=$6 AND i.fingerprint=$3 AND NOT EXISTS (
      SELECT 1 FROM (VALUES ('lexical',$4::text),('structure',$5::text)) t(target,version)
      WHERE (t.target='lexical' OR d.format IN ('markdown','epub'))
      AND NOT EXISTS (SELECT 1 FROM document_enrichments e WHERE e.revision_id=r.id AND e.target=t.target
        AND e.source_fingerprint=i.fingerprint AND e.index_version=t.version)
      AND NOT EXISTS (SELECT 1 FROM research_jobs j WHERE j.revision_id=r.id AND j.kind='index_enrichment'
        AND j.status IN ('queued','running','waiting_authorization') AND j.payload->>'target'=t.target
        AND j.payload->>'source_fingerprint'=i.fingerprint AND j.payload->>'index_version'=t.version)
    ) FOR SHARE OF d,r,i SKIP LOCKED`, [job.revision_id, job.document_id, job.payload.source_fingerprint,
    enrichmentVersion('lexical'), enrichmentVersion('structure'), job.workspace_id]);
  if (covered.rowCount) return;
  await transaction(async client => {
    const locked = await client.query('SELECT id FROM document_revisions WHERE id=$1 AND document_id=$2 FOR UPDATE', [job.revision_id, job.document_id]);
    if (!locked.rowCount) return;
    // Only a closed attempt can unblock this target. Never borrow another
    // requester's authority from an unrelated or merely equal fingerprint.
    const current = (await client.query<{
      fingerprint: string; format: string; tracked: boolean; newer: boolean;
      publisher: string | null; actor: string | null; scope: string | null; processing_plan: ResearchJob['processing_plan'];
    }>(`SELECT i.fingerprint,d.format,p.revision_id IS NOT NULL AS tracked,p.indexed_at>old.created_at AS newer,
        j.id AS publisher,j.user_id AS actor,j.project_id AS scope,j.processing_plan
      FROM document_indexes i JOIN document_revisions r ON r.id=i.revision_id
      JOIN documents d ON d.id=r.document_id
      JOIN research_jobs old ON old.revision_id=r.id AND old.document_id=d.id AND old.workspace_id=d.workspace_id
      LEFT JOIN document_index_publishers p ON p.revision_id=i.revision_id
      LEFT JOIN research_jobs j ON j.id=p.publish_job_id AND j.revision_id=r.id AND j.document_id=d.id AND j.workspace_id=d.workspace_id
        AND p.source_fingerprint=i.fingerprint AND p.indexed_at=i.indexed_at
        AND j.kind IN ('parse','vibe','compile') AND NOT j.cancel_requested
        AND ((j.status='running' AND j.lease_owner IS NOT NULL AND j.lease_until>clock_timestamp())
          OR (j.status='succeeded' AND (j.result->>'fingerprint' IS NULL OR j.result->>'fingerprint'=i.fingerprint)))
      WHERE i.revision_id=$1 AND d.id=$2 AND d.workspace_id=$3 AND old.id=$4 AND old.kind='index_enrichment'
        AND old.user_id=$5 AND old.attempts=$6 AND old.project_id IS NOT DISTINCT FROM $7
        AND old.status IN ('succeeded','failed') AND NOT old.cancel_requested`,
    [job.revision_id, job.document_id, job.workspace_id, job.id, job.user_id, job.attempts, job.project_id])).rows[0];
    if (!current || (lostAccess && !current.newer)) return;
    // A tombstone, cancelled publisher or mismatched revision is not a
    // legacy index. No cross-user recovery without explicit provenance.
    if (current.tracked && (!current.publisher || !current.actor)) return;
    const issuer = current.actor ? {
      ...job, user_id: current.actor, project_id: current.scope, processing_plan: current.processing_plan,
    } : job;
    try { await lockPublishAccess(client, issuer); }
    catch (error) {
      if (error instanceof HttpError && [403,404].includes(error.statusCode)) return;
      throw error;
    }
    // A sibling finishing after an explicit cancellation must not undo it.
    // A later reparse is a separate request, even for unchanged source bytes.
    const cancelled = (await client.query<{ target: string }>(`SELECT DISTINCT c.payload->>'target' AS target
      FROM research_jobs c JOIN document_indexes i ON i.revision_id=c.revision_id
      WHERE c.revision_id=$1 AND c.kind='index_enrichment' AND c.status='cancelled' AND c.cancel_requested
        AND c.created_at>=i.indexed_at AND c.payload->>'source_fingerprint'=i.fingerprint
        AND c.payload->>'index_version'=CASE c.payload->>'target' WHEN 'lexical' THEN $2::text WHEN 'structure' THEN $3::text END`,
    [job.revision_id, enrichmentVersion('lexical'), enrichmentVersion('structure')])).rows.map(row => row.target);
    await enqueueEnrichments(client, issuer, current.fingerprint, current.format, cancelled);
  });
}

/** Lock the exact grants used for publication, then re-read them after any wait. */
export async function lockPublishAccess(client: PoolClient, job: ResearchJob, inactiveAccount?: () => HttpError): Promise<void> {
  const user = (await client.query<Pick<User, 'id' | 'workspace_id' | 'role'>>('SELECT id,workspace_id,role FROM users WHERE id=$1 AND active FOR SHARE', [job.user_id])).rows[0];
  // Preserve the host's inactive-account response without moving revision locks
  // ahead of the project and membership locks or checking grants out of transaction.
  if (!user && inactiveAccount) throw inactiveAccount();
  if (!user || user.workspace_id !== job.workspace_id || user.role === 'viewer') throw new HttpError(403, 'DOCUMENT_READ_ONLY', '编辑权限已撤销');
  const doc = (await client.query<{ owner_id: string }>('SELECT owner_id FROM documents WHERE id=$1 AND workspace_id=$2 FOR SHARE', [job.document_id, user.workspace_id])).rows[0];
  if (!doc) throw new HttpError(404, 'DOCUMENT_NOT_FOUND', '资料已删除');
  if (doc.owner_id === user.id && !job.project_id) return;

  // Find only linked projects and, for scoped jobs, their ancestor paths.
  // Lock the actual base rows in ID order, never trust the CTE's pre-wait
  // parent pointers. A moved/missing ancestor cannot prove scope membership.
  const projects = (await client.query<{ id: string; parent_id: string | null; owner_id: string; visibility: string }>(
    `WITH RECURSIVE related AS (
      SELECT p.id,p.parent_id FROM project_documents pd JOIN projects p ON p.id=pd.project_id
      WHERE pd.document_id=$1 AND p.workspace_id=$2
      UNION
      SELECT p.id,p.parent_id FROM projects p JOIN related a ON p.id=a.parent_id
      WHERE $3::uuid IS NOT NULL AND a.id<>$3 AND p.workspace_id=$2
    ) SELECT p.id,p.parent_id,p.owner_id,p.visibility FROM projects p JOIN related a ON a.id=p.id
      WHERE p.workspace_id=$2 ORDER BY p.id FOR SHARE OF p`, [job.document_id, user.workspace_id, job.project_id])).rows;
  const ids = projects.map(p => p.id);
  const edges = new Set((await client.query<{ project_id: string }>(`SELECT project_id FROM project_documents
    WHERE document_id=$1 AND project_id=ANY($2::uuid[]) ORDER BY project_id FOR SHARE`,
  [job.document_id, ids])).rows.map(row => row.project_id));
  const members = new Map((await client.query<{ project_id: string; role: string }>(`SELECT project_id,role FROM project_members
    WHERE project_id=ANY($1::uuid[]) AND user_id=$2 ORDER BY project_id FOR SHARE`, [ids, user.id])).rows.map(row => [row.project_id,row.role]));
  const byId = new Map(projects.map(p => [p.id,p]));
  let editor = doc.owner_id === user.id;
  let scopeReadable = !job.project_id;
  for (const p of projects) {
    if (!edges.has(p.id)) continue;
    editor ||= p.owner_id === user.id || (p.visibility === 'workspace' && ['owner','admin'].includes(user.role)) || members.get(p.id) === 'editor';
    let current: typeof p | undefined = p;
    const visited = new Set<string>();
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      if (current.owner_id !== user.id && current.visibility !== 'workspace' && !members.has(current.id)) break;
      if (current.id === job.project_id) { scopeReadable = true; break; }
      current = current.parent_id ? byId.get(current.parent_id) : undefined;
    }
  }
  if (!editor || !scopeReadable) throw new HttpError(403, 'DOCUMENT_READ_ONLY', '资料或项目编辑权限已撤销');
}

const sourceChanged = () => new HttpError(409, 'source_index_changed', '原文索引已变化，请重新建立增强索引');
const indexIncomplete = () => new HttpError(409, 'index_incomplete', '原文索引尚未完整');

export async function runEnrichment(job: ResearchJob, context: WorkerContext): Promise<unknown> {
  if (!enrichmentEnabled()) throw new HttpError(409, 'enrichment_disabled', '索引增强已关闭');
  if (!job.document_id || !job.revision_id) throw new HttpError(400, 'job_input', '任务缺少原文修订');
  const target = job.payload.target as EnrichmentTarget;
  if (!['structure','lexical'].includes(target) || job.payload.index_version !== enrichmentVersion(target)) throw new HttpError(409, 'enrichment_version_changed', '索引算法版本已变化，请重新创建任务');
  await context.assertActive();
  let nodesJson = '[]', nodeCount = 0;
  let boundBlocks: number | undefined;
  if (target === 'structure') {
    const revision = await getRevision(job.document_id, job.revision_id);
    await assertNativeInput(revision.storage_path, revision.byte_size);
    let ranges: StructureRange[];
    if (revision.format === 'markdown') {
      const bytes = await readFile(revision.storage_path);
      assertSourceFingerprint(bytes, revision.hash);
      ranges = markdownStructure(decodeSource(bytes), revision.filename);
    }
    else if (revision.format === 'epub') { ranges = []; await parseEpubFile(revision.storage_path, context.signal, ranges, revision.hash); }
    else throw new HttpError(422, 'structure_unsupported', '此格式没有原生结构增强');
    // Offsets are verified against text. The locator's duplicate quote and
    // search fields never cross the driver boundary.
    const blocks = (await db.query<StructureBlock>(`SELECT id,text,locator-'quote' AS locator
      FROM source_blocks WHERE revision_id=$1 AND document_id=$2
      AND EXISTS (SELECT 1 FROM document_indexes WHERE revision_id=$1 AND fingerprint=$3)
      ORDER BY ordinal`, [job.revision_id, job.document_id, job.payload.source_fingerprint])).rows;
    // Distinguish a legitimately empty document from a generation replaced
    // before the bind. A mismatched bind error would not schedule repair.
    if (!blocks.length) {
      const empty = (await db.query<{ block_count: number }>('SELECT block_count FROM document_indexes WHERE revision_id=$1 AND fingerprint=$2',
        [job.revision_id, job.payload.source_fingerprint])).rows[0];
      if (!empty) throw sourceChanged();
      if (empty.block_count !== 0) throw indexIncomplete();
    }
    boundBlocks = blocks.length;
    const nodes = await bindSourceStructure(revision.id, ranges, blocks, context.signal);
    nodeCount = nodes.length;
    nodesJson = JSON.stringify(nodes);
    if (Buffer.byteLength(nodesJson) > 32 * 1024 * 1024) throw new HttpError(413, 'structure_limit', '结构数据超过 32 MiB，保留原有阅读与检索');
  }
  await context.checkpoint({ stage: target, completed: 0, total: 1 });
  await context.assertActive();
  return transaction(async client => {
    await assertPublishLease(client, job, true);
    await lockPublishAccess(client, job);
    const locked = await client.query('SELECT id FROM document_revisions WHERE id=$1 AND document_id=$2 FOR UPDATE', [job.revision_id, job.document_id]);
    if (!locked.rowCount) throw new HttpError(409, 'source_revision_changed', '任务的原文修订已不存在或不属于此资料');
    const index = (await client.query<{ fingerprint: string; block_count: number }>('SELECT fingerprint,block_count FROM document_indexes WHERE revision_id=$1 FOR SHARE', [job.revision_id])).rows[0];
    if (!index || index.fingerprint !== job.payload.source_fingerprint) throw sourceChanged();
    if (boundBlocks !== undefined && boundBlocks !== index.block_count) throw indexIncomplete();
    if (!enrichmentEnabled()) throw new HttpError(409, 'job_cancelled', '索引增强已关闭');
    await assertPublishLease(client, job);
    if (target === 'lexical') {
      const indexed = await client.query(`INSERT INTO source_lexical_indexes AS l(block_id,content_hash,index_version,terms)
        SELECT id,content_hash,$2,search_vector || to_tsvector('english',normalized_text) FROM source_blocks WHERE revision_id=$1 AND document_id=$3
        ON CONFLICT(block_id) DO UPDATE SET content_hash=EXCLUDED.content_hash,index_version=EXCLUDED.index_version,terms=EXCLUDED.terms
        WHERE (l.content_hash,l.index_version,l.terms) IS DISTINCT FROM (EXCLUDED.content_hash,EXCLUDED.index_version,EXCLUDED.terms)`, [job.revision_id, enrichmentVersion(target), job.document_id]);
      // Unchanged rows deliberately do not get updated. Only the replay path
      // needs a second count before marking this generation complete.
      if (indexed.rowCount !== index.block_count) {
        const complete = await client.query(`SELECT 1 FROM source_blocks b JOIN source_lexical_indexes l
          ON l.block_id=b.id AND l.content_hash=b.content_hash AND l.index_version=$3
          WHERE b.revision_id=$1 AND b.document_id=$2 HAVING count(*)=$4`,
        [job.revision_id, job.document_id, enrichmentVersion(target), index.block_count]);
        if (!complete.rowCount) throw indexIncomplete();
      }
    }
    await client.query(`INSERT INTO document_enrichments(revision_id,target,source_fingerprint,index_version,nodes,block_count)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(revision_id,target) DO UPDATE SET source_fingerprint=$3,index_version=$4,nodes=$5,block_count=$6,updated_at=now()`,
    [job.revision_id,target,index.fingerprint,enrichmentVersion(target),nodesJson,index.block_count]);
    // Large indexes may outlive the lease while this transaction holds the job
    // lock and the heartbeat waits. Roll back both the data and completion marker.
    context.signal.throwIfAborted();
    if (!enrichmentEnabled()) throw new HttpError(409, 'job_cancelled', '索引增强已关闭');
    const result = { target, block_count: index.block_count, node_count: nodeCount, index_version: enrichmentVersion(target), source_fingerprint: index.fingerprint };
    if (context.completeSource) await context.completeSource(client, result);
    else await assertPublishLease(client, job);
    context.signal.throwIfAborted();
    return result;
  });
}

export async function readStructure(user: User, documentId: string, revisionId: string | undefined, offset: number, limit: number, view: 'full' | 'outline' = 'full'): Promise<unknown> {
  const document = await getDocument(user, documentId);
  const revision = await getRevision(documentId, revisionId);
  const canBuild = document.can_reparse;
  const index = (await db.query<{ nodes: StructureNode[]; index_version: string; source_fingerprint: string; current_fingerprint: string; total_nodes: number; updated_at: string }>(`SELECT e.index_version,e.source_fingerprint,e.updated_at,jsonb_array_length(selected.nodes) AS total_nodes,jsonb_path_query_array(selected.nodes,$2::jsonpath) AS nodes,i.fingerprint AS current_fingerprint FROM document_enrichments e
    JOIN document_indexes i ON i.revision_id=e.revision_id
    CROSS JOIN LATERAL (SELECT CASE WHEN $3::boolean THEN jsonb_path_query_array(e.nodes,'$[*] ? (@.kind == "section" || @.kind == "chapter")') ELSE e.nodes END AS nodes) selected
    WHERE e.revision_id=$1 AND e.target='structure'`, [revision.id, `$[${offset} to ${offset + limit - 1}]`, view === 'outline'])).rows[0];
  const job = (await db.query<{ id: string; status: string; error: string | null }>(`SELECT id,status,error FROM research_jobs WHERE revision_id=$1 AND user_id=$2 AND kind='index_enrichment'
    AND payload->>'target'='structure' ORDER BY created_at DESC LIMIT 1`, [revision.id, user.id])).rows[0];
  const supported = ['markdown','epub'].includes(revision.format);
  const ready = index?.current_fingerprint === index?.source_fingerprint && index?.index_version === enrichmentVersion('structure');
  const status = !supported ? 'unsupported' : !enrichmentEnabled() ? 'disabled' : ready ? 'ready' : job && ['queued','running'].includes(job.status) ? 'pending' : job?.status === 'failed' ? 'failed' : index ? 'stale' : 'missing';
  await getDocument(user, documentId);
  return { revision_id: revision.id, status, can_build: canBuild && enrichmentEnabled(),
    structure_version: index?.index_version ?? null, source_fingerprint: index?.source_fingerprint ?? null,
    items: status === 'ready' ? index!.nodes : [], offset,
    has_more: status === 'ready' && offset + limit < index!.total_nodes, job: job ?? null };
}
