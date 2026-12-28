import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import type { ResearchJob } from '../../server/research/types.js';

test('an unchanged row lock cannot let expired workers write', {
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
  const { db, migrate, closeDb } = await import('../../server/db.js');
  const { heartbeat, checkpoint, finishJob, releaseInterruptedJob, claimJob } = await import('../../server/research/jobs.js');
  const workspace = randomUUID(), owner = randomUUID();
  const leaseLost = { code: 'job_cancelled' };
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
  // Wait until the publisher has actually reached this row. A fixed delay
  // alone would allow a test to pass without exercising a lock wait.
  async function duringExpiry(job: ResearchJob, check: () => Promise<void>, revision = false) {
    const client = await db.connect();
    await client.query('BEGIN');
    try {
      const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      if (revision) await client.query('SELECT id FROM document_revisions WHERE id=$1 FOR UPDATE', [job.revision_id]);
      else await client.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [job.id]);
      const pending = check().then(() => null, (error: unknown) => error);
      let waiting = false;
      for (let i = 0; i < 100; i++) {
        waiting = Boolean((await admin.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))', [pid])).rowCount);
        if (waiting) break;
        await delay(10);
      }
      await admin.query('SELECT pg_sleep(greatest(0,extract(epoch FROM lease_until-clock_timestamp())+0.05)) FROM research_jobs WHERE id=$1', [job.id]);
      await client.query('COMMIT');
      const error = await pending;
      assert.ok(waiting, 'publisher must wait for the exact authority or lease row');
      if (error) throw error;
    } finally { await client.query('ROLLBACK'); client.release(); }
  }
  try {
    await migrate();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [owner, workspace]);

    await t.test('graceful shutdown immediately requeues live work but cannot release an expired or replaced attempt', async () => {
      const job = await seed();
      await db.query('INSERT INTO research_job_attempts(job_id,attempt,lease_owner) VALUES($1,$2,$3)', [job.id, job.attempts, job.lease_owner]);
      const status = async (attempt: ResearchJob) => (await db.query(`SELECT j.status AS job,a.status AS attempt
        FROM research_jobs j JOIN research_job_attempts a ON a.job_id=j.id WHERE j.id=$1 AND a.attempt=$2`,
      [job.id, attempt.attempts])).rows[0];
      await releaseInterruptedJob(job);
      assert.deepEqual(await status(job), { job: 'queued', attempt: 'interrupted' });
      const next = (await claimJob('batch'))!;
      assert.equal(next.id, job.id);
      assert.notEqual(next.lease_owner, job.lease_owner);
      await releaseInterruptedJob(job);
      assert.deepEqual(await status(next), { job: 'running', attempt: 'running' });
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
      const before = await snapshot(next);
      await duringExpiry(next, () => releaseInterruptedJob(next));
      assert.deepEqual(await snapshot(next), before);
      assert.deepEqual(await status(next), { job: 'running', attempt: 'running' });
      const recovered = (await claimJob('batch'))!;
      assert.equal(recovered.id, job.id);
      assert.notEqual(recovered.lease_owner, next.lease_owner);
      assert.deepEqual(await status(next), { job: 'running', attempt: 'lease_expired' });
      await finishJob(recovered, 'cancelled', null);
    });

    await t.test('a renewal or progress write stalled on an unchanged lock cannot resurrect an expired lease', async () => {
      const job = await seed();
      for (const write of [() => heartbeat(job), () => checkpoint(job, { stage: 'indexing' })]) {
        await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
        const before = await snapshot(job);
        await duringExpiry(job, () => assert.rejects(write(), leaseLost));
        assert.deepEqual(await snapshot(job), before);
      }
    });

    await t.test('an expired completion waiting on a row lock cannot close its attempt', async () => {
      const job = await seed();
      await db.query('INSERT INTO research_job_attempts(job_id,attempt,lease_owner) VALUES($1,$2,$3)', [job.id, job.attempts, job.lease_owner]);
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
      const before = await snapshot(job);
      await duringExpiry(job, () => finishJob(job, 'succeeded', { stale: true }));
      assert.deepEqual(await snapshot(job), before);
      const result = (await db.query(`SELECT j.status,j.result,a.finished_at FROM research_jobs j
        JOIN research_job_attempts a ON a.job_id=j.id WHERE j.id=$1`, [job.id])).rows[0];
      assert.deepEqual(result, { status: 'running', result: null, finished_at: null });
    });

    const { runParse } = await import('../../server/research/indexer.js');
    const sourceStatus = async (job: ResearchJob) => (await db.query('SELECT parse_status,error FROM document_revisions WHERE id=$1', [job.revision_id])).rows[0];
    await t.test('a stale worker cannot mark a revision running after waiting for another revision writer', async () => {
      const job = await seed();
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
      const before = await sourceStatus(job);
      await duringExpiry(job, () => assert.rejects(runParse(job, {
        signal: new AbortController().signal, checkpoint: progress => checkpoint(job, progress), assertActive: () => heartbeat(job),
      }), leaseLost), true);
      assert.deepEqual(await sourceStatus(job), before);
    });

    await t.test('a stale worker cannot mark a revision failed after waiting for another revision writer', async () => {
      const job = await seed();
      await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
      const before = await sourceStatus(job);
      const state = await snapshot(job);
      await duringExpiry(job, () => finishJob(job, 'failed', null, 'example_failure', 'stale'), true);
      assert.deepEqual(await sourceStatus(job), before);
      assert.deepEqual(await snapshot(job), state);
    });

    await t.test('the embedding completion marker cannot survive expiry while waiting on a locked job', async () => {
      const { startResearchModelFixture } = await import('../research/research-model-fixture.js');
      const { runEmbedding, saveBlocks } = await import('../../server/research/indexer.js');
      const { sealExecutionKey } = await import('../../server/credentials/store.js');
      const model = await startResearchModelFixture();
      const prior = process.env.MODEL_ALLOWED_ORIGINS;
      process.env.MODEL_ALLOWED_ORIGINS = model.origin;
      try {
        const source = await seed();
        const signal = new AbortController().signal;
        const result = await saveBlocks(source, [{
          text: 'embedding', heading: '', locator: { type: 'markdown', quote: 'embedding' },
        }], [], { signal, checkpoint: progress => checkpoint(source, progress), assertActive: () => heartbeat(source) });
        await finishJob(source, 'succeeded', result);
        const vault = randomUUID(), profile = randomUUID(), revision = randomUUID(), grant = randomUUID();
        await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'fixture','personal')", [vault, workspace, owner]);
        await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'fixture','personal')", [profile, workspace, owner, vault]);
        await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,'fixture-embedding','embedding','{}')", [revision, profile, model.origin + '/v1']);
        await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [profile, revision]);
        await db.query("INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key) VALUES($1,$2,$3,$4,'full',$5)", [grant, profile, revision, owner, JSON.stringify(sealExecutionKey('test-only-key', grant))]);
        const job = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,status,
          embedding_provider_id,embedding_revision_id,lease_owner,lease_until)
          VALUES($1,$2,$3,$4,$5,'embed','running',$6,$7,$8,clock_timestamp()+interval '60 seconds') RETURNING *`,
        [randomUUID(), owner, workspace, source.document_id, source.revision_id, profile, revision, randomUUID()])).rows[0]!;
        let indexed = false;
        let reached!: () => void, resume!: () => void;
        const ready = new Promise<void>(resolve => { reached = resolve; });
        const held = new Promise<void>(resolve => { resume = resolve; });
        const pending = runEmbedding(job, {
          signal,
          async checkpoint(progress) { await checkpoint(job, progress); indexed = true; },
          async assertActive() {
            await heartbeat(job);
            if (indexed) { reached(); await held; }
          },
        }).then(() => null, error => error as {code: string});
        await Promise.race([ready, pending.then(error => { throw error ?? new Error('expected a pending publication'); })]);
        await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
        await duringExpiry(job, async () => {
          resume();
          assert.equal((await pending)?.code, 'job_cancelled');
        });
        assert.equal((await db.query('SELECT 1 FROM document_embedding_indexes WHERE revision_id=$1', [job.revision_id])).rowCount, 0);
      } finally {
        if (prior === undefined) delete process.env.MODEL_ALLOWED_ORIGINS;
        else process.env.MODEL_ALLOWED_ORIGINS = prior;
        await model.close();
      }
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
