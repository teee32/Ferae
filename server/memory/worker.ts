import { db, transaction, type PoolClient } from '../db.js';
import { HttpError } from '../errors.js';
import { userById } from '../credentials/store.js';
import { connectionBacklog, foregroundBusy } from '../scheduling/controller.js';
import { available, type Claim, type Progress } from './jobs.js';
import { emptyProgress, organize } from './organize.js';
import { indexPlanWithGrant } from './vectors.js';

const cancelled = () => new HttpError(409,'memory_lease_lost','整理任务已取消或租约已过期');
const ttl = "interval '45 seconds'";
// A row lock wait can outlive the lease even if nobody updated the row.
// Evaluate the deadline after the lock has actually been acquired.
const lockedLease = `WITH held AS MATERIALIZED (
  SELECT id,lease_until FROM memory_jobs WHERE id=$1 AND lease_owner=$2 AND status='running' FOR UPDATE
) UPDATE memory_jobs SET `;

// Coalesce several changes for the same user. Only a new version, a new
// terminal receipt, or an expiration can make a bank eligible. A cancelled
// batch stays paused until another change or an explicit manual request.
async function automatic(client: PoolClient) {
  await client.query(`INSERT INTO memory_jobs(user_id,workspace_id,settings_version,kind,automatic)
    SELECT s.user_id,s.workspace_id,s.version,'organize',true
    FROM memory_settings s JOIN users u ON u.id=s.user_id AND u.active AND u.workspace_id=s.workspace_id
    LEFT JOIN LATERAL (SELECT status,updated_at FROM memory_jobs j WHERE j.user_id=s.user_id AND j.kind='organize'
      ORDER BY created_at DESC,id LIMIT 1) last_job ON true
    CROSS JOIN LATERAL (SELECT CASE WHEN last_job.status IN ('cancelled','failed')
      THEN last_job.updated_at ELSE '-infinity'::timestamptz END AS after) cursor
    WHERE s.enabled AND s.background AND NOT EXISTS (SELECT FROM memory_jobs j
      WHERE j.user_id=s.user_id AND j.kind='organize' AND status IN ('queued','running')) AND (
        EXISTS (SELECT FROM memory_activity a WHERE a.user_id=s.user_id AND a.settings_version=s.version
          AND a.available_at BETWEEN cursor.after AND statement_timestamp())
        OR EXISTS (SELECT FROM memory_items m WHERE m.user_id=s.user_id AND m.deleted_at IS NULL AND m.status IN ('confirmed','pending')
          AND m.expires_at BETWEEN cursor.after AND statement_timestamp())
        OR EXISTS (SELECT FROM memory_changes m WHERE m.user_id=s.user_id AND m.deferred_at IS NULL
          AND m.updated_at BETWEEN cursor.after AND statement_timestamp()-interval '5 seconds'))
    ORDER BY last_job.updated_at NULLS FIRST,s.user_id LIMIT 1 ON CONFLICT DO NOTHING`);
}

/** One cheap maintenance slot per database across all API/worker replicas.
 * An expired pre-dispatch lease can be reclaimed. An uncertain provider call
 * is terminal, never retried in the background even when there was no reply. */
export async function claimMemoryJob(lowPriority = false, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return transaction(async client => {
    signal?.throwIfAborted();
    const { rows: [lock] } = await client.query(`SELECT pg_try_advisory_xact_lock(7631072,'memory_jobs'::regclass::int) AS held`);
    if (!lock.held) return;
    // READ COMMITTED takes a snapshot at statement start. A previous claimant
    // could have committed during the lock probe. Read the slot afresh.
    const { rows:[check] } = await client.query(`SELECT
      EXISTS(SELECT FROM memory_jobs WHERE status='running' AND lease_until>statement_timestamp()) AS busy,
      $1::boolean AND EXISTS (SELECT FROM research_jobs WHERE queue IN ('interactive','batch')
        AND status IN ('queued','running') AND available_at<=statement_timestamp()) AS foreground`,[lowPriority]);
    if (check.busy || check.foreground) return;
    signal?.throwIfAborted();
    await client.query(`UPDATE memory_jobs SET status='failed',lease_owner=NULL,lease_until=NULL,
        error_code=CASE WHEN dispatched_at IS NULL THEN 'memory_retry_limit' ELSE 'memory_delivery_unknown' END,
        updated_at=clock_timestamp(),event_cursor=event_cursor+1
      WHERE status='running' AND lease_until<=clock_timestamp() AND (dispatched_at IS NOT NULL OR attempts>=3)`);
    await automatic(client);
    const { rows } = await client.query<Claim>(`WITH candidate AS (
      SELECT id FROM memory_jobs WHERE (status='queued' AND available_at<=clock_timestamp())
        OR (status='running' AND lease_until<=clock_timestamp() AND dispatched_at IS NULL AND attempts<3)
      ORDER BY available_at,created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
    ) UPDATE memory_jobs SET status='running',event_cursor=event_cursor+1,lease_owner=gen_random_uuid(),
       lease_until=clock_timestamp()+${ttl},attempts=attempts+1,updated_at=clock_timestamp(),error_code=NULL
       WHERE id IN (SELECT id FROM candidate) RETURNING *`);
    // An uncommitted claim must not advance a cursor or consume one of the
    // three allowed attempts while the worker is stopping.
    signal?.throwIfAborted();
    return rows[0];
  });
}

