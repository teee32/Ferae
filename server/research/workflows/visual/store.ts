import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { getProject, visibleDocumentIds } from '../../../access.js';
import { selectProviderRevision } from '../../../credentials/runtime.js';
import { db } from '../../../db.js';
import { HttpError } from '../../../errors.js';
import { readTaskKnowledge } from '../../../knowledge/references.js';
import { availableExecutors } from '../../../runs/bindings.js';
import type { Executor } from '../../../runs/executor.js';
import { readRun } from '../../../runs/store.js';
import { readVersion } from '../../../runs/versions.js';
import type { User } from '../../../types.js';
import { getJob } from '../../jobs.js';
import { getRevision } from '../../parsers.js';
import type { ResearchJob } from '../../types.js';
import type { FilePin } from '../files.js';
import {
  bindingsFor, downstream, invalid, layers, portableGraph, type change, type createDiagram,
  type Diagram, type LaunchedDiagram, type Launch, type listingQuery, type Memory, type propose,
} from './definition.js';

const conflict = () => new HttpError(409, 'version_conflict', '内容已更新，请重新打开后再编辑');
const missing = () => new HttpError(404, 'diagram_missing', '找不到该版本或没有访问权限');
const columns = 'id,project_id,version,name,visual';
export async function readDiagram(user: User, project: string, id: string, version?: number) {
  const row = (await db.query<Diagram>(`SELECT ${columns} FROM workflow_template_versions
    WHERE user_id=$1 AND project_id=$2 AND id=$3 AND visual IS NOT NULL AND ($4::int IS NULL OR version=$4)
    ORDER BY version DESC LIMIT 1`, [user.id, project, id, version])).rows[0];
  if (!row) throw missing();
  return row;
}

export async function saveDiagram(user: User, project: string, body: z.infer<typeof createDiagram>, previous?: Diagram) {
  layers(body.visual);
  const row = (await db.query<Diagram>(`INSERT INTO workflow_template_versions(id,version,project_id,user_id,name,steps,visual)
    VALUES ($1,$2,$3,$4,$5,'[]',$6) ON CONFLICT DO NOTHING RETURNING ${columns}`,
  [previous?.id ?? randomUUID(), (previous?.version ?? 0) + 1, project, user.id, body.name, body.visual])).rows[0];
  if (!row) throw conflict();
  return row;
}

export interface Plan extends LaunchedDiagram {
  name: string;
  files: Record<string, FilePin>;
  providers: Record<string, string>;
  subflows: Record<string, Diagram>;
  reuse: string[];
}
export type VisualJob = ResearchJob & { project_id: string; payload: Plan & Record<string, unknown> };

export async function visualJob(user: User, id: string, project?: string) {
  const job = await getJob(user, id);
  if (!job.project_id || (project && job.project_id !== project) || job.kind !== 'workflow' || !job.payload.visual) {
    throw missing();
  }
  return job as VisualJob;
}

export async function handoffVersion(user: User, project: string, id: string) {
  const run = await readRun(user, id);
  if (run.project_id !== project || run.status !== 'succeeded' || !run.result) {
    throw invalid('仅可引用本项目已完成的公开执行结果');
  }
  return run.result.version_id;
}

