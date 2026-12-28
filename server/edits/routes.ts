import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getDocument } from '../access.js';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import { validTaskJson } from '../research/task-json.js';
import { object, uuid } from '../validation.js';
import { groupId, groupsSchema, target } from './policy.js';
import { accept, checkTask, editContext, listProposals, propose, protect, review } from './service.js';
import { editTransaction, lockSource, snapshot, stale, type EditTransaction, type Head } from './source.js';

const prefix = '/api/v1/documents/:id';
const rule = z.strictObject({ revision_id: z.uuid(), target, job_id: z.uuid().optional() });
const proposal = z.strictObject({ revision_id: z.uuid(), groups: groupsSchema });
const selection = z.strictObject({ groups: z.array(groupId).min(1).max(16) });
const context = z.strictObject({ path: z.string().min(1).max(1024).optional(), job_id: z.uuid().optional() });

function parse<T>(schema: z.ZodType<T>, raw: unknown) {
  const result = schema.safeParse(raw);
  if (!result.success || !validTaskJson(result.data)) throw new HttpError(400, 'invalid_request', '请检查编辑参数');
  return result.data;
}

async function authorized<T>(request: FastifyRequest, run: (tx: EditTransaction, head: Head) => Promise<T>) {
  const user = requireUser(request);
  const document = uuid(object(request.params).id);
  await getDocument(user, document, true);
  return editTransaction(async tx => run(tx, await lockSource(tx.client, user.id, document)));
}

export function registerEdits(app: FastifyInstance) {
  app.get(prefix + '/edit-context', request => authorized(request, async ({ client }, head) => {
    const query = parse(context, request.query);
    if (query.job_id) await checkTask(client, head, query.job_id);
    return editContext(client, await snapshot(client, head), query.path, query.job_id);
  }));
  const setRule = (request: FastifyRequest) => authorized(request, async ({ client }, head) => {
    const input = parse(rule, request.body);
    if (input.revision_id !== head.current_revision_id) stale();
    const id = object(request.params).boundaryId;
    return protect(client, await snapshot(client, head), input.target, input.job_id, id ? uuid(id) : undefined);
  });
  app.post(prefix + '/edit-boundaries', setRule);
  app.put(prefix + '/edit-boundaries/:boundaryId', setRule);
  app.delete(prefix + '/edit-boundaries/:boundaryId', request => authorized(request, async ({ client }, head) => {
    const result = await client.query('DELETE FROM edit_boundaries WHERE document_id=$1 AND id=$2',
      [head.document, uuid(object(request.params).boundaryId)]);
    if (!result.rowCount) throw new HttpError(404, 'boundary_not_found', '找不到编辑约束');
    return { ok: true };
  }));
  app.post(prefix + '/edit-proposals', request => authorized(request, async ({ client }, head) => {
    const input = parse(proposal, request.body);
    if (input.revision_id !== head.current_revision_id) stale();
    const id = await propose(client, await snapshot(client, head), input.groups);
    return review(client, head, id);
  }));
  app.get(prefix + '/edit-proposals', request => authorized(request, ({ client }, head) => listProposals(client, head)));
  app.get(prefix + '/edit-proposals/:proposalId', request => authorized(request, ({ client }, head) =>
    review(client, head, uuid(object(request.params).proposalId))));
  app.post(prefix + '/edit-proposals/:proposalId/accept', request => authorized(request, (tx, head) =>
    accept(tx, head, uuid(object(request.params).proposalId), parse(selection, request.body).groups)));
}
