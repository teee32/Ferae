import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('durable claims retain their processing versions across configuration changes and restarts', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60_000 }, async (t) => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL!; const saved = process.env.FERAE_TEXT_PROCESSOR; const savedFile = process.env.FERAE_FILE_PROCESSOR;
  const admin = new pg.Client({ connectionString: original }); await admin.connect();
  const schema = `processing_${randomUUID().replaceAll('-', '')}`;
  await admin.query('BEGIN'); await admin.query('SELECT pg_advisory_xact_lock(7631001)');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public'); await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query(`CREATE SCHEMA ${schema}`); await admin.query('COMMIT');
  const url = new URL(original); url.searchParams.set('options', `-csearch_path=${schema},public`); process.env.DATABASE_URL = url.href;
  const [{ db, migrate, closeDb }, { claimJob, releaseInterruptedJob, finishJob }, { withProcessingContext, selectedProcessor }, { enqueueParse, enqueueJob }, { createUpload }] = await Promise.all([import('../../server/db.js'), import('../../server/research/jobs.js'), import('../../server/processing/context.js'), import('../../server/research/enqueue.js'), import('../../server/uploads/store.js')]);
  try {
    await migrate();
    const workspace = randomUUID(); const user = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Processing plans')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Processor owner','member')", [user, workspace]);
    const document = randomUUID(); const revision = randomUUID();
    const owner = { id: user, workspace_id: workspace, name: 'Processor owner', role: 'member' as const };
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Plans','markdown')", [document, workspace, user]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,'fixture','plans.md','text/markdown','not-a-file',1)", [revision, document]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, revision]);
    process.env.FERAE_TEXT_PROCESSOR = 'rust';
    const queries = t.mock.method(db, 'query');
    const ids = await Promise.all(Array.from({ length: 4 }, () => enqueueParse(document, revision, user)));
    queries.mock.restore();
    assert.equal(queries.mock.callCount(), ids.length);
    const id = ids[0]!;
    assert.deepEqual(ids, Array(4).fill(id));
    process.env.FERAE_TEXT_PROCESSOR = 'legacy'; // Changing configuration before first claim cannot retarget queued work.
    await t.test('parse admission checks the caller and replays an active revision in one round trip', async (context) => {
      const calls = context.mock.method(db, 'query');
      assert.equal(await enqueueParse(document, revision, user), id);
      assert.equal(calls.mock.callCount(), 1);
    });
    const { getJob } = await import('../../server/research/jobs.js');
    await t.test('cancellation and initial SSE reads check private parses in one query without adding joins to ordinary reads', async (context) => {
      const raw = (await db.query('SELECT * FROM research_jobs WHERE id=$1', [id])).rows[0];
      const calls = context.mock.method(db, 'query');
      for (const purpose of ['cancel', 'subscribe'] as const) {
        assert.deepEqual(await getJob(owner, id, purpose), raw);
        assert.equal(calls.mock.callCount(), 1);
        calls.mock.resetCalls();
      }
      assert.deepEqual(await getJob(owner, id), raw);
      assert.doesNotMatch(String(calls.mock.calls[0]!.arguments[0]), /parser_access/);
    });
    const first = (await claimJob())!; assert.equal(first.id, id); assert.equal(first.attempts, 1); assert.equal(first.processing_plan?.processors.text, 'rust');
    assert.equal(first.provider_revision_id, null);
    assert.equal(first.embedding_revision_id, null);
    assert.equal(first.event_cursor, '2', 'replaying admission must not advance the status cursor');
    await releaseInterruptedJob(first);
    process.env.FERAE_TEXT_PROCESSOR = 'legacy';
    const second = (await claimJob())!; assert.equal(second.id, id); assert.equal(second.attempts, 2); assert.deepEqual(second.processing_plan, first.processing_plan);
    await withProcessingContext(second.attempts, 'a'.repeat(64), async () => { assert.equal(selectedProcessor('text'), 'rust'); }, second.processing_plan!);
    await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
    const recovered = (await claimJob())!; assert.equal(recovered.id, id); assert.equal(recovered.attempts, 3); assert.notEqual(recovered.lease_owner, second.lease_owner); assert.deepEqual(recovered.processing_plan, first.processing_plan);
    assert.throws(() => withProcessingContext(3, 'a'.repeat(64), async () => undefined, { ...recovered.processing_plan!, engine: 'retired-engine' }), /处理器版本/u);
    await finishJob(recovered, 'succeeded', null);
    const freshId = (await enqueueJob(owner, { kind: 'parse', document_id: document, revision_id: revision })).id;
    process.env.FERAE_TEXT_PROCESSOR = 'rust';
    const fresh = (await claimJob())!; assert.equal(fresh.id, freshId); assert.equal(fresh.processing_plan?.processors.text, 'legacy');
    await finishJob(fresh, 'succeeded', null);
    // Older writers without a plan, or an explicit legacy NULL, remain legacy even after a switch.
    for (const explicitNull of [false, true]) {
      const oldId = randomUUID();
      await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,kind${explicitNull ? ',processing_plan' : ''}) VALUES($1,$2,$3,'parse'${explicitNull ? ',NULL' : ''})`, [oldId, user, workspace]);
      const old = (await claimJob())!; assert.equal(old.id, oldId); assert.equal(old.processing_plan?.processors.text, 'legacy'); await finishJob(old, 'succeeded', null);
    }
    process.env.FERAE_FILE_PROCESSOR = 'rust';
    const upload = await createUpload(owner, { filename: 'plans.md', byte_size: 16, sha256: 'a'.repeat(64) });
    process.env.FERAE_FILE_PROCESSOR = 'legacy';
    const storedUpload = (await db.query('SELECT processing_plan FROM upload_sessions WHERE id=$1', [upload.id])).rows[0];
    assert.equal(storedUpload.processing_plan.processors.file, 'rust');
    const attempts = (await db.query('SELECT attempt,status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [id])).rows;
    assert.deepEqual(attempts.map(row => row.attempt), [1, 2, 3]); assert.equal(attempts[1].status, 'lease_expired');

    await t.test('batch leases recheck grant and immutable inputs while the parser is running', async (suite) => {
      const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const { createHash } = await import('node:crypto');
      const { setTimeout: wait } = await import('node:timers/promises');
      const { startResearchWorker } = await import('../../server/research/worker.js');
      const dir = await mkdtemp(join(tmpdir(), 'lease-'));
      const enrichment = process.env.INDEX_ENRICHMENT_ENABLED;
      const priorText = process.env.FERAE_TEXT_PROCESSOR;
      suite.after(async () => {
        if (enrichment === undefined) delete process.env.INDEX_ENRICHMENT_ENABLED;
        else process.env.INDEX_ENRICHMENT_ENABLED = enrichment;
        if (priorText === undefined) delete process.env.FERAE_TEXT_PROCESSOR;
        else process.env.FERAE_TEXT_PROCESSOR = priorText;
        await rm(dir, { recursive: true, force: true });
        await db.query('DROP TRIGGER IF EXISTS lease_fixture ON research_jobs; DROP FUNCTION IF EXISTS change_at_indexing()');
      });
      process.env.INDEX_ENRICHMENT_ENABLED = 'false';
      process.env.FERAE_TEXT_PROCESSOR = 'legacy';
      const project = randomUUID(), doc = randomUUID(), head = randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Reader','private')", [project,workspace,user]);
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Draft','markdown')", [doc,workspace,user]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project,doc]);
      const source = async (id: string) => {
        const text = id === head ? 'New version' : 'Old version ' + id;
        const file = join(dir, id + '.md');
        await writeFile(file, text);
        await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,created_at)
          VALUES($1,$2,$3,'fixture.md','text/markdown',$4,$5,CASE WHEN $6 THEN now() ELSE now()-interval '1 day' END)`,
        [id,doc,createHash('sha256').update(text).digest('hex'),file,Buffer.byteLength(text),id === head]);
      };
      await source(head);
      await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [doc,head]);

      // PostgreSQL commits the change with the real worker's indexing checkpoint.
      // The next lease refresh observes it without sleeps or production hooks.
      for (const [name, change, status, code] of [
        ['editor can parse an older revision', '', 'succeeded', null],
        ['account disabled before claim', '', 'failed', 'requester_inactive'],
        ['project membership becomes read-only', "UPDATE project_members SET role='viewer' WHERE user_id=NEW.user_id;", 'failed', 'DOCUMENT_READ_ONLY'],
        ['project membership removed', 'DELETE FROM project_members WHERE user_id=NEW.user_id;', 'failed', 'DOCUMENT_NOT_FOUND'],
        ['account becomes read-only', "UPDATE users SET role='viewer' WHERE id=NEW.user_id;", 'failed', 'DOCUMENT_READ_ONLY'],
        ['account disabled during parsing', 'UPDATE users SET active=false WHERE id=NEW.user_id;', 'failed', 'DOCUMENT_READ_ONLY'],
        ['cancel requested after admission', 'NEW.cancel_requested := true;', 'cancelled', 'job_cancelled'],
        ['expired lease requires a new owner', "NEW.lease_until := clock_timestamp()-interval '1 second';", 'succeeded', null],
      ] as const) {
        await suite.test(name, async (ctx) => {
          const peer = randomUUID(), old = randomUUID();
          await source(old);
          await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Collaborator','member')", [peer,workspace]);
          await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project,peer]);
          await db.query(`CREATE OR REPLACE FUNCTION change_at_indexing() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN ${change} RETURN NEW; END; $$;
            DROP TRIGGER IF EXISTS lease_fixture ON research_jobs;
            CREATE TRIGGER lease_fixture BEFORE UPDATE OF progress ON research_jobs FOR EACH ROW
              WHEN (NEW.kind='parse' AND NEW.attempts=1 AND NEW.progress->>'stage'='indexing')
              EXECUTE FUNCTION change_at_indexing()`);
          const key = await enqueueParse(doc, old, peer);
          if (code === 'requester_inactive') await db.query('UPDATE users SET active=false WHERE id=$1', [peer]);
          const wire = ctx.mock.method(pg.Client.prototype, 'query');
          const stop = await startResearchWorker();
          try {
            const until = Date.now() + 5_000;
            for (;;) {
              const { rows: [row] } = await admin.query(`SELECT status,error_code FROM ${schema}.research_jobs WHERE id=$1`, [key]);
              if (!['queued','running'].includes(row.status)) {
                assert.deepEqual(row, { status, error_code: code });
                break;
              }
              assert.ok(Date.now() < until, 'worker did not close the attempt');
              await wait(10);
            }
          } finally { await stop(); wire.mock.restore(); }
          const result = await db.query(`SELECT d.current_revision_id, EXISTS(
            SELECT 1 FROM document_indexes WHERE revision_id=$2) AS old_index, EXISTS(
            SELECT 1 FROM document_indexes WHERE revision_id=$3) AS head_index FROM documents d WHERE id=$1`, [doc,old,head]);
          assert.deepEqual(result.rows[0], { current_revision_id: head, old_index: status === 'succeeded', head_index: false });
          const history = (await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt', [key])).rows;
          const retry = change.includes('lease_until');
          assert.deepEqual(history.map(r => r.status), retry ? ['lease_expired', 'succeeded'] : [status]);

          // Only SQL issued to pg for this fixture. Exclude the observer and idle claim loop.
          const sql = wire.mock.calls.flatMap(call => {
            const [query, values] = call.arguments as unknown[];
            if (call.this === admin || !Array.isArray(values) || !values.some(v => [key,old,doc,peer].includes(v))) return [];
            return [typeof values[2] === 'string' && values[2].includes('"stage":"indexing"') ? 'indexing' : String(query)];
          });
          const checkpoint = sql.indexOf('indexing');
          if (code === 'requester_inactive') {
            assert.equal(checkpoint, -1);
            return;
          }
          assert.ok(checkpoint !== -1, 'missing real indexing checkpoint');
          const staging = sql.findIndex((q, i) => i > checkpoint && /SELECT fingerprint FROM document_indexes/i.test(q));
          if (status !== 'succeeded') assert.equal(staging, -1, 'a rejected editor must stop before staging');
          if (!change && status === 'succeeded') {
            assert.ok(staging > checkpoint, 'missing publication boundary');
            const refresh = sql.slice(checkpoint + 1, staging);
            ctx.diagnostic(`active refresh SQL calls: ${refresh.length}`);
            assert.equal(refresh.length, 1);
            assert.match(refresh[0]!, /lease_until/i);
          }
        });
      }
    });

    await t.test('only current document publishers can queue or rediscover automatic parse jobs', async () => {
      const { localQueues } = await import('../../server/research/availability.js');
      const otherWorkspace = randomUUID(), peer = randomUUID(), outsider = randomUUID(), project = randomUUID();
      const otherDocument = randomUUID();
      await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Other')", [otherWorkspace]);
      await db.query(`INSERT INTO users(id,workspace_id,name,role)
        VALUES($1,$2,'Reader','admin'),($3,$4,'Outside','admin')`, [peer, workspace, outsider, otherWorkspace]);
      await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Other','markdown')",
        [otherDocument,workspace,user]);
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Shared')", [project,workspace,user]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project,document]);
      const enqueue = (actor: string) => enqueueParse(document, revision, actor);
      const before = localQueues.batch.generation;
      await assert.rejects(enqueue(peer), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
      await assert.rejects(enqueueParse(otherDocument, revision, user), { statusCode: 404, code: 'revision_not_found' });
      await db.query(`INSERT INTO project_members(project_id,user_id,role)
        VALUES($1,$2,'viewer'),($1,$3,'editor')`, [project,peer,outsider]);
      await assert.rejects(enqueue(outsider), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
      await assert.rejects(enqueue(peer), { statusCode: 403, code: 'DOCUMENT_READ_ONLY' });
      await db.query("UPDATE users SET role='viewer' WHERE id=$1", [user]);
      await assert.rejects(enqueue(user), { statusCode: 403, code: 'DOCUMENT_READ_ONLY' });
      await db.query("UPDATE users SET role='member' WHERE id=$1", [user]);
      await db.query("UPDATE users SET active=false WHERE id=$1", [user]);
      await assert.rejects(enqueue(user), { statusCode: 401, code: 'user_not_found' });
      await db.query("UPDATE users SET active=true WHERE id=$1", [user]);
      assert.equal(localQueues.batch.generation, before);
      assert.equal(await claimJob('batch'), null);

      await db.query("UPDATE project_members SET role='editor' WHERE user_id=$1", [peer]);
      const editorJob = await enqueue(peer);
      const editor = { ...owner, id: peer, role: 'admin' as const };
      for (const purpose of ['read', 'cancel', 'subscribe'] as const) {
        assert.equal((await getJob(editor, editorJob, purpose)).revision_id, revision);
        await assert.rejects(getJob(owner, editorJob, purpose), { statusCode: 404, code: 'job_not_found' });
        await assert.rejects(getJob({ ...editor, role: 'viewer' }, editorJob, purpose), { statusCode: 403, code: 'DOCUMENT_READ_ONLY' });
        await assert.rejects(getJob({ ...editor, workspace_id: otherWorkspace }, editorJob, purpose), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
      }
      const claim = await claimJob('batch');
      assert.equal(claim?.id, editorJob);
      assert.equal(claim?.user_id, peer);
      assert.equal(claim?.project_id, null);
      assert.equal(claim?.revision_id, revision);
      const scope = await db.query('SELECT scope_id FROM queue_document_scopes WHERE job_id=$1', [editorJob]);
      assert.equal(scope.rows[0]?.scope_id, project);
      await assert.rejects(enqueue(user), { statusCode: 409, code: 'job_already_active' });
      assert.equal(await enqueue(peer), editorJob);
      await db.query("UPDATE project_members SET role='viewer' WHERE user_id=$1", [peer]);
      await assert.rejects(enqueue(peer), { statusCode: 403, code: 'DOCUMENT_READ_ONLY' });
      for (const purpose of ['read', 'cancel', 'subscribe'] as const) {
        await assert.rejects(getJob(editor, editorJob, purpose), { statusCode: 403, code: 'DOCUMENT_READ_ONLY' });
      }
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project,peer]);
      for (const purpose of ['read', 'cancel', 'subscribe'] as const) {
        await assert.rejects(getJob(editor, editorJob, purpose), { statusCode: 404, code: 'DOCUMENT_NOT_FOUND' });
      }
      await finishJob(claim!, 'cancelled', null);

      // The same actor can lose project scope while retaining ownership of the file.
      const scoped = await enqueueJob(owner, { kind: 'parse', document_id: document, revision_id: revision, project_id: project });
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project,document]);
      for (const purpose of ['read', 'cancel', 'subscribe'] as const) {
        await assert.rejects(getJob(owner, scoped.id, purpose), { statusCode: 403, code: 'job_scope_changed' });
      }
      await assert.rejects(enqueue(user), { statusCode: 409, code: 'job_already_active' });
    });
  } finally {
    await closeDb(); process.env.DATABASE_URL = original;
    if (saved === undefined) delete process.env.FERAE_TEXT_PROCESSOR; else process.env.FERAE_TEXT_PROCESSOR = saved;
    if (savedFile === undefined) delete process.env.FERAE_FILE_PROCESSOR; else process.env.FERAE_FILE_PROCESSOR = savedFile;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end();
  }
});
