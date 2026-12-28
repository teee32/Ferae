import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { activeBudget, admittedClass, localBudget, lockBatchBudget, lockBudget, type LocalBudget } from '../../server/scheduling/budget.js';
import { BatchController, connectionBacklog, foregroundActivity } from '../../server/scheduling/controller.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { markdownFixture } from '../support/fixtures.mjs';

function configure(values: Record<string, string | undefined>) {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

const budget: LocalBudget = { mode: 'auto', cpuCores: 4, memoryMb: 768, ioSlots: 1, childSlots: 2, gpuMemoryMb: 0, batchSlots: 4 };
test('local scheduler validates host settings and leaves room in a small pool', () => {
  const restore = configure({ FERAE_BATCH_SLOTS: '8', FERAE_LOCAL_CPU_CORES: '1',
    FERAE_LOCAL_MEMORY_MB: '512', DATABASE_POOL_SIZE: '4', FERAE_BATCH_MAX_SLOTS: undefined });
  try {
    assert.equal(localBudget().batchSlots, 2);
    process.env.DATABASE_POOL_SIZE = '2';
    assert.equal(localBudget().batchSlots, 1);
    process.env.FERAE_BATCH_SLOTS = 'auto';
    assert.equal(localBudget().mode, 'auto');
    assert.equal(localBudget().batchSlots, 1);
    for (const bad of ['0', '-1', '1.5', '9', 'Infinity', 'true', '']) {
      process.env.FERAE_BATCH_SLOTS = bad;
      assert.throws(localBudget, /FERAE_BATCH_SLOTS/u);
    }
  } finally { restore(); }
});

test('prefixed worker budgets share the connection ceiling with PostgreSQL', () => {
  const restore = configure({ FERAE_BATCH_SLOTS: '6', VIBE_BATCH_SLOTS: '1', FERAE_LOCAL_CPU_CORES: '2',
    FERAE_LOCAL_MEMORY_MB: '512', DATABASE_POOL_SIZE: '3', FERAE_DATABASE_POOL_SIZE: '10', VIBE_DATABASE_POOL_SIZE: '12' });
  try {
    assert.equal(localBudget().batchSlots, 1);
    process.env.DATABASE_POOL_SIZE = '4';
    assert.equal(localBudget().batchSlots, 2);
    for (const invalid of ['0', 'abc', '1.5', '-2', '65537', '']) {
      process.env.DATABASE_POOL_SIZE = invalid;
      assert.throws(localBudget, /DATABASE_POOL_SIZE/u);
    }
  } finally { restore(); }
});

test('admission bounds independent CPU, memory, I/O, child and worker capacity', () => {
  const idle = { batchCount: 0, cpuCores: 0, memoryMb: 0, ioSlots: 0, childSlots: 0, gpuMemoryMb: 0 };
  assert.equal(admittedClass(budget, idle, 4), 2);
  assert.equal(admittedClass(budget, { ...idle, ioSlots: 1 }, 4), 1);
  assert.equal(admittedClass(budget, { ...idle, childSlots: 2 }, 4), 0);
  assert.equal(admittedClass(budget, { ...idle, memoryMb: 620 }, 4), 1);
  assert.equal(admittedClass(budget, { ...idle, memoryMb: 730 }, 4), -1);
  assert.equal(admittedClass(budget, { ...idle, cpuCores: 4 }, 4), -1);
  assert.equal(admittedClass(budget, { ...idle, batchCount: 2 }, 2), -1);
  assert.equal(admittedClass({ ...budget, memoryMb: 64 }, idle, 4), 2);
});

test('only requests without an idle connection count against admission', () => {
  assert.equal(connectionBacklog({ waitingCount: 0, idleCount: 3 }), 0);
  assert.equal(connectionBacklog({ waitingCount: 1, idleCount: 1 }), 0);
  assert.equal(connectionBacklog({ waitingCount: 3, idleCount: 1 }), 2);
});

test('large PDF page requests signal reading activity while status polling does not', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const control = new BatchController(budget);
  const events = channel('ferae.scheduling.admission');
  const samples: boolean[] = [];
  const observe = (sample: unknown) => samples.push((sample as { foreground: boolean }).foreground);
  events.subscribe(observe);
  try {
    for (const suffix of ['', '/pages/:page', '/prepare', '/pages/:page/prepare', '/pages/:page/text', '/pages/:page/image']) {
      now += 2000; // Each request must trigger its own foreground window.
      foregroundActivity('/api/v1/documents/:id/pdf' + suffix);
      control.limit(2, 0);
    }
    assert.deepEqual(samples, [false, false, true, true, true, true]);
  } finally { events.unsubscribe(observe); }
});

