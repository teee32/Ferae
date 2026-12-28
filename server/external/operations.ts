import { z } from 'zod';
import { getProject } from '../access.js';
import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { loadHandoff } from '../handoff/routes.js';
import { cancelOwnedJob } from '../research/jobs.js';
import { inProject } from '../research/science/evidence.js';
import { validTaskJson } from '../research/task-json.js';
import { canonicalJson, digest } from '../research/text.js';
import type { Executor } from '../runs/executor.js';
import { readRun, submitRun } from '../runs/store.js';
import { beginUpload, chunks, completeVersion, discardDrafts, insertChunk, readVersion } from '../runs/versions.js';
import { audit, availableTools, type Principal, type Source } from './clients.js';
import { assertOperation, checkClientExpiry, denied, lockExternalGrant, matchesTool, readableRule, requireExternalClient, type ExternalScope, type Grant } from './guard.js';
import { operations, pageSize, publishLimit, type Call } from './schemas.js';

const invalid = () => new HttpError(400, 'external_invalid_input', '请核对外部操作名称和参数');
const envelope = z.strictObject({ name: z.string().max(80), arguments: z.record(z.string(), z.unknown()) });
const key = (grant: Grant, value: string) => 'external:' + grant.id + ':' + value;

async function versionPage({ user, grant }: Principal, id: string, offset: number) {
  // An output must actually belong to this client. Project-level access of
  // its human issuer is deliberately insufficient here.
  if (!grant.version_ids.includes(id)) {
    const own = await db.query(`SELECT 1 FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
      LEFT JOIN executor_runs x ON x.job_id=v.run_id
      WHERE v.id=$1 AND a.project_id=$2 AND v.sealed_at IS NOT NULL
        AND (v.external_client_id=$3 OR x.external_client_id=$3)`, [id, grant.project_id, grant.id]);
    if (!own.rowCount) throw denied();
  }
  const row = await readVersion(user, id);
  if (row.project_id !== grant.project_id) throw denied();
  if (offset > row.byte_size) throw invalid();
  const end = Math.min(row.byte_size, offset + pageSize);
  const data = [];
  for await (const chunk of chunks(row, user, undefined, offset, end - 1)) data.push(chunk);
  return {
    version_id: row.id, artifact_id: row.artifact_id, kind: row.kind, sha256: row.sha256, byte_size: row.byte_size,
    offset, next_offset: end < row.byte_size ? end : null, data_base64: Buffer.concat(data).toString('base64'),
  };
}

async function publish({ user, grant }: Principal, args: Extract<Call, { name: 'publish_file' }>['arguments']) {
  const { data_base64, input_version_ids, kind, idempotency_key } = args;
  const bytes = Buffer.from(data_base64, 'base64');
  if (bytes.length > publishLimit || bytes.toString('base64') !== data_base64) throw invalid();
  const sha256 = digest(bytes);
  const target = { project_id: grant.project_id, kind, input_version_ids };
  const draft = await beginUpload(user, { ...target, byte_size: bytes.length, sha256 }, key(grant, idempotency_key), grant.id);
  try {
    if (bytes.length && !draft.sealed_at) {
      // This bounded upload always fits one ordinary 8 MiB work chunk.
      await inProject(user, grant.project_id, true, async ({ client }) => {
        await requireExternalClient(client, grant.id, user.id, grant.project_id, 'file.publish', target);
        const locked = (await client.query('SELECT sealed_at FROM work_versions WHERE id=$1 AND external_client_id=$2 FOR UPDATE',
          [draft.id, grant.id])).rows[0];
        if (!locked) throw denied();
        if (!locked.sealed_at) await insertChunk(client, draft.id, 0, sha256, bytes);
      });
    }
    const row = await completeVersion(user, draft.id, grant.id);
    return { version_id: row.id, artifact_id: row.artifact_id, kind, byte_size: row.byte_size, sha256 };
  } catch (error) {
    // A rejected delegated one-shot upload has no resumable client. Do not
    // exhaust the issuer’s quota or touch a concurrently sealed/manual upload.
    if (!draft.sealed_at && error instanceof HttpError && [403, 404, 422].includes(error.statusCode)) {
      await transaction(async client => {
        const own = await client.query(`SELECT v.id FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
          WHERE v.id=$1 AND v.author_id=$2 AND v.external_client_id=$3 AND a.project_id=$4
            AND v.run_id IS NULL AND v.sealed_at IS NULL FOR UPDATE OF v`, [draft.id, user.id, grant.id, grant.project_id]);
        if (own.rowCount) await discardDrafts(client, 'user', draft.id, user.id);
      });
    }
    throw error;
  }
}

