import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProject } from '../access.js';
import { requireUser } from '../auth.js';
import { transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { installation, requirePlugins } from '../plugins/store.js';
import { cancelOwnedJob } from '../research/jobs.js';
import { validTaskJson } from '../research/task-json.js';
import { canonicalJson, digest } from '../research/text.js';
import { availableExecutors } from '../runs/bindings.js';
import type { Executor } from '../runs/executor.js';
import { readRun, submitRun } from '../runs/store.js';
import { lockWriter, readVersion } from '../runs/versions.js';
import type { User } from '../types.js';
import { text, uuid } from '../validation.js';
import { bundledTools, denied, observeProgram, permitted, programBindings, submitProgram } from './frontend-programs.js';
import { readingHost } from './reading.js';
import { pluginDenied, verifyFrontendGrant } from './plugin-grants.js';
import { asText, missingVersion, pinnedVersion, publishBytes, textLimit, versionBytes } from './versions.js';

const identifier = z.uuid().toLowerCase();
const identity = z.strictObject({
  id: identifier, package_id: identifier, grant_revision: z.int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type Identity = z.infer<typeof identity>;
const scope = { kind: z.string().max(64), base_id: identifier.nullable(), input_version_ids: z.array(identifier).max(64) };
const name = z.string().min(1).max(100);
const envelope = identity.extend({ request: z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('read'), version_id: identifier }),
  z.strictObject({ op: z.literal('save'), ...scope, text: z.string().min(1).max(textLimit) }),
  z.strictObject({ op: z.literal('run'), ...scope, tool: name, version: name, environment: name }),
  z.strictObject({ op: z.literal('task'), run_id: identifier }),
  z.strictObject({ op: z.literal('cancel'), run_id: identifier }),
]) });
async function current(user: User, project: string, id: string, executors: readonly Executor[], pin?: Identity, client?: PoolClient, status = false) {
  requirePlugins(user);
  const record = await getProject(user, project, false, client);
  const i = await installation(user, id, client);
  const frontend = i.permissions.frontend, domain = i.model.domain;
  if (i.state !== 'enabled' || !i.permissions.domain || !domain || !frontend) throw pluginDenied();
  const checked = { id: i.id, package_id: i.package_id, grant_revision: i.grant_revision, sha256: frontend.sha256 };
  if (pin && canonicalJson(checked) !== canonicalJson(pin)) throw pluginDenied();
  const { names, granted } = bundledTools(i);
  const candidates = executors.filter(e => record.can_write && frontend.tools.includes(e.tool) && !names.has(e.tool));
  const tools = (await availableExecutors(candidates, user.id, project, client))
    .map(({ tool, environment, version }) => ({ tool, environment, version }));
  // Never run a capability probe under a database lock. Program admission and
  // each subsequent dispatch use the pinned, project-specific execution grant.
  if (!client && record.can_write) tools.push(...await programBindings(user, project, i, granted));
  if (domain.tools.some(t => t.required && !tools.some(e => e.tool === t.name) &&
      !(client && record.can_write && granted.has(t.name)))) throw denied();
  return { ...checked, can_write: record.can_write, slug: i.slug, version: i.model.version ?? i.digest.slice(0, 12),
    inputs: domain.inputs, outputs: domain.outputs, tools, source: status ? undefined : await verifyFrontendGrant(i, frontend) };
}