test('auto starts cold, grows in stable windows and backs off under pressure', () => {
  const control = new BatchController(budget, 0);
  const quiet = { foreground: false, waiting: 0, heapRatio: 0.3, freeMb: 1024, loopUtilization: 0.4 };
  assert.equal(control.update(1, { ...quiet, now: 999 }), 1);
  assert.equal(control.update(1, { ...quiet, now: 1000 }), 2);
  assert.equal(control.update(1, { ...quiet, now: 2000 }), 2);
  assert.equal(control.update(2, { ...quiet, now: 2001 }), 3);
  assert.equal(control.update(3, { ...quiet, now: 2501, loopUtilization: 0.96 }), 2);
  assert.equal(control.update(2, { ...quiet, now: 3000 }), 2);
  assert.equal(control.update(2, { ...quiet, now: 3501 }), 3);
  assert.equal(control.update(3, { ...quiet, now: 3502, foreground: true }), 1);
  assert.equal(control.update(2, { ...quiet, now: 3503, waiting: 1 }), 0);
  assert.equal(control.update(1, { ...quiet, now: 4503, heapRatio: 0.9 }), 1);
  assert.equal(control.update(1, { ...quiet, now: 5503, freeMb: 96 }), 1);
  assert.equal(control.update(1, { ...quiet, now: 6503 }), 2);
  foregroundActivity('/api/v1/documents/:id/position');
  assert.equal(control.limit(2, 0), 1);
  control.idle();
  assert.equal(control.update(0, { ...quiet, now: 30_000 }), 1);
  assert.equal(control.update(1, { ...quiet, now: 30_001 }), 1, 'time spent asleep cannot warm a cold queue');
  assert.equal(control.update(1, { ...quiet, now: 31_000 }), 1);
  assert.equal(control.update(1, { ...quiet, now: 31_001 }), 2);
  const fixed = new BatchController({ ...budget, mode: 'fixed' });
  assert.equal(fixed.update(1, { ...quiet, now: 42, foreground: true }), 4);
  assert.equal(fixed.update(1, { ...quiet, now: 43, waiting: 2 }), 0);
});

