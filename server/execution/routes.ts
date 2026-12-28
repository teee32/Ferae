import { feraeSetting } from '../environment.js';
import { invalid, fileName, taskSpec } from './input.js';
import { enforceExperiment } from '../constraints/enforce.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { inProject } from '../research/science/evidence.js';
import { getProject } from '../access.js';
import { requireUser } from '../auth.js';
import { db, transaction } from '../db.js';
import { HttpError } from '../errors.js';
import { object, oneOf, text, uuid } from '../validation.js';
import { execute, type Binding } from './client.js';

const root = '/api/v1/projects/:project/execution';
const envPath = root + '/environments/:id';
const taskPath = envPath + '/tasks/:task';
const modes = ['workspace', 'container', 'vm'] as const;
const missing = () => new HttpError(404, 'EXECUTION_NOT_FOUND', '未找到科研环境、任务或产物');

async function context(request: FastifyRequest, write = true) {
  const params = object(request.params);
  const user = requireUser(request);
  const project = uuid(params.project).toLowerCase();
  await getProject(user, project, write);
  return { params, user, project };
}

async function binding(request: FastifyRequest, taskRequired = false) {
  const { params, user, project } = await context(request);
  const id = uuid(params.id).toLowerCase();
  const task = taskRequired ? uuid(params.task).toLowerCase() : undefined;
  const { rows } = await db.query<Binding>(`SELECT id,target,directory,mode FROM research_environments
    WHERE id=$1 AND project_id=$2 AND owner_id=$3 AND deleted_at IS NULL
    AND ($4::uuid IS NULL OR EXISTS(SELECT FROM environment_tasks WHERE environment_id=$1 AND id=$4))`,
  [id, project, user.id, task]);
  if (!rows.length) throw missing();
  return { ...rows[0], owner: user.id, task };
}

// The private command path is session-only. It may not borrow a program
// approval or upload unverified measurements as a qualified project version.
// Resolve current access, host, immutable request and policy together. Never
// hold a database connection during delivery or execution.
async function sendInteractive(
  request: FastifyRequest, env: Awaited<ReturnType<typeof binding>>,
  submit?: { id: string; spec: ReturnType<typeof taskSpec> },
) {
  const user = requireUser(request);
  const project = uuid(object(request.params).project);
  const task = submit?.id ?? env.task;
  const spec = await inProject(user, project, true, async ({ client }) => {
    const locked = await client.query(`SELECT e.id FROM research_environments e JOIN projects p ON p.id=e.project_id
      WHERE e.id=$1 AND e.owner_id=$2 AND e.project_id=$3 AND p.status='active' AND e.deleted_at IS NULL
      FOR SHARE OF e`, [env.id, user.id, project]);
    if (!locked.rowCount) throw missing();
    let stored = submit?.spec;
    if (submit) {
      // Identical requests may be re-delivered after an ambiguous disconnect.
      const row = await client.query(`INSERT INTO environment_tasks AS t(id,environment_id,spec) VALUES($1,$2,$3)
        ON CONFLICT(id) DO UPDATE SET id=t.id WHERE t.environment_id=$2 AND t.spec=$3 RETURNING id`,
      [task, env.id, stored]);
      if (!row.rowCount) throw new HttpError(409, 'TASK_CONFLICT', '任务 ID 与已记录输入不一致');
    } else if (task) {
      const { rows } = await client.query('SELECT spec FROM environment_tasks WHERE id=$1 AND environment_id=$2 FOR SHARE', [task,env.id]);
      if (!rows.length) throw missing();
      stored = rows[0].spec;
    }
    const operation = task ? oneOf(stored?.kind, ['submit', 'apply'] as const, 'kind') : 'lab';
    await enforceExperiment(client, project, env.id, operation, false);
    return stored;
  });
  const result = await execute({ ...env, op: spec?.kind ?? 'lab', task, spec });
  await binding(request, !!env.task);
  return result;
}

