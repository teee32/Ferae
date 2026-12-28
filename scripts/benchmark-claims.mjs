// Compare the cost of repeat dispatches with and without project-document links.
// One fresh, disposable *_test database and a single batch consumer per process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const { db, migrate } = await import('../server/db.ts');
const { claimJob, finishJob } = await import('../server/research/jobs.ts');
const project = randomUUID(), user = randomUUID(), workspace = randomUUID();
try {
  await migrate();
  assert.equal((await db.query('SELECT count(*)::int n FROM users')).rows[0].n, 0);
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'benchmark')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'reader','owner')", [user, workspace]);
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'project')", [project, workspace, user]);
  for (const n of [300, 3000]) {
    for (const linked of [false, true]) {
      await db.query('DELETE FROM documents WHERE owner_id=$1', [user]);
      await db.query(
        "INSERT INTO documents(id,workspace_id,owner_id,title,format) SELECT gen_random_uuid(),$1,$2,'sample','markdown' FROM generate_series(1,$3)",
        [workspace, user, n],
      );
      if (linked)
        await db.query('INSERT INTO project_documents(project_id,document_id) SELECT $1,id FROM documents WHERE owner_id=$2', [project, user]);
      const start = performance.now();
      await db.query(
        "INSERT INTO research_jobs(id,user_id,workspace_id,document_id,kind) SELECT gen_random_uuid(),owner_id,workspace_id,id,'suggestions' FROM documents WHERE owner_id=$1",
        [user],
      );
      const enqueue_ms = performance.now() - start;
      await db.query('ANALYZE project_documents; ANALYZE research_jobs; ANALYZE projects');
      const costs = [];
      for (let i = 0; i < 40; i++) {
        const before = performance.now();
        const job = await claimJob('batch');
        costs.push(+(performance.now() - before).toFixed(2));
        assert.equal(job.user_id, user);
        assert.equal(job.project_id, null);
        await finishJob(job, 'succeeded', {});
      }
      console.log(JSON.stringify({ n, linked, enqueue_ms, costs }));
    }
  }
} finally {
  await db.end();
}