test('real PostgreSQL scheduling and restart', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60_000,
}, async (t) => {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  const url = new URL(process.env.DATABASE_URL!);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'scheduler_' + randomUUID().replaceAll('-', '');
  const root = await mkdtemp(join(tmpdir(), 'scheduler-'));
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  const restore = configure({
    DATABASE_URL: url.href, DATA_DIR: root, DATABASE_POOL_SIZE: '4',
    FERAE_BATCH_SLOTS: '2', FERAE_LOCAL_CPU_CORES: '1', FERAE_LOCAL_MEMORY_MB: '512',
    FERAE_LOCAL_CHILD_SLOTS: '1', FERAE_LOCAL_IO_SLOTS: '1', INDEX_ENRICHMENT_ENABLED: 'true',
    FERAE_TEXT_PROCESSOR: 'legacy', FERAE_STRUCTURE_PROCESSOR: 'legacy',
  });
  try {
    await admin.query('BEGIN');
    await admin.query('SELECT pg_advisory_xact_lock(7631001)');
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await admin.query('CREATE SCHEMA ' + schema);
    await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query('COMMIT');
    await admin.query('SET search_path=' + schema + ',public');
    const { db, transaction, migrate } = await import('../../server/db.js');
    const { claimJob, finishJob, releaseInterruptedJob } = await import('../../server/research/jobs.js');
    const { startResearchWorker } = await import('../../server/research/worker.js');
    const { enqueueParse } = await import('../../server/research/enqueue.js');
    const user = randomUUID(), workspace = randomUUID(), one = randomUUID(), two = randomUUID();
    const cost = (skip?: string) => transaction(async client => {
      await lockBudget(client);
      return activeBudget(client, skip);
    });
    const add = async (project: string, kind = 'suggestions', age = 0, queue = 'batch') => {
      const id = randomUUID();
      await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,created_at,queue,payload)
        VALUES($1,$2,$3,$4,$5,now()-interval '1 second'*$6,$7,$8)`,
      [id, user, workspace, project, kind, age, queue, { priority: 'interactive', io_slots: 0 }]);
      return id;
    };
    const take = async (expected: string) => {
      const job = await claimJob('batch');
      assert.equal(job?.id, expected);
      await finishJob(job!, 'succeeded', {});
    };
    try {
      await migrate();
      await t.test('pg-pool next-tick handoff is distinct from a real connection shortage', async () => {
        const single = new pg.Pool({ connectionString: url.href, max: 1, connectionTimeoutMillis: 2000 });
        try {
          await single.query('SELECT 1');
          const first = single.connect();
          const immediate = connectionBacklog(single);
          const client = await first;
          const queued = single.connect();
          const contended = connectionBacklog(single);
          client.release();
          (await queued).release();
          assert.equal(immediate, 0);
          assert.equal(contended, 1);
          assert.equal(connectionBacklog(single), 0);
        } finally { await single.end(); }
      });
      await db.query("INSERT INTO workspaces(id,name) VALUES($1,'scheduler')", [workspace]);
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'reader','member')", [user, workspace]);
      for (const project of [one, two]) await db.query(
        "INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'test')", [project, workspace, user],
      );
      await t.test('a claim waiting for the shared budget records the grant time after the new arrival', async () => {
        const holder = await db.connect();
        let pending: ReturnType<typeof claimJob>;
        let id: string;
        try {
          await holder.query('BEGIN');
          await lockBudget(holder);
          const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
          pending = claimJob('batch');
          const deadline = performance.now() + 5000;
          while (!(await admin.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) {
            assert.ok(performance.now() < deadline, 'claim did not wait for the shared budget');
            await delay(10);
          }
          id = await add(one);
        } finally {
          await holder.query('ROLLBACK');
          holder.release();
        }
        const job = await pending;
        assert.equal(job?.id, id);
        const timestamps = (await db.query(`SELECT j.updated_at>=j.created_at AS job_updated,
          a.started_at>=j.created_at AS attempt_started
          FROM research_job_attempts a JOIN research_jobs j ON j.id=a.job_id WHERE j.id=$1`, [id])).rows[0];
        await finishJob(job!, 'succeeded', {});
        assert.deepEqual(timestamps, { job_updated: true, attempt_started: true });
      });

      for (const queue of ['batch', 'interactive'] as const) {
        await t.test(`shutdown rolls back a blocked ${queue} claim without spending an attempt`, async subtest => {
          const id = await add(one, queue === 'batch' ? 'suggestions' : 'dictionary', 0, queue);
          subtest.after(async () => { await db.query('DELETE FROM research_jobs WHERE id=$1', [id]); });
          const stop = new AbortController();
          let pending: ReturnType<typeof claimJob>;
          const holder = await db.connect();
          try {
            await holder.query('BEGIN');
            // Block before admission for batch and after the lease update for
            // interactive work. The latter also exercises rollback of queue turns.
            if (queue === 'batch') await lockBudget(holder);
            else await holder.query('LOCK TABLE research_job_attempts IN SHARE MODE');
            pending = claimJob(queue, undefined, stop.signal);
            const deadline = performance.now() + 5000;
            while (!(await holder.query('SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount) {
              assert.ok(performance.now() < deadline, 'claim did not reach the database lock');
              await delay(10);
            }
            stop.abort();
          } finally {
            await holder.query('ROLLBACK');
            holder.release();
          }
          await assert.rejects(pending, { name: 'AbortError' });
          const state = await db.query('SELECT status,attempts,lease_owner FROM research_jobs WHERE id=$1', [id]);
          assert.deepEqual(state.rows, [{ status: 'queued', attempts: 0, lease_owner: null }]);
          assert.equal((await db.query('SELECT FROM research_job_attempts WHERE job_id=$1', [id])).rowCount, 0);
          const next = await claimJob(queue);
          assert.ok(next);
          assert.equal(next.id, id);
          assert.equal(next.attempts, 1);
          await finishJob(next, 'succeeded', {});
        });
      }

      await t.test('concurrent clients respect a shared limit, project turns and the interactive lane', async () => {
        const first = await add(one);
        const next = await add(one);
        const other = await add(two);
        const interactive = await add(one, 'dictionary', 0, 'interactive');
        const claims = await Promise.all(Array.from({ length: 6 }, () => claimJob('batch')));
        assert.deepEqual(claims.flatMap(row => row ? [row.id] : []).sort(), [first, other].sort());
        assert.equal((await cost()).batchCount, 2);
        const foreground = await claimJob('interactive');
        assert.equal(foreground?.id, interactive);
        await finishJob(foreground!, 'succeeded', {});
        for (const job of claims) if (job) await finishJob(job, 'succeeded', {});
        await take(next);
      });

      await t.test('fresh turns and an aged backlog both progress when every arrival opens a project', async () => {
        const bulk: string[] = await Promise.all(Array.from({ length: 4 }, () => add(one, 'suggestions', 7200)));
        const serve = async () => {
          const job = await claimJob('batch');
          assert.ok(job);
          await finishJob(job, 'succeeded', {});
          return job.id;
        };
        const first = await serve();
        assert.ok(bulk.includes(first));
        const arrivals: string[] = [];
        const served: string[] = [];
        for (let i = 0; i < 6; i++) {
          const project = randomUUID();
          await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'new project')", [project, workspace, user]);
          arrivals.push(await add(project));
          served.push(await serve());
        }
        assert.equal(served[0], arrivals[0], 'a new short job gets a turn ahead of the same bulk project');
        assert.ok(bulk.includes(served[1]!), 'continuous first turns cannot starve an established project');
        assert.ok(served.slice(1).some(id => arrivals.includes(id)), 'an old backlog cannot monopolize dispatch');
        while (served.length < bulk.length + arrivals.length - 1) served.push(await serve());
        assert.deepEqual([first, ...served].sort(), [...bulk, ...arrivals].sort());
      });

      await t.test('small work passes fresh large work, old work progresses and locked rows are skipped', async () => {
        const large = await add(one, 'compile', 1);
        await take(await add(one));
        await db.query("UPDATE research_jobs SET created_at=now()-interval '10 seconds' WHERE id=$1", [large]);
        const small = await add(one);
        await take(large);
        await take(small);
        const enrichment = await add(one, 'index_enrichment', 60);
        const ready = await add(one);
        await take(enrichment);
        const unlocked = await add(one);
        await admin.query('BEGIN');
        try {
          await admin.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [ready]);
          await take(unlocked);
        } finally { await admin.query('ROLLBACK'); }
        await take(ready);
      });

      const batchRows = async (count: number, status: 'queued' | 'succeeded', age = 0, delay = 0) => {
        const inserted = await db.query<{ id: string }>(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,
          kind,status,created_at,available_at)
          SELECT gen_random_uuid(),$1,$2,$3,'suggestions',$4,now()-interval '1 second'*$5,now()+interval '1 second'*$6
          FROM generate_series(1,$7::int) RETURNING id`, [user, workspace, one, status, age, delay, count]);
        return inserted.rows.map(row => row.id);
      };
      const removeRows = async (ids: string[]) => {
        if (ids.length) await db.query('DELETE FROM research_jobs WHERE id=ANY($1::uuid[])', [ids]);
      };

      await t.test('a delayed backlog does not determine eligibility or count toward the depth hint', async () => {
        const future = await batchRows(150, 'queued', 0, 3600);
        try {
          assert.equal(await transaction(lockBatchBudget), false);
          assert.equal(await claimJob('batch'), null);
          await db.query('UPDATE research_jobs SET available_at=now() WHERE id=$1', [future[0]]);
          await take(future[0]!);
          assert.equal(await claimJob('batch'), null);
        } finally { await removeRows(future); }
      });

      const skipLocked = async (depth: number) => {
        const held = [];
        for (const age of [90, 80, 70, 60]) held.push(await add(one, 'suggestions', age));
        const extra = await batchRows(depth, 'queued', 55);
        const locked = [...held, ...extra];
        const oldestFree = await add(one, 'suggestions', 50);
        const youngest = await add(one, 'suggestions', 40);
        assert.equal(await transaction(lockBatchBudget), depth > 0);
        await admin.query('BEGIN');
        try {
          await admin.query('SELECT id FROM research_jobs WHERE id=ANY($1::uuid[]) FOR UPDATE', [locked]);
          await take(oldestFree);
          await take(youngest);
          assert.equal(await claimJob('batch'), null);
          const attempts = await db.query('SELECT 1 FROM research_job_attempts WHERE job_id=ANY($1::uuid[])', [locked]);
          assert.equal(attempts.rowCount, 0);
        } finally { await admin.query('ROLLBACK'); }
        for (const id of held) await take(id);
        await removeRows(extra);
      };
      for (const depth of [0, 129]) {
        await t.test(`locked rows leave no attempts with ${depth} extra locked jobs`, () => skipLocked(depth));
      }

      // Small and populated tables can use different scans when PostgreSQL
      // verifies the preferred row. Check the outcome without pinning a plan.
      const cancelDuringClaim = async (history: number, depth: number) => {
        const completed = await batchRows(history, 'succeeded');
        const waiting = await batchRows(depth, 'queued');
        const cancelled = await add(one, 'suggestions', 60);
        const next = await add(one, 'suggestions', 50);
        await db.query('ANALYZE research_jobs');
        assert.equal(await transaction(lockBatchBudget), depth > 0);
        // In this isolated schema, pause the ranking join inside the claim
        // snapshot. The extra row cannot match a job, and holds no job lock.
        await admin.query(`ALTER TABLE queue_document_scopes RENAME TO original_scopes;
          CREATE VIEW queue_document_scopes AS SELECT * FROM original_scopes UNION ALL
          SELECT gen_random_uuid() AS job_id,NULL::uuid AS scope_id
          FROM pg_advisory_xact_lock(7631043,'research_jobs'::regclass::int)`);
        let pending: ReturnType<typeof claimJob> | undefined;
        try {
          await admin.query('BEGIN');
          const { rows: [{ pid }] } = await admin.query(
            "SELECT pg_backend_pid() AS pid,pg_advisory_xact_lock(7631043,'research_jobs'::regclass::int)");
          pending = claimJob('batch');
          const deadline = performance.now() + 5000;
          while (!(await admin.query('SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount) {
            assert.ok(performance.now() < deadline, 'claim did not reach the snapshot fence');
            await delay(10);
          }
          await admin.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [cancelled]);
          await admin.query('COMMIT');
          const job = await pending;
          assert.equal(job?.id, next);
          await finishJob(job!, 'succeeded', {});
          assert.equal((await db.query('SELECT 1 FROM research_job_attempts WHERE job_id=$1', [cancelled])).rowCount, 0);
        } finally {
          await admin.query('ROLLBACK');
          await pending?.catch(() => undefined);
          await admin.query('DROP VIEW queue_document_scopes; ALTER TABLE original_scopes RENAME TO queue_document_scopes');
          await removeRows([...completed, ...waiting]);
        }
      };
      for (const [history, depth] of [[0, 0], [2000, 0], [2000, 129]] as const) {
        await t.test(`a cancellation after the claim snapshot prevents the grant with ${history} completed and ${depth} waiting jobs`,
          () => cancelDuringClaim(history, depth));
      }

      const source = async (format: 'markdown' | 'pdf' | 'office' | 'latex') => {
        const document = randomUUID();
        await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'cost',$4)",
          [document, workspace, user, format]);
        await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [one, document]);
        const revise = async (bytes: number, mime = format === 'pdf' ? 'application/pdf' : 'text/markdown') => {
          const id = randomUUID();
          await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
            VALUES($1,$2,'fixture','fixture',$3,'unused',$4)`,
          [id, document, mime, bytes]);
          await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, id]);
          return id;
        };
        return { document, revise };
      };

      await t.test('small Office and TeX sources still reserve the conversion or PDF processing slot', async () => {
        const { officeFormats } = await import('../../server/tools/formats.js');
        const office = await source('office'), tex = await source('latex');
        try {
          for (const [{ document, revise }, mime] of [
            [office, officeFormats['.docx']], [tex, 'application/zip'], [tex, 'text/x-tex'],
          ] as const) {
            const queued = await enqueueParse(document, await revise(1024, mime), user);
            const running = await claimJob('batch');
            assert.equal(running?.id, queued);
            assert.deepEqual(await cost(), {
              batchCount: 1, cpuCores: 1, memoryMb: 256, ioSlots: 1, childSlots: 1, gpuMemoryMb: 0,
            }, mime);
            const other = await add(one);
            assert.equal(await claimJob('batch'), null);
            await finishJob(running!, 'succeeded', {});
            await take(other);
          }
        } finally {
          await db.query('DELETE FROM documents WHERE id=ANY($1::uuid[])', [[office.document, tex.document]]);
        }
      });

      await t.test('mixed claims keep the interactive lane open when an old batch job needs to drain', async () => {
        const small = await add(one);
        const running = await claimJob('batch');
        const old = await add(one, 'compile', 60);
        const interactive = await add(one, 'dictionary', 0, 'interactive');
        try {
          assert.equal(running?.id, small);
          // Give the batch queue an earlier turn than the interactive one.
          await db.query(`UPDATE queue_turns SET served_at=now()-interval '1 hour'
            WHERE scope_id=$1 AND queue='batch'`, [one]);
          await db.query(`INSERT INTO queue_turns(queue,scope_id,served_at) VALUES('interactive',$1,now())
            ON CONFLICT(queue,scope_id) DO UPDATE SET served_at=excluded.served_at`, [one]);
          const foreground = await claimJob();
          assert.equal(foreground?.id, interactive);
          await finishJob(foreground!, 'succeeded', {});
          assert.equal(await claimJob('batch'), null);
          await finishJob(running!, 'succeeded', {});
          await take(old);
        } finally { await removeRows([small, old, interactive]); }
      });

      const childJob = async (age = 0) => {
        const id = await add(one, 'parse', age);
        await db.query(`UPDATE research_jobs SET processing_plan=jsonb_set(processing_plan,
          '{processors,text}',to_jsonb('rust'::text)) WHERE id=$1`, [id]);
        return id;
      };
      for (const depth of [0, 129]) {
        await t.test(`a solver holding the only I/O slot allows CPU backfill at queue depth +${depth}`, async () => {
          const resources = { ...budget, mode: 'fixed' as const, cpuCores: 2, childSlots: 2 };
          const claim = () => claimJob('batch', { budget: resources, limit: 4 });
          const solver = await add(two, 'external_run', 0, 'external');
          const ids = [solver];
          try {
            await db.query('INSERT INTO executor_runs(job_id,dispatched_at) VALUES($1,now())', [solver]);
            await db.query('INSERT INTO local_execution_reservations VALUES($1,1,128,1,1,0)', [solver]);
            const heavy = await add(one, 'compile', 60);
            const first = await add(one, 'suggestions', 20);
            const second = await add(one, 'suggestions', 10);
            ids.push(heavy, first, second, ...await batchRows(depth, 'queued'));
            const a = await claim();
            assert.equal(a?.id, first);
            const b = await claim();
            assert.equal(b?.id, second, 'batch completion cannot release the solver I/O reservation');
            assert.equal(await claim(), null);
            assert.equal((await cost()).cpuCores, 2);
            await finishJob(a!, 'succeeded', {});
            await finishJob(b!, 'succeeded', {});

            // The solver leaves one child slot. An aged Rust job can still
            // drain another batch child's slot, even though compile cannot.
            const active = await childJob(20);
            ids.push(active);
            const child = await claim();
            assert.equal(child?.id, active);
            const old = await childJob(45);
            ids.push(old, await add(one));
            assert.equal(await claim(), null, 'an aged child should wait for the batch child to finish');
            await finishJob(child!, 'succeeded', {});
            const next = await claim();
            assert.equal(next?.id, old);
            await finishJob(next!, 'succeeded', {});
            await db.query("UPDATE research_jobs SET status='succeeded' WHERE id=$1", [solver]);
            const resumed = await claim();
            assert.equal(resumed?.id, heavy);
            await finishJob(resumed!, 'succeeded', {});
          } finally { await removeRows(ids); }
        });
      }

      await t.test('unrestricted turns rank the pinned revision and keep older jobs FIFO', async () => {
        const { document, revise } = await source('markdown');
        try {
          const large = await enqueueParse(document, await revise(262144), user);
          const latest = await revise(262143);
          const small = await enqueueParse(document, latest, user);
          await admin.query('BEGIN');
          try {
            // A revision row lock must not hide its job. The small winner
            // also proves we classified the older job by its own revision.
            await db.query(`UPDATE research_jobs SET created_at=statement_timestamp()-
              CASE WHEN id=$1 THEN interval '100 milliseconds' ELSE interval '0' END WHERE document_id=$2`, [large, document]);
            await admin.query('SELECT id FROM document_revisions WHERE document_id=$1 FOR UPDATE', [document]);
            const winner = await claimJob();
            assert.equal(winner?.id, small);
            assert.equal(winner?.revision_id, latest);
            assert.equal(winner?.project_id, null);
            await finishJob(winner!, 'succeeded', {});
          } finally { await admin.query('ROLLBACK'); }
          await db.query("UPDATE research_jobs SET created_at=now()-interval '10 seconds' WHERE id=$1", [large]);
          const noRevision = await add(one);
          await take(await add(two)); // Another project's turn still precedes this project's FIFO.
          await take(large);
          await take(noRevision);
        } finally { await db.query('DELETE FROM documents WHERE id=$1', [document]); }
      });

      await t.test('an aged PDF still needs a full core and a cascading delete releases a locked deep head', async () => {
        const { document, revise } = await source('pdf');
        const waiting: string[] = [];
        try {
          const active = await add(one);
          waiting.push(active);
          const running = await claimJob('batch');
          assert.equal(running?.id, active);
          const revision = await revise(512);
          const pdf = await enqueueParse(document, revision, user);
          await db.query("UPDATE research_jobs SET created_at=now()-interval '10 seconds' WHERE id=$1", [pdf]);
          assert.equal(await claimJob('batch'), null, 'the MIME cost applies beyond the short preference window');
          const reading = await add(one, 'dictionary', 0, 'interactive');
          await db.query('UPDATE research_jobs SET document_id=$2,revision_id=$3 WHERE id=$1', [reading, document, revision]);
          const foreground = await claimJob();
          assert.equal(foreground?.id, reading, 'a mixed claim must still admit interactive work on the same PDF');
          await finishJob(foreground!, 'succeeded', {});

          const next = await add(one, 'suggestions', 5);
          waiting.push(next, ...await batchRows(129, 'queued'));
          assert.equal(await transaction(lockBatchBudget), true);
          await db.query("UPDATE research_jobs SET created_at=now()-interval '60 seconds' WHERE id=$1", [pdf]);
          assert.equal(await claimJob('batch'), null, 'wait for the full core before admitting more small work');
          await admin.query('BEGIN');
          try {
            await admin.query('DELETE FROM documents WHERE id=$1', [document]);
            await take(next);
            await admin.query('COMMIT');
          } finally { await admin.query('ROLLBACK'); }
          assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE id=$1', [pdf])).rowCount, 0);
          await finishJob(running!, 'succeeded', {});
        } finally {
          await removeRows(waiting);
          await db.query('DELETE FROM documents WHERE id=$1', [document]);
        }
      });

      await t.test('a pinned Rust plan reserves a child without blocking small in-process work', async () => {
        const running = await childJob();
        const job = await claimJob('batch');
        assert.equal(job?.id, running);
        assert.equal((await cost()).childSlots, 1);
        const next = await childJob();
        await take(await add(one));
        assert.equal(await claimJob('batch'), null);
        await finishJob(job!, 'succeeded', {});
        await take(next);
      });

      await t.test('an old heavy job drains the remaining half-core instead of starving behind short jobs', async () => {
        const active = await add(one);
        const first = await claimJob('batch');
        assert.equal(first?.id, active);
        const old = await add(one, 'compile', 60);
        const small = await add(one);
        assert.equal(await claimJob('batch'), null);
        await finishJob(first!, 'succeeded', {});
        await take(old);
        await take(small);
      });

      await t.test('expired attempts release capacity, stale owners cannot finish and cancellation survives restart', async () => {
        const id = await add(one, 'compile');
        const first = (await claimJob('batch'))!;
        assert.equal(first.id, id);
        assert.equal((await cost()).ioSlots, 1);
        await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
        assert.equal((await cost()).batchCount, 0);
        const second = (await claimJob('batch'))!;
        assert.equal(second.id, id);
        assert.notEqual(first.lease_owner, second.lease_owner);
        await finishJob(first, 'succeeded', {});
        assert.equal((await cost()).batchCount, 1);
        await db.query('UPDATE research_jobs SET cancel_requested=true WHERE id=$1', [id]);
        await releaseInterruptedJob(second);
        assert.equal(await claimJob('batch'), null);
        assert.deepEqual((await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [id])).rows,
          [{ status: 'lease_expired' }, { status: 'cancelled' }]);
      });

      await t.test('a remote poll releases the worker but local tool reservations survive until cancellation is sent', async () => {
        const id = await add(one, 'external_run', 0, 'external');
        await db.query('INSERT INTO executor_runs(job_id,dispatched_at) VALUES($1,now())', [id]);
        await db.query('INSERT INTO local_execution_reservations VALUES($1,1,128,1,1,0)', [id]);
        const pending = await add(one);
        assert.equal((await cost()).cpuCores, 1);
        assert.equal((await cost(id)).cpuCores, 0);
        assert.equal(await claimJob('batch'), null);
        await db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [id]);
        assert.equal(await claimJob('batch'), null);
        await db.query("UPDATE research_jobs SET status='failed',error_code='access_changed' WHERE id=$1", [id]);
        assert.equal((await cost()).cpuCores, 1);
        assert.equal(await claimJob('batch'), null);
        await db.query('UPDATE executor_runs SET cancel_sent_at=now() WHERE job_id=$1', [id]);
        await take(pending);
      });

      await t.test('failed authorization holds local resources until the executor acknowledges the stop', async () => {
        const { reserveTool, releaseTool } = await import('../../server/scheduling/external.js');
        const demand = { cpuCores: 1, memoryMb: 256, ioSlots: 1, childSlots: 1, gpuMemoryMb: 0 };
        for (const [error, cancel, stage, hold] of [
          ['access_changed', false, 'failed', true],
          ['tool_unavailable', false, 'failed', true],
          ['approval_required', false, 'failed', true],
          ['approval_changed', false, 'failed', true],
          ['knowledge_changed', false, 'failed', true],
          ['execution_failure', true, 'failed', true],
          ['permission_changed', false, 'dispatch_refused', true],
          ['invalid_output', false, 'failed', false],
        ] as const) {
          const first = await add(one, 'external_run', 0, 'external');
          const next = await add(two, 'external_run', 0, 'external');
          const pending = await add(two);
          await db.query('INSERT INTO executor_runs(job_id,dispatched_at) VALUES($1,now()),($2,now())', [first, next]);
          assert.equal(await transaction(client => reserveTool(client, first, demand)), true, error);
          await db.query("UPDATE research_jobs SET status='failed',error_code=$2,cancel_requested=$3,progress=$4 WHERE id=$1",
            [first, error, cancel, { stage }]);
          assert.equal((await cost()).cpuCores, hold ? 1 : 0, error);
          assert.equal((await cost(first)).cpuCores, 0, error);
          assert.equal(await transaction(client => reserveTool(client, next, demand)), !hold, error);
          if (hold) {
            assert.equal(await claimJob('batch'), null, error);
            await db.query('UPDATE executor_runs SET cancel_sent_at=now(),cancel_due_at=NULL WHERE job_id=$1', [first]);
            assert.equal(await transaction(client => reserveTool(client, next, demand)), true, error);
          }
          await transaction(client => releaseTool(client, next));
          await take(pending);
        }
      });

      await t.test('two real worker instances stop together and recover each parse exactly once', async () => {
        const revisions: string[] = [];
        for (const project of [one, two, one]) {
          const document = randomUUID(), revision = randomUUID();
          const path = join(root, document + '.md');
          await writeFile(path, markdownFixture);
          await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'fixture','markdown')",
            [document, workspace, user]);
          await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
            VALUES($1,$2,$3,'fixture.md','text/markdown',$4,$5)`,
          [revision, document, createHash('sha256').update(markdownFixture).digest('hex'), path, Buffer.byteLength(markdownFixture)]);
          await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, revision]);
          await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
          await enqueueParse(document, revision, user);
          revisions.push(revision);
        }
        const waitFor = async (sql: string, count: number) => {
          const deadline = Date.now() + 10_000;
          while ((await admin.query(sql)).rowCount !== count) {
            assert.ok(Date.now() < deadline, 'worker did not reach expected state');
            await delay(10);
          }
        };
        await admin.query('BEGIN');
        await admin.query('SELECT id FROM document_revisions WHERE id=ANY($1::uuid[]) FOR UPDATE', [revisions]);
        const workers = await Promise.all([startResearchWorker(), startResearchWorker()]);
        try {
          await waitFor("SELECT id FROM research_jobs WHERE status='running'", 2);
        } finally {
          const stopping = workers.map(stop => stop());
          await admin.query('COMMIT');
          await Promise.all(stopping);
        }
        assert.equal((await cost()).batchCount, 0);
        assert.equal((await db.query("SELECT 1 FROM research_job_attempts WHERE status='interrupted'")).rowCount, 2);
        const resumed = await Promise.all([startResearchWorker(), startResearchWorker()]);
        try {
          await waitFor("SELECT id FROM research_jobs WHERE revision_id IS NOT NULL AND status='succeeded'", 9);
        } finally { await Promise.all(resumed.map(stop => stop())); }
        assert.equal((await db.query('SELECT 1 FROM document_indexes')).rowCount, 3);
        assert.equal((await db.query('SELECT 1 FROM document_enrichments')).rowCount, 6);
        assert.equal((await db.query('SELECT 1 FROM research_job_attempts WHERE finished_at IS NULL')).rowCount, 0);
      });
    } finally { await db.end(); }
  } finally {
    restore();
    await admin.query('ROLLBACK');
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
    await rm(root, { recursive: true, force: true });
  }
});