async function pinned(grant: Grant) {
  if (!grant.scopes.includes('file.read')) return [];
  const versions = await db.query<{ version_id: string; artifact_id: string; kind: string; sha256: string; byte_size: number }>(
    `SELECT v.id AS version_id,v.artifact_id,a.kind,v.sha256,v.byte_size::float8 AS byte_size FROM work_versions v
      JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL ORDER BY v.sealed_at DESC,v.id`,
    [grant.project_id, grant.version_ids]);
  return versions.rows;
}

async function runStatus({ user, grant }: Principal, id: string, cancel: boolean) {
  await inProject(user, grant.project_id, true, async ({ client }) => {
    const own = await client.query(`SELECT j.id FROM executor_runs x JOIN research_jobs j ON j.id=x.job_id
      WHERE x.job_id=$1 AND x.external_client_id=$2 AND j.user_id=$3 AND j.project_id=$4` +
      (cancel ? ' FOR UPDATE OF j' : ''), [id, grant.id, user.id, grant.project_id]);
    if (!own.rowCount) throw denied();
    if (cancel) {
      await requireExternalClient(client, grant.id, user.id, grant.project_id, 'run.cancel');
      await cancelOwnedJob(client, user.id, id);
      // Closing an attempt can block even while the grant row stays locked.
      await checkClientExpiry(client, grant.id);
    }
  });
  const run = await readRun(user, id);
  return grant.scopes.includes('run.read') ? run : { id: run.id, status: run.status };
}

async function dispatch(actor: Principal, call: Call, executors: readonly Executor[]) {
  const { user, grant } = actor;
  const project = grant.project_id;
  const scope = operations[call.name].scope;
  const inputs = grant.scopes.includes('file.read') ? grant.version_ids : [];
  const access = {
    client_id: grant.id, version_ids: inputs,
    authorize: (client: PoolClient) => requireExternalClient(client, grant.id, user.id, project, scope),
  };
  switch (call.name) {
    case 'list_workflows': {
      const { listDelegated } = await import('./workflows.js');
      return listDelegated(actor);
    }
    case 'run_workflow': {
      const { launchDelegated } = await import('./workflows.js');
      const {idempotency_key,...body}=call.arguments;
      return launchDelegated(actor,body,key(grant,idempotency_key),executors);
    }
    case 'get_workflow':
    case 'cancel_workflow': {
      const { delegatedStatus } = await import('./workflows.js');
      return delegatedStatus(actor,call.arguments.run_id,call.name==='cancel_workflow');
    }
    case 'project_info': {
      const { id, title, goal, status } = await getProject(user, project);
      return { id, title, goal, status };
    }
    case 'list_versions': return { items: await pinned(grant) };
    case 'read_version': return versionPage(actor, call.arguments.version_id, call.arguments.offset ?? 0);
    case 'propose_edit': {
      const {suggestEdit}=await import('./edits.js');
      return suggestEdit(actor,call.arguments);
    }
    case 'get_edit': {
      const {editStatus}=await import('./edits.js');
      return editStatus(actor,call.arguments.proposal_id);
    }
    case 'publish_file': return publish(actor, call.arguments);
    case 'list_tools': return {
      items: (await availableTools(executors, user.id, project)).filter(tool => matchesTool(grant.tools, tool)),
      output_kinds: grant.output_kinds, client_requires_approval: grant.scopes.includes('approval.request'),
    };
    case 'submit_run': {
      const { idempotency_key, ...body } = call.arguments;
      const run = await submitRun(user, { ...body, project_id: project }, key(grant, idempotency_key), executors,
        { externalClientId: grant.id });
      return grant.scopes.includes('run.read') ? run : { id: run.id, status: run.status };
    }
    case 'request_approval': {
      const { requestApproval } = await import('../constraints/approvals.js');
      return requestApproval(user, project, call.arguments, grant.id);
    }
    case 'get_approval': {
      const { getApproval } = await import('../constraints/approvals.js');
      return getApproval(user, project, call.arguments.approval_id, grant.id);
    }
    case 'get_run':
    case 'cancel_run': return runStatus(actor, call.arguments.run_id, call.name === 'cancel_run');
    case 'search_knowledge': {
      const { searchKnowledge } = await import('../knowledge/service.js');
      return searchKnowledge(user, project, call.arguments, access);
    }
    case 'propose_knowledge': {
      const { proposeKnowledge } = await import('../knowledge/service.js');
      return proposeKnowledge(user, project, call.arguments, access);
    }
    case 'list_constraints': {
      const { listConstraints } = await import('../constraints/service.js');
      const { items } = await listConstraints(user, project, true);
      const artifacts = new Set((await pinned(grant)).map(v => v.artifact_id));
      return { items: items.map(({ constraint_id, revision, title, rule }) => {
        if (!readableRule(rule, inputs, artifacts))
          return { constraint_id, revision, title: '受限文件约束', redacted: true };
        return { constraint_id, revision, title, rule };
      }) };
    }
    case 'propose_constraint': {
      const { proposeConstraint } = await import('../constraints/service.js');
      return proposeConstraint(user, project, call.arguments, grant.id);
    }
    case 'read_handoff': {
      const row = await inProject(user, project, false, state => loadHandoff(state, call.arguments.version));
      return { ...row, selected: row.selected.filter(v => inputs.includes(v.version_id)) };
    }
  }
}

