// Run separately from all timed trials with node --import tsx. These are controlled races.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(!url.search && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname.endsWith('_test'));
const load = name => import(pathToFileURL(resolve(process.env.FERAE_MATRIX_CHECKOUT ?? '.', 'server', name + '.ts')).href);

test('Rotation under a continuous stream of newly created projects', { timeout: 60_000 }, async t => {
  const admin = new pg.Client({ connectionString: url.href });
  const schema = 'matrix_turns_' + randomUUID().replaceAll('-', '');
  const root = await mkdtemp(join(tmpdir(), 'matrix-turns-'));
  let created = false, close;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    url.searchParams.set('options', '-csearch_path=' + schema + ',public');
    Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url.href, DATA_DIR: root, FERAE_BATCH_SLOTS: '1',
      INDEX_ENRICHMENT_ENABLED: 'true', RUN_WORKER: 'false', FERAE_PROCESSING_ROOT: root });
    for (const key of ['TEXT', 'FILE', 'STRUCTURE', 'EPUB', 'PDF_TEXT']) process.env['FERAE_' + key + '_PROCESSOR'] = 'legacy';
    const { db, migrate, closeDb } = await load('db');
    close = closeDb;
    await migrate();
    const jobs = await load('research/jobs');
    const workspace = randomUUID(), actor = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'matrix')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'reader','member')", [actor, workspace]);
    const project = async () => {
      const id = randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'turn')", [id, workspace, actor]);
      return id;
    };
    const submit = async (scope, kind, age) => {
      const id = randomUUID();
      await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,created_at,available_at) " +
        "VALUES($1,$2,$3,$4,$5,now()-$6::int*interval '1 second',now()-$6::int*interval '1 second')",
      [id, actor, workspace, scope, kind, age]);
      return id;
    };
    // Synthetic ready jobs use the real transactional claim and completion.
    // No parser or model runs. Warm the old project's turn before the stream.
    const take = async () => {
      const job = await jobs.claimJob('batch');
      assert.ok(job);
      await jobs.finishJob(job, 'succeeded', {});
      return job.id;
    };
    for (const [kind, age] of [['index_enrichment', 0], ['index_enrichment', 7200], ['suggestions', 7200], ['compile', 7200]]) {
      await t.test(kind + ' waiting ' + age + ' seconds', async inner => {
        const established = await project();
        const setup = await submit(established, 'suggestions', age + 1);
        const waiting = await submit(established, kind, age);
        assert.equal(await take(), setup);
        const turn = await db.query("SELECT 1 FROM queue_turns WHERE queue='batch' AND scope_id=$1", [established]);
        assert.equal(turn.rowCount, 1);
        const arrived = new Set([waiting]), served = [];
        // Keep at least one never-served project ready at each decision.
        for (let i = 0; i < 32; i++) {
          arrived.add(await submit(await project(), 'suggestions', 0));
          served.push(await take());
        }
        served.push(await take());
        assert.deepEqual(new Set(served), arrived);
        assert.equal(await jobs.claimJob('batch'), null);
        const ahead = served.indexOf(waiting);
        inner.diagnostic('New projects served ahead of the established project = ' + ahead);
        if (age) assert.ok(ahead < 32, 'the old project only received service after new arrivals ceased');
        else assert.ok(ahead > 0, 'a recent enrichment should yield to ordinary work');
      });
    }
  } finally {
    try { await close?.(); }
    finally {
      try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await admin.end(); await rm(root, { recursive: true, force: true }); }
    }
  }
});
