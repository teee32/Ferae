// Diagnostic only. Time actual claims on a synthetic queue, not file parsing.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const args = process.argv.slice(2);
const larger = args.includes('--larger');
const [extra, ...rest] = args.filter(arg => arg !== '--larger');
assert.ok(new Set(args).size === args.length && !rest.length &&
  [undefined, '--small', '--history', '--contention', '--wake'].includes(extra) && !(larger && extra === '--small'),
  'Usage: benchmark-scheduling.mjs [--small | [--larger] [--history | --contention | --wake]]');
const load = name => import(pathToFileURL(resolve(process.env.FERAE_MATRIX_CHECKOUT ?? '.', 'server', name + '.ts')).href);
const steady = extra === '--small';
// An explicit deep run is isolated so the ordinary scale sweep stays comparable.
const depth = larger ? 30_000 : 10_000;
const sizes = steady ? [10, 100] : larger ? [depth] : [1000, 3000, depth];
const url = new URL(process.env.DATABASE_URL);
const admin = new pg.Client({ connectionString: url.href });
const schema = 'queue_probe_' + randomUUID().replaceAll('-', '');
const user = randomUUID(), workspace = randomUUID();
const projects = Array.from({ length: 4 }, () => randomUUID());
const samples = 40;
await admin.connect();
try {
  await admin.query('BEGIN');
  await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
  await admin.query('COMMIT');
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  url.searchParams.set('application_name', schema);
  process.env.DATABASE_URL = url.href;
  const { db, migrate } = await load('db');
  const { claimJob, finishJob } = await load('research/jobs');
  const { localBudget } = await load('scheduling/budget');
  const diagnostics = extra && !steady
    ? await import('./benchmark-scheduling-contention.mjs') : undefined;
  const measure = diagnostics?.trackDispatch(db, admin, schema);
  let trace;
  db.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (sql, ...args) => {
      if (trace && typeof sql === 'string') trace.push([sql, args[0]]);
      return query(sql, ...args);
    };
  });
  try {
    await migrate();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'queue probe')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'reader','member')", [user, workspace]);
    for (const id of projects) await db.query(
      "INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'project')", [id, workspace, user],
    );
    const capture = async () => {
      trace = [];
      const probe = await claimJob('batch');
      const statements = trace;
      trace = undefined;
      const lock = statements.find(([sql]) => sql.includes('pg_advisory_xact_lock(7631042'));
      const selection = statements.find(([sql]) => sql.includes('SKIP LOCKED') && sql.includes('research_jobs'));
      assert.ok(lock && selection);
      return { probe, statements, lock, selection };
    };
    // Explain both statements in the normal lock order, outside timed grants.
    const report = async ({ lock, selection, statements }, costs, fields) => {
      const client = await db.connect();
      const explain = async ([sql, params]) => {
        const plan = await client.query('EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) ' + sql, params);
        return plan.rows[0]['QUERY PLAN'][0];
      };
      try {
        await client.query('BEGIN');
        const sorted = [...costs].sort((a, b) => a - b);
        const percentile = p => sorted[Math.ceil(p * samples) - 1];
        console.log(JSON.stringify({ ...fields, samples, costs, statements: statements.length,
          p50: percentile(0.5), p95: percentile(0.95), lockPlan: await explain(lock), selectionPlan: await explain(selection) }));
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    if (extra === '--wake') await diagnostics.wakeups({
      db, user, workspace, measure, load, localBudget, project: projects[0], history: larger ? depth : 0,
    });
    if (extra === '--history') await diagnostics.idlePlans({
      db, user, workspace, project: projects[0], claimJob, finishJob, samples, capture, report, depth,
    });
    const complete = async job => {
      await finishJob(job, 'succeeded', {});
      // Refill outside the timed claim so a 10-job queue survives all samples.
      if (steady) await db.query(`INSERT INTO research_jobs(id,workspace_id,user_id,document_id,revision_id,kind)
        SELECT gen_random_uuid(),workspace_id,user_id,document_id,revision_id,kind
        FROM research_jobs WHERE id=$1 AND status='succeeded'`, [job.id]);
    };
    for (const size of extra === '--wake' || extra === '--history' ? [] : sizes) {
      await db.query('DELETE FROM documents WHERE owner_id=$1', [user]);
      await db.query('DELETE FROM queue_turns');
      await db.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format)
        SELECT gen_random_uuid(),$1,$2,i::text,'markdown' FROM generate_series(1,$3) i`, [workspace, user, size]);
      await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
        SELECT gen_random_uuid(),id,'probe','probe.md','text/markdown','unused',
        CASE WHEN title::int%7=0 THEN 524288 ELSE 110600 END FROM documents WHERE owner_id=$1`, [user]);
      await db.query(`INSERT INTO project_documents(project_id,document_id)
        SELECT ($1::uuid[])[1+title::int%4],id FROM documents WHERE owner_id=$2`, [projects, user]);
      const start = performance.now();
      await db.query(`INSERT INTO research_jobs(id,workspace_id,user_id,document_id,revision_id,kind,created_at)
        SELECT gen_random_uuid(),$1,$2,d.id,r.id,'parse',
          CASE WHEN d.title::int%3=0 THEN now()-interval '60 seconds' ELSE now() END
        FROM documents d JOIN document_revisions r ON r.document_id=d.id WHERE d.owner_id=$2`, [workspace, user]);
      const enqueueMs = performance.now() - start;
      await db.query('ANALYZE research_jobs; ANALYZE document_revisions; ANALYZE queue_document_scopes; ANALYZE queue_turns');
      const costs = [], grants = [];
      for (let i = 0; i < samples; i++) {
        const before = performance.now();
        const job = await claimJob('batch');
        costs.push(performance.now() - before);
        assert.equal(job?.kind, 'parse');
        assert.equal(job.project_id, null);
        assert.equal(job.attempts, 1);
        if (larger) grants.push(job.id);
        await complete(job);
      }
      const claim = await capture();
      assert.ok(claim.probe);
      await complete(claim.probe);
      if (steady) assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE status='queued'")).rowCount, size);
      const fields = { size, steady, enqueueMs };
      if (larger) {
        // Check the actual four-project turns after all timed calls. Keep
        // identifiers out of the report. The extra capture consumes one job.
        const { rows } = await db.query(`SELECT scope_id FROM unnest($1::uuid[]) WITH ORDINALITY g(id,n)
          JOIN queue_document_scopes s ON s.job_id=g.id ORDER BY n`, [grants]);
        const turns = rows.map(row => projects.indexOf(row.scope_id));
        assert.equal(turns.length, samples);
        assert.deepEqual(turns.slice(0, projects.length).sort(), projects.map((_, i) => i));
        for (const [i, turn] of turns.entries()) assert.equal(turn, turns[i % projects.length]);
        const remaining = (await db.query(`SELECT count(*)::int AS n FROM research_jobs
          WHERE queue='batch' AND status='queued' AND available_at<=statement_timestamp()`)).rows[0].n;
        assert.equal(remaining, size - samples - 1);
        Object.assign(fields, { turns, remaining });
      }
      await report(claim, costs, fields);
      if (extra === '--contention') {
        await diagnostics.contention({ db, size, measure, claimJob, finishJob, localBudget });
        if (size === depth) await diagnostics.historyPlans(db, claim.selection, depth);
      }
    }
  } finally { await db.end(); }
} finally {
  await admin.query('ROLLBACK');
  await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
  await admin.end();
}
