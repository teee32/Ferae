import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

const directory = new URL('../../server/migrations/', import.meta.url);
const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
test('only the six published migrations may share sequence numbers', () => {
  const groups = Object.groupBy(names, name => name.split('-')[0]);
  assert.deepEqual(Object.values(groups).filter(files => files.length > 1), [
    ['042-external-clients.sql', '042-local-execution.sql'],
    ['043-index-publisher.sql', '043-project-constraints.sql'],
    ['044-project-knowledge.sql', '044-run-environment.sql'],
  ]);
});

test('an existing workflow-only database accepts the backend migrations without losing its jobs', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async () => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL;
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  const schema = 'workflow_upgrade_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(original);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, migrate, closeDb, transaction } = await import('../../server/db.ts');
  try {
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      for (const name of names.filter(n => n < '022-' || n === '036-workflow-templates.sql')) {
        await client.query(await readFile(new URL(name, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      }
    });
    const workspace = randomUUID(), user = randomUUID(), project = randomUUID(), job = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Old workspace')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'User','member')", [user, workspace]);
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Project')", [project, workspace, user]);
    const insert = (id, kind, queue) => db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status,result)
      VALUES ($1,$2,$3,$4,$5,$6,'succeeded','{"artifacts":[]}')`, [id, user, workspace, project, kind, queue]);
    await insert(job, 'workflow', 'batch');
    await db.query(`INSERT INTO workflow_template_versions(id,project_id,user_id,version,name,steps,source_job_id)
      VALUES(gen_random_uuid(),$1,$2,1,'Sample',$3,$4)`, [project, user,
      JSON.stringify(JSON.parse(await readFile(new URL('../../docs/examples/workflow-chart.json', import.meta.url), 'utf8')).steps), job]);
    const snapshot = async () => (await db.query(`SELECT to_jsonb(j)-'event_cursor' AS job, to_jsonb(t) AS template
      FROM research_jobs j JOIN workflow_template_versions t ON t.source_job_id=j.id`)).rows;
    const before = await snapshot();
    assert.equal(before.length, 1);
    await migrate();
    const ledger = async () => (await db.query('SELECT name,applied_at FROM schema_migrations ORDER BY name')).rows;
    const upgraded = await ledger();
    assert.deepEqual(upgraded.map(m => m.name), names);
    await migrate();
    assert.deepEqual(await ledger(), upgraded);
    // Old jobs stay independent and old templates keep every original step.
    // Both new columns must be null. Compare every legacy field as well.
    assert.deepEqual(await snapshot(), before.map(({ job, template }) => ({
      job: { ...job, parent_workflow_id: null },
      template: { ...template, visual: null },
    })));
    await insert(randomUUID(), 'workflow', 'batch');
    await insert(randomUUID(), 'external_run', 'external');
    await assert.rejects(insert(randomUUID(), 'fake', 'batch'), { code: '23514' });
    await assert.rejects(insert(randomUUID(), 'workflow', 'external'), { code: '23514' });
  } finally {
    await closeDb();
    process.env.DATABASE_URL = original;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