export function registerFrontend(app: FastifyInstance, executors: readonly Executor[]) {
  const host = readingHost(executors);
  type Params = { Params: { projectId: string; id: string } };
  const path = '/api/v1/projects/:projectId/plugins/:id/frontend';
  app.get<Params>(path, async req => current(requireUser(req), uuid(req.params.projectId).toLowerCase(), uuid(req.params.id).toLowerCase(), executors));
  app.get<Params & { Querystring: { access?: string } }>(path + '/status', async req => {
    const { id, package_id, grant_revision, sha256, can_write } =
      await current(requireUser(req), uuid(req.params.projectId).toLowerCase(), uuid(req.params.id).toLowerCase(), executors, undefined, undefined, true);
    // Original callers forward the entire response as the strict /invoke identity.
    // Keep mutable project permissions out of that identity and out of the default response.
    return { id, package_id, grant_revision, sha256, ...(req.query.access === '1' && { can_write }) };
  });
  app.post<Params>(path + '/invoke', async req => {
    const user = requireUser(req), project = uuid(req.params.projectId).toLowerCase(), id = uuid(req.params.id).toLowerCase();
    requirePlugins(user);
    const input = envelope.safeParse(req.body);
    if (!input.success || !validTaskJson(input.data)) throw new HttpError(400, 'invalid_plugin_call', '无效的界面请求');
    const { request, ...pin } = input.data;
    if (id !== pin.id) throw denied();
    const check = (client: PoolClient) => current(user, project, id, executors, pin, client);
    if (request.op === 'run') {
      const i = await installation(user, id);
      if (bundledTools(i).names.has(request.tool)) {
        const { tools } = await current(user, project, id, executors, pin);
        if (!tools.some(e => e.tool === request.tool && e.version === request.version && e.environment === request.environment)) {
          throw denied();
        }
        return submitProgram(host, user, project, pin, request, req.headers['idempotency-key'], check);
      }
      const base = request.base_id && await readVersion(user, request.base_id);
      if (base && (base.project_id !== project || base.kind !== request.kind)) throw missingVersion();
      const run = await submitRun(user, { ...request, project_id: project, artifact_id: base ? base.artifact_id : null,
        expected_version_id: request.base_id }, req.headers['idempotency-key'], executors, {
        pin,
        async authorize(client) {
          const { tools, inputs, outputs } = await check(client);
          if (!tools.some(e => e.tool === request.tool && e.version === request.version && e.environment === request.environment)) {
            throw denied();
          }
          permitted(request.kind, outputs);
          for (const input of request.input_version_ids) permitted((await pinnedVersion(client, project, input)).kind, inputs);
        },
      });
      return { run };
    }
    if (request.op === 'task' || request.op === 'cancel') {
      const program = await observeProgram(host, user, project, pin, request.run_id, request.op === 'cancel', check);
      if (program) return program;
      await transaction(async client => {
        if (request.op === 'cancel') await lockWriter(client, user.id, project);
        const owned = await client.query(`SELECT j.id FROM plugin_frontend_runs f JOIN research_jobs j ON j.id=f.job_id
          WHERE j.id=$1 AND j.user_id=$2 AND j.project_id=$3 AND f.installation_id=$4 AND f.package_id=$5
          AND f.grant_revision=$6 AND f.sha256=$7 FOR UPDATE OF j`,
        [request.run_id, user.id, project, id, pin.package_id, pin.grant_revision, pin.sha256]);
        if (!owned.rowCount) throw denied();
        await check(client);
        if (request.op === 'cancel') await cancelOwnedJob(client, user.id, request.run_id);
      });
      return { run: await readRun(user, request.run_id) };
    }
    return transaction(async client => {
      if (request.op === 'save') await lockWriter(client, user.id, project);
      const { inputs, outputs } = await check(client);
      if (request.op === 'read') {
        const version = await pinnedVersion(client, project, request.version_id, null);
        permitted(version.kind, inputs);
        return { version, text: asText(await versionBytes(client, version)) };
      }
      permitted(request.kind, outputs);
      const bytes = Buffer.from(request.text);
      if (bytes.length > textLimit) throw new HttpError(413, 'version_too_large', '编辑器单份文本上限 512 KiB');
      const key = digest(canonicalJson([project, id, pin.grant_revision, text(req.headers['idempotency-key'], 'Idempotency-Key')]));
      const hash = digest(canonicalJson(input.data));
      await client.query('SELECT pg_advisory_xact_lock(7631051,hashtext($1))', [key]);
      const previous = (await client.query(
        'SELECT id,request_hash FROM work_versions WHERE author_id=$1 AND request_key=$2', [user.id, key],
      )).rows[0];
      if (previous) {
        if (previous.request_hash !== hash) throw new HttpError(409, 'idempotency_conflict', '重复请求的内容不同');
        return { version: await pinnedVersion(client, project, previous.id) };
      }
      for (const input of request.input_version_ids) permitted((await pinnedVersion(client, project, input)).kind, inputs);
      const base = request.base_id ? await pinnedVersion(client, project, request.base_id) : null;
      if (base) {
        if (base.kind !== request.kind) throw missingVersion();
        permitted(base.kind, inputs);
      }
      const version = await publishBytes(client, user.id, { project_id: project, kind: request.kind,
        input_version_ids: request.input_version_ids, expected_version_id: request.base_id,
        artifact_id: base?.artifact_id ?? null }, bytes, { key, hash });
      return { version };
    });
  });
}