async function fence(client: PoolClient, claim: Claim) {
  const { rows } = await client.query(`WITH held AS MATERIALIZED (
    SELECT lease_until FROM memory_jobs WHERE id=$1 AND status='running' AND lease_owner=$2 FOR UPDATE
  ) SELECT lease_until::text AS deadline FROM held WHERE lease_until>clock_timestamp()`,[claim.id,claim.lease_owner]);
  if (!rows.length) throw cancelled();
  return rows[0].deadline as string;
}

async function publish(client: PoolClient, claim: Claim, progress: Progress, signal: AbortSignal) {
  signal.throwIfAborted();
  await fence(client,claim);
  const { rowCount } = await client.query(`UPDATE memory_jobs SET status='succeeded',event_cursor=event_cursor+1,
    lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp(),progress=$3
    WHERE id=$1 AND lease_owner=$2 AND lease_until>clock_timestamp() AND status='running'`,[claim.id,claim.lease_owner,progress]);
  if (!rowCount) throw cancelled();
  signal.throwIfAborted();
}

async function failure(claim: Claim, error: unknown) {
  // A transport failure or abort after dispatch has an unknown outcome even
  // on the final attempt. A definitive refusal (including lost authorization)
  // keeps its own code. Never persist provider or database error text.
  const known = error instanceof HttpError;
  const uncertain = !known || error.code==='model_cancelled' || error.code==='model_request_failed';
  await db.query(`${lockedLease}lease_owner=NULL,lease_until=NULL,updated_at=clock_timestamp(),
    event_cursor=event_cursor+1,available_at=clock_timestamp()+interval '1 second',
    status=CASE WHEN $3 AND dispatched_at IS NULL AND attempts<3 THEN 'queued' ELSE 'failed' END,
    error_code=CASE
      WHEN $5 AND dispatched_at IS NOT NULL THEN 'memory_delivery_unknown'
      WHEN $3 AND dispatched_at IS NULL AND attempts>=3 THEN 'memory_retry_limit'
      ELSE $4 END
    FROM held WHERE memory_jobs.id=held.id AND held.lease_until>clock_timestamp()`,
  [claim.id,claim.lease_owner,!known,known ? error.code : 'memory_processing_failed',uncertain]);
}

export async function runMemoryJob(claim: Claim, stop = new AbortController().signal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([stop,controller.signal]);
  let renewing = false;
  const timer = setInterval(async () => {
    if (renewing || signal.aborted) return;
    renewing = true;
    try {
      const renewed = await db.query(`${lockedLease}lease_until=clock_timestamp()+${ttl}
        FROM held WHERE memory_jobs.id=held.id AND held.lease_until>clock_timestamp()`,
      [claim.id,claim.lease_owner]);
      if (!renewed.rowCount) controller.abort(cancelled());
    } catch { controller.abort(cancelled()); }
    finally { renewing = false; }
  },2000);
  try {
    signal.throwIfAborted();
    const user = await userById(claim.user_id);
    if (user.workspace_id!==claim.workspace_id) throw cancelled();
    if (claim.kind==='organize') {
      await transaction(async client => {
        await client.query("SET LOCAL lock_timeout='4s'");
        const result = await organize(client,user,claim);
        await publish(client,claim,result,signal);
      });
    } else {
      if (!claim.plan || !claim.grant_id) throw cancelled();
      let deadline: string;
      await indexPlanWithGrant(user,claim.plan,{
        signal,grantId:claim.grant_id,
        async lock(client, phase) {
          deadline = await fence(client,claim);
          if (phase==='send') {
            const started = await client.query(`UPDATE memory_jobs SET dispatched_at=clock_timestamp()
              WHERE id=$1 AND lease_owner=$2 AND dispatched_at IS NULL AND lease_until>clock_timestamp()`,[claim.id,claim.lease_owner]);
            if (!started.rowCount) throw cancelled();
          }
          signal.throwIfAborted();
        },
        async publish(client,indexed) {
          await publish(client,claim,{...emptyProgress(),processed:indexed,indexed},signal);
        },
        async verify(client) {
          if (!(await client.query('SELECT 1 WHERE $1::timestamptz>clock_timestamp()',[deadline])).rowCount) throw cancelled();
          signal.throwIfAborted();
        },
      });
    }
  } catch (error) {
    await failure(claim,error);
  } finally { clearInterval(timer); }
}

export async function consumeMemory(signal: AbortSignal) {
  while (!signal.aborted) {
    const observed = available.generation;
    let delay = 3000;
    try {
      if (connectionBacklog(db) || foregroundBusy() || process.availableMemory()<128*1024*1024) delay = 750;
      else {
        const claim = await claimMemoryJob(true,signal);
        if (claim) {
          await runMemoryJob(claim,signal);
          delay = 250;
        }
      }
    } catch {
      if (!signal.aborted) process.stderr.write('Memory worker: maintenance dispatch unavailable\n');
    }
    await available.wait(observed,delay,signal);
  }
}
