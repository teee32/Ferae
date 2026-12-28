import { HttpError } from '../errors.js';
import type { ResearchJob } from '../research/types.js';
import { groupsSchema } from './policy.js';
import { accept, checkTask, editContext, propose } from './service.js';
import { editTransaction, lockSource, snapshot, stale, type EditTransaction } from './source.js';

function submission(tool: string, args: Record<string,string>) {
  let raw: unknown;
  if (tool === 'edit.replace') {
    raw = [{ id: 'replacement', changes: [{ path: args.path, kind: 'file', object_id: 'file', replacement: args.content }] }];
  } else {
    try { raw = JSON.parse(args.groups); } catch { raw = null; }
  }
  const parsed = groupsSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, 'arguments_invalid', '无效的修改组');
  return parsed.data;
}

// Keep rules intact when the model cannot ingest the entire source in one
// turn. Object offsets are UTF-16, just like the source editor and catalog.
export async function readEditContext(job: ResearchJob, path: string, offset?: string) {
  if (offset !== undefined && !/^\d{1,7}$/u.test(offset)) throw new HttpError(400, 'arguments_invalid', '无效的源码偏移量');
  return editTransaction(async ({ client }) => {
    const head = await lockSource(client, job.user_id, job.document_id!);
    await checkTask(client, head, job.id);
    if (head.current_revision_id !== job.revision_id) stale();
    const source = await snapshot(client, head);
    const context = await editContext(client, source, path === '.' ? undefined : path, job.id);
    const content = path === '.' ? undefined : source.inspect(path).text;
    let text = offset === undefined || content === undefined ? JSON.stringify({ ...context, content }) : '';
    if (content !== undefined && (offset !== undefined || Buffer.byteLength(text) > 60000)) {
      const start = Number(offset ?? 0);
      if (start > content.length) throw new HttpError(400, 'arguments_invalid', '无效的源码偏移量');
      const objects = context.objects ?? [];
      // Shorten crowded pages at object boundaries, never silently omit rules.
      let end = Math.min(content.length, start + 8192);
      const upcoming = objects.filter(o => o.start > start && o.start < end).sort((a,b) => a.start - b.start);
      if (upcoming.length > 48) end = upcoming[48].start;
      if (end < content.length && /[\uD800-\uDBFF]/u.test(content[end - 1])) end--;
      text = JSON.stringify({ ...context, objects: objects.filter(o => o.start < end && o.end > start),
        content: content.slice(start, end), start, next_offset: end < content.length ? String(end) : null });
    }
    if (Buffer.byteLength(text) > 60000) throw new HttpError(413, 'edit_context_too_large', '编辑上下文过大');
    return { text };
  });
}

// Rebuilt from successful ledger steps on replay. An MCP result, model answer
// or scratch file is never interpreted as authorization to edit a source.
export class EditSession {
  private paths = new Set<string>();
  private staged = false;

  stage(tool: string, args: Record<string,string>) {
    const groups = submission(tool, args);
    if (this.staged || groups.some(group => group.changes.some(change => !this.paths.has(change.path)))) {
      throw new HttpError(400, 'arguments_invalid', '请先读取每个目标文件的编辑约束，每个任务只能提交一次');
    }
    return { staged: true };
  }

  record(tool: string, args: Record<string,string>) {
    if (tool === 'edit.context' || tool === 'edit.page') this.paths.add(args.path);
    if (tool === 'edit.propose' || tool === 'edit.replace') this.staged = true;
  }
}

/** Called inside the job publication transaction, before the final lease,
 * provider, project and evidence fence. Roll back all changes if it fails. */
export async function publishEdits(tx: EditTransaction, job: ResearchJob) {
  const mode = job.payload.edit_mode;
  if (mode !== 'review' && mode !== 'apply') return;
  const head = await lockSource(tx.client, job.user_id, job.document_id!);
  if (head.current_revision_id !== job.revision_id) stale();
  await checkTask(tx.client, head, job.id);
  const steps = await tx.client.query<{ tool: string; input: Record<string,string> }>(
    `SELECT tool,input FROM task_steps WHERE job_id=$1 AND kind='tool' AND status='succeeded'
      AND pins->>'edit_revision'=$2 AND tool IN ('edit.propose','edit.replace') ORDER BY seq`, [job.id, job.revision_id]);
  if (!steps.rowCount) return;
  if (steps.rowCount !== 1) throw new HttpError(409, 'multiple_submissions', '一个任务只能提交一份提案');
  const { tool, input } = steps.rows[0];
  const groups = submission(tool, input);
  const id = await propose(tx.client, await snapshot(tx.client, head), groups, job.id);
  if (mode === 'review') return { proposal_id: id };
  const saved = await accept(tx, head, id, groups.map(group => group.id));
  return { proposal_id: id, ...saved };
}
