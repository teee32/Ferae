import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

test('019 → 020 → 021 preserves legacy jobs, reading paths and project notes across repeated migration', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async () => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL!;
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  const schema = 'science_upgrade_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(original);
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = url.href;
  const { db, migrate, closeDb, transaction } = await import('../../server/db.js');
  try {
    const directory = new URL('../../server/migrations/', import.meta.url);
    const migrations = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      for (const name of migrations.filter(name => name < '020-')) {
        await client.query(await readFile(new URL(name, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      }
    });
    const workspace = randomUUID(), user = randomUUID(), project = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Legacy')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Reader','owner')", [user, workspace]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Before science')", [project, workspace, user]);
    const kinds = ['parse', 'compile', 'embed', 'thought_tree', 'summary', 'translation', 'concepts', 'vibe', 'suggestions',
      'dictionary', 'sentence_analysis', 'passage_explanation', 'reading_brief', 'reading_path', 'index_enrichment'];
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,status)
      SELECT gen_random_uuid(),$1,$2,$3,kind,'succeeded' FROM unnest($4::text[]) AS kinds(kind)`, [user, workspace, project, kinds]);
    await db.query(`INSERT INTO reading_paths(id,job_id,user_id,project_id,question,sources,steps,version)
      SELECT id,id,user_id,project_id,'Historical question','[]','[]',3 FROM research_jobs WHERE kind='reading_path'`);
    await db.query(`INSERT INTO project_notes(id,project_id,user_id,title,body,version)
      VALUES($1,$2,$3,'Existing note','Previously recorded hypothesis',4)`, [randomUUID(), project, user]);
    const document = randomUUID(), pending = randomUUID(), failed = randomUUID();
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Queued','markdown')",
      [document, workspace, user]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project,document]);
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,kind,status,error_code)
      VALUES ($1,$3,$4,$5,'parse','queued',NULL),($2,$3,$4,$5,'parse','failed','parse_failed')`,
      [pending,failed,user,workspace,document]);
    const snapshot = async () => (await db.query(`SELECT
      (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM research_jobs j) AS jobs,
      (SELECT jsonb_agg(p) FROM reading_paths p) AS paths,
      (SELECT jsonb_agg(n) FROM project_notes n) AS notes`)).rows[0];
    const before = await snapshot();
    // 022 starts the event stream at one. No job created on 019 could
    // have a parent diagram (046). Compare every column, including both.
    assert.equal(before.jobs.length, kinds.length + 2);
    const expected = {
      ...before,
      jobs: before.jobs.map((job: Record<string, unknown>) => ({
        ...job, event_cursor: 1, parent_workflow_id: null,
      })),
    };
    const ledger = async () => (await db.query<{ name: string; applied_at: string }>(
      'SELECT name, applied_at::text FROM schema_migrations ORDER BY name')).rows;
    const originalLedger = await ledger();
    assert.equal(originalLedger.at(-1)?.name, '019-pdf-processing-source.sql');
    await migrate();
    const upgraded = await ledger();
    assert.deepEqual(upgraded.map(row => row.name), migrations);
    assert.deepEqual(await snapshot(), expected);
    assert.deepEqual(upgraded.slice(0, originalLedger.length), originalLedger);
    assert.deepEqual(upgraded.slice(originalLedger.length, originalLedger.length + 2).map(row => row.name),
      ['020-plugin-loading.sql', '021-science.sql']);
    await migrate();
    assert.deepEqual(await ledger(), upgraded);
    assert.deepEqual(await snapshot(), expected);
    assert.equal((await db.query('SELECT id FROM research_jobs WHERE event_cursor <> 1')).rowCount, 0);
    assert.deepEqual((await db.query('SELECT job_id,scope_id FROM queue_document_scopes')).rows,
      [{job_id:pending,scope_id:project}]);
    assert.deepEqual((await db.query('SELECT job_id,status,error_code FROM job_outcomes')).rows,
      [{job_id:failed,status:'failed',error_code:'parse_failed'}]);
    // An old project link is only a routing hint. Never copy it into the job's access scope.
    await db.query('DELETE FROM project_documents WHERE document_id=$1',[document]);
    assert.equal((await db.query('SELECT project_id FROM research_jobs WHERE id=$1',[pending])).rows[0].project_id,null);
    assert.equal((await db.query("SELECT name FROM schema_migrations WHERE name='020-plugin-loading.sql'")).rowCount, 1);
    assert.equal((await db.query("SELECT name FROM schema_migrations WHERE name='021-science.sql'")).rowCount, 1);
    assert.equal((await db.query(`SELECT id FROM ${schema}.science_records`)).rowCount, 0);
  } finally {
    await closeDb();
    process.env.DATABASE_URL = original;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