export async function prepare(user: User, project: string, request: Launch, executors: readonly Executor[]): Promise<Plan> {
  const { name, visual } = await readDiagram(user, project, request.template_id, request.version);
  layers(visual);
  const bindings = bindingsFor(visual, request.bindings);
  const plan: Plan = { ...request, name, visual, files: {}, providers: {}, subflows: {}, reuse: [] };
  if (visual.nodes.some(n => ['publish', 'executor'].includes(n.op.kind))) await getProject(user, project, true);
  const available = request.bindings.some(b => b.kind === 'executor')
    ? await availableExecutors(executors, user.id, project) : [];
  const visible = request.bindings.some(b => b.kind === 'file')
    ? new Set(await visibleDocumentIds(user, project, true)) : new Set<string>();
  for (const b of request.bindings) {
    if (b.kind === 'knowledge' && b.selection) {
      await readTaskKnowledge(user, project, b.selection.pins, b.scope);
    }
    if (b.kind === 'file') {
      if (!visible.has(b.document_id)) throw new HttpError(403, 'workflow_file_denied', '资料不在本项目可读范围内');
      const { hash, filename } = await getRevision(b.document_id, b.revision_id);
      plan.files[b.node] = { document_id: b.document_id, revision_id: b.revision_id, hash, filename };
    }
    if (b.kind === 'version' || b.kind === 'handoff') {
      const id = b.kind === 'handoff' && b.run_id
        ? await handoffVersion(user, project, b.run_id) : b.version_id!;
      const version = await readVersion(user, id);
      if (version.project_id !== project) throw missing();
    }
    if (b.kind === 'subflow') {
      const sub = await readDiagram(user, project, b.template_id, b.version);
      const { nodes, edges } = sub.visual;
      if (nodes.some(n => !['input', 'tool', 'join'].includes(n.op.kind)) ||
        nodes.filter(n => n.op.kind === 'input').length !== 1 ||
        nodes.filter(n => !edges.some(e => e.source === n.id)).length !== 1) {
        throw invalid('子流程需为单一输入、单一出口的数值工具和汇合图');
      }
      layers(sub.visual);
      plan.subflows[b.node] = sub;
    }
  }
  if (request.restart) {
    const prior = await visualJob(user, request.restart.job_id, project);
    const original = prior.payload;
    if (original.template_id !== request.template_id || original.version !== request.version ||
      !['failed', 'succeeded'].includes(prior.status)) throw invalid('只能从同一个模板版本的已结束任务局部重跑');
    const changed = downstream(visual, request.restart.node);
    const previous = bindingsFor(visual, original.bindings);
    const rows = await db.query<{ node: string; incomplete: boolean }>(`SELECT s.pins->>'node' AS node,
        s.tool IN ('workflow.executor','workflow.agent') AND s.output ? 'child_id'
          AND (c.status IS DISTINCT FROM 'succeeded' OR (s.tool='workflow.executor' AND a.id IS NULL)) AS incomplete
      FROM task_steps s LEFT JOIN research_jobs c ON c.id=(s.output->>'child_id')::uuid
        AND c.user_id=$2 AND c.project_id=$3
      LEFT JOIN work_versions v ON s.tool='workflow.executor' AND v.id=(c.result->>'version_id')::uuid
        AND v.run_id=c.id AND v.sealed_at IS NOT NULL
      LEFT JOIN work_artifacts a ON a.id=v.artifact_id AND a.project_id=$3
      WHERE s.job_id=$1 AND s.status='succeeded'`, [prior.id, user.id, project]);
    const success = new Set<string>();
    for (const row of rows.rows) {
      if (changed.has(row.node)) continue;
      // The ledger records admission. An unfinished external effect must be
      // selected explicitly for recovery, never mistaken for reusable output.
      if (row.incomplete) throw invalid(row.node + ' 子任务未完成，请核对外部结果并从该节点重跑');
      success.add(row.node);
    }
    for (const node of visual.nodes) {
      if (changed.has(node.id)) continue;
      const current = bindings.get(node.id);
      const before = previous.get(node.id);
      // Only the approval may be reselected for an unstarted sibling.
      // Its tool, environment, versions and all other parameters stay fixed.
      const same = current?.kind === 'executor' && before?.kind === 'executor' && !success.has(node.id)
        ? isDeepStrictEqual({ ...current, approval_id: null }, { ...before, approval_id: null })
        : isDeepStrictEqual(current, before);
      if (node.op.kind !== 'approval' && !same) throw invalid('局部重跑时其它分支的输入必须保持不变');
      if (node.op.kind === 'agent') {
        const revision = original.providers[node.id];
        if (!revision) throw invalid('原运行未记录模型版本，请从该节点重跑');
        plan.providers[node.id] = revision;
      }
      // Manual decisions are never copied into a different run.
      if (success.has(node.id) && !['approval', 'publish'].includes(node.op.kind)) plan.reuse.push(node.id);
    }
  }

  // Replaying a finished step reads its authorized, pinned output. Only new
  // dispatches need a live executor or the current provider revision. The
  // worker also checks the exact ledger input and child access on replay.
  for (const b of request.bindings) {
    if (plan.reuse.includes(b.node)) continue;
    if (b.kind === 'agent') {
      const selected = await selectProviderRevision(user.id, {
        purpose: 'chat', project_id: project, provider_id: b.provider_id,
      });
      if (plan.providers[b.node] && plan.providers[b.node] !== selected.revision_id) {
        throw invalid(b.node + ' 模型版本已变化，请从该节点重跑');
      }
      plan.providers[b.node] = selected.revision_id;
    }
    if (b.kind === 'executor' && !available.some(e => e.tool === b.tool && e.version === b.version &&
      e.environment === b.environment)) {
      throw new HttpError(409, 'tool_unavailable', '工具或执行环境不可用');
    }
  }
  return plan;
}

