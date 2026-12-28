import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireUser } from '../../auth.js';
import { HttpError } from '../../errors.js';
import { object, text, uuid, version } from '../../validation.js';
import { conversationHistory } from '../conversation-scope.js';
import { projectEvidence } from '../workbench-adapter.js';
import { createSchema, newDraft, parse, pinSchema, updateSchema, validateDraft, verifySchema } from './contracts.js';
import { inProject, pinCitations, prepareSave, restore, verifySources, type Scope, type StoredDraft } from './evidence.js';
import { markdown } from './report.js';

interface Row {
  id: string;
  project_id: string;
  version: number;
  updated_at: Date;
  draft: StoredDraft;
}
const path = '/api/v1/projects/:projectId/science';
const project = (request: FastifyRequest) => uuid(object(request.params).projectId);

async function record({ client, projectId, user }: Scope, request: FastifyRequest, write = false) {
  const row = (await client.query<Row>(`SELECT id,project_id,version,updated_at,draft FROM science_records
    WHERE id=$1 AND project_id=$2 AND user_id=$3 ${write ? 'FOR UPDATE' : 'FOR SHARE'}`,
  [uuid(object(request.params).id), projectId, user.id])).rows[0];
  if (!row) throw new HttpError(404, 'SCIENCE_NOT_FOUND', '找不到研究记录');
  return row;
}

function checkVersion(row: Row, expected: number) {
  if (row.version !== expected) throw new HttpError(409, 'VERSION_CONFLICT', '另一个窗口已修改研究记录，请核对最新版本');
}

export async function registerScience(app: FastifyInstance): Promise<void> {
  app.get(path, async request => inProject(requireUser(request), project(request), false, async ({ client, projectId, user }) => {
    const result = await client.query(`SELECT id,version,updated_at,draft->>'question' AS question FROM science_records
      WHERE project_id=$1 AND user_id=$2 ORDER BY updated_at DESC,id`, [projectId, user.id]);
    return { items: result.rows };
  }));

  app.post(path, async (request, reply) => inProject(requireUser(request), project(request), true, async scope => {
    const { client, projectId, user } = scope;
    const input = parse(createSchema, request.body);
    const draft = 'draft' in input ? input.draft : newDraft(input.question);
    validateDraft(draft);
    const stored = await prepareSave(scope, draft, { ...draft, evidence: [] });
    const result = await client.query(`INSERT INTO science_records(id,project_id,user_id,draft)
      VALUES($1,$2,$3,$4) RETURNING id,project_id,version,updated_at`, [randomUUID(), projectId, user.id, stored]);
    reply.code(201);
    return { ...result.rows[0], draft };
  }));

  app.get(`${path}/questions`, async request => inProject(requireUser(request), project(request), false,
    ({ user, projectId, client }) => conversationHistory(user, projectId, { client, kind: 'questions' })));

  app.get(`${path}/questions/:id`, async request => inProject(requireUser(request), project(request), false,
    async ({ user, projectId, client }) => {
      const id = uuid(object(request.params).id);
      const history = await conversationHistory(user, projectId, { client, kind: 'answer', id });
      const [answer] = history.items;
      if (!answer) throw new HttpError(404, 'SCIENCE_ANSWER_UNAVAILABLE', '引用失效或资料权限已变化，请重新检索。');
      return answer;
    }));

  app.get(`${path}/sources`, async request => {
    const user = requireUser(request);
    const projectId = project(request);
    return projectEvidence(user, projectId, text(object(request.query).q, 'q', 1000));
  });

  app.post(`${path}/sources`, async request => inProject(requireUser(request), project(request), false,
    async scope => ({ items: await pinCitations(scope, parse(pinSchema, request.body).citations) })));

  app.post(`${path}/sources/verify`, async request => inProject(requireUser(request), project(request), false,
    async scope => ({ items: await verifySources(scope, parse(verifySchema, request.body).sources) })));

  app.get(`${path}/:id`, async request => inProject(requireUser(request), project(request), false, async scope => {
    const row = await record(scope, request);
    return { ...row, draft: await restore(scope, row.draft) };
  }));

  app.put(`${path}/:id`, async request => inProject(requireUser(request), project(request), true, async scope => {
    const row = await record(scope, request, true);
    const input = parse(updateSchema, request.body);
    checkVersion(row, input.version);
    validateDraft(input.draft);
    const stored = await prepareSave(scope, input.draft, row.draft);
    const result = await scope.client.query<Row>(`UPDATE science_records SET draft=$1,version=version+1,updated_at=clock_timestamp()
      WHERE id=$2 AND version=$3 AND user_id=$4 AND project_id=$5 RETURNING id,project_id,version,updated_at`,
    [stored, row.id, input.version, scope.user.id, scope.projectId]);
    return { ...result.rows[0], draft: input.draft };
  }));

  app.get(`${path}/:id/export`, async request => inProject(requireUser(request), project(request), false, async scope => {
    const row = await record(scope, request);
    checkVersion(row, version(Number(object(request.query).version)));
    const draft = await restore(scope, row.draft);
    validateDraft(draft);
    return { markdown: markdown(draft, row.version) };
  }));
}
