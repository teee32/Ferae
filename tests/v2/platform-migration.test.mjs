import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

test('upgrading the integrated Reading host leaves old jobs, grants, sealed versions and cursors intact', {
  skip: process.env.VIBE_INTEGRATION_TESTS !== '1',
}, async () => {
  requireDisposableDatabase();
  const url = new URL(process.env.DATABASE_URL);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'platform_upgrade_' + randomUUID().replaceAll('-', '');
  const prior = process.env.DATABASE_URL;
  await admin.query('CREATE SCHEMA ' + schema);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, closeDb, migrate, transaction } = await import('../../server/db.ts');
  const directory = new URL('../../server/migrations/', import.meta.url);
  const files = (await readdir(directory)).filter(item => item.endsWith('.sql')).sort();
  const [workspace, user, project, job, artifact, version, pkg, installation] =
    Array.from({ length: 8 }, () => randomUUID());
  try {
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      for (const ext of ['pg_trgm', 'vector']) await client.query('CREATE EXTENSION IF NOT EXISTS ' + ext + ' WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
      for (const file of files.filter(name => name < '050-')) {
        await client.query(await readFile(new URL(file, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [file]);
      }
      await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Platform upgrade')", [workspace]);
      await client.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Editor','member')", [user, workspace]);
      await client.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Original')", [project, workspace, user]);
      await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status)
        VALUES($1,$2,$3,$4,'external_run','external','succeeded')`, [job,user,workspace,project]);
      await client.query('INSERT INTO executor_runs(job_id) VALUES($1)', [job]);
      await client.query("INSERT INTO work_artifacts(id,project_id,kind,head_id) VALUES($1,$2,'markdown',$3)", [artifact, project, version]);
      await client.query(`INSERT INTO work_versions(id,artifact_id,author_id,run_id,byte_size,sha256,sealed_at)
        VALUES($1,$2,$3,$4,3,encode(sha256('abc'::bytea),'hex'),now())`, [version,artifact,user,job]);
      await client.query("INSERT INTO work_chunks VALUES($1,0,encode(sha256('abc'::bytea),'hex'),'abc')", [version]);
      await client.query(`INSERT INTO plugin_packages(id,workspace_id,digest,format,name,model,files,bytes,uploaded_by)
        VALUES($1,$2,'legacy','agent-plugin','classic','{"skills":[]}', '[]',0,$3)`, [pkg,workspace,user]);
      await client.query(`INSERT INTO plugin_installations(id,workspace_id,package_id,slug,state,permissions,grant_revision)
        VALUES($1,$2,$3,'classic','enabled','{"domain":true}',3)`, [installation,workspace,pkg]);
    });
    const snapshot = async () => (await db.query(`SELECT to_jsonb(j) AS job,to_jsonb(a) AS artifact,to_jsonb(v) AS version,
      to_jsonb(c) AS chunk,to_jsonb(i) AS grant FROM research_jobs j JOIN work_versions v ON j.id=v.run_id
      JOIN work_artifacts a ON a.head_id=v.id JOIN work_chunks c ON c.version_id=v.id
      JOIN plugin_installations i ON i.workspace_id=j.workspace_id WHERE j.id=$1`, [job])).rows;
    const before = await snapshot();
    assert.equal(before.length, 1);
    await migrate();
    const ledger = async () => (await db.query('SELECT * FROM schema_migrations ORDER BY name')).rows;
    const once = await ledger();
    assert.deepEqual(once.map(row => row.name), files);
    await migrate();
    assert.deepEqual(await ledger(), once);
    assert.deepEqual(await snapshot(), before);
    const insert = (kind, queue) => db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,$5) RETURNING id`, [user, workspace, project, kind, queue]);
    for (const [kind, queue] of [['workflow','agent'],['agent_task','batch'],['agent_task','external'],['bogus','agent']]) {
      await assert.rejects(insert(kind, queue), { code: '23514' });
    }
    const { id } = (await insert('agent_task', 'agent')).rows[0];
    const { getJob, claimJob } = await import('../../server/research/jobs.ts');
    await assert.rejects(getJob({ id: user, workspace_id: workspace, role: 'member' }, id), { code: 'job_not_found' });
    assert.equal(await claimJob(), null);
    assert.equal(await claimJob('interactive'), null);
    assert.equal(await claimJob('batch'), null);
  } finally {
    await closeDb();
    process.env.DATABASE_URL = prior;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
