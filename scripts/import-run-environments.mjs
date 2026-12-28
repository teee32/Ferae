// Offline only. No worker, current tool registry, broker call or user-facing route.
import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { z } from 'zod';
import { canonicalJson, digest } from '../server/research/text.ts';
import { lockBudget } from '../server/scheduling/budget.ts';
import { linuxToolCost, toolResources } from '../server/scheduling/external.ts';

const id = z.uuid().toLowerCase();
const manifest = z.strictObject({
  tools_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  runs: z.array(z.strictObject({ run_id: id, environment_id: id })).min(1),
});
// Read only identity and scheduling fields from the archived tools file.
// Never import a program, command line, grant or runtime from a job payload.
const name = z.string().min(1);
const archive = z.array(z.object({
  binding: z.strictObject({ user_id: id, project_id: id }),
  environmentId: id, requireMode: z.enum(['workspace', 'container', 'vm']),
  tool: name, version: name, environment: name, kind: name, enabled: z.boolean(),
  program: z.enum(['python', 'node', 'ngspice', 'gmsh', 'calculix', 'jupyterlab']),
  resources: toolResources.optional(),
}));

class Refused extends Error {}
function check(ok, message) {
  if (!ok) throw new Refused(message);
}

// 044 records the cutover. An unbound row after it may be an ordinary public
// tool. A Linux task always uses the backend run UUID, even if its ACK was lost.
const historical = `SELECT j.user_id,j.project_id,j.payload,j.request_fingerprint,
  x.bound_environment_id,x.dispatched_at IS NOT NULL AS dispatched,e.mode,
  j.status,j.cancel_requested,x.cancel_sent_at IS NOT NULL AS confirmed,
  CASE WHEN e.deleted_at IS NOT NULL THEN
    e.target='' AND e.directory='' AND e.deleted_at<m.applied_at
    AND x.dispatched_at>=j.created_at AND x.dispatched_at<=e.deleted_at
    AND (x.external_id=j.id::text OR (x.external_id IS NULL AND x.submit_reservations BETWEEN 1 AND 3))
    AND j.lease_owner IS NULL AND j.lease_until IS NULL
    AND j.result IS NULL AND x.output_bytes IS NULL AND x.publication_ms IS NULL
    AND ((j.status='queued' AND NOT j.cancel_requested)
      OR (j.status='cancelled' AND j.cancel_requested)
      OR (j.status='failed' AND (j.error_code='tool_unavailable'
        OR (j.error_code='access_changed' AND j.cancel_requested))))
    AND NOT EXISTS (SELECT 1 FROM research_job_attempts a WHERE a.job_id=j.id AND a.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM work_versions v WHERE v.run_id=j.id)
    AND NOT EXISTS (SELECT 1 FROM local_execution_reservations l WHERE l.job_id=j.id)
    ELSE false END AS retired,
  e.deleted_at IS NULL AND j.result IS NULL AND x.cancel_sent_at IS NULL
    AND (x.external_id IS NULL OR x.external_id=j.id::text)
    AND (CASE WHEN x.dispatched_at IS NULL
      THEN x.external_id IS NULL AND coalesce(x.submit_reservations,0)=0
      ELSE x.dispatched_at>=j.created_at AND x.dispatched_at<m.applied_at END)
    AND ((NOT j.cancel_requested AND
      ((j.status='queued' AND j.lease_owner IS NULL AND j.lease_until IS NULL)
        OR (j.status='running' AND j.lease_until<=statement_timestamp())))
      OR (x.dispatched_at IS NOT NULL AND
        (j.status='cancelled' OR (j.status='failed' AND j.error_code IN ('access_changed','tool_unavailable')))))
    AS pending
  FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id
  JOIN schema_migrations m ON m.name='044-run-environment.sql' AND j.created_at<m.applied_at
  JOIN projects p ON p.id=j.project_id AND p.workspace_id=j.workspace_id
  JOIN users u ON u.id=j.user_id AND u.workspace_id=j.workspace_id
  JOIN research_environments e ON e.id=$2 AND e.owner_id=j.user_id
    AND e.project_id=j.project_id AND e.created_at<=j.created_at
  WHERE j.id=$1 AND j.kind='external_run' AND j.queue='external'
    -- 065 may have been installed before 044. Do not reclassify an explicitly
    -- public executor as a pre-044 private run, even in a dry run.
    AND (NOT x.binding_recorded OR x.bound_environment_id IS NOT NULL)
  FOR UPDATE OF j,x NOWAIT FOR SHARE OF e NOWAIT`;

