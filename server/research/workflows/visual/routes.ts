import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getProject } from '../../../access.js';
import { requireUser } from '../../../auth.js';
import { db } from '../../../db.js';
import { HttpError } from '../../../errors.js';
import type { Executor } from '../../../runs/executor.js';
import { launchDiagram } from './launch.js';
import { assertJobAccess } from '../../jobs.js';
import { parse, templateVersion } from '../definition.js';
import { checkWorkflowFiles } from '../files.js';
import { command, convert, createDiagram, invalid, launch, listingQuery, propose, change, reviseDiagram } from './definition.js';
import { listDiagrams, listMemories, readDiagram, readMemory, saveDiagram, saveMemory, visualJob, type VisualJob } from './store.js';
import { control, decisions } from './control.js';
import { base, memoryBase, runBase } from './contracts.js';

async function scope(request: FastifyRequest) {
  const user = requireUser(request);
  const { projectId: project, id } = parse(z.object({ projectId: z.uuid(), id: z.uuid().optional() }), request.params);
  await getProject(user, project);
  return { user, project, id: id! };
}

export function registerVisualWorkflows(app: FastifyInstance, executors: readonly Executor[]) {
  const root = '/api/v1' + base, memories = '/api/v1' + memoryBase, jobs = '/api/v1' + runBase;
  app.get(root, async request => {
    const { user, project } = await scope(request);
    const templates = await listDiagrams(user, project, parse(listingQuery, request.query));
    // Owner, project, kind and current project access are common to this
    // page. Check every row's file pins and knowledge sources before exposing
    // even its name. Unusual document-bound jobs need the full job check.
    const rows = (await db.query<VisualJob & { progress?: { stage?: string } }>(`SELECT *
      FROM research_jobs WHERE user_id=$1 AND project_id=$2 AND kind='workflow' AND payload ? 'visual'
      ORDER BY created_at DESC LIMIT 20`, [user.id, project])).rows;
    const runs = [];
    for (const j of rows) {
      try {
        if (j.document_id || j.revision_id) await assertJobAccess(user, j);
        else await checkWorkflowFiles(user, j);
        runs.push({ id: j.id, name: j.payload.name, version: j.payload.version, created_at: j.created_at,
          status: j.status, stage: j.progress?.stage ?? j.status });
      } catch (error) {
        if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error;
      }
    }
    if (rows.length) await getProject(user, project);
    return { ...templates, runs };
  });
  app.get(root + '/:id', async request => {
    const { user, project, id } = await scope(request);
    const { version } = parse(z.object({ version: z.coerce.number().pipe(templateVersion).optional() }), request.query);
    return readDiagram(user, project, id, version);
  });
  app.post(root, async (request, reply) => {
    const { user, project } = await scope(request);
    return reply.code(201).send(await saveDiagram(user, project, parse(createDiagram, request.body)));
  });
  app.put(root + '/:id', async request => {
    const { user, project, id } = await scope(request);
    const body = parse(reviseDiagram, request.body);
    const previous = await readDiagram(user, project, id);
    if (body.version !== previous.version) throw new HttpError(409, 'version_conflict', '模板已更新，请重新打开');
    return saveDiagram(user, project, body, previous);
  });
  app.post(root + '/runs', async (request, reply) => {
    const { user, project } = await scope(request);
    const body = parse(launch, request.body);
    const key = parse(z.string().trim().min(1).max(200), request.headers['idempotency-key']);
    const job = await launchDiagram(user,project,body,key,executors);
    return reply.code(202).send(job);
  });
  app.get(jobs, async request => {
    const user = requireUser(request);
    const job = await visualJob(user, parse(z.object({ id: z.uuid() }), request.params).id);
    return { job, decisions: await decisions(job) };
  });
  app.post(jobs, async request => {
    const user = requireUser(request);
    const job = await visualJob(user, parse(z.object({ id: z.uuid() }), request.params).id);
    await control(user, job, parse(command, request.body));
    return visualJob(user, job.id);
  });
  app.get(memories, async request => {
    const { user, project } = await scope(request);
    return listMemories(user, project, parse(listingQuery, request.query));
  });
  app.post(memories, async (request, reply) => {
    const { user, project } = await scope(request);
    return reply.code(201).send(await saveMemory(user, project, parse(propose, request.body)));
  });
  app.put(memories + '/:id', async request => {
    const { user, project, id } = await scope(request);
    return saveMemory(user, project, parse(change, request.body), id);
  });
  app.post(memories + '/:id/template', async (request, reply) => {
    const { user, project, id } = await scope(request);
    const { version, target_project_id: target, name } = parse(convert, request.body);
    const source = await readMemory(user, project, id, version);
    if (source.state !== 'adopted' || !source.visual) throw invalid('请选择已采纳且包含成功步骤的经验');
    await getProject(user, target);
    return reply.code(201).send(await saveDiagram(user, target, { name, visual: source.visual }));
  });
}
