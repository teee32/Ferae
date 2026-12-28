// Extra diagnostic instrumentation for benchmark-scheduling.mjs. No work or
// query parameters are recorded. Keep instrumented cohorts out of serial p95.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';

export function trackDispatch(db, admin, application) {
  let sample;
  db.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (sql, ...args) => {
      const record = sample;
      if (!record || typeof sql !== 'string') return query(sql, ...args);
      const reservation = sql.includes('pg_advisory_xact_lock(7631042');
      const select = args[0]?.[1] === 'batch' && sql.includes('SKIP LOCKED');
      if (!reservation && !select) return query(sql, ...args);
      const start = performance.now();
      return query(sql, ...args).then(result => {
        if (reservation) record.lock_roundtrip_ms.push(performance.now() - start);
        if (select) {
          record.selections++;
          record.admitted += result.rows.filter(row => row.id).length;
        }
        return result;
      });
    };
  });
  return async action => {
    const record = { selections: 0, admitted: 0, lock_roundtrip_ms: [], waits: [] };
    let pending, error;
    const start = performance.now();
    const probe = () => {
      if (pending) return;
      const pool_waiters = db.waitingCount;
      pending = admin.query(`SELECT count(*) FILTER (WHERE wait_event_type='Lock')::int AS blocked,
          count(*) FILTER (WHERE wait_event_type='Lock' AND wait_event='advisory')::int AS advisory
        FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1`, [application])
        .then(({ rows: [row] }) => record.waits.push({ ms: performance.now() - start, pool_waiters, ...row }))
        .catch(reason => { error = reason; })
        .finally(() => { pending = undefined; });
    };
    const timer = setInterval(probe, 10);
    sample = record;
    try {
      probe();
      await action(record);
    } finally {
      clearInterval(timer);
      sample = undefined;
      await pending;
    }
    if (error) throw error;
    return record;
  };
}

async function lockedHead(db, claimJob, finishJob) {
  // The oldest job is the known winner before the first project turn.
  // Hold its row in a different transaction to exercise SKIP LOCKED apart
  // from simultaneous admissions, which share a short advisory lock.
  const { rows: [head] } = await db.query(`UPDATE research_jobs SET created_at=now()-interval '1 day'
    WHERE id=(SELECT id FROM research_jobs WHERE status='queued' ORDER BY id LIMIT 1) RETURNING id`);
  await db.query("DELETE FROM queue_turns WHERE queue='batch'");
  assert.ok(db.options.max >= 2, 'The locked head probe requires two connections');
  const holder = await db.connect();
  let elapsed;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [head.id]);
    const start = performance.now();
    const next = await claimJob('batch');
    elapsed = performance.now() - start;
    assert.ok(next && next.id !== head.id);
    await finishJob(next, 'succeeded', {});
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  await db.query("DELETE FROM queue_turns WHERE queue='batch'");
  const resumed = await claimJob('batch');
  assert.equal(resumed?.id, head.id);
  await finishJob(resumed, 'succeeded', {});
  return elapsed;
}

