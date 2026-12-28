import { randomUUID } from 'node:crypto';
import { visibleDocumentIds } from '../../access.js';
import { db } from '../../db.js';
import { HttpError } from '../../errors.js';
import type { User } from '../../types.js';
import { getJob } from '../jobs.js';
import { filesOf, type Definition, type Step, type Template } from './definition.js';
import type { WorkflowPayload } from './execute.js';

export async function template(user: User, project: string, id: string, version?: number): Promise<Template> {
  const row = (await db.query<Template>(`SELECT id,version,project_id,name,steps,source_job_id FROM workflow_template_versions
    WHERE visual IS NULL AND user_id=$1 AND project_id=$2 AND id=$3 AND ($4::int IS NULL OR version=$4) ORDER BY version DESC LIMIT 1`,
  [user.id, project, id, version])).rows[0];
  if (!row) throw new HttpError(404, 'template_not_found', '找不到该模板版本');
  const fixed = filesOf(row.steps);
  if (fixed.length) {
    const allowed = new Set(await visibleDocumentIds(user, project, true));
    if (fixed.some(f => !allowed.has(f.file.document_id))) throw new HttpError(403, 'workflow_file_denied', '无权读取模板固定的文件');
  }
  return row;
}

export async function append(user: User, project: string, definition: Definition, source: string | null, previous?: Template) {
  const result = await db.query<Template>(`INSERT INTO workflow_template_versions(id,version,project_id,user_id,name,steps,source_job_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id,version,project_id,name,steps,source_job_id`,
  [previous?.id ?? randomUUID(), (previous?.version ?? 0) + 1, project, user.id, definition.name, JSON.stringify(definition.steps), source]);
  if (!result.rowCount) throw new HttpError(409, 'version_conflict', '模板已经更新，请重新打开后编辑');
  return result.rows[0];
}

// The ledger is authoritative for which operations really succeeded. Never
// return plugin arguments, scratch content, model turns, grants or outputs.
export async function extract(user: User, project: string, id: string): Promise<Definition> {
  const job = await getJob(user, id);
  if (!job.document_id || !job.revision_id || (job.project_id && job.project_id !== project)
    || !(await visibleDocumentIds(user, project, true)).includes(job.document_id)
    || !['workflow', 'research_task'].includes(job.kind) || !['succeeded', 'failed'].includes(job.status)) {
    throw new HttpError(409, 'run_unavailable', '请选择本项目中已结束的工具任务');
  }
  const rows = (await db.query(`SELECT DISTINCT ON (seq) seq,tool,input,pins FROM task_steps
    WHERE job_id=$1 AND kind='tool' AND status='succeeded' AND idempotent
      AND ($2 OR (tool='library.search' AND evidence='source' AND NOT pins ? 'installation_id'))
    ORDER BY seq,attempt DESC LIMIT 12`, [id, job.kind === 'workflow'])).rows;
  const steps: Step[] = [];
  const plan = job.payload as unknown as WorkflowPayload;
  for (const row of rows) {
    if (job.kind === 'research_task') {
      if (typeof row.input.query !== 'string' || !row.input.query.trim()) continue;
      steps.push({ id: 's' + row.seq, tool: 'library.search', version: 1, description: '检索原文', inputs: {
        file: { fixed: { document_id: job.document_id, revision_id: job.revision_id } }, query: { fixed: row.input.query },
      } });
    } else {
      const step = plan.steps[row.seq - 1];
      if (step?.id !== row.pins.step || step.tool !== row.tool || step.version !== row.pins.version) continue;
      const inputs = Object.fromEntries(Object.entries(step.inputs).map(([key, binding]) =>
        [key, 'from' in binding ? binding : { fixed: row.input[key] }]));
      steps.push({ ...step, inputs });
    }
  }
  if (!steps.length) throw new HttpError(409, 'no_supported_steps', '没有可保存的成功步骤');
  return { name: job.kind === 'workflow' ? plan.name : '检索原文', steps };
}

export async function history(user: User, project: string, offset: number) {
  const visible = await visibleDocumentIds(user, project, true);
  const rows = (await db.query(`SELECT id FROM research_jobs j WHERE user_id=$1 AND document_id=ANY($2::uuid[])
    AND ((kind='workflow' AND project_id=$3) OR (kind='research_task' AND (project_id IS NULL OR project_id=$3)
      AND status IN ('failed','succeeded') AND EXISTS (SELECT 1 FROM task_steps s WHERE s.job_id=j.id
        AND s.tool='library.search' AND s.evidence='source' AND s.status='succeeded')))
    ORDER BY created_at DESC,id LIMIT 21 OFFSET $4`, [user.id, visible, project, offset])).rows;
  const items = [];
  for (const row of rows.slice(0, 20)) {
    try {
      const job = await getJob(user, row.id);
      items.push({ id: job.id, kind: job.kind, status: job.status, created_at: job.created_at,
        name: job.kind === 'workflow' ? job.payload.name : '研究任务 · 检索原文', version: job.payload.version ?? null });
    } catch (error) {
      if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error;
    }
  }
  return { items, has_more: rows.length > 20 };
}
