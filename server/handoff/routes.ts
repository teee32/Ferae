import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { uuid } from '../validation.js';
import { requireUser } from '../auth.js';
import type { User } from '../types.js';
import { obj, type ContractMap } from '../api-schema.js';
import { HttpError } from '../errors.js';
import { inProject, type Scope } from '../research/science/evidence.js';
import { getThread } from '../research/threads.js';
import { validTaskJson } from '../research/task-json.js';
import { invoke } from '../workbench/agent.js';

const pin = z.strictObject({ artifact_id: z.uuid(), version_id: z.uuid() });
// The initial read has version zero. Stored revisions use a PostgreSQL integer.
const versionNumber = z.int().min(0).max(2147483647);
const storedVersion = versionNumber.min(1);
const historyQuery = z.object({ version: z.coerce.number().pipe(storedVersion).optional() });
const fields = z.strictObject({
  version: versionNumber,
  decisions: z.string().trim().max(6000),
  todos: z.string().trim().max(6000),
  selected: z.array(pin).max(32),
  suggestions: z.array(z.string().trim().min(1).max(1000)).max(12),
});
const record = fields.extend({ project_id: z.uuid(), author_id: z.uuid().nullable(), created_at: z.iso.datetime().nullable() });
type RecordRow = z.infer<typeof record>;
const root = '/projects/:projectId/handoff';
const resume = '/threads/:id/handoff';
const schema = (s: z.ZodType) => z.toJSONSchema(s, { target: 'openapi-3.0' });
const response = { 200: schema(record) };
export const handoffContracts: ContractMap = {
  [`GET ${root}`]: { summary: 'Read project decisions, pending work and selected versions (latest by default)', querystring: obj({ version: schema(storedVersion) }), response },
  [`PUT ${root}`]: { summary: 'Append a project handoff after checking membership, pins and the previous version', body: schema(fields), response },
  [`GET ${resume}`]: { summary: 'Load the current project handoff without loading any earlier conversation', response },
};

const conflict = () => new HttpError(409, 'version_conflict', '其他人已更新项目交接，请重新打开后核对修改');
export async function loadHandoff({ client, projectId }: Scope, version?: number): Promise<RecordRow> {
  const row = (await client.query<RecordRow>(`SELECT * FROM project_handoffs
    WHERE project_id=$1 AND ($2::int IS NULL OR version=$2) ORDER BY version DESC LIMIT 1`, [projectId, version])).rows[0];
  if (version && !row) throw new HttpError(404, 'handoff_not_found', '没有此交接版本');
  return row ?? { project_id: projectId, version: 0, decisions: '', todos: '', suggestions: [], selected: [], created_at: null, author_id: null };
}

// The task host obtains identity from the current session. No caller-controlled
// project id or chat history participates in the thread-to-project lookup.
const resumeAction = {
  name: 'project_handoff',
  description: '读取项目已确认的决定、指定版本、待办和单列的未确认建议',
  schema: z.strictObject({ thread_id: z.uuid() }),
  async run(user: User, { thread_id }: { thread_id: string }) {
    const thread = await getThread(user, thread_id);
    return inProject(user, thread.project_id, false, loadHandoff);
  },
};

export function resumeProject(user: User, threadId: string) {
  return invoke(resumeAction, user, { thread_id: threadId }, async () => { await getThread(user, threadId); });
}

export async function registerHandoff(app: FastifyInstance) {
  app.get<{ Params: { projectId: string } }>('/api/v1' + root, request => {
    const user = requireUser(request);
    const query = historyQuery.safeParse(request.query);
    if (!query.success) throw new HttpError(400, 'invalid_handoff', '交接版本应为 1 至 2147483647 的整数');
    return inProject(user, uuid(request.params.projectId), false, scope => loadHandoff(scope, query.data.version));
  });
  app.get<{ Params: { id: string } }>('/api/v1' + resume, request =>
    resumeProject(requireUser(request), uuid(request.params.id)));
  app.put<{ Params: { projectId: string } }>('/api/v1' + root, async request => {
    const actor = requireUser(request);
    const parsed = fields.safeParse(request.body);
    if (!parsed.success || !validTaskJson(request.body)) throw new HttpError(400, 'invalid_handoff', '请检查决定、待办和版本引用');
    const { version, decisions, todos, selected, suggestions } = parsed.data;
    return inProject(actor, uuid(request.params.projectId), true, async scope => {
      const { client, projectId, user } = scope;
      if ((await loadHandoff(scope)).version !== version) throw conflict();
      const versions = await client.query(`SELECT a.id AS artifact_id,v.id AS version_id
        FROM work_artifacts a JOIN work_versions v ON v.artifact_id=a.id
        WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL FOR SHARE OF a,v`,
      [projectId, selected.map(s => s.version_id)]);
      if (new Set(selected.map(s => s.artifact_id)).size !== selected.length ||
        selected.some(s => !versions.rows.some(r => r.artifact_id === s.artifact_id && r.version_id === s.version_id))) {
        throw new HttpError(400, 'invalid_version', '每份产物只能选择一个本项目已发布的版本');
      }
      const result = await client.query<RecordRow>(`INSERT INTO project_handoffs
        (project_id,version,author_id,decisions,todos,selected,suggestions)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *`,
      [projectId, version + 1, user.id, decisions, todos, JSON.stringify(selected), JSON.stringify(suggestions)]);
      if (!result.rowCount) throw conflict();
      return result.rows[0];
    });
  });
}