const memoryFields = 'id,project_id,version,title,method,visual,state';
type Stored = Memory & { source_job_id: string | null };
type Listing = z.infer<typeof listingQuery>;
function page<T extends { id: string; version: number }>(rows: T[], limit: number) {
  if (rows.length <= limit) return { items: rows };
  const last = rows[limit - 1]!;
  return { items: rows.slice(0, limit), next: last.id + '.' + last.version };
}

export async function listDiagrams(user: User, project: string, { before, limit = 100 }: Listing) {
  const [id, version] = before?.split('.') ?? [];
  const { rows } = await db.query<Pick<Diagram, 'id' | 'name' | 'version'>>(`SELECT id,name,version FROM (
    SELECT DISTINCT ON (id) id,name,version,created_at FROM workflow_template_versions
    WHERE project_id=$1 AND user_id=$2 AND visual IS NOT NULL ORDER BY id,version DESC
  ) latest WHERE $3::uuid IS NULL OR (created_at,id) < (
    SELECT created_at,id FROM workflow_template_versions
    WHERE project_id=$1 AND user_id=$2 AND visual IS NOT NULL AND id=$3 AND version=$4
  ) ORDER BY created_at DESC,id DESC LIMIT $5`, [project, user.id, id, version, limit + 1]);
  return page(rows, limit);
}

export async function listMemories(user: User, project: string, { before, limit = 100 }: Listing) {
  const [id, version] = before?.split('.') ?? [];
  // Filter after selecting the head. A newer edit or tombstone must never
  // make the previous version visible on a later page.
  const { rows } = await db.query<Memory>(`SELECT ${memoryFields} FROM (
    SELECT DISTINCT ON (id) * FROM workflow_memories
    WHERE project_id=$1 AND user_id=$2 ORDER BY id,version DESC
  ) latest WHERE state <> 'deleted' AND ($3::uuid IS NULL OR (created_at,id) < (
    SELECT created_at,id FROM workflow_memories
    WHERE project_id=$1 AND user_id=$2 AND id=$3 AND version=$4
  )) ORDER BY created_at DESC,id DESC LIMIT $5`, [project, user.id, id, version, limit + 1]);
  return page(rows, limit);
}

export async function readMemory(user: User, project: string, id: string, version: number) {
  const row = (await db.query<Stored>(`SELECT ${memoryFields},source_job_id FROM workflow_memories
    WHERE project_id=$1 AND user_id=$2 AND id=$3 ORDER BY version DESC LIMIT 1`, [project, user.id, id])).rows[0];
  if (!row || row.state === 'deleted') throw missing();
  if (row.version !== version) throw conflict();
  return row;
}

export async function saveMemory(user: User, project: string, body: z.infer<typeof propose> | z.infer<typeof change>, id?: string) {
  let row: Stored;
  if ('action' in body) {
    row = await readMemory(user, project, id!, body.version);
    row.version++;
    if (body.action === 'edit') Object.assign(row, { title: body.title, method: body.method, state: 'proposed' });
    if (body.action === 'adopt') row.state = 'adopted';
    if (body.action === 'delete') Object.assign(row, { title: '', method: '', visual: null, state: 'deleted', source_job_id: null });
  } else {
    row = { id: randomUUID(), version: 1, title: body.title, method: body.method, state: 'proposed',
      project_id: project, source_job_id: body.source_job_id ?? null, visual: null };
    if (body.source_job_id) {
      const job = await visualJob(user, body.source_job_id, project);
      if (job.status !== 'succeeded') throw invalid('请选择已成功的运行');
      const done = await db.query(`SELECT count(DISTINCT pins->>'node')::int AS n FROM task_steps
        WHERE job_id=$1 AND status='succeeded'`, [job.id]);
      if (done.rows[0].n !== job.payload.visual.nodes.length) throw invalid('运行记录不完整');
      row.visual = portableGraph(job.payload.visual);
    }
  }
  const saved = (await db.query<Memory>(`INSERT INTO workflow_memories
    (id,version,project_id,user_id,source_job_id,title,method,visual,state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${memoryFields}`,
  [row.id, row.version, project, user.id, row.source_job_id, row.title, row.method, row.visual, row.state])).rows[0];
  if (!saved) throw conflict();
  return saved;
}