// The deletion API only clears both fields after the broker has confirmed
// that this environment has stopped. Reconcile a pre-cutover tombstone
// offline, without contacting any machine, reserving capacity, or requeueing.
async function settleRetired(client, row, run, message, summary) {
  check(row.retired, message + 'no conclusive pre-upgrade retirement');
  if (row.bound_environment_id) {
    check(row.bound_environment_id === run.environment_id && row.status !== 'queued' &&
      row.confirmed === row.cancel_requested, message + 'inconsistent previous settlement');
    summary.unchanged++;
    return;
  }
  check(!row.confirmed, message + 'cancellation already sent');
  if (row.cancel_requested) summary.confirmed++;
  else summary.unavailable++;
  if (!summary.apply) return;
  const bound = await client.query(`UPDATE executor_runs SET bound_environment_id=$2, cancel_due_at=NULL,
      cancel_sent_at=CASE WHEN $3 THEN clock_timestamp() ELSE NULL END
    WHERE job_id=$1 AND bound_environment_id IS NULL AND cancel_sent_at IS NULL`,
  [run.run_id, run.environment_id, row.cancel_requested]);
  check(bound.rowCount === 1, message + 'retirement changed');
  if (row.status === 'queued') {
    const closed = await client.query(`UPDATE research_jobs SET status='failed',error_code='tool_unavailable',
        error=NULL,progress='{"stage":"failed"}'::jsonb,updated_at=clock_timestamp()
      WHERE id=$1 AND status='queued' AND NOT cancel_requested`, [run.run_id]);
    check(closed.rowCount === 1, message + 'job changed');
  }
}

export async function importBindings(client, toolsFile, approval, apply = false, settle = false) {
  const { tools_sha256, runs } = manifest.parse(approval);
  check(digest(toolsFile) === tools_sha256, 'Archived tools checksum mismatch');
  const tools = archive.parse(JSON.parse(toolsFile));
  check(new Set(runs.map(r => r.run_id)).size === runs.length, 'Duplicate run ID');
  const summary = settle ? { apply, unavailable: 0, confirmed: 0, unchanged: 0 } :
    { apply, bind: 0, unchanged: 0, dispatched: 0 };
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(7631001)');
    for (const [i, { run_id, environment_id }] of runs.entries()) {
      const message = 'Run entry ' + (i + 1) + ': ';
      const row = (await client.query(historical, [run_id, environment_id])).rows[0];
      check(row, message + 'ineligible job, environment, owner, project or creation time');
      const input = row.payload;
      const matching = tools.filter(t => t.tool === input.tool && t.version === input.version && t.environment === input.environment);
      const tool = matching[0];
      check(matching.length === 1 && tool.enabled && tool.environmentId === environment_id &&
        tool.binding.user_id === row.user_id && tool.binding.project_id === row.project_id &&
        tool.requireMode === row.mode && tool.kind === input.kind && input.project_id === row.project_id &&
        row.request_fingerprint === digest(canonicalJson({ route: 'runs', input })),
      message + 'archive or original request mismatch');
      if (settle) {
        await settleRetired(client, row, { run_id, environment_id }, message, summary);
        continue;
      }
      if (row.bound_environment_id) {
        check(row.bound_environment_id === environment_id, message + 'already bound elsewhere');
        summary.unchanged++;
        continue;
      }
      check(row.pending, message + 'completed, leased, deleted or inconsistent');
      summary.bind++;
      if (row.dispatched) summary.dispatched++;
      if (!apply) continue;
      const update = await client.query(
        `UPDATE executor_runs SET bound_environment_id=$2,
           cancel_due_at=CASE WHEN $3 THEN coalesce(cancel_due_at,clock_timestamp()) ELSE cancel_due_at END
         WHERE job_id=$1 AND bound_environment_id IS NULL AND NOT binding_recorded`,
        [run_id, environment_id, row.dispatched && ['cancelled', 'failed'].includes(row.status)]);
      check(update.rowCount === 1, message + 'binding changed');
      if (row.dispatched) {
        // Account for existing work even above the new host budget. Only the
        // normal completion or confirmed-stop path may free this reservation.
        const cost = linuxToolCost(tool.program, tool.resources);
        await lockBudget(client);
        await client.query(`INSERT INTO local_execution_reservations
          (job_id,cpu_cores,memory_mb,io_slots,child_slots,gpu_memory_mb) VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (job_id) DO NOTHING`,
        [run_id, cost.cpuCores, cost.memoryMb, cost.ioSlots, cost.childSlots, cost.gpuMemoryMb]);
      }
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return summary;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    tools: { type: 'string' }, manifest: { type: 'string' }, apply: { type: 'boolean', default: false },
    'settle-retired': { type: 'boolean', default: false },
  } });
  check(values.tools && values.manifest, 'Expected --tools ARCHIVE --manifest APPROVAL [--settle-retired] [--apply]');
  const tools = await readFile(values.tools);
  const approval = JSON.parse(await readFile(values.manifest, 'utf8'));
  const connectionString = process.env.DATABASE_URL_FILE
    ? (await readFile(process.env.DATABASE_URL_FILE, 'utf8')).trim() : process.env.DATABASE_URL;
  check(connectionString, 'Supply DATABASE_URL_FILE or DATABASE_URL');
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    console.log(JSON.stringify(await importBindings(client, tools, approval, values.apply, values['settle-retired'])));
  } finally {
    await client.end();
  }
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) main().catch(error => {
  // Neither the DB connection string nor the operator's files belong in logs.
  console.error(error instanceof Refused ? error.message : 'Import failed. Check files, database, migrations and locks.');
  process.exitCode = 1;
});
