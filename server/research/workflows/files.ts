import { visibleDocumentIds } from '../../access.js';
import { db, transaction, type PoolClient } from '../../db.js';
import { readableInputs } from '../input-access.js';
import { HttpError } from '../../errors.js';
import type { User } from '../../types.js';
import { getRevision } from '../parsers.js';
import type { ResearchJob } from '../types.js';
import { filesOf, type FileRef, type Parameters, type Step } from './definition.js';

export interface FilePin extends FileRef {
  hash: string;
  filename: string;
  index?: string;
}

const denied = () => new HttpError(403, 'workflow_file_denied', '无权读取此文件或版本，请选择当前项目中可读取的资料');

/** Recheck the parent inputs even when they affect a child only through a
 * condition. The worker may be asleep while the child sends or publishes. */
export async function checkPlanFiles(
  client: PoolClient | typeof db, actor: Pick<User, 'id' | 'workspace_id'>,
  project: string, files: Record<string, FilePin>,
) {
  const pins = Object.values(files);
  if (!pins.length) return;
  const check = (tx: PoolClient) => readableInputs(tx, actor, project, pins, true);
  if (!await ('release' in client ? check(client) : transaction(check))) throw denied();
}

export async function pinFiles(user: User, project: string, steps: Step[], parameters?: Parameters) {
  const allowed = new Set(await visibleDocumentIds(user, project, true));
  const pins: Record<string, FilePin> = {};
  for (const { step, file } of filesOf(steps, parameters)) {
    if (!allowed.has(file.document_id)) throw denied();
    const revision = await getRevision(file.document_id, file.revision_id);
    const pin: FilePin = { ...file, filename: revision.filename, hash: revision.hash };
    if (step.tool === 'library.search') {
      const index = (await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [file.revision_id])).rows[0];
      if (!index) throw new HttpError(409, 'index_not_ready', '请先完成资料解析');
      pin.index = index.fingerprint;
    } else if (revision.mime !== 'text/csv') {
      throw new HttpError(400, 'csv_required', '请为「' + step.description + '」选择 CSV 文件');
    }
    pins[step.id] = pin;
  }
  return pins;
}

// getJob, event streams and the worker all pass this check. The standard
// document FK covers the first input. Non-contiguous selections may add more.
export async function checkWorkflowFiles(user: User, job: ResearchJob) {
  if (!job.project_id || !job.payload.files) throw denied();
  const files = Object.values(job.payload.files as Record<string, FilePin>);
  if (job.payload.visual && (job.payload.visual as import('./visual/definition.js').Graph).nodes.some(n => n.op.kind === 'knowledge')) {
    const { checkReferences } = await import('../../knowledge/references.js');
    await checkReferences(job);
  }
  // A diagram may use only numbers, project artifacts or knowledge.
  if (!files.length && job.payload.visual) return;
  if (!files.length) throw denied();
  const allowed = new Set(await visibleDocumentIds(user, job.project_id, true));
  const revisions = await db.query('SELECT document_id,id,hash FROM document_revisions WHERE id=ANY($1::uuid[])',
    [files.map(f => f.revision_id)]);
  for (const file of files) {
    if (!allowed.has(file.document_id) || !revisions.rows.some(r => r.document_id === file.document_id
      && r.id === file.revision_id && r.hash === file.hash)) throw denied();
  }
}