function parseCall(value: unknown, grant: Grant): Call {
  if (!validTaskJson(value)) throw invalid();
  const parsed = envelope.safeParse(value);
  if (!parsed.success) throw invalid();
  const { name, arguments: args } = parsed.data;
  if (!Object.hasOwn(operations, name)) throw denied();
  const def = operations[name as keyof typeof operations];
  if (!grant.scopes.includes(def.scope)) throw denied();
  const result = def.input.safeParse(args);
  if (!result.success) throw invalid();
  return { name, arguments: result.data } as Call;
}

function targetId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return;
  for (const key of ['id', 'version_id', 'entry_id', 'constraint_id']) {
    const target = (result as Record<string, unknown>)[key];
    if (typeof target === 'string' && z.uuid().safeParse(target).success) return target;
  }
}

const writes = new Set<ExternalScope>(['run.submit', 'run.cancel', 'file.publish','file.propose', 'knowledge.propose', 'constraint.propose', 'approval.request','workflow.run']);

/** The only operation entry for both transports. Audit digests, never bearer
 * tokens, opaque file bytes, knowledge text, parameters or model responses. */
export async function invokeExternal(actor: Principal, source: Source, body: unknown, executors: readonly Executor[]) {
  const { user, grant } = actor;
  let operation = 'invalid';
  const details: { hash?: string; inputs?: string[]; target?: string } = {};
  try {
    if (body && typeof body === 'object' && 'name' in body && typeof body.name === 'string' && Object.hasOwn(operations, body.name))
      operation = body.name;
    const call = parseCall(body, grant);
    operation = call.name;
    const args = call.arguments;
    const scope = operations[call.name].scope;
    details.hash = digest(canonicalJson(call));
    if ('input_version_ids' in args) details.inputs = args.input_version_ids;
    if ('version_id' in args) details.inputs = [args.version_id];
    if (call.name==='run_workflow') details.inputs=call.arguments.bindings.flatMap(b=>b.kind==='version'?[b.version_id]:[]);
    if (call.name === 'submit_run' || call.name === 'request_approval') assertOperation(grant, 'run.submit', call.arguments);
    if (call.name === 'publish_file') assertOperation(grant, 'file.publish', call.arguments);
    if (writes.has(scope) && !['list_tools','get_edit','get_approval','list_workflows','get_workflow'].includes(call.name))
      await audit(db, grant, source, operation, 'started', details);
    const result = await dispatch(actor, call, executors);
    // No retained authority from an earlier SDK handshake or slow read.
    await inProject(user, grant.project_id, true, async ({ client }) => {
      await lockExternalGrant(client, grant.id, user.id, grant.project_id, scope);
      details.target = targetId(result);
      await audit(client, grant, source, operation, 'ok', details);
      // A grant lock serializes revocation, but an audit write can outlast
      // the grant itself. Roll back the success event before returning data.
      await checkClientExpiry(client, grant.id);
    });
    return result;
  } catch (error) {
    const status = error instanceof HttpError ? error.code : 'failed';
    await audit(db, grant, source, operation, status, details);
    throw error;
  }
}
