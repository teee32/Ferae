import { db } from '../db.js';

// Check only after an empty poll. These are supersets of the claim and
// cancellation predicates, deliberately including delayed work, live leases
// and pending retry receipts. A positive result never authorizes a claim.
const jobs = `EXISTS (SELECT 1 FROM research_jobs WHERE queue=$1
  AND status IN ('queued','running','waiting_authorization'))`;
const probes = {
  interactive: `SELECT ${jobs} AS possible`,
  batch: `SELECT ${jobs} AS possible`,
  external: `SELECT ${jobs} OR EXISTS (
    SELECT 1 FROM executor_runs WHERE cancel_due_at IS NOT NULL) AS possible`,
  agent: `SELECT EXISTS (
    SELECT 1 FROM agent_groups WHERE status IN ('running','unknown','paused')
  ) OR EXISTS (SELECT 1 FROM agent_tasks WHERE cancel_after IS NOT NULL) AS possible`,
};

export async function mayHaveWork(queue: keyof typeof probes): Promise<boolean> {
  try {
    const result = await db.query<{ possible: boolean }>(probes[queue], queue === 'agent' ? [] : [queue]);
    return result.rows[0]?.possible !== false;
  } catch {
    // An inconclusive hint must not suppress a cancellation or a normal claim.
    return true;
  }
}
