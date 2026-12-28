// Run separately from all timed trials with node --import tsx. These are controlled races.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { requireDisposableDatabase } from '../tests/database/disposable-database.mjs';

requireDisposableDatabase();
assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
const url = new URL(process.env.DATABASE_URL);
assert.ok(!url.search && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && url.pathname.endsWith('_test'));
const load = name => import(pathToFileURL(resolve(process.env.FERAE_MATRIX_CHECKOUT ?? '.', 'server', name + '.ts')).href);

test('Independent queue and publication checks', { timeout: 60_000 }, async t => {
  const admin = new pg.Client({ connectionString: url.href });
  const schema = 'matrix_fences_' + randomUUID().replaceAll('-', '');
  const root = await mkdtemp(join(tmpdir(), 'matrix-fences-'));
  let created = false, close;
  try {
    await admin.connect();
    await admin.query('CREATE SCHEMA ' + schema);
    created = true;
    await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
    url.searchParams.set('options', '-csearch_path=' + schema + ',public');
    Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: url.href, DATA_DIR: root, FERAE_BATCH_SLOTS: '2',
      INDEX_ENRICHMENT_ENABLED: 'false', RUN_WORKER: 'false', FERAE_PROCESSING_ROOT: root });
    for (const key of ['TEXT', 'FILE', 'STRUCTURE', 'EPUB', 'PDF_TEXT']) process.env['FERAE_' + key + '_PROCESSOR'] = 'legacy';
    const { db, migrate, closeDb } = await load('db');
    close = closeDb;
    await migrate();
    const jobs = await load('research/jobs');
    const { enqueueJob } = await load('research/enqueue');
    const { saveBlocks } = await load('research/indexer');
    const { startResearchWorker } = await load('research/worker');
    const { lockPublishAccess } = await load('research/enrichment');
    const { parseSource } = await load('research/sources');
    const { digest, splitText } = await load('research/text');
    const workspace = randomUUID(), owner = randomUUID(), editor = randomUUID();
    const actor = { id: editor, workspace_id: workspace, role: 'member', name: 'editor' };
    const ancestor = randomUUID(), middle = randomUUID(), leaf = randomUUID(), edit = randomUUID(), unrelated = randomUUID();
    const doc = randomUUID(), revision = randomUUID(), path = join(root, 'probe.md');
    const text = '# Measurements\n\n' + 'Cooling at pressure sensor A. '.repeat(28);
    await writeFile(path, text, { flag: 'wx' });
    await db.query("INSERT INTO workspaces(id,name) VALUES ($1,'matrix')", [workspace]);
    for (const id of [owner, editor]) await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'test','member')", [id, workspace]);
    for (const [id, parent] of [[ancestor], [middle, ancestor], [leaf, middle], [edit], [unrelated]]) {
      await db.query("INSERT INTO projects(id,parent_id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,$4,'test','private')",
        [id, parent, workspace, owner]);
      await db.query('INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,$3)', [id, editor, id === edit ? 'editor' : 'viewer']);
    }
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'test','markdown')", [doc, workspace, owner]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) " +
      "VALUES($1,$2,$3,'probe.md','text/markdown',$4,$5)", [revision, doc, digest(text), path, Buffer.byteLength(text)]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, doc]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$3),($2,$3)', [leaf, edit, doc]);
    const request = { kind: 'parse', document_id: doc, revision_id: revision, project_id: ancestor };
    const claim = async options => {
      const queued = await enqueueJob(actor, options);
      const job = await jobs.claimJob('batch');
      assert.ok(job, 'the controlled race needs two small concurrent batch reservations');
      assert.equal(job.id, queued.id);
      return job;
    };
    const save = (job, size) => saveBlocks(job, parseSource(text, 'probe.md', 'markdown', splitText(text, size)), [], {
      signal: new AbortController().signal, assertActive: () => jobs.heartbeat(job), checkpoint: progress => jobs.checkpoint(job, progress),
    });
    const initial = await claim(request);
    const first = await save(initial, 1800);
    await jobs.finishJob(initial, 'succeeded', first);
    assert.equal(first.block_count, 1);
    const snapshot = async () => (await db.query('SELECT b.*,i.fingerprint FROM source_blocks b JOIN document_indexes i USING(revision_id) ' +
      'WHERE b.revision_id=$1 ORDER BY b.ordinal', [revision])).rows;
    const before = await snapshot();
    // The document is editable through an independent link. Access to the scoped
    // ancestor still requires a readable path through every intermediate project.
    const losses = [
      ['user deactivated', 'UPDATE users SET active=false WHERE id=$1', 'UPDATE users SET active=true WHERE id=$1', [editor]],
      ['only edit grant downgraded', "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
        "UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2", [edit, editor]],
      ['intermediate membership removed', 'DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',
        "INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [middle, editor]],
      ['ancestor path moved', 'UPDATE projects SET parent_id=NULL WHERE id=$1 AND parent_id=$2',
        'UPDATE projects SET parent_id=$2 WHERE id=$1', [middle, ancestor]],
      ['only in-scope link deleted', 'DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2',
        'INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [leaf, doc]],
    ];
    for (const [label, change, restore, args] of losses) await t.test('deny publication after waiting: ' + label, async () => {
      const attempt = await claim(request);
      const blocker = await db.connect();
      try {
        await blocker.query('BEGIN');
        const pid = (await blocker.query(change + ' RETURNING pg_backend_pid() pid', args)).rows[0].pid;
        const outcome = save(attempt, 160).then(() => 'published', error => error.code);
        let waiting = false;
        for (let i = 0; i < 100 && !waiting; i++) {
          waiting = Boolean((await db.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid])).rowCount);
          if (!waiting) await delay(20);
        }
        await blocker.query('COMMIT');
        const code = await outcome;
        assert.ok(waiting, 'publisher did not wait on the uncommitted change');
        assert.ok(['DOCUMENT_READ_ONLY', 'DOCUMENT_NOT_FOUND', 'requester_inactive', 'job_scope_changed'].includes(code), String(code));
        assert.deepEqual(await snapshot(), before);
      } finally {
        blocker.release(true);
        await jobs.finishJob(attempt, 'failed', null);
        await db.query(restore, args);
      }
    });
    await t.test('unrelated project updates cannot block publication', async () => {
      const job = await claim(request), holder = await db.connect(), publisher = await db.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [unrelated]);
        await holder.query('SELECT * FROM project_members WHERE project_id=$1 FOR UPDATE', [unrelated]);
        await publisher.query('BEGIN');
        await publisher.query("SET LOCAL lock_timeout='500ms'");
        await lockPublishAccess(publisher, job);
      } finally {
        publisher.release(true);
        holder.release(true);
        await jobs.finishJob(job, 'failed', null);
      }
    });

    await t.test('restart after a conflicting running enrichment requeues the correct fingerprint', async () => {
      process.env.INDEX_ENRICHMENT_ENABLED = 'true';
      const old = await claim({ ...request, kind: 'index_enrichment', payload: { target: 'lexical' } });
      const parse = await claim(request);
      const next = await save(parse, 160);
      assert.notEqual(next.fingerprint, first.fingerprint);
      await jobs.finishJob(parse, 'succeeded', next);
      await jobs.releaseInterruptedJob(old);
      const stop = await startResearchWorker();
      try {
        const until = performance.now() + 15000;
        while (performance.now() < until) {
          const state = (await db.query("SELECT (SELECT count(*) FROM research_jobs WHERE status IN ('queued','running')) pending," +
            "(SELECT count(*) FROM document_enrichments WHERE source_fingerprint=$1) done", [next.fingerprint])).rows[0];
          if (Number(state.pending) === 0 && Number(state.done) === 2) break;
          await delay(25);
        }
      } finally { await stop(); }
      await jobs.finishJob(old, 'succeeded', { stale: true });
      assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE id=$1 AND result->>'stale'='true'", [old.id])).rowCount, 0);
      const targets = (await db.query('SELECT target FROM document_enrichments WHERE source_fingerprint=$1 ORDER BY target', [next.fingerprint])).rows;
      assert.deepEqual(targets.map(row => row.target), ['lexical', 'structure']);
      assert.equal((await db.query('SELECT count(*)::int n FROM source_lexical_indexes')).rows[0].n, next.block_count);
      assert.equal(digest(await readFile(path)), digest(text));
    });
    for (const operation of ['heartbeat', 'checkpoint', 'finishJob']) await t.test(
      'expiry behind an unchanged row lock fences ' + operation, async () => {
        const job = await claim(request);
        const holder = await db.connect();
        try {
          // Fault fixture only. The real, unmodified claim must have a full 60-second lease.
          const remaining = (await holder.query('SELECT lease_until > clock_timestamp()+interval \'55 seconds\' AS ok ' +
            'FROM research_jobs WHERE id=$1', [job.id])).rows[0].ok;
          assert.ok(remaining);
          Object.assign(job, (await holder.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' " +
            "WHERE id=$1 RETURNING *", [job.id])).rows[0]);
          await holder.query('BEGIN');
          const pid = (await holder.query('SELECT pg_backend_pid() pid FROM research_jobs WHERE id=$1 FOR UPDATE', [job.id])).rows[0].pid;
          const action = operation === 'finishJob' ? jobs.finishJob(job, 'succeeded', { expired: true }) :
            operation === 'checkpoint' ? jobs.checkpoint(job, { expired: true }) : jobs.heartbeat(job);
          const waiting = action.then(() => 'returned', error => error.code);
          let blocked = false, expired = false;
          for (let i = 0; i < 125 && !expired; i++) {
            const { rows: [row] } = await db.query(
              'SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $2=ANY(pg_blocking_pids(pid))) AS waiting,' +
              'lease_until<=clock_timestamp() AS expired FROM research_jobs WHERE id=$1', [job.id, pid]);
            if (!row.expired && row.waiting) blocked = true;
            expired = row.expired;
            if (!expired) await delay(20);
          }
          await holder.query('COMMIT');
          const code = await waiting;
          assert.ok(blocked && expired, 'operation must begin before expiry and wait for the unchanged row lock');
          const state = (await db.query('SELECT status,progress,result,lease_until<=clock_timestamp() expired ' +
            'FROM research_jobs WHERE id=$1', [job.id])).rows[0];
          assert.deepEqual(state, { status: 'running', progress: {}, result: null, expired: true });
          assert.ok(code === 'job_cancelled' || (operation === 'finishJob' && code === 'returned'), String(code));
        } finally {
          holder.release(true);
          await db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true,lease_until=NULL,lease_owner=NULL WHERE id=$1", [job.id]);
        }
      });
    await t.test('queued projects rotate and concurrent claimers get unique leases', async () => {
      const bulk = randomUUID(), short = randomUUID();
      for (const project of [bulk, short]) {
        await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'fair')", [project, workspace, owner]);
        await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id) " +
          "SELECT gen_random_uuid(),$1,$2,'suggestions',$3 FROM generate_series(1,$4::int)", [owner, workspace, project, project === bulk ? 32 : 8]);
      }
      const first = [];
      for (let i = 0; i < 16; i++) {
        const job = await jobs.claimJob('batch');
        first.push(job.project_id);
        await jobs.finishJob(job, 'succeeded', null);
      }
      assert.equal(first.filter(project => project === short).length, 8);
      assert.ok(first.every((p, i) => i === 0 || p !== first[i - 1]));
      // No processing runs here. Model a two-core, four-slot dispatcher even
      // when this test is CPU-pinned. Test real row locks and lease tokens.
      const dispatch = { limit: 4, budget: { mode: 'fixed', batchSlots: 4, cpuCores: 2,
        memoryMb: 512, ioSlots: 1, childSlots: 1, gpuMemoryMb: 0 } };
      for (let i = 0; i < 6; i++) {
        const held = await Promise.all(Array.from({ length: 4 }, () => jobs.claimJob('batch', dispatch)));
        assert.equal(new Set(held.map(job => job.id)).size, 4);
        assert.equal(new Set(held.map(job => job.lease_owner)).size, 4);
        await Promise.all(held.map(job => jobs.finishJob(job, 'succeeded', null)));
      }
      assert.equal(await jobs.claimJob('batch'), null);
    });
    await t.test('a long-waiting low-priority job progresses before all fresh arrivals', async () => {
      const job = await enqueueJob(actor, { ...request, kind: 'index_enrichment', payload: { target: 'lexical' } });
      await db.query("UPDATE research_jobs SET created_at=now()-interval '2 hours',available_at=now()-interval '2 hours' WHERE id=$1", [job.id]);
      await db.query("INSERT INTO research_jobs(id,user_id,workspace_id,kind,project_id) " +
        "SELECT gen_random_uuid(),$1,$2,'suggestions',$3 FROM generate_series(1,32)", [editor, workspace, ancestor]);
      const order = [];
      for (let i = 0; i < 33; i++) {
        const claimed = await jobs.claimJob('batch');
        order.push(claimed.id);
        await jobs.finishJob(claimed, 'succeeded', null);
      }
      const ahead = order.indexOf(job.id);
      t.diagnostic('Recent arrivals served before a two-hour-old enrichment = ' + ahead);
      assert.ok(ahead >= 0 && ahead < 32);
    });
  } finally {
    try { await close?.(); }
    finally {
      try { if (created) await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); }
      finally { await admin.end(); await rm(root, { recursive: true, force: true }); }
    }
  }
});
