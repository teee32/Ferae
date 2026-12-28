import type { PoolClient } from '../db.js';
import { cancelOwnedJob } from '../research/jobs.js';
import { inProject } from '../research/science/evidence.js';
import { delegatedKinds, type Diagram, type Launch } from '../research/workflows/visual/definition.js';
import { launchDiagram } from '../research/workflows/visual/launch.js';
import type { Executor } from '../runs/executor.js';
import type { Principal } from './clients.js';
import { delegatedInputs } from './workflow-policy.js';
import {
  assertWorkflow,
  checkClientExpiry,
  denied,
  lockWorkflow,
  matchesTool,
  requireExternalClient,
  type DiagramPin,
} from './guard.js';

/** Personal templates are never listed by project membership alone. Read the
 * precise revisions selected when the user issued this grant, not the heads. */
export async function readDelegated(client: PoolClient, user: string, project: string, pins: DiagramPin[]) {
  const { rows } = await client.query<Diagram>(
    `
    SELECT t.id,t.name,t.version,t.visual
    FROM workflow_template_versions t
    WHERE user_id=$1 AND project_id=$2 AND visual IS NOT NULL
    AND (t.id,t.version) IN (
      SELECT template_id,version FROM jsonb_to_recordset($3::jsonb) AS pin(template_id uuid,version integer)
    ) ORDER BY t.id,t.version`,
    [user, project, JSON.stringify(pins)],
  );
  if (rows.length !== pins.length || rows.some((d) => d.visual.nodes.some((n) => !delegatedKinds.has(n.op.kind))))
    throw denied();
  for (const { visual } of rows) delegatedInputs(visual);
  return rows;
}

export async function listDelegated({ user, grant }: Principal) {
  return inProject(user, grant.project_id, true, async ({ client }) => ({
    items: await readDelegated(client, user.id, grant.project_id, grant.workflows),
  }));
}

export async function launchDelegated(
  { user, grant }: Principal,
  body: Launch,
  key: string,
  executors: readonly Executor[],
) {
  assertWorkflow(grant, body);
  if (body.restart) throw denied();
  for (const binding of body.bindings) {
    if (!delegatedKinds.has(binding.kind)) throw denied();
    if (binding.kind === 'version' && !grant.version_ids.includes(binding.version_id)) throw denied();
    if (
      binding.kind === 'executor' &&
      (!grant.scopes.includes('run.submit') ||
        !matchesTool(grant.tools, binding) ||
        !grant.output_kinds.includes(binding.output_kind))
    )
      throw denied();
    if (binding.kind === 'approval' && binding.automatic) throw denied();
  }
  const job = await launchDiagram(user, grant.project_id, body, key, executors, grant.id);
  return { id: job.id, status: job.status };
}

export async function delegatedStatus({ user, grant }: Principal, id: string, cancel: boolean) {
  return inProject(user, grant.project_id, true, async ({ client }) => {
    const project = grant.project_id;
    const job = (
      await client.query(
        `SELECT id,status,progress->>'stage' AS stage,error_code,
        payload->>'template_id' AS template_id,(payload->>'version')::int AS version
      FROM research_jobs WHERE id=$1 AND user_id=$2 AND project_id=$3 AND kind='workflow'
        AND payload->>'external_client_id'=$4` + (cancel ? ' FOR UPDATE' : ''),
        [id, user.id, project, grant.id],
      )
    ).rows[0];
    if (!job) throw denied();
    await lockWorkflow(client, grant.id, user.id, project, job);
    if (cancel) {
      await requireExternalClient(client, grant.id, user.id, project, 'run.cancel');
      await cancelOwnedJob(client, user.id, id, true);
      const cancelled = (await client.query('SELECT id,status FROM research_jobs WHERE id=$1', [id])).rows[0];
      await checkClientExpiry(client, grant.id);
      return cancelled;
    }
    // No approval hashes, internal errors, provider details, prompts or raw payload.
    const steps = await client.query(
      `SELECT seq,attempt,pins->>'node' AS node,status,reason_code,started_at,finished_at,
      output->'value' AS value,output->>'report' AS report,output->>'child_id' AS child_id
      FROM task_steps WHERE job_id=$1 ORDER BY seq,attempt LIMIT 256`,
      [id],
    );
    return { ...job, steps: steps.rows };
  });
}
