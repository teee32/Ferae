// Child of measure-import.mjs --batch-slots. Use the original import driver,
// with an independently enforced bound for this explicit scheduling trial.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import { availableParallelism } from 'node:os';
import { localBudget } from '../server/scheduling/budget.js';
import { runImportTrial } from './benchmark-import-scale.js';

const admission: unknown[] = [];
channel('ferae.scheduling.admission').subscribe(message => {
  if (admission.length < 16_384) admission.push(message);
});
const requested = process.env.FERAE_BATCH_SLOTS;
assert.ok(process.argv.includes('--child') && requested && ['1', '2', '4', '8', 'auto'].includes(requested));
const budget = localBudget();
const pool = Number(process.env.DATABASE_POOL_SIZE ?? 12);
const dynamicMax = Number(process.env.FERAE_BATCH_MAX_SLOTS ?? 4);
const limits = {
  slots: requested === 'auto' ? dynamicMax : Number(requested),
  cpu: (requested === 'auto' ? 1 : 2) * budget.cpuCores,
  memory: Math.max(1, Math.floor(budget.memoryMb / 48)),
  pool: Math.max(1, pool - 2),
};
assert.equal(budget.batchSlots, Math.min(...Object.values(limits)));
await runImportTrial(async (peak, db) => {
  assert.ok(peak <= budget.batchSlots);
  // Interval sweep after timing catches brief peaks missed by the polling
  // monitor. A lease that finishes at t frees its slot before a start at t.
  const { rows: [observed] } = await db.query(`WITH attempts AS (
      SELECT a.started_at, a.finished_at FROM research_job_attempts a
      JOIN research_jobs j ON j.id=a.job_id WHERE j.queue='batch'
    ), edges AS (
      SELECT started_at AS t, 1 AS n FROM attempts
      UNION ALL SELECT finished_at, -1 FROM attempts
    ), occupied AS (SELECT sum(n) OVER (ORDER BY t,n) AS running FROM edges)
    SELECT max(running)::int AS peak, (SELECT count(*)::int FROM attempts WHERE finished_at IS NULL) AS open
    FROM occupied`);
  assert.equal(observed.open, 0);
  assert.ok(observed.peak >= 1 && observed.peak <= budget.batchSlots,
    `Observed ${observed.peak} concurrent attempts, budget allows ${budget.batchSlots}`);
  const waits = await db.query(`WITH first_attempt AS (
      SELECT coalesce(j.payload->>'target',j.kind) AS stage,
        extract(epoch FROM a.started_at-j.created_at)*1000 AS ms
      FROM research_job_attempts a JOIN research_jobs j ON j.id=a.job_id
      WHERE j.queue='batch' AND a.attempt=1
    ) SELECT stage, count(*)::int AS samples,
      percentile_disc(0.5) WITHIN GROUP (ORDER BY ms)::float8 AS p50,
      percentile_disc(0.95) WITHIN GROUP (ORDER BY ms)::float8 AS p95,
      CASE WHEN count(*)>=100 THEN percentile_disc(0.99) WITHIN GROUP (ORDER BY ms)::float8 END AS p99,
      max(ms)::float8 AS max FROM first_attempt GROUP BY stage ORDER BY stage`);
  const mask = (await readFile('/proc/self/status','utf8')).match(/^Cpus_allowed_list:\s*(.+)$/m)?.[1];
  assert.ok(admission.length > 0);
  return { requested, budget, limits, admission, available_cpus: availableParallelism(), cpu_mask: mask,
    pool, peak_sampled: peak, peak_attempts: observed.peak, initial_queue_ms: waits.rows };
});
