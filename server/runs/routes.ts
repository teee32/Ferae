import { registerArtifactEdits } from '../edits/artifacts.js';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { getProject, projectReadSql } from '../access.js';
import { resolveRange } from '../byte-range.js';
import { requireUser } from '../auth.js';
import { db, transaction } from '../db.js';
import { HttpError } from '../errors.js';
import { uuid } from '../validation.js';
import { lockWriter, beginUpload, chunks, completeVersion, discardDrafts, readVersion } from './versions.js';
import { listRuns, readRun, submitRun } from './store.js';
import { ExecutorRotation } from './rotation.js';
import { startExecutors, type Executor } from './executor.js';
import { availableExecutors, registerBindings } from './bindings.js';

type ById = { Params: { id: string } };
export async function registerWorkRoutes(app: FastifyInstance, executors: readonly Executor[], onCheckpoint?: (id: string) => void, consume = true) {
  await registerBindings(executors);
  const rotation = new ExecutorRotation(executors);
  app.post('/api/v1/artifact-uploads', async (request, reply) => {
    const row = await beginUpload(requireUser(request), request.body, request.headers['idempotency-key']);
    return reply.code(201).send(row);
  });
  app.get<ById>('/api/v1/artifact-uploads/:id', (request) =>
    readVersion(requireUser(request), request.params.id, true),
  );
  app.post<ById>('/api/v1/artifact-uploads/:id/complete', (request) =>
    completeVersion(requireUser(request), request.params.id),
  );
  app.delete<ById>('/api/v1/artifact-uploads/:id', async (request) => {
    const user = requireUser(request),
      row = await readVersion(user, request.params.id, true);
    if (row.sealed_at) throw new HttpError(409, 'version_sealed', '不能删除已保存版本');
    await transaction((client) => discardDrafts(client, 'user', row.id, user.id));
    return { ok: true };
  });
  registerArtifactEdits(app, async (client, author, project) => {
    const user = await lockWriter(client, author, project);
    return (await getProject(user, project, true, client)).can_manage;
  });
  app.get<ById>('/api/v1/artifact-versions/:id', (request) => readVersion(requireUser(request), request.params.id));
  app.get<ById>('/api/v1/artifact-versions/:id/content', { config: { swagger: { exposeHeadRoute: true } } }, async (request, reply) => {
    const user = requireUser(request),
      row = await readVersion(user, request.params.id);
    const etag = `"${row.sha256}"`;
    reply
      .type('application/octet-stream')
      .header('Content-Disposition', 'attachment')
      .header('Accept-Ranges', 'bytes')
      .header('ETag', etag);
    const range = request.headers.range;
    const selected =
      range && (!request.headers['if-range'] || request.headers['if-range'] === etag)
        ? resolveRange(reply, row.byte_size, range)
        : { start: 0, end: row.byte_size - 1 };
    if (!selected) return reply.send();
    reply.header('Content-Length', selected.end - selected.start + 1);
    // Fastify's automatic HEAD hook zeroes the length of an undefined body.
    return request.method === 'HEAD'
      ? reply.send(Readable.from([]))
      : reply.send(Readable.from(chunks(row, user, request.session!.id, selected.start, selected.end)));
  });
  app.get<ById>('/api/v1/artifacts/:id', async (request) => {
    const user = requireUser(request),
      id = uuid(request.params.id);
    const artifact = (await db.query('SELECT head_id FROM work_artifacts WHERE id=$1 AND head_id IS NOT NULL', [id]))
      .rows[0];
    if (!artifact) throw new HttpError(404, 'artifact_not_found', '找不到产物');
    return readVersion(user, artifact.head_id);
  });
  app.get<ById>('/api/v1/projects/:id/artifacts', async (request) => {
    const user = requireUser(request);
    const projectId = uuid(request.params.id);
    // Read the authorized heads in the same snapshot as the membership check.
    const items = (
      await db.query(
        `SELECT a.id,a.kind,a.head_id,v.sha256,v.byte_size::float8 AS byte_size,v.sealed_at
      FROM work_artifacts a JOIN work_versions v ON v.id=a.head_id JOIN projects p ON p.id=a.project_id
      WHERE p.id=$2 AND p.workspace_id=$3 AND ${projectReadSql('p')} ORDER BY v.sealed_at DESC LIMIT 200`,
        [user.id, projectId, user.workspace_id],
      )
    ).rows;
    if (!items.length) await getProject(user, projectId); // Distinguish an empty project from a 404.
    return { items };
  });
  app.get<{ Querystring: { project_id?: string } }>('/api/v1/run-tools', async (request) => {
    const user = requireUser(request);
    const project = request.query.project_id ? await getProject(user, uuid(request.query.project_id), true) : null;
    const available = await availableExecutors(executors, user.id, project?.id);
    return { items: available.map(({ tool, version, environment }) => ({ tool, version, environment })) };
  });
  app.post('/api/v1/runs', async (request, reply) => {
    const run = await submitRun(
      requireUser(request),
      request.body,
      request.headers['idempotency-key'],
      executors,
      rotation,
    );
    return reply.code(202).send(run);
  });
  app.get<ById>('/api/v1/runs/:id', (request) => readRun(requireUser(request), uuid(request.params.id)));
  app.get<ById & { Querystring: { before?: string } }>('/api/v1/projects/:id/runs', (request) =>
    listRuns(
      requireUser(request),
      uuid(request.params.id),
      request.query.before === undefined ? undefined : uuid(request.query.before),
    ),
  );
  if (consume && executors.length) {
    let stop: (() => Promise<void>) | undefined;
    app.addHook('onReady', async () => {
      stop = startExecutors(executors, rotation, onCheckpoint);
    });
    app.addHook('preClose', async () => {
      await stop?.();
    });
  }
}
