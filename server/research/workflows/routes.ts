import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Executor } from '../../runs/executor.js';
import { registerVisualWorkflows } from './visual/routes.js';
import { getProject } from '../../access.js';
import { requireUser } from '../../auth.js';
import { db } from '../../db.js';
import { HttpError } from '../../errors.js';
import { enqueueJob, previousRequest } from '../enqueue.js';
import { canonicalJson, digest } from '../text.js';
import { available, catalog, copy, create, csvPlan, parse, portable, requireTool, run, specFor, templateVersion, update, validate } from './definition.js';
import { pinFiles } from './files.js';
import { append, extract, history, template } from './store.js';

const root = '/api/v1/projects/:projectId/workflows';
async function scope(request: FastifyRequest) {
  const user = requireUser(request);
  const { projectId: project, id } = parse(z.object({ projectId: z.uuid(), id: z.uuid().optional() }), request.params);
  await getProject(user, project);
  return { user, project, id: id! };
}

export async function registerWorkflows(app: FastifyInstance, executors: readonly Executor[] = []) {
  registerVisualWorkflows(app, executors);
  app.get(root, async request => {
    const { user, project } = await scope(request);
    const items = (await db.query(`SELECT * FROM (SELECT DISTINCT ON (id) id,name,version,created_at
      FROM workflow_template_versions WHERE visual IS NULL AND user_id=$1 AND project_id=$2 ORDER BY id,version DESC) latest
      ORDER BY created_at DESC`, [user.id, project])).rows;
    return { items, tools: catalog.map(spec => ({ ...spec, available: available(spec.tool) })) };
  });
  app.get(root + '/runs', async request => {
    const { user, project } = await scope(request);
    const { offset } = parse(z.object({ offset: z.coerce.number().int().min(0).default(0) }), request.query);
    return history(user, project, offset);
  });
  app.get(root + '/runs/:id/draft', async request => {
    const { user, project, id } = await scope(request);
    return extract(user, project, id);
  });
  app.get(root + '/templates/:id', async request => {
    const { user, project, id } = await scope(request);
    const { version } = parse(z.object({ version: z.coerce.number().pipe(templateVersion).optional() }), request.query);
    return template(user, project, id, version);
  });
  app.post(root + '/templates', async (request, reply) => {
    const { user, project } = await scope(request);
    const body = parse(create, request.body);
    const original = await extract(user, project, body.source_job_id);
    validate(body.steps, original.steps);
    await pinFiles(user, project, body.steps);
    return reply.code(201).send(await append(user, project, body, body.source_job_id));
  });
  app.put(root + '/templates/:id', async request => {
    const { user, project, id } = await scope(request);
    const body = parse(update, request.body);
    const previous = await template(user, project, id);
    if (previous.version !== body.version) throw new HttpError(409, 'version_conflict', '模板已经更新，请重新打开后编辑');
    validate(body.steps, previous.steps);
    await pinFiles(user, project, body.steps);
    return append(user, project, body, previous.source_job_id, previous);
  });
  async function prepareCopy(request: FastifyRequest) {
    const { user, project, id } = await scope(request);
    const { target_project_id: target, version } = parse(copy, request.body);
    if (target === project) throw new HttpError(400, 'same_project', '请选择另一个项目');
    await getProject(user, target);
    const source = await template(user, project, id, version);
    const steps = portable(source.steps);
    validate(steps);
    const tools = [...new Set(steps.map(s => s.tool))].map(tool => {
      const spec = specFor(steps.find(s => s.tool === tool)!);
      return { tool, version: spec.version, available: available(tool) };
    });
    const bindings = steps.flatMap(step => Object.entries(step.inputs).flatMap(([key, input]) =>
      'parameter' in input ? [{ parameter: input.parameter, ...specFor(step).fields[key] }] : []));
    return { user, target, draft: { name: source.name, steps }, tools, bindings, environment: '内置研究工作进程（无外发，无 SSH）' };
  }
  app.post(root + '/templates/:id/preview', async request => {
    const { draft, tools, bindings, environment } = await prepareCopy(request);
    return { draft, tools, bindings, environment };
  });
  app.post(root + '/templates/:id/copy', async (request, reply) => {
    const { user, target, draft } = await prepareCopy(request);
    return reply.code(201).send(await append(user, target, draft, null));
  });
  app.post(root + '/runs', async (request, reply) => {
    const { user, project } = await scope(request);
    const body = parse(run, request.body);
    const key = parse(z.string().trim().min(1).max(200), request.headers['idempotency-key']);
    const fingerprint = digest(canonicalJson({ route: root, project, body }));
    const previous = await previousRequest(user, key, fingerprint);
    if (previous) return reply.code(202).send(previous);
    const saved = 'template_id' in body ? await template(user, project, body.template_id, body.version) : null;
    const { name, steps } = 'file' in body ? csvPlan(body) : saved!;
    const parameters = 'parameters' in body ? body.parameters : {};
    validate(steps, undefined, parameters);
    for (const step of steps) requireTool(specFor(step));
    const files = await pinFiles(user, project, steps, parameters);
    const [first] = Object.values(files);
    const job = await enqueueJob(user, {
      kind: 'workflow', project_id: project, document_id: first.document_id, revision_id: first.revision_id,
      payload: { name, steps, template_id: saved?.id ?? null, version: saved?.version ?? null, parameters, files },
      idempotency_key: key, request_fingerprint: fingerprint,
    });
    return reply.code(202).send(job);
  });
}
