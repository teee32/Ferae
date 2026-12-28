import type { PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { digest } from '../research/text.js';
import type { Target } from '../runs/versions.js';
import type { Revision } from './service.js';
import { applies, evaluate, type Evidence, type Rule } from './rules.js';
import { jsonEvidence } from './evidence.js';

export type ValidationInput = {
  inputs: readonly Buffer[];
  output: Buffer;
};
export type ResultValidator = (evidence: ValidationInput) => Record<string, unknown> | undefined;
const validators = new Map<string, ResultValidator>();

/** Installed by trusted host code before starting the worker. Use immutable,
 * versioned names. Validators must be deterministic, synchronous and local. */
export function registerResultValidator(id: string, validator: ResultValidator) {
  if (validators.has(id) || !/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/.test(id))
    throw new Error('Invalid or duplicate validator');
  validators.set(id, validator);
}

type Operation = Target & { tool?: string; environment?: string };
type Check = Pick<Revision, 'constraint_id' | 'revision' | 'rule'>;

async function evidenceFor(client: PoolClient, target: Operation, outputId: string | undefined, rules: Rule[]) {
  const needResults =
    outputId &&
    rules.some(({ check }) => check.type === 'validate' || ('from' in check && check.from.source === 'result'));
  const needOld = outputId && rules.some(({ check }) => check.type === 'protect' && check.field);
  const ids = new Set<string>();
  if (needResults) for (const id of target.input_version_ids) ids.add(id);
  for (const { check } of rules) {
    if ('from' in check && check.from.source === 'input') {
      const id = target.input_version_ids[check.from.index];
      if (id) ids.add(id);
    }
  }
  if (needOld && target.expected_version_id) ids.add(target.expected_version_id);
  if (outputId && (needResults || needOld)) ids.add(outputId);
  const files = new Map<string, Buffer>();
  if (ids.size) {
    // Bound the total bytes before loading any chunks. Evidence is always
    // reconstructed from versions, never a caller-supplied validation flag.
    const versions = await client.query<{ id: string; sha256: string; size: number }>(
      `
      SELECT v.id,v.sha256,v.byte_size::float8 AS size FROM work_versions v
      JOIN work_artifacts a ON a.id=v.artifact_id
      WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND (v.sealed_at IS NOT NULL OR v.id=$3)`,
      [target.project_id, [...ids], outputId],
    );
    if (versions.rows.reduce((sum, v) => sum + v.size, 0) <= 8 * 1024 * 1024) {
      const chunks = await client.query<{ version_id: string; content: Buffer }>(
        `SELECT version_id,content FROM work_chunks
        WHERE version_id=ANY($1::uuid[]) ORDER BY version_id,ordinal`,
        [versions.rows.map((v) => v.id)],
      );
      for (const v of versions.rows) {
        const bytes = Buffer.concat(chunks.rows.filter((c) => c.version_id === v.id).map((c) => c.content));
        if (v.size === bytes.length && digest(bytes) === v.sha256) files.set(v.id, bytes);
      }
    }
  }
  const output = outputId ? files.get(outputId) : undefined;
  const inputs = target.input_version_ids.map((id) => files.get(id));
  const verified = new Map<string, Record<string, unknown> | undefined>();
  const decoded = new Map<Buffer, unknown>();
  function json(bytes?: Buffer) {
    if (!bytes) return;
    if (!decoded.has(bytes)) decoded.set(bytes, jsonEvidence(bytes));
    return decoded.get(bytes);
  }
  const evidence: Evidence = {
    input: (index) => json(inputs[index]),
    previous: needOld && target.expected_version_id ? json(files.get(target.expected_version_id)) : undefined,
    output: needOld ? json(output) : undefined,
    verified(name) {
      if (!output || inputs.some((b) => !b)) return;
      if (!verified.has(name)) {
        const validator = validators.get(name);
        try {
          verified.set(
            name,
            validator?.({ inputs: inputs.map((b) => Buffer.from(b!)), output: Buffer.from(output) }),
          );
        } catch {
          verified.set(name, undefined);
        }
      }
      return verified.get(name);
    },
  };
  return evidence;
}

async function activeRules(client: PoolClient, project: string) {
  await client.query('SELECT pg_advisory_xact_lock_shared(7631043,hashtext($1::uuid::text))', [project]);
  const active = await client.query<Check>(
    `SELECT constraint_id,revision,rule FROM constraint_revisions
    WHERE project_id=$1 AND status='active' ORDER BY constraint_id`,
    [project],
  );
  return active.rows;
}

function requireEvidence(result: ReturnType<typeof evaluate>, publishing: boolean) {
  if (result === 'violation') throw new HttpError(422, 'constraint_violation', '操作不符合当前项目约束，未发布');
  if (result === 'unverified' || (result === 'deferred' && publishing))
    throw new HttpError(422, 'constraint_unverified', '缺少可核验的证据，结果不能正式通过');
}

/** A human-owned interactive command has no immutable input versions,
 * trusted result validator or run approval. A personal experiment can
 * remain private if publication is forbidden. Never certify its snapshot. */
export async function enforceExperiment(
  client: PoolClient, project: string, environment: string, operation: 'apply' | 'submit' | 'lab', publishing: boolean,
) {
  const action = {
    kind: 'environment-snapshot', tool: 'linux.' + operation, environment,
    artifact_id: null, input_version_ids: [], automated: false, publishing,
  };
  const unavailable: Evidence = {
    input: () => undefined, verified: () => undefined, previous: undefined, output: undefined,
  };
  for (const { rule: { scope, check } } of await activeRules(client, project)) {
    if (!applies(scope, action)) continue;
    if (!publishing && check.type === 'forbid' && check.operation === 'publish') continue;
    if (check.type === 'approval')
      throw new HttpError(403, 'approval_required', '此操作需要执行许可，请使用已注册的项目工具');
    requireEvidence(evaluate(check, action, unavailable), publishing);
  }
}

/** Call after the account / membership locks. Keep the shared lock through
 * publication. A second statement observes newly activated rules after a wait. */
export async function enforceConstraints(
  client: PoolClient,
  target: Operation,
  automated: boolean,
  outputId?: string,
  mode: 'operation' | 'evidence' | 'planning' = 'operation',
) {
  const active = await activeRules(client, target.project_id);
  const action = { ...target, automated, publishing: !!outputId };
  // Rechecking immutable evidence does not execute the old operation, spend
  // another approval or change the original receipt.
  const applicable = active.filter(
    (r) =>
      applies(r.rule.scope, action) &&
      (mode === 'planning'
        // Pending Agent dependencies do not have output version IDs yet.
        // Only defer checks that require those bytes, never a dispatch ban.
        ? r.rule.check.type !== 'input_version' && !('from' in r.rule.check && r.rule.check.from.source === 'input')
        : mode === 'operation' ||
          ['quantity', 'enum', 'required', 'validate', 'input_version', 'environment'].includes(r.rule.check.type)),
  );
  const checks = applicable.map(({ constraint_id, revision }) => ({ constraint_id, revision }));
  const approval = applicable.some((r) => r.rule.check.type === 'approval' && r.rule.check.mode === 'each')
    ? 'each'
    : applicable.some((r) => r.rule.check.type === 'approval')
      ? 'budget'
      : null;
  if (!checks.length) return { checks, approval };
  // Only a run can carry an operation-bound approval. A matching manual
  // upload (including a human review of a delegated edit) cannot prove it.
  if (approval && !target.tool)
    throw new HttpError(403, 'approval_required', '此类产物必须通过获批准的运行发布');
  const evidence = await evidenceFor(
    client,
    target,
    outputId,
    applicable.map((r) => r.rule),
  );
  for (const { rule } of applicable) requireEvidence(evaluate(rule.check, action, evidence), !!outputId);
  if (outputId && mode === 'operation')
    await client.query('INSERT INTO version_checks(version_id,checks) VALUES($1,$2)', [
      outputId,
      JSON.stringify(checks),
    ]);
  return { checks, approval };
}

/** A domain report can depend on previously accepted measurements. Re-evaluate
 * their active limits in the publication transaction. The adapter picks input
 * slots, never a caller-selected query or an unrelated project/version. */
export async function recheckEvidence(
  client: PoolClient,
  target: Target,
  outputId: string,
  indices: readonly number[],
) {
  const ids = [...new Set(indices.map((index) => target.input_version_ids[index]))];
  if (!ids.length) return;
  const unknown = () => new HttpError(422, 'constraint_unverified', '缺少可复核的计算版本');
  if (ids.length > 8 || ids.some((id) => !id)) throw unknown();
  const rows = await client.query(
    `SELECT v.id,v.artifact_id,v.parent_id,v.input_ids,a.kind,
      CASE WHEN t.job_id IS NOT NULL THEN CASE WHEN t.spec ? 'model_tools' THEN 'model.agent'
        ELSE coalesce(t.spec->>'tool',t.spec->>'kind') END
        WHEN j.kind='external_run' THEN j.payload->>'tool' END AS tool,
      CASE WHEN t.job_id IS NOT NULL THEN coalesce(t.spec->>'provider_id',t.spec->>'environment','local')
        WHEN j.kind='external_run' THEN j.payload->>'environment' END AS environment,
      (v.run_id IS NOT NULL OR v.external_client_id IS NOT NULL OR o.job_id IS NOT NULL) AS automated,
      ((o.job_id IS NOT NULL OR j.kind='agent_task') AND t.job_id IS NULL) AS missing_task
    FROM work_versions v JOIN work_artifacts a ON a.id=v.artifact_id
    LEFT JOIN agent_outputs o ON o.version_id=v.id
    LEFT JOIN research_jobs j ON j.id=coalesce(v.run_id,o.job_id) AND j.project_id=a.project_id
      AND j.user_id=v.author_id AND j.status='succeeded' AND NOT j.cancel_requested
    LEFT JOIN agent_tasks t ON t.job_id=j.id AND j.kind='agent_task' AND t.phase='succeeded'
      AND (o.job_id IS NULL OR o.job_id=t.job_id)
    WHERE a.project_id=$1 AND v.id=ANY($2::uuid[]) AND v.sealed_at IS NOT NULL ORDER BY v.id`,
    [target.project_id, ids],
  );
  if (rows.rowCount !== ids.length) throw unknown();
  const receipt = [];
  for (const row of rows.rows) {
    if (row.missing_task) throw unknown();
    const { checks } = await enforceConstraints(
      client,
      {
        project_id: target.project_id,
        kind: row.kind,
        // A sealed first version already has an addressable identity.
        artifact_id: row.artifact_id,
        expected_version_id: row.parent_id,
        input_version_ids: row.input_ids,
        tool: row.tool ?? undefined,
        environment: row.environment ?? undefined,
      },
      row.automated,
      row.id,
      'evidence',
    );
    for (const check of checks) receipt.push({ ...check, source_version_id: row.id });
  }
  if (receipt.length)
    await client.query(
      `INSERT INTO version_checks(version_id,checks) VALUES($1,$2)
     ON CONFLICT(version_id) DO UPDATE SET checks=version_checks.checks || excluded.checks`,
      [outputId, JSON.stringify(receipt)],
    );
}
