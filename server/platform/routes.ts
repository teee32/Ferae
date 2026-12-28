import { feraeSetting } from '../environment.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProject } from '../access.js';
import { array, bool, id, integer, obj, str, timestamp, type ContractMap } from '../api-schema.js';
import { requireUser } from '../auth.js';
import { researchContracts } from '../research/contracts.js';
import { availableExecutors } from '../runs/bindings.js';
import type { Executor } from '../runs/executor.js';
import { uuid } from '../validation.js';
import { builtinOptions } from './builtins.js';
import { modelOptions } from './models.js';
import { withAgentRun, registerAgentGroups, startAgentWorker } from './orchestration/index.js';
import { parse, skillRequest, skillSelection } from './orchestration/policy.js';
import { programOptions } from './programs.js';
import { readingHost } from './reading.js';
import { previewSkill, skillOptions } from './skills.js';

const option = obj({ tool: str, version: str, environment: str, output_kind: str, installation_id: id,
  package_id: id, grant_revision: integer,
  description: str, inputs: array(str), outputs: array(str), stdio: bool },
['tool','version','environment','output_kind','description','inputs','outputs']);
const model = obj({ id, revision_id: id, name: str, model: str, tools: bool }, ['id','revision_id','name','model']);
const skill = z.toJSONSchema(skillRequest.omit({ arguments: true }).extend({
  slug: z.string(), description: z.string(),
}), { target: 'openapi-3.0' });
const receipt = obj({ exit_code: integer, stdout: str, stderr: str, execution_ms: integer, runtime: str,
  dependencies: array(obj({ name: str, version: str, path: str, sha256: str })), digest: str, version: { ...str, nullable: true },
  inputs: array(obj({ name: str, version_id: id, sha256: str })),
  mcp: obj({ catalog_digest: str, tools: array(obj()), unsupported: array(str), text: str, error: str }) },
['exit_code','stdout','stderr','execution_ms','dependencies','digest','runtime','inputs']);
export const platformContracts: ContractMap = {
  'GET /projects/:projectId/agent-options': {
    summary: 'Discover available model grants and project-bound tools',
    response: { 200: obj({ tools: array(option), models: array(model), skills: array(skill) }, ['tools','models']) },
  },
  'POST /projects/:projectId/agent-skill-preview': {
    summary: 'Preview the exact inert text of a user-selected skill and pin its digest',
    body: z.toJSONSchema(skillRequest, { target: 'openapi-3.0' }),
    response: { 200: z.toJSONSchema(z.strictObject({
      selection: skillSelection, qualified: z.string(), text: z.string(),
    }), { target: 'openapi-3.0' }) },
  },
  'GET /agent-runs/:id/steps': researchContracts['GET /jobs/:id/steps'],
  'GET /agent-runs/:id/execution': {
    summary: 'List private plugin receipts and output version IDs for one agent task',
    response: { 200: obj({
      items: array(obj({ tool: str, environment: str, attempt: integer, package_id: id, installation_id: id,
        grant_revision: integer, report: receipt, created_at: timestamp },
      ['tool','environment','attempt','package_id','installation_id','grant_revision','report','created_at'])),
      outputs: array(obj({ name: str, version_id: id }, ['name','version_id'])),
    }, ['items','outputs']) },
  },
};

export async function registerPlatform(app: FastifyInstance, executors: readonly Executor[], worker: boolean) {
  const host = readingHost(executors);
  await registerAgentGroups(app, host);
  if (worker) {
    let stop: (() => Promise<void>) | undefined;
    app.addHook('onReady', async () => {
      stop = startAgentWorker(host, { concurrency: Number(feraeSetting('AGENT_CONCURRENCY') ?? 4) });
    });
    app.addHook('preClose', async () => { await stop?.(); });
  }
  app.get<{ Params: { projectId: string } }>('/api/v1/projects/:projectId/agent-options', async req => {
    const user = requireUser(req);
    const project = await getProject(user, uuid(req.params.projectId));
    if (!project.can_write) return { tools: [], models: [] };
    const [models, programs, skills, available] = await Promise.all([
      modelOptions(user), programOptions(user, project.id), skillOptions(user),
      availableExecutors(executors.filter(e => !e.binding), user.id, project.id),
    ]);
    return { models, tools: [...builtinOptions(available), ...programs], ...(skills.length && { skills }) };
  });
  app.post<{ Params: { projectId: string } }>('/api/v1/projects/:projectId/agent-skill-preview', async (req, reply) => {
    const user = requireUser(req);
    await getProject(user, uuid(req.params.projectId), true);
    reply.header('Cache-Control', 'private, no-store');
    return previewSkill(user, parse(skillRequest, req.body));
  });
  type ById = { Params: { id: string } };
  app.get<ById>('/api/v1/agent-runs/:id/steps', async req => {
    const run = uuid(req.params.id);
    return withAgentRun(requireUser(req), run, async client => {
      const steps = await client.query(`SELECT seq,attempt,kind,tool,status,reason_code,pins,input,input_digest,output,evidence,
        reserved,usage,started_at,finished_at FROM task_steps WHERE job_id=$1 ORDER BY seq,attempt`, [run]);
      return { items: steps.rows };
    });
  });
  app.get<ById>('/api/v1/agent-runs/:id/execution', async req => {
    const run = uuid(req.params.id);
    return withAgentRun(requireUser(req), run, async client => {
      const items = await client.query(`SELECT attempt,tool,environment,installation_id,package_id,grant_revision,report,created_at
        FROM plugin_execution_receipts WHERE job_id=$1 ORDER BY attempt`, [run]);
      const outputs = await client.query('SELECT name,version_id FROM agent_outputs WHERE job_id=$1 ORDER BY name', [run]);
      return { items: items.rows, outputs: outputs.rows };
    });
  });
}