async function addHistory(db, user, workspace, project, phase, depth) {
  await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,status,available_at)
    SELECT gen_random_uuid(),$1,$2,$3,'suggestions',$4,now()+interval '1 hour'*$5
    FROM generate_series(1,$6::int)`, [user, workspace, project, phase === 'completed' ? 'succeeded' : 'queued',
    phase === 'completed' ? 0 : 1, depth]);
}

export async function idlePlans({ db, user, workspace, project, claimJob, finishJob, samples, capture, report, depth }) {
  for (const phase of ['empty', 'completed', 'deferred']) {
    if (phase !== 'empty') await addHistory(db, user, workspace, project, phase, depth);
    await db.query('ANALYZE research_jobs');
    const costs = [];
    for (let i = 0; i < samples; i++) {
      const before = performance.now();
      const job = await claimJob('batch');
      costs.push(performance.now() - before);
      assert.equal(job, null);
    }
    const claim = await capture();
    assert.equal(claim.probe, null);
    await report(claim, costs, { kind: 'idle_queue', phase,
      completed: phase === 'empty' ? 0 : depth, deferred: phase === 'deferred' ? depth : 0 });
  }
  const { rows: [due] } = await db.query(`UPDATE research_jobs SET available_at=now()
    WHERE id=(SELECT id FROM research_jobs WHERE status='queued' LIMIT 1) RETURNING id`);
  const job = await claimJob('batch');
  assert.equal(job?.id, due.id);
  await finishJob(job, 'succeeded', {});
  assert.equal(await claimJob('batch'), null);
}

export async function historyPlans(db, selection, depth) {
  for (const size of new Set([0, 10_000, depth])) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query("DELETE FROM queue_turns WHERE queue='batch'");
      await client.query(`INSERT INTO queue_turns(queue,scope_id,served_at)
        SELECT 'batch',gen_random_uuid(),now()-interval '1 minute' FROM generate_series(1,$1::int)`, [size]);
      await client.query('ANALYZE queue_turns');
      const plan = await client.query('EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) ' + selection[0], selection[1]);
      console.log(JSON.stringify({ kind: 'first_turn_plan', historical_scopes: size,
        selectionPlan: plan.rows[0]['QUERY PLAN'][0] }));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }
}

export async function contention({ db, size, measure, claimJob, finishJob, localBudget }) {
  const budget = localBudget();
  const contenders = 8;
  const cohorts = [];
  const leases = new Set();
  for (let n = 0; n < 8; n++) {
    let admitted;
    const latency = [];
    const profile = await measure(async () => {
      const claims = await Promise.all(Array.from({ length: contenders }, async () => {
        const start = performance.now();
        const job = await claimJob('batch');
        latency.push({ ms: performance.now() - start, admitted: Boolean(job) });
        return job;
      }));
      admitted = claims.filter(Boolean);
    });
    assert.equal(profile.admitted, admitted.length);
    assert.ok(admitted.length >= 1 && admitted.length <= budget.batchSlots);
    assert.equal(new Set(admitted.map(job => job.id)).size, admitted.length);
    assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE status='running'")).rowCount, admitted.length);
    for (const job of admitted) {
      assert.ok(job.lease_owner && !leases.has(job.lease_owner));
      leases.add(job.lease_owner);
    }
    await Promise.all(admitted.map(job => finishJob(job, 'succeeded', {})));
    cohorts.push({ ...profile, latency });
  }
  const skip_locked_ms = await lockedHead(db, claimJob, finishJob);
  const ledger = await db.query(`SELECT count(*)::int AS attempts,
    count(*) FILTER(WHERE finished_at IS NULL OR status<>'succeeded')::int AS open,
    max(attempt)::int AS latest FROM research_job_attempts`);
  assert.equal(ledger.rows[0].latest, 1);
  assert.equal(ledger.rows[0].open, 0);
  console.log(JSON.stringify({ kind: 'contended_claims', size, budget, contenders, skip_locked_ms, cohorts }));
}

const waitUntil = async ready => {
  const deadline = performance.now() + 15_000;
  while (!await ready()) {
    assert.ok(performance.now() < deadline, 'queue did not reach the expected state');
    await delay(10);
  }
};

export async function wakeups({ db, user, workspace, measure, load, localBudget, project, history }) {
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  process.env.FERAE_TEXT_PROCESSOR = 'legacy';
  const { enqueueParse } = await load('research/enqueue');
  const { startResearchWorker } = await load('research/worker');
  const { localQueues } = await load('research/availability');
  if (history) {
    for (const phase of ['completed', 'deferred']) await addHistory(db, user, workspace, project, phase, history);
    await db.query('ANALYZE research_jobs');
  }
  const root = await mkdtemp(join(tmpdir(), 'queue-signals-'));
  try {
    const body = 'A short document with a real source index. 中文阅读。\n';
    const path = join(root, 'small.md');
    await writeFile(path, body);
    for (const workers of [1, 4]) {
      const inputs = [];
      for (let i = 0; i < 24; i++) {
        const document = randomUUID(), revision = randomUUID();
        await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'small','markdown')",
          [document, workspace, user]);
        await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
          VALUES($1,$2,$3,'small.md','text/markdown',$4,$5)`,
        [revision, document, createHash('sha256').update(body).digest('hex'), path, Buffer.byteLength(body)]);
        await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, revision]);
        inputs.push([document, revision]);
      }
      const loop = monitorEventLoopDelay({ resolution: 5 });
      const phases = {};
      const profile = await measure(async record => {
        const stops = await Promise.all(Array.from({ length: workers }, () => startResearchWorker()));
        let offset = 0, start = performance.now();
        const phase = name => {
          const claims = record.lock_roundtrip_ms.length;
          phases[name] = { ms: performance.now() - start, probes: claims - offset };
          start = performance.now();
          offset = claims;
        };
        try {
          await waitUntil(() => record.selections >= workers);
          phase('startup');
          await delay(2100);
          phase('idle');
          // One empty hint should cost at most one probe per waiting dispatcher,
          // independent of the number of slots it can fill.
          localQueues.batch.notify();
          await delay(250);
          phase('empty_signal');
          loop.enable();
          const ids = await Promise.all(inputs.map(([document, revision]) => enqueueParse(document, revision, user)));
          await waitUntil(async () => (await db.query(`SELECT 1 FROM research_jobs
            WHERE id=ANY($1::uuid[]) AND attempts=1 AND status='succeeded'`, [ids])).rowCount === inputs.length);
          phase('burst');
          assert.equal((await db.query('SELECT 1 FROM document_indexes WHERE revision_id=ANY($1::uuid[])',
            [inputs.map(([, id]) => id)])).rowCount, inputs.length);
        } finally { loop.disable(); await Promise.all(stops.map(stop => stop())); }
      });
      assert.equal(profile.admitted, inputs.length);
      let background;
      if (history) {
        const { rows } = await db.query(`SELECT
          count(*) FILTER (WHERE status='succeeded' AND attempts=0)::int AS completed,
          count(*) FILTER (WHERE status='queued' AND attempts=0 AND available_at>statement_timestamp())::int AS deferred
          FROM research_jobs WHERE project_id=$1 AND kind='suggestions'`, [project]);
        background = rows[0];
        assert.deepEqual(background, { completed: history, deferred: history });
      }
      console.log(JSON.stringify({ kind: 'queue_signals', workers, budget: localBudget(), phases, background,
        burst_loop_p95_ms: loop.percentile(95) / 1e6, profile }));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
}
