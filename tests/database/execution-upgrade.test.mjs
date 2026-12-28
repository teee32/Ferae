import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

const directory = new URL('../../server/migrations/', import.meta.url);
const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
const execution = '034-research-environments.sql';

test('the Linux execution migration has a unique number in this checkout', () => {
  assert.deepEqual(names.filter(name => name.startsWith('034-')), [execution]);
});

test('021 project → Linux environment → combined migrations preserve tasks and published bytes', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async () => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL;
  const schema = 'linux_upgrade_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(original);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, transaction, migrate, closeDb } = await import('../../server/db.ts');
  try {
    const workspace = randomUUID(), owner = randomUUID(), project = randomUUID();
    const env = randomUUID(), task = randomUUID();
    const bytes = Buffer.from('x,y\n1,2\n');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const manifest = { schema: 1, mode: 'workspace', modules: [] };
    const spec = { kind: 'submit', manifest, command: 'cat input.csv > table.csv', files: { 'input.csv': bytes.toString() } };
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      async function apply(name) {
        await client.query(await readFile(new URL(name, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      }
      for (const name of names.filter(name => name < '022-')) await apply(name);
      await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Existing lab')", [workspace]);
      await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Reader','member')", [owner, workspace]);
      await client.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Experiment')", [project, workspace, owner]);
      await apply(execution);
      await client.query(`INSERT INTO research_environments(id,project_id,owner_id,target,mode)
        VALUES($1,$2,$3,'personal','workspace')`, [env, project, owner]);
      await client.query('INSERT INTO environment_tasks(id,environment_id,spec) VALUES($1,$2,$3)', [task, env, spec]);
      await client.query("INSERT INTO published_artifacts(task_id,name,content,sha256) VALUES($1,'table.csv',$2,$3)", [task, bytes, digest]);
    });
    const snapshot = async () => (await db.query(`SELECT p.title,e.id AS env,e.owner_id,e.target,e.mode,t.id AS task,
      t.spec,a.name,a.content,a.sha256,a.created_at FROM projects p JOIN research_environments e ON p.id=e.project_id
      JOIN environment_tasks t ON t.environment_id=e.id JOIN published_artifacts a ON a.task_id=t.id WHERE p.id=$1`, [project])).rows;
    const before = await snapshot();
    assert.equal(before.length, 1);
    assert.deepEqual(before[0].spec, spec);
    assert.deepEqual(before[0].content, bytes);
    await migrate();
    const ledger = async () => (await db.query('SELECT name,applied_at FROM schema_migrations ORDER BY name')).rows;
    const after = await ledger();
    assert.deepEqual(after.map(row => row.name), names);
    assert.deepEqual(await snapshot(), before);
    await migrate();
    assert.deepEqual(await ledger(), after);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await closeDb();
    process.env.DATABASE_URL = original;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