export async function registerExecution(app: FastifyInstance) {
  app.get(root, async request => {
    const { user, project } = await context(request, false);
    const published = await db.query(`SELECT task_id,name,sha256,a.created_at FROM published_artifacts a
      JOIN environment_tasks t ON t.id=a.task_id JOIN research_environments e ON e.id=t.environment_id
      WHERE e.project_id=$1 ORDER BY a.created_at DESC`, [project]);
    const envs = await db.query(`SELECT id,target,directory,mode,created_at FROM research_environments
      WHERE project_id=$1 AND owner_id=$2 AND deleted_at IS NULL ORDER BY created_at DESC`, [project, user.id]);
    return { environments: envs.rows, published: published.rows, enabled: Boolean(feraeSetting('EXECUTION_SOCKET')) };
  });
  app.get(root + '/catalog', async request => {
    const { user } = await context(request);
    return execute({ op: 'catalog', owner: user.id });
  });
  app.post(root + '/probe', async request => {
    const { user } = await context(request);
    return execute({ op: 'probe', owner: user.id, target: text(object(request.body).target, 'target'), directory: text(object(request.body).directory, 'directory', 511, true) });
  });
  app.post(root + '/environments', async request => {
    const { user, project } = await context(request);
    const body = object(request.body);
    const id = uuid(body.id).toLowerCase();
    const target = text(body.target, 'target');
    const mode = oneOf(body.mode, modes, 'mode');
    const directory = mode === 'workspace' ? text(body.directory, 'directory', 511, true) : '';
    const probe = await execute<{ missing: Record<string, string[]> }>({ op: 'probe', owner: user.id, target, directory });
    if (probe.missing[mode].length) throw new HttpError(409, 'RUNTIME_UNAVAILABLE', probe.missing[mode].join('、'));
    const result = await db.query(`INSERT INTO research_environments AS e(id,project_id,owner_id,target,mode,directory)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(id) DO UPDATE SET id=e.id WHERE
      (e.project_id,e.owner_id,e.target,e.mode,e.directory)=($2,$3,$4,$5,$6) AND e.deleted_at IS NULL RETURNING id`,
    [id, project, user.id, target, mode, directory]);
    if (!result.rowCount) throw new HttpError(409, 'ENVIRONMENT_CONFLICT', '环境 ID 已使用');
    await execute({ op: 'attach', owner: user.id, target, mode, directory, id });
    return { id, target, mode, directory };
  });
  app.get(envPath + '/tasks', async request => {
    const env = await binding(request);
    const tasks = await db.query(`SELECT id,spec->>'kind' AS kind,spec->'manifest' AS manifest,created_at
      FROM environment_tasks WHERE environment_id=$1 ORDER BY created_at DESC LIMIT 100`, [env.id]);
    return { items: tasks.rows };
  });
  app.post(envPath + '/actions/:action', async request => {
    const env = await binding(request);
    const op = oneOf(object(request.params).action, ['attach','lab','stopLab','stop','release','delete'], 'action');
    if (op === 'lab') return sendInteractive(request, env);
    const confirm = op === 'delete' ? uuid(object(request.body).confirm) : undefined;
    if (op === 'delete' && confirm !== env.id) throw invalid();
    const result = await execute({ ...env, op, confirm });
    if (op === 'attach') {
      // Do not return a private manifest after revocation.
      await binding(request);
    }
    if (op === 'delete') {
      // Keep only ID tombstones for replay protection and published copies.
      // Commands, manifest history and uploaded private inputs go away together.
      await transaction(async client => {
        await client.query("UPDATE research_environments SET deleted_at=now(),directory='',target='' WHERE id=$1", [env.id]);
        await client.query("UPDATE environment_tasks SET spec='{}'::jsonb WHERE environment_id=$1", [env.id]);
      });
    }
    return result;
  });
  app.post(envPath + '/tasks', async request => {
    const env = await binding(request);
    const task = uuid(object(request.body).id).toLowerCase();
    const spec = taskSpec(request.body, env.mode);
    return { ...await sendInteractive(request, env, { id: task, spec }), id: task };
  });
  async function taskInfo(request: FastifyRequest, op: 'status' | 'cancel') {
    const result = await execute({ ...await binding(request, true), op });
    // A remote call can outlive a membership or an environment binding.
    await binding(request, true);
    return result;
  }
  app.get(taskPath, request => taskInfo(request, 'status'));
  app.post(taskPath + '/cancel', request => taskInfo(request, 'cancel'));
  app.post(taskPath + '/retry', async request => sendInteractive(request, await binding(request, true)));
  async function fetchArtifact(request: FastifyRequest) {
    const env = await binding(request, true);
    const name = fileName(object(request.params).name);
    const result = await execute<{ content: string; sha256: string }>({ ...env, op: 'fetch', name });
    const bytes = Buffer.from(result.content, 'base64');
    if (bytes.length > 8388608 || createHash('sha256').update(bytes).digest('hex') !== result.sha256) throw invalid();
    await binding(request, true);
    return { name, bytes, sha256: result.sha256, task: env.task, environment: env.id };
  }
  app.get(taskPath + '/artifacts/:name', async (request, reply) => {
    const { name, bytes } = await fetchArtifact(request);
    return reply.header('Content-Disposition', 'attachment; filename="' + name + '"').type('application/octet-stream').send(bytes);
  });
  app.post(taskPath + '/artifacts/:name/publish', async request => {
    const { task, name, bytes, sha256, environment } = await fetchArtifact(request);
    const { user, project } = await context(request);
    return inProject(user, project, true, async ({ client }) => {
      const row = await client.query(`INSERT INTO published_artifacts AS a(task_id,name,content,sha256)
        SELECT t.id,$2,$3,$4 FROM environment_tasks t JOIN research_environments e ON e.id=t.environment_id
          WHERE t.id=$1 AND e.owner_id=$5 AND e.project_id=$6 AND e.deleted_at IS NULL
            AND EXISTS (SELECT FROM projects WHERE id=$6 AND status='active') FOR SHARE OF e
        ON CONFLICT(task_id,name) DO UPDATE SET name=a.name WHERE a.sha256=$4 RETURNING task_id,name,sha256`,
      [task, name, bytes, sha256, user.id, project]);
      if (!row.rowCount) throw new HttpError(409, 'PUBLICATION_CONFLICT', '环境已删除或已发布的产物内容已更改');
      const { rows } = await client.query(`SELECT spec->>'kind' AS kind FROM environment_tasks
        WHERE id=$1 AND environment_id=$2 FOR SHARE`, [task,environment]);
      const operation = oneOf(rows[0]?.kind, ['submit', 'apply'] as const, 'kind');
      await enforceExperiment(client, project, environment, operation, true);
      return row.rows[0];
    });
  });
  app.get(root + '/published/:task/:name', async (request, reply) => {
    const { user, params, project } = await context(request, false);
    const name = fileName(params.name);
    const { rows } = await inProject(user, project, false, ({ client }) => client.query(`SELECT content FROM published_artifacts a JOIN environment_tasks t ON t.id=a.task_id
      JOIN research_environments e ON e.id=t.environment_id WHERE e.project_id=$1 AND a.task_id=$2 AND a.name=$3`,
    [project, uuid(params.task), name]));
    if (!rows.length) throw missing();
    return reply.header('Content-Disposition', 'attachment; filename="' + name + '"').type('application/octet-stream').send(rows[0].content);
  });
}
