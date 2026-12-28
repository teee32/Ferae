import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { HttpError } from '../errors.js';
import { agentEdit } from './agent.js';
import { maxBytes } from './formats.js';
import { editContext, acceptSave, checkout, createSource, history, inspectSave, listSources, publish, readSource } from './store.js';
import type { EditorWorkspace } from './workspace.js';

const uuid = z.string().uuid();
const filename = z.string().min(1).max(180).refine(s => Buffer.byteLength(s) <= 240);
const version = z.number().int().positive().max(2147483647);
const upload = z.object({ filename, content_base64: z.string().min(1) });
const pin = z.object({ artifact_id: uuid, version_id: uuid });
const params = z.object({ id: uuid });
const handoff = params.extend({ session: uuid });
const bodyLimit = 12 * 1024 * 1024;

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(400, 'INVALID_REQUEST', '源文件或交接参数无效');
  return result.data;
}
function decode(content: string) {
  const data = Buffer.from(content, 'base64');
  if (data.length > maxBytes) throw new HttpError(413, 'SOURCE_TOO_LARGE', '源文件不能超过 8 MiB');
  if (data.toString('base64') !== content) throw new HttpError(400, 'INVALID_CONTENT', '文件编码无效');
  return data;
}

export function registerNativeEditor(app: FastifyInstance, workspace?: EditorWorkspace) {
  const path = '/api/v1/native-sources';
  const execution = () => app.hasRoute({ method: 'GET', url: '/api/v1/projects/:project/execution' });
  app.get(path, async request => {
    const user = requireUser(request);
    const { project_id } = parse(z.object({ project_id: uuid }), request.query);
    const items = await listSources(user, project_id);
    return { items, execution: execution(), environment_id: await workspace?.available(user, project_id) ? workspace!.id : null };
  });
  app.post(path, { bodyLimit }, async request => {
    const user = requireUser(request);
    const body = parse(upload.extend({ project_id: uuid, inputs: z.array(pin).max(128).optional(), channel: z.enum(['manual', 'agent']) }), request.body);
    return createSource(user, body.project_id, body.filename, decode(body.content_base64), body.inputs, body.channel);
  });
  app.post(path + '/agent', async (request, reply) => {
    const user = requireUser(request);
    const body = parse(z.object({ project_id: uuid, instruction: z.string().trim().min(1).max(12000),
      target: z.union([z.object({ filename }).strict(), z.object({ artifact_id: uuid, version }).strict()]) }), request.body);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once('close', cancel);
    try { return await agentEdit(user, body.project_id, body.instruction, body.target, controller.signal); }
    finally { reply.raw.off('close', cancel); }
  });
  app.get(path + '/:id/edit-context', request =>
    editContext(requireUser(request), parse(params, request.params).id));
  app.post(path + '/:id/edit-boundaries', request => {
    const user = requireUser(request);
    const target = parse(z.strictObject({ id: uuid.optional(), version_id: uuid,
      kind: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/u), object_id: z.string().min(1).max(1024) }), request.body);
    return editContext(user, parse(params, request.params).id, { protect: target });
  });
  app.delete(path + '/:id/edit-boundaries/:boundaryId', request => {
    const user = requireUser(request);
    const { id, boundaryId } = parse(params.extend({ boundaryId: uuid }), request.params);
    return editContext(user, id, { remove: boundaryId });
  });
  app.get(path + '/:id', async request => history(requireUser(request), parse(params, request.params).id));
  app.get(path + '/:id/versions/:version', async (request, reply) => {
    const user = requireUser(request);
    const input = parse(params.extend({ version: z.coerce.number().int().positive().max(2147483647) }), request.params);
    const file = await readSource(user, input.id, input.version);
    reply.type('application/octet-stream').header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename).replace(/'/g, '%27'))
      .header('X-Source-SHA256', file.sha256).header('X-Version-Id', file.version_id);
    return reply.send(file.source);
  });
  app.post(path + '/:id/handoffs', async request => {
    const user = requireUser(request);
    const { id } = parse(params, request.params);
    const body = parse(z.object({ version, channel: z.enum(['manual', 'workspace', 'agent']), execution_id: uuid.optional() }), request.body);
    if (body.execution_id && (!execution() || body.channel !== 'workspace')) {
      throw new HttpError(409, 'WORKSPACE_UNAVAILABLE', '科研环境不可用');
    }
    // The browser uses the execution service's own authenticated endpoints for
    // staging, file reads and Lab. This UUID alone grants no file access.
    return checkout(user, id, body.version, body.channel, workspace, body.execution_id);
  });
  function context(request: FastifyRequest) {
    return { user: requireUser(request), ...parse(handoff, request.params) };
  }
  app.get(path + '/:id/handoffs/:session/save', async request => {
    const { user, id, session } = context(request);
    const { sha256, changes, bytes } = await inspectSave(user, id, session, workspace);
    return { sha256, changes, bytes };
  });
  app.post(path + '/:id/handoffs/:session/return', { bodyLimit }, async request => {
    const { user, id, session } = context(request);
    const body = parse(z.union([upload.strict(), z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()]), request.body);
    if ('sha256' in body) return acceptSave(user, id, session, body.sha256, workspace);
    return publish(user, id, session, decode(body.content_base64), body.filename);
  });
}
