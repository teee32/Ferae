import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import type { PoolClient } from '../../server/db.js';
import type { ParsedBlock, ResearchJob, WorkerContext } from '../../server/research/types.js';

test('durable indexing keeps lease, authorization and atomic publication fences', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000,
}, async t => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL!, max = process.env.DATABASE_POOL_SIZE;
  const url = new URL(original), schema = 'persistence_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  await admin.query('BEGIN');
  await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query('COMMIT');
  await admin.query('SET search_path=' + schema + ',public');
  await admin.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  process.env.DATABASE_POOL_SIZE = '2';
  const { db, migrate, transaction, closeDb } = await import('../../server/db.js');
  const { heartbeat, checkpoint, finishJob, assertSourceJobActive } = await import('../../server/research/jobs.js');
  const { enqueueEnrichments, lockPublishAccess, reconcileEnrichments, runEnrichment } = await import('../../server/research/enrichment.js');
  const { publishSourceIndex, finishPublishedSource } = await import('../../server/research/publication-lease.js');
  const { saveBlocks } = await import('../../server/research/indexer.js');
  const { digest } = await import('../../server/research/text.js');
  const { legacyProcessingPlan } = await import('../../server/processing/context.js');
  const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID();
  const scope = randomUUID(), branch = randomUUID(), child = randomUUID(), shared = randomUUID(), unrelated = randomUUID();
  const leaseLost = { code: 'job_cancelled' }, revoked = { code: 'DOCUMENT_READ_ONLY' };
  const context = (job: ResearchJob): WorkerContext => ({
    signal: new AbortController().signal,
    checkpoint: progress => checkpoint(job, progress),
    assertActive: async client => { await assertSourceJobActive(job, client); },
  });
  async function seed(): Promise<ResearchJob> {
    const document = randomUUID(), revision = randomUUID();
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'test','markdown')", [document, workspace, owner]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
      VALUES($1,$2,'fixture','fixture.md','text/markdown','not-read.md',32)`, [revision, document]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, document]);
    return (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,status,lease_owner,lease_until)
      VALUES($1,$2,$3,$4,$5,'parse','running',$6,clock_timestamp()+interval '60 seconds') RETURNING *`,
    [randomUUID(), owner, workspace, document, revision, randomUUID()])).rows[0]!;
  }
  const snapshot = async (job: ResearchJob) => (await db.query(`SELECT xmin::text,progress,event_cursor,
    extract(epoch from lease_until)::text AS expires FROM research_jobs WHERE id=$1`, [job.id])).rows[0];
  const blocks = (prefix: string, count = 1): ParsedBlock[] => Array.from({ length: count }, (_, ordinal) => {
    const text = prefix + ' "中文" \\ 😀\n' + ordinal;
    return { text, heading: prefix, locator: { type: 'markdown', quote: text, start: 0, end: text.length } };
  });
  // Wait until the publisher has actually reached this row. A fixed delay
  // alone would allow a test to pass without exercising a lock wait.
  async function duringLock(sql: string | ((client: PoolClient) => Promise<void>), params: string[], check: () => Promise<void>) {
    const client = await db.connect();
    await client.query('BEGIN');
    try {
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      if (typeof sql === 'string') await client.query(sql, params);
      else await sql(client);
      const pending = check().then(() => null, (error: unknown) => error);
      let waiting = false;
      for (let i = 0; i < 100; i++) {
        waiting = Boolean((await admin.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))', [pid])).rowCount);
        if (waiting) break;
        await delay(10);
      }
      await client.query('COMMIT');
      const error = await pending;
      if (error) throw error;
      assert.ok(waiting, 'publisher must wait for the exact authority or lease row');
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  try {
    await migrate();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
    for (const user of [owner, editor]) {
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [user, workspace]);
    }
    for (const [id, parent] of [[scope, null], [branch, scope], [child, branch], [shared, null], [unrelated, null]]) {
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,parent_id) VALUES($1,$2,$3,'project',$4)", [id, workspace, owner, parent]);
      await db.query('INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,$3)', [id, editor, id === shared ? 'editor' : 'viewer']);
    }

    await t.test('index, exact attempt and job result commit together or all roll back', async () => {
      const job = await seed();
      const rows = blocks('commit', 2);
      await db.query('UPDATE research_jobs SET attempts=1 WHERE id=$1', [job.id]);
      job.attempts = 1;
      const atomic = context(job);
      atomic.completeSource = async (client, result) => {
        await atomic.assertActive(client);
        await finishPublishedSource(client, job, result);
      };
      const publish = () => saveBlocks(job, rows, [], atomic);
      const initial = await snapshot(job);
      await assert.rejects(publish(), leaseLost);
      assert.deepEqual(await snapshot(job), initial);
      assert.equal((await db.query('SELECT 1 FROM source_blocks WHERE revision_id=$1', [job.revision_id])).rowCount, 0);
      await db.query('INSERT INTO research_job_attempts(job_id,attempt,lease_owner) VALUES($1,1,$2)', [job.id, job.lease_owner]);
      await duringLock('UPDATE research_job_attempts SET lease_owner=gen_random_uuid() WHERE job_id=$1',
        [job.id], () => assert.rejects(publish(), leaseLost));
      assert.deepEqual(await snapshot(job), initial);
      assert.equal((await db.query('SELECT 1 FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rowCount, 0);
      assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE revision_id=$1 AND kind='index_enrichment'", [job.revision_id])).rowCount, 0);
      await db.query('UPDATE research_job_attempts SET lease_owner=$2 WHERE job_id=$1', [job.id, job.lease_owner]);
      const result = await publish();
      const row = (await db.query(`SELECT j.status,j.result,j.lease_owner,j.event_cursor,a.status AS attempt,a.finished_at,
        j.xmin=a.xmin AND a.xmin=i.xmin AND b.xmin=i.xmin AS atomic
        FROM research_jobs j JOIN research_job_attempts a ON j.id=a.job_id
        JOIN document_indexes i USING(revision_id)
        JOIN source_blocks b ON b.revision_id=i.revision_id AND b.ordinal=0 WHERE j.id=$1`, [job.id])).rows[0];
      assert.equal(row.status, 'succeeded');
      assert.equal(row.attempt, 'succeeded');
      assert.ok(row.finished_at && row.atomic);
      assert.equal(row.lease_owner, null);
      assert.deepEqual(row.result, result);
      assert.equal(Number(row.event_cursor), Number(initial.event_cursor) + 1);
    });

    await t.test('fresh checks and duplicate checkpoints preserve the tuple and replay cursor', async () => {
      const job = await seed();
      const initial = await snapshot(job);
      await heartbeat(job);
      await assertSourceJobActive(job);
      assert.deepEqual(await snapshot(job), initial);
      await checkpoint(job, { stage: 'parsing', progress: 0 });
      const changed = await snapshot(job);
      assert.notEqual(changed.xmin, initial.xmin);
      assert.equal(Number(changed.event_cursor), Number(initial.event_cursor) + 1);
      await checkpoint(job, { progress: 0, stage: 'parsing' });
      await heartbeat(job);
      assert.deepEqual(await snapshot(job), changed);
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '3 seconds' WHERE id=$1", [job.id]);
      await heartbeat(job);
      const renewed = await snapshot(job);
      assert.equal(renewed.event_cursor, changed.event_cursor);
      assert.ok((await db.query("SELECT 1 FROM research_jobs WHERE id=$1 AND lease_until BETWEEN clock_timestamp()+interval '55 seconds' AND clock_timestamp()+interval '60 seconds'", [job.id])).rowCount);
      await heartbeat(job);
      assert.deepEqual(await snapshot(job), renewed);
      for (const change of ["status='cancelled'", 'cancel_requested=true', 'lease_owner=gen_random_uuid()', "lease_until=clock_timestamp()-interval '1 second'"]) {
        const stale = await seed();
        await db.query('UPDATE research_jobs SET ' + change + ' WHERE id=$1', [stale.id]);
        const before = await snapshot(stale);
        await assert.rejects(heartbeat(stale), leaseLost);
        await assert.rejects(assertSourceJobActive(stale), leaseLost);
        await assert.rejects(checkpoint(stale, { stage: 'parsing' }), leaseLost);
        assert.deepEqual(await snapshot(stale), before);
      }
    });

    await t.test('a waiting heartbeat or duplicate checkpoint honors an intervening renewal, cancellation or new owner', async () => {
      for (const write of [heartbeat, (job: ResearchJob) => checkpoint(job, { stage: 'indexed' })]) {
        for (const change of ['renew', 'cancel', 'transfer']) {
          const job = await seed();
          await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '5 seconds' WHERE id=$1", [job.id]);
          let winner: string | undefined;
          await duringLock(async writer => {
            const edits = change === 'cancel' ? 'cancel_requested=true' : change === 'transfer' ? 'lease_owner=gen_random_uuid()'
              : "lease_until=clock_timestamp()+interval '60 seconds',progress=jsonb_build_object('stage','indexed')";
            winner = (await writer.query('UPDATE research_jobs SET ' + edits + ' WHERE id=$1 RETURNING xmin::text', [job.id])).rows[0].xmin;
          }, [], () => change === 'renew' ? write(job) : assert.rejects(write(job), leaseLost));
          assert.equal((await snapshot(job)).xmin, winner);
        }
      }
    });

    await t.test('only relevant grants are locked and a readable chain can differ from the editing link', async () => {
      const job = await seed();
      const scoped = (await db.query<ResearchJob>('UPDATE research_jobs SET user_id=$2,project_id=$3 WHERE id=$1 RETURNING *', [job.id, editor, scope])).rows[0]!;
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$3),($2,$3)', [child, shared, job.document_id]);
      await assertSourceJobActive(scoped);
      const lock = (attempt = scoped) => transaction(async c => {
        await c.query("SET LOCAL lock_timeout='500ms'");
        await lockPublishAccess(c, attempt);
      });
      const blocker = await db.connect();
      await blocker.query('BEGIN');
      try {
        await blocker.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [unrelated]);
        await blocker.query('SELECT project_id FROM project_members WHERE project_id=$1 FOR UPDATE', [unrelated]);
        await lock();
        await lock({ ...scoped, user_id: owner });
      } finally { await blocker.query('ROLLBACK'); blocker.release(); }
      const fails = () => assert.rejects(transaction(c => lockPublishAccess(c, scoped)), revoked);
      await duringLock('UPDATE projects SET parent_id=$2 WHERE id=$1', [branch, unrelated], fails);
      await assert.rejects(assertSourceJobActive(scoped), { code: 'job_scope_changed' });
      await db.query('UPDATE projects SET parent_id=$2 WHERE id=$1', [branch, scope]);
      await duringLock('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [branch, editor], fails);
      await assert.rejects(assertSourceJobActive(scoped), { code: 'job_scope_changed' });
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [branch, editor]);
      await duringLock('DELETE FROM project_documents WHERE document_id=$1 AND project_id=$2', [job.document_id!, shared], fails);
      await assert.rejects(assertSourceJobActive(scoped), revoked);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [shared, job.document_id]);
      await duringLock('UPDATE users SET active=false WHERE id=$1', [editor], fails);
      await db.query("UPDATE users SET active=true,role='viewer' WHERE id=$1", [editor]);
      await assert.rejects(assertSourceJobActive(scoped), revoked);
      await fails();
      await db.query("UPDATE users SET role='member' WHERE id=$1", [editor]);
      await lock();
    });

    await t.test('document authority is live across ownership and head changes without changing the pinned input', async () => {
      const job = await seed();
      const replacement = randomUUID();
      await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
        VALUES($1,$2,'replacement','fixture.md','text/markdown','not-read.md',32)`, [replacement, job.document_id]);
      await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [replacement, job.document_id]);
      const original = blocks('pinned');
      await saveBlocks(job, original, [], context(job));
      assert.equal((await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rows[0].fingerprint, digest(JSON.stringify(original)));
      assert.equal((await db.query('SELECT 1 FROM document_indexes WHERE revision_id=$1', [replacement])).rowCount, 0);
      await duringLock('UPDATE documents SET owner_id=$2 WHERE id=$1', [job.document_id!, editor],
        () => assert.rejects(transaction(c => lockPublishAccess(c, job)), revoked));
      await assert.rejects(assertSourceJobActive(job), { code: 'DOCUMENT_NOT_FOUND' });
      await db.query('UPDATE users SET active=false WHERE id=$1', [owner]);
      await assert.rejects(assertSourceJobActive(job), { code: 'requester_inactive' });
      await db.query('UPDATE users SET active=true WHERE id=$1', [owner]);
    });

    await t.test('one batch publishes without DDL, preserves the old generation on abort and rejects incomplete inserts', async () => {
      const job = await seed();
      const original = blocks('first', 3);
      await saveBlocks(job, original, [], context(job), undefined, async client => {
        assert.equal((await client.query("SELECT to_regclass('pg_temp.processing_source_blocks') AS oid")).rows[0].oid, null);
      });
      const fingerprint = async () => (await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rows[0].fingerprint;
      await assert.rejects(saveBlocks(job, blocks('second', 2), [], context(job), undefined, async client => {
        assert.equal((await client.query('SELECT count(*)::int AS n FROM source_blocks WHERE revision_id=$1', [job.revision_id])).rows[0].n, 2);
        assert.equal(await fingerprint(), digest(JSON.stringify(original)));
        throw new Error('abort before commit');
      }), /abort before commit/);
      assert.equal(await fingerprint(), digest(JSON.stringify(original)));
      const bypass = { ...context(job), assertActive: async () => {} };
      for (const forged of [{ user_id: editor }, { project_id: scope }, { workspace_id: randomUUID() }, { kind: 'vibe' as const }]) {
        await assert.rejects(saveBlocks({ ...job, ...forged }, blocks('forged'), [], bypass), leaseLost);
      }
      assert.equal(await fingerprint(), digest(JSON.stringify(original)));
      await db.query('CREATE FUNCTION suppress_one() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ordinal=1 THEN RETURN NULL; END IF; RETURN NEW; END $$');
      await db.query('CREATE TRIGGER suppress_row BEFORE INSERT ON source_blocks FOR EACH ROW EXECUTE FUNCTION suppress_one()');
      try {
        for (const n of [4, 257]) {
          await assert.rejects(saveBlocks(job, blocks('incomplete', n), [], context(job)), { code: 'index_incomplete' });
          assert.equal(await fingerprint(), digest(JSON.stringify(original)));
        }
      } finally { await db.query('DROP TRIGGER suppress_row ON source_blocks'); }
    });

    await t.test('two simultaneous multi-batch publications isolate rows, reuse empty temp tables and recover after rollback or DISCARD TEMP', async () => {
      const jobs = [await seed(), await seed()];
      // Also exercise PostgreSQL's invalidation of a named diagnostic plan.
      const inspect = async (client: PoolClient) => (await client.query<{ oid: number; pid: number; count: number }>({
        name: 'inspect_current_stage', text: `SELECT
        'pg_temp.processing_source_blocks'::regclass::oid AS oid,pg_backend_pid() AS pid,count(*)::int AS count
        FROM pg_temp.processing_source_blocks`,
      })).rows[0]!;
      const relations = new Map<number, number>();
      let allowCommit!: () => void;
      const both = new Promise<void>(resolve => { allowCommit = resolve; });
      await Promise.all(jobs.map(async (job, i) => {
        const input = blocks('session ' + i, 273 + i);
        await saveBlocks(job, input, [], context(job), undefined, async client => {
          const stage = await inspect(client);
          relations.set(stage.pid, stage.oid);
          assert.equal(stage.count, input.length);
          if (relations.size === 2) allowCommit();
          await both;
        }).catch(error => { allowCommit(); throw error; });
      }));
      assert.equal(new Set(relations.values()).size, 2);
      const reserve = await db.connect();
      try {
        assert.equal((await inspect(reserve)).count, 0);
        const job = jobs[0]!;
        const before = await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id]);
        const next = blocks('rollback', 513);
        await assert.rejects(saveBlocks(job, next, [], context(job), undefined, async client => {
          const stage = await inspect(client);
          assert.equal(relations.get(stage.pid), stage.oid);
          assert.equal(stage.count, next.length);
          throw new Error('staged abort');
        }), /staged abort/);
        assert.deepEqual((await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [job.revision_id])).rows, before.rows);
        const reuse = await db.connect();
        try {
          assert.equal((await inspect(reuse)).count, 0);
          await reuse.query('DISCARD TEMP');
        } finally { reuse.release(); }
        const result = await saveBlocks(job, next, [], context(job), undefined, async client => {
          const stage = await inspect(client);
          assert.notEqual(relations.get(stage.pid), stage.oid);
          assert.equal(stage.count, next.length);
        });
        assert.equal(result.fingerprint, digest(JSON.stringify(next)));
        const rows = (await db.query('SELECT text,heading,locator FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [job.revision_id])).rows;
        assert.deepEqual(rows, next);
        const reconnect = await db.connect();
        const previous = (await inspect(reconnect)).pid;
        reconnect.release(true);
        // A document can exceed the byte budget even below the row limit.
        const wide = blocks('physical data '.repeat(115), 150);
        await saveBlocks(job, wide, [], context(job), undefined, async client => {
          const stage = await inspect(client);
          assert.notEqual(stage.pid, previous);
          assert.equal(stage.count, wide.length);
        });
      } finally { reserve.release(); }
    });

    await t.test('reconciliation recovers a replacement blocked by a running old target and does not duplicate work', async () => {
      const job = await seed();
      await saveBlocks(job, blocks('first'), [], context(job));
      const old = (await db.query<ResearchJob>(`UPDATE research_jobs SET status='running',lease_owner=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '60 seconds' WHERE revision_id=$1 AND kind='index_enrichment'
        AND payload->>'target'='lexical' RETURNING *`, [job.revision_id])).rows[0]!;
      await runEnrichment(old, context(old));
      const lexicalState = async () => (await db.query(`SELECT l.xmin::text,l.terms::text FROM source_lexical_indexes l
        JOIN source_blocks b ON b.id=l.block_id WHERE b.revision_id=$1`, [job.revision_id])).rows[0];
      const original = await lexicalState();
      await runEnrichment(old, context(old));
      assert.deepEqual(await lexicalState(), original, 'an identical replay does not rewrite the lexical tuple');
      await db.query(`UPDATE source_lexical_indexes SET terms=to_tsvector('simple','corrupt')
        WHERE block_id IN (SELECT id FROM source_blocks WHERE revision_id=$1)`, [job.revision_id]);
      await runEnrichment(old, context(old));
      assert.equal((await lexicalState()).terms, original.terms, 'a replay repairs mismatched data');
      await finishJob(job, 'succeeded', { fingerprint: old.payload.source_fingerprint });
      const plan = legacyProcessingPlan();
      plan.processors.structure = 'rust';
      const fresh = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,
        status,lease_owner,lease_until,processing_plan) VALUES($1,$2,$3,$4,$5,'parse','running',$6,clock_timestamp()+interval '60 seconds',$7) RETURNING *`,
      [randomUUID(), owner, workspace, job.document_id, job.revision_id, randomUUID(), JSON.stringify(plan)])).rows[0]!;
      const next = await saveBlocks(fresh, blocks('second'), [], context(fresh));
      await finishJob(fresh, 'succeeded', next);
      const pending = async () => (await db.query(`SELECT payload->>'target' AS target FROM research_jobs
        WHERE revision_id=$1 AND kind='index_enrichment' AND status='queued' AND payload->>'source_fingerprint'=$2
        ORDER BY target`, [job.revision_id, next.fingerprint])).rows.map(r => r.target);
      assert.deepEqual(await pending(), ['structure']);
      await db.query("UPDATE research_jobs SET status='succeeded',lease_until=NULL,lease_owner=NULL WHERE id=$1", [old.id]);
      await Promise.all([reconcileEnrichments(old), reconcileEnrichments(old)]);
      assert.deepEqual(await pending(), ['lexical', 'structure']);
      const restoredPlans = (await db.query("SELECT processing_plan FROM research_jobs WHERE revision_id=$1 AND status='queued'", [job.revision_id])).rows;
      assert.deepEqual(restoredPlans.map(row => row.processing_plan), [plan, plan]);
      const current = { ...old, payload: { ...old.payload, source_fingerprint: next.fingerprint } };
      await reconcileEnrichments(current);
      assert.deepEqual(await pending(), ['lexical', 'structure']);
      await db.query("UPDATE research_jobs SET status='failed' WHERE revision_id=$1 AND status='queued' AND payload->>'target'='structure'", [job.revision_id]);
      await reconcileEnrichments(current);
      assert.deepEqual(await pending(), ['lexical', 'structure']);
    });

    await t.test('a failed automatic task is never its own successor and cancellation does not restart it', async () => {
      const source = await seed();
      const data = await saveBlocks(source, blocks('no successor'), [], context(source));
      await finishJob(source, 'succeeded', data);
      const queued = (await db.query<ResearchJob & { chronological: boolean }>(`SELECT j.*,
          j.created_at>=p.indexed_at AND j.updated_at=j.created_at AND j.available_at=j.created_at AS chronological
        FROM research_jobs j JOIN document_index_publishers p ON p.revision_id=j.revision_id
        WHERE j.revision_id=$1 AND j.kind='index_enrichment' ORDER BY j.payload->>'target'`, [source.revision_id])).rows;
      assert.equal(queued.length, 2);
      const [failed,cancelled] = queued;
      await db.query("UPDATE research_jobs SET status='failed',error_code='requester_inactive' WHERE id=$1", [failed!.id]);
      await db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [cancelled!.id]);
      // Access may have returned by the time the worker handles the error.
      await reconcileEnrichments(failed!, true);
      await reconcileEnrichments(cancelled!, true);
      assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE revision_id=$1 AND status='queued'", [source.revision_id])).rowCount, 0);
      assert.ok(queued.every(row => row.chronological));
    });

    await t.test('a completed sibling honors cancellation of this generation, and a later reparse can request a new task', async () => {
      const source = await seed();
      const input = blocks('cancellation');
      const original = await saveBlocks(source, input, [], context(source));
      await finishJob(source, 'succeeded', original);
      const cancelled = (await db.query<ResearchJob>(`UPDATE research_jobs SET status='cancelled',cancel_requested=true
        WHERE revision_id=$1 AND payload->>'target'='structure' RETURNING *`, [source.revision_id])).rows[0]!;
      const lexical = (await db.query<ResearchJob>(`UPDATE research_jobs SET status='running',lease_owner=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '60 seconds' WHERE revision_id=$1 AND payload->>'target'='lexical' RETURNING *`,
      [source.revision_id])).rows[0]!;
      await finishJob(lexical, 'succeeded', await runEnrichment(lexical, context(lexical)));
      await reconcileEnrichments(lexical);
      const queued = async () => (await db.query("SELECT id FROM research_jobs WHERE revision_id=$1 AND status='queued'", [source.revision_id])).rows;
      assert.deepEqual(await queued(), []);
      const next = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,status,lease_owner,lease_until)
        VALUES($1,$2,$3,$4,$5,'parse','running',$6,clock_timestamp()+interval '60 seconds') RETURNING *`,
      [randomUUID(), owner, workspace, source.document_id, source.revision_id, randomUUID()])).rows[0]!;
      await saveBlocks(next, input, [], context(next));
      const tasks = await queued();
      assert.equal(tasks.length, 1);
      assert.notEqual(tasks[0].id, cancelled.id);
      assert.equal((await db.query('SELECT status FROM research_jobs WHERE id=$1', [cancelled.id])).rows[0].status, 'cancelled');
    });

    await t.test('a conflicting target started during staging predates the actual publication', async () => {
      const source = await seed();
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [shared, source.document_id]);
      const original = await saveBlocks(source, blocks('before staging'), [], context(source));
      await finishJob(source, 'succeeded', original);
      const next = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,status,lease_owner,lease_until)
        VALUES($1,$2,$3,$4,$5,'parse','running',$6,clock_timestamp()+interval '60 seconds') RETURNING *`,
      [randomUUID(), owner, workspace, source.document_id, source.revision_id, randomUUID()])).rows[0]!;
      let conflict: ResearchJob | undefined;
      const published = await saveBlocks(next, blocks('after staging', 257), [], {
        ...context(next),
        async assertActive(client) {
          await assertSourceJobActive(next, client);
          if (!client || conflict) return;
          // This other connection sees only the previous complete source.
          const queued = (await db.query<ResearchJob>(`UPDATE research_jobs SET status='cancelled',cancel_requested=true
            WHERE revision_id=$1 AND payload->>'target'='lexical' RETURNING *`, [source.revision_id])).rows[0]!;
          conflict = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,
            payload,status,lease_owner,lease_until) VALUES($1,$2,$3,$4,$5,'index_enrichment',$6,'running',$7,
            clock_timestamp()+interval '60 seconds') RETURNING *`,
          [randomUUID(), editor, workspace, source.document_id, source.revision_id, queued.payload, randomUUID()])).rows[0]!;
        },
      });
      await finishJob(next, 'succeeded', published);
      assert.ok(conflict);
      await finishJob(conflict, 'failed', null, 'DOCUMENT_READ_ONLY');
      await reconcileEnrichments(conflict, true);
      const queued = (await db.query(`SELECT user_id,payload->>'source_fingerprint' AS fingerprint FROM research_jobs
        WHERE revision_id=$1 AND payload->>'target'='lexical' AND status='queued'`, [source.revision_id])).rows;
      assert.deepEqual(queued, [{ user_id: owner, fingerprint: published.fingerprint }]);
    });

    await t.test('same-fingerprint recovery requires the actual successor, a current scope and a live account', async () => {
      const seedJob = await seed();
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [shared, seedJob.document_id]);
      const first = (await db.query<ResearchJob>('UPDATE research_jobs SET user_id=$2,project_id=$3 WHERE id=$1 RETURNING *',
        [seedJob.id, editor, shared])).rows[0]!;
      const input = blocks('unchanged');
      const original = await saveBlocks(first, input, [], context(first));
      await finishJob(first, 'succeeded', original);
      const prior = (await db.query<ResearchJob>(`UPDATE research_jobs SET status='running',lease_owner=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '60 seconds' WHERE revision_id=$1 AND kind='index_enrichment'
        AND payload->>'target'='lexical' RETURNING *`, [first.revision_id])).rows[0]!;
      assert.equal(prior.project_id, shared);
      const plan = legacyProcessingPlan();
      plan.processors.pdf_text = 'rust';
      const next = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,project_id,
        kind,status,lease_owner,lease_until,processing_plan) VALUES($1,$2,$3,$4,$5,$6,'parse','running',$7,
        clock_timestamp()+interval '60 seconds',$8) RETURNING *`,
      [randomUUID(), owner, workspace, first.document_id, first.revision_id, shared, randomUUID(), JSON.stringify(plan)])).rows[0]!;
      const published = await saveBlocks(next, input, [], context(next));
      assert.equal(published.fingerprint, original.fingerprint);
      await finishJob(next, 'succeeded', published);
      await db.query("UPDATE users SET active=false WHERE id=$1", [editor]);
      await finishJob(prior, 'failed', null, 'requester_inactive');
      const pending = async () => (await db.query(`SELECT user_id,project_id,processing_plan FROM research_jobs
        WHERE revision_id=$1 AND status='queued' AND payload->>'target'='lexical'`, [first.revision_id])).rows;
      await db.query('DELETE FROM project_documents WHERE document_id=$1', [next.document_id]);
      await reconcileEnrichments(prior, true);
      assert.deepEqual(await pending(), []);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [shared, next.document_id]);
      const unrelated = await seed();
      const link = async (id: string) => db.query('UPDATE document_index_publishers SET publish_job_id=$2 WHERE revision_id=$1', [next.revision_id, id]);
      await link(unrelated.id);
      await reconcileEnrichments(prior, true);
      assert.deepEqual(await pending(), []);
      await link(next.id);
      await db.query("UPDATE users SET active=false WHERE id=$1", [owner]);
      await reconcileEnrichments(prior, true);
      assert.deepEqual(await pending(), []);
      await db.query("UPDATE users SET active=true WHERE id=$1", [owner]);
      await reconcileEnrichments(prior, true);
      assert.deepEqual(await pending(), [{ user_id: owner, project_id: shared, processing_plan: plan }]);
      await db.query("UPDATE research_jobs SET status='failed' WHERE revision_id=$1 AND status='queued'", [next.revision_id]);
      await db.query('DELETE FROM research_jobs WHERE id=$1', [next.id]);
      const pin = (await db.query('SELECT publish_job_id FROM document_index_publishers WHERE revision_id=$1', [next.revision_id])).rows[0];
      assert.deepEqual(pin, { publish_job_id: null });
      await db.query("UPDATE users SET active=true WHERE id=$1", [editor]);
      await reconcileEnrichments(prior, true);
      assert.deepEqual(await pending(), []);
    });

    await t.test('an uncommitted replacement cannot hide behind a covered old generation', async () => {
      const job = await seed();
      await saveBlocks(job, blocks('first'), [], context(job));
      const previous = (await db.query<ResearchJob>(`UPDATE research_jobs SET status='running',lease_owner=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '60 seconds' WHERE revision_id=$1 AND kind='index_enrichment'
        AND payload->>'target'='lexical' RETURNING *`, [job.revision_id])).rows[0]!;
      await runEnrichment(previous, context(previous));
      const next = digest('replacement');
      await duringLock(async writer => {
        await writer.query('SELECT id FROM document_revisions WHERE id=$1 FOR UPDATE', [job.revision_id]);
        await publishSourceIndex(writer, job, 'fixture', next, 1, []);
        await enqueueEnrichments(writer, job, next, 'markdown');
        // Unique active-target constraint prevented the new lexical job.
        assert.equal((await writer.query(`SELECT 1 FROM research_jobs WHERE revision_id=$1 AND status='queued'
          AND payload->>'target'='lexical'`, [job.revision_id])).rowCount, 0);
        await db.query("UPDATE research_jobs SET status='succeeded',lease_until=NULL,lease_owner=NULL WHERE id=$1", [previous.id]);
      }, [], () => reconcileEnrichments(previous));
      assert.equal((await db.query(`SELECT 1 FROM research_jobs WHERE revision_id=$1 AND status='queued'
        AND payload->>'source_fingerprint'=$2`, [job.revision_id, next])).rowCount, 2);
    });
  } finally {
    await closeDb();
    process.env.DATABASE_URL = original;
    if (max === undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE = max;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
