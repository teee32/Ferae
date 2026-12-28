import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { digest } from '../../server/research/text.js';
import { startResearchModelFixture } from './research-model-fixture.js';
import { pdfFixture } from '../support/fixtures.mjs';
import type { ResearchJob, SourceBlock, WorkerContext } from '../../server/research/types.js';
import type { KeywordPages } from '../../server/research/search.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

async function isolateDatabase(): Promise<() => Promise<void>> {
  const original = process.env.DATABASE_URL;
  if (!original) throw new Error('Research integration tests require an explicit disposable DATABASE_URL');
  const admin = new pg.Client({ connectionString: original }); await admin.connect();
  const schema = `research_test_${randomUUID().replaceAll('-', '')}`;
  await admin.query('BEGIN');
  try {
    // The application migration lock also protects concurrent test-file setup.
    await admin.query('SELECT pg_advisory_xact_lock(7631001)');
    await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
    await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())`);
    await admin.query('COMMIT');
  } catch (error) { await admin.query('ROLLBACK'); await admin.end(); throw error; }
  const url = new URL(original); url.searchParams.set('options', `-csearch_path=${schema},public`); process.env.DATABASE_URL = url.href;
  return async () => { process.env.DATABASE_URL = original; await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); };
}

test('research: real PostgreSQL jobs, scoped retrieval, exact citations and atomic vector rebuilds', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000 }, async (t) => {
  requireDisposableDatabase();
  const releaseDatabase = await isolateDatabase();
  const [{ createApp }, { db, migrate, closeDb }, { config }, { hashToken }, jobs, indexer, enqueue, { search }, { runAnalysis }, { converse }, graphs, { sealExecutionKey }, latex] = await Promise.all([
    import('../../server/app.js'), import('../../server/db.js'), import('../../server/config.js'), import('../../server/auth.js'),
    import('../../server/research/jobs.js'), import('../../server/research/indexer.js'), import('../../server/research/enqueue.js'), import('../../server/research/search.js'),
    import('../../server/research/analysis.js'), import('../../server/research/conversations.js'), import('../../server/research/graphs.js'), import('../../server/credentials/store.js'), import('../../server/research/latex.js'),
  ]);
  await migrate();
  const app = await createApp({ logger: false }); await app.ready();
  const model = await startResearchModelFixture();
  const oldOrigins = process.env.MODEL_ALLOWED_ORIGINS; process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ferae-research-'));
  const workspace = randomUUID(); const project = randomUUID(); const privateProject = randomUUID();
  const alice = { id: randomUUID(), workspace_id: workspace, name: 'Research Alice', role: 'member' as const };
  const bob = { id: randomUUID(), workspace_id: workspace, name: 'Research Bob', role: 'member' as const };
  const token = randomBytes(32).toString('base64url');
  let chatProvider = ''; let embeddingProvider = ''; let chatRevision = ''; let chatGrant = '';
  async function seedDocument(title: string, text: string, projectId: string, format = 'markdown') {
    const id = randomUUID(); const revision = randomUUID(); const filename = format === 'latex' ? 'main.tex' : `${id}.md`;
    const storage = path.join(directory, filename); await writeFile(storage, text);
    await db.query('INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,$4,$5)', [id, workspace, alice.id, title, format]);
    await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES($1,$2,$3,$4,$5,$6,$7,'queued')", [revision, id, digest(text), filename, format === 'latex' ? 'application/x-tex' : 'text/markdown', storage, Buffer.byteLength(text)]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [id, revision]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [projectId, id]);
    return { id, revision, filename };
  }
  function context(job: ResearchJob): WorkerContext {
    return { signal: new AbortController().signal, checkpoint: (progress) => jobs.checkpoint(job, progress), assertActive: async () => { await jobs.heartbeat(job); await jobs.assertJobAccess(alice, job); } };
  }
  async function claim(expected: string) { const job = await jobs.claimJob(); assert.equal(job?.id, expected); return job!; }
  async function drainEnrichments() {
    const { runEnrichment } = await import('../../server/research/enrichment.js');
    for (let count = 0; count < 100; count++) {
      const job = await jobs.claimJob('batch');
      if (!job) return;
      assert.equal(job.kind, 'index_enrichment', 'only credential-free enrichment may run while model work waits');
      await jobs.finishJob(job, 'succeeded', await runEnrichment(job, context(job)));
    }
    assert.fail('unexpected enrichment queue growth');
  }
  async function parseDocument(document: { id: string; revision: string }) {
    const job = await claim(await enqueue.enqueueParse(document.id, document.revision, alice.id));
    const result = await indexer.runParse(job, context(job)); await jobs.finishJob(job, 'succeeded', result);
    return (await db.query<SourceBlock>('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [document.revision])).rows;
  }
  async function seededProvider(purpose: 'chat' | 'embedding', owner = alice) {
    const vault = randomUUID(); const id = randomUUID(); const revision = randomUUID(); const grant = randomUUID();
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'fixture','personal')", [vault, workspace, owner.id]);
    await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'fixture','personal')", [id, workspace, owner.id, vault]);
    await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,$4,$5,'{}')", [revision, id, `${model.origin}/v1`, `fixture-${purpose}`, purpose]);
    await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [id, revision]);
    await db.query("INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key) VALUES($1,$2,$3,$4,'full',$5)", [grant, id, revision, owner.id, JSON.stringify(sealExecutionKey('test-only-key', grant))]);
    return { id, revision, grant };
  }
  const request = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object, headers: Record<string,string> = {}) => app.inject({ method, url, headers: { cookie: `ferae_session=${token}`, origin: config.publicOrigin, ...headers }, ...(payload ? { payload } : {}) });
  try {
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Research fixture')", [workspace]);
    for (const user of [alice, bob]) await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id, workspace, user.name, user.role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), alice.id, hashToken(token)]);
    for (const id of [project, privateProject]) await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Turbine research','private')", [id, workspace, alice.id]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project, bob.id]);
    const shared = await seedDocument('Shared cooling paper', '# 燃气轮机\n燃气轮机叶片冷却需要兼顾热效率。 Cooling research 100% accurate.', project);
    const privateDoc = await seedDocument('Private turbine notes', '# Private\n燃气轮机热效率机理。 PRIVATE_EVIDENCE', privateProject);
    const sharedBlocks = await parseDocument(shared); await parseDocument(privateDoc);

    await t.test('source pages pin one authorized revision, including empty, archived and legacy pages', async () => {
      const path = '/api/v1/documents/' + shared.id + '/blocks';
      const block = sharedBlocks[0]!;
      const meta = (await db.query('SELECT block_count,warnings,parser_version,fingerprint FROM document_indexes WHERE revision_id=$1', [shared.revision])).rows[0];
      const current = await request('GET', path + '?limit=1');
      assert.equal(current.statusCode, 200);
      assert.deepEqual(current.json().index, meta);
      assert.equal(current.json().has_more, true);
      const { id, document_id, revision_id, ordinal, text, heading, locator, content_hash } = block;
      assert.deepEqual(current.json().items, [{ id, document_id, revision_id, ordinal, text, heading, locator, content_hash }]);
      assert.deepEqual((await request('GET', path + '?offset=2000')).json(), {
        items: [], revision_id: shared.revision, index: meta, offset: 2000, has_more: false,
      });
      assert.deepEqual((await request('GET', path + '?block_id=' + randomUUID())).json().items, []);
      assert.equal((await request('GET', path + '?revision_id=' + privateDoc.revision)).statusCode, 404);
      const replacement = randomUUID();
      await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
        VALUES($1,$2,$3,'new.md','text/markdown','fixture',0,'queued')`, [replacement, shared.id, randomUUID()]);
      try {
        await db.query("UPDATE documents SET current_revision_id=$2,status='archived' WHERE id=$1", [shared.id, replacement]);
        const empty = await request('GET', path);
        assert.deepEqual(empty.json(), { items: [], revision_id: replacement, offset: 0, has_more: false });
        const pinned = await request('GET', path + '?revision_id=' + shared.revision + '&block_id=' + id);
        assert.deepEqual(pinned.json().index, meta);
        assert.deepEqual(pinned.json().items, current.json().items);
      } finally {
        await db.query("UPDATE documents SET current_revision_id=$2,status='active' WHERE id=$1", [shared.id, shared.revision]);
        await db.query('DELETE FROM document_revisions WHERE id=$1', [replacement]);
      }
    });

    await t.test('project notes check the current writer and scope, including replays after a downgrade', async () => {
      const login = randomBytes(32).toString('base64url');
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
        [randomUUID(), bob.id, hashToken(login)]);
      const headers = { cookie: 'ferae_session=' + login };
      const path = '/api/v1/projects/' + project + '/notes';
      const note = { title: 'temporary permission check', body: 'sample' };
      assert.equal((await request('POST', path, note, headers)).statusCode, 403);
      assert.equal((await request('POST', '/api/v1/projects/' + privateProject + '/notes', note, headers)).statusCode, 404);
      assert.equal((await request('GET', '/api/v1/documents/' + privateDoc.id + '/blocks', undefined, headers)).statusCode, 404);
      const role = (name: string) => db.query('UPDATE project_members SET role=$3 WHERE project_id=$1 AND user_id=$2', [project, bob.id, name]);
      await role('editor');
      try {
        assert.equal((await request('POST', path, note, headers)).statusCode, 201);
        const key = { ...headers, 'idempotency-key': randomUUID() };
        const saved = await request('POST', path.replace(project, project.toUpperCase()), note, key);
        assert.equal(saved.statusCode, 201);
        assert.equal((await request('POST', path, note, key)).json().id, saved.json().id);
        await role('viewer');
        assert.equal((await request('POST', path, note, key)).statusCode, 403);
        const rows = await db.query('SELECT id FROM project_notes WHERE project_id=$1 AND user_id=$2', [project, bob.id]);
        assert.equal(rows.rowCount, 2);
      } finally {
        await role('viewer');
        await db.query('DELETE FROM project_notes WHERE project_id=$1 AND user_id=$2', [project, bob.id]);
      }
    });

    await t.test('CJK full-text search and private annotations enforce scope before results return', async () => {
      assert.equal((await search(alice, { q: '燃气轮机', mode: 'fulltext' })).length, 2);
      assert.deepEqual((await search(bob, { q: '机', mode: 'fulltext' })).map((hit) => hit.document_id), [shared.id]);
      assert.equal((await search(bob, { q: '%', mode: 'fulltext' })).length, 1);
      await assert.rejects(search(bob, { q: '机', mode: 'fulltext', document_id: privateDoc.id }));
      await db.query("INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,note,locator) VALUES($1,$2,$3,$4,'note','','private annotation marker',$5)", [randomUUID(), alice.id, shared.id, shared.revision, JSON.stringify(sharedBlocks[0]!.locator)]);
      assert.equal((await search(alice, { q: 'private annotation marker', mode: 'fulltext' }))[0]!.source, 'annotation');
      assert.deepEqual(await search(bob, { q: 'private annotation marker', mode: 'fulltext' }), []);
      const unicodeNote = randomUUID();
      await db.query("INSERT INTO annotations(id,user_id,document_id,revision_id,kind,quote,note,locator) VALUES($1,$2,$3,$4,'note','','ＶＩＢＥ\n\tannotation marker',$5)", [unicodeNote, alice.id, shared.id, shared.revision, JSON.stringify(sharedBlocks[0]!.locator)]);
      assert.ok((await search(alice, { q: 'vibe annotation', mode: 'fulltext' })).some(hit => hit.id === unicodeNote));
      assert.ok((await search(alice, { q: 'ＶＩＢＥ   annotation', mode: 'fulltext' })).some(hit => hit.id === unicodeNote));
      assert.deepEqual(await search(bob, { q: 'vibe annotation', mode: 'fulltext' }), []);
      await assert.rejects(enqueue.enqueueJob(alice, { kind: 'summary', document_id: privateDoc.id, revision_id: privateDoc.revision, project_id: project }));
    });

    await t.test('keyword pages never cache permissions or private text and recheck every input index', async () => {
      const pages: KeywordPages = new Map();
      const options = { q: '燃气轮机', mode: 'fulltext' as const };
      const read = () => search(bob, options, pages);
      const first = await read();
      assert.deepEqual(first.map(hit=>hit.document_id),[shared.id]);
      assert.ok(!('scope_stamp' in first[0]!));
      const entry = () => pages.values().next().value!;
      const cached = entry();
      assert.ok(cached);
      assert.doesNotMatch(JSON.stringify([...pages]), /燃气轮机|Shared cooling|PRIVATE_EVIDENCE/);
      const index = (await db.query<{ parser_version: string; fingerprint: string; indexed_at: string }>(
        'SELECT parser_version,fingerprint,indexed_at::text FROM document_indexes WHERE revision_id=$1', [shared.revision])).rows[0]!;
      try {
        await db.query("UPDATE documents SET title='Retitled' WHERE id=$1",[shared.id]);
        assert.deepEqual(await read(), first.map(hit=>({...hit,title:'Retitled'})));
        assert.equal(entry(), cached, 'hydrate current source rows from the same ranked IDs');
        for (const change of [
          "indexed_at=indexed_at+interval '1 microsecond'",
          "parser_version=parser_version||'-updated'",
          "fingerprint=repeat('0',64)",
        ]) {
          const before = entry().stamp;
          await db.query(`UPDATE document_indexes SET ${change} WHERE revision_id=$1`, [shared.revision]);
          assert.deepEqual((await read()).map(hit=>hit.document_id),[shared.id]);
          assert.notEqual(entry().stamp, before, change);
        }
        await db.query('UPDATE documents SET current_revision_id=NULL WHERE id=$1',[shared.id]);
        assert.deepEqual(await read(),[]);
        await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1',[shared.id,shared.revision]);
        await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')",[privateProject,bob.id]);
        assert.equal((await read()).length,2,'newly visible hits must be ranked too');
        await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2',[bob.id,privateProject]);
        assert.deepEqual((await read()).map(hit=>hit.document_id),[shared.id]);
        assert.equal((await search(alice, options, pages)).length,2);
        assert.equal(pages.size,2,'no cross-account sharing');
        await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2',[bob.id,project]);
        assert.deepEqual(await read(),[]);
      } finally {
        await db.query('UPDATE document_indexes SET parser_version=$2,fingerprint=$3,indexed_at=$4 WHERE revision_id=$1',
          [shared.revision,index.parser_version,index.fingerprint,index.indexed_at]);
        await db.query("UPDATE documents SET current_revision_id=$2,title='Shared cooling paper' WHERE id=$1",[shared.id,shared.revision]);
        await db.query('DELETE FROM project_members WHERE user_id=$1 AND project_id=$2',[bob.id,privateProject]);
        await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer') ON CONFLICT DO NOTHING",[project,bob.id]);
      }
    });

    await t.test('metadata filters combine with body search without expanding document permissions', async () => {
      await db.query('UPDATE documents SET metadata=$2 WHERE id=$1', [shared.id, JSON.stringify({ authors: ['张三'], year: 2024, tags: ['Turbine'] })]);
      await db.query('UPDATE documents SET metadata=$2 WHERE id=$1', [privateDoc.id, JSON.stringify({ authors: ['Hidden Author'], year: 2020, tags: ['Private'] })]);
      const filtered = await search(alice, { q: '热效率', mode: 'fulltext', author: '张', tag: 'turbine', year_from: 2022, format: 'markdown' });
      assert.deepEqual(filtered.map((hit) => hit.document_id), [shared.id]);
      assert.deepEqual(await search(bob, { q: '机', mode: 'fulltext', author: 'Hidden Author' }), []);
      const response = await request('GET', `/api/v1/search?q=${encodeURIComponent('热效率')}&tag=turbine&year_from=2022&format=markdown`);
      assert.equal(response.statusCode, 200, response.body); assert.equal(response.json().items.length, 1);
      assert.equal((await request('GET', '/api/v1/search?q=x&year_from=2025&year_to=2020')).statusCode, 400);
    });

    await t.test('project notes search respects project scope, updates and source-attachment privacy', async () => {
      const { searchProjectNotes } = await import('../../server/research/note-search.js');
      const sharedNote = randomUUID(); const privateNote = randomUUID();
      await db.query(`INSERT INTO project_notes(id,project_id,user_id,title,body,attachments) VALUES
        ($1,$2,$3,'会议笔记','ＶＩＢＥ\n note search marker',$4),
        ($5,$6,$3,'Private notes','VIBE note search marker','[]')`, [sharedNote, project, alice.id, JSON.stringify([{ document_id: privateDoc.id, quote: 'secret-attachment-marker' }]), privateNote, privateProject]);
      const options = { q: 'vibe note', mode: 'fulltext' as const };
      assert.deepEqual((await searchProjectNotes(bob, options)).map(note => note.id), [sharedNote]);
      assert.equal((await searchProjectNotes(alice, options)).length, 2);
      assert.deepEqual((await searchProjectNotes(alice, { ...options, project_id: project })).map(note => note.id), [sharedNote]);
      assert.deepEqual(await searchProjectNotes(bob, { ...options, q: 'secret-attachment-marker' }), []);
      assert.deepEqual(await searchProjectNotes(bob, { ...options, document_id: shared.id }), []);
      assert.deepEqual(await searchProjectNotes(bob, { ...options, mode: 'semantic' }), []);
      await db.query("UPDATE project_notes SET body='updated unique note' WHERE id=$1", [sharedNote]);
      assert.deepEqual(await searchProjectNotes(bob, options), []);
      assert.deepEqual((await searchProjectNotes(bob, { ...options, q: 'updated unique' })).map(note => note.id), [sharedNote]);
      await db.query('DELETE FROM project_notes WHERE id=ANY($1::uuid[])', [[sharedNote, privateNote]]);
      assert.deepEqual(await searchProjectNotes(bob, { ...options, q: 'updated unique' }), []);
    });

    await t.test('native index batches preserve ordinals and roll back failed publication', async () => {
      const document = await seedDocument('Batch index', '# Batch fixture', project);
      try {
        const original = await parseDocument(document);
        const job = await claim(await enqueue.enqueueParse(document.id, document.revision, alice.id));
        const locator = original[0]!.locator;
        const blocks = Array.from({ length: 129 }, (_, ordinal) => ({ text: `Batch evidence ${ordinal}`, heading: 'Batch', locator }));
        await assert.rejects(indexer.saveBlocks(job, blocks, [], context(job), undefined, async () => {
          throw new Error('Simulated failure before commit');
        }), /Simulated failure/u);
        assert.deepEqual((await db.query('SELECT id FROM source_blocks WHERE revision_id=$1', [document.revision])).rows.map(row => row.id), original.map(block => block.id));

        const result = await indexer.saveBlocks(job, blocks, [], context(job));
        await jobs.finishJob(job, 'succeeded', result);
        const rows = (await db.query('SELECT ordinal,text,locator FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [document.revision])).rows;
        assert.deepEqual(rows, blocks.map(({ text, locator }, ordinal) => ({ ordinal, text, locator })));
        const hits = await search(alice, { q: 'Batch evidence', mode: 'fulltext', document_id: document.id });
        assert.ok(hits.length);
      } finally {
        await db.query('DELETE FROM documents WHERE id=$1', [document.id]);
      }
    });

    await t.test('expired leases are reclaimed and an old worker cannot overwrite the new attempt', async () => {
      const first = await claim(await enqueue.enqueueParse(shared.id, shared.revision, alice.id));
      await db.query("UPDATE research_jobs SET lease_until=now()-interval '1 second' WHERE id=$1", [first.id]);
      const recovered = await claim(first.id); assert.equal(recovered.attempts, first.attempts + 1); assert.notEqual(first.lease_owner, recovered.lease_owner);
      await assert.rejects(indexer.saveBlocks(first, [], [], context(first)), /取消|租约/u);
      await jobs.finishJob(first, 'failed', null, 'stale_worker');
      assert.equal((await jobs.getJob(alice, first.id)).status, 'running');
      const result = await indexer.runParse(recovered, context(recovered)); await jobs.finishJob(recovered, 'succeeded', result);
      await jobs.finishJob(first, 'failed', null, 'stale_worker', 'The previous attempt failed late');
      await assert.rejects(indexer.runParse(first, context(first)), /取消|租约/u);
      const revision = (await db.query('SELECT parse_status,error FROM document_revisions WHERE id=$1', [shared.revision])).rows[0];
      assert.equal(revision.parse_status, 'ready'); assert.equal(revision.error, null);
      assert.equal((await db.query('SELECT count(*) FROM source_blocks WHERE revision_id=$1', [shared.revision])).rows[0].count, String(sharedBlocks.length));
      assert.equal((await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 AND attempt=$2', [first.id, first.attempts])).rows[0].status, 'lease_expired');
    });

    await t.test('only the active parser attempt can publish a parse failure', async () => {
      const job = await claim(await enqueue.enqueueParse(shared.id, shared.revision, alice.id));
      await jobs.finishJob(job, 'failed', null, 'parse_failed', 'Invalid parser input');
      const revision = (await db.query('SELECT parse_status,error FROM document_revisions WHERE id=$1', [shared.revision])).rows[0];
      assert.equal(revision.parse_status, 'failed'); assert.equal(revision.error, 'Invalid parser input');
      await parseDocument(shared);
      const cancelled = await claim(await enqueue.enqueueParse(shared.id, shared.revision, alice.id));
      await request('POST', `/api/v1/jobs/${cancelled.id}/cancel`);
      await assert.rejects(indexer.runParse(cancelled, context(cancelled)), /取消|租约/u);
      assert.equal((await db.query('SELECT parse_status FROM document_revisions WHERE id=$1', [shared.revision])).rows[0].parse_status, 'ready');
    });

    await t.test('cancel and retry are durable and do not require changing the source snapshot', async () => {
      const job = await claim(await enqueue.enqueueParse(shared.id, shared.revision, alice.id));
      assert.equal((await request('POST', `/api/v1/jobs/${job.id}/cancel`)).json().status, 'cancelled');
      await assert.rejects(jobs.heartbeat(job));
      assert.equal((await request('POST', `/api/v1/jobs/${job.id}/retry`)).json().status, 'queued');
      const retried = await claim(job.id); assert.equal(retried.revision_id, shared.revision);
      await jobs.finishJob(retried, 'succeeded', await indexer.runParse(retried, context(retried)));
      await assert.rejects(jobs.getJob(bob, job.id));
      // A finished job keeps its state: late cancellation and retry change nothing.
      assert.equal((await request('POST', `/api/v1/jobs/${job.id}/cancel`)).json().status, 'succeeded');
      assert.equal((await request('POST', `/api/v1/jobs/${job.id}/retry`)).statusCode, 409);
      const stored = (await db.query<{ status: string; cancel_requested: boolean }>('SELECT status,cancel_requested FROM research_jobs WHERE id=$1', [job.id])).rows[0]!;
      assert.deepEqual([stored.status, stored.cancel_requested], ['succeeded', false]);
      // A worker that completes after cancellation neither reports success nor leaves a result behind.
      const late = await claim(await enqueue.enqueueParse(shared.id, shared.revision, alice.id));
      await assert.rejects(indexer.runParse(late, { ...context(late), checkpoint: async progress => {
        assert.equal(progress.stage, 'parsing');
        assert.equal((await request('POST', `/api/v1/jobs/${late.id}/cancel`)).json().status, 'cancelled');
        await jobs.checkpoint(late, progress);
      } }), /取消|租约/u);
      const revisionStatus = await db.query('SELECT parse_status FROM document_revisions WHERE id=$1', [shared.revision]);
      assert.equal(revisionStatus.rows[0].parse_status, 'ready', 'Cancelled reparse keeps the published index available');
      const attempt = () => db.query('SELECT status, finished_at FROM research_job_attempts WHERE job_id=$1 AND attempt=$2', [late.id, late.attempts]);
      const immediatelyCancelled = (await attempt()).rows[0];
      assert.equal(immediatelyCancelled.status, 'cancelled', 'Cancellation closes the attempt even if the worker exits');
      assert.ok(immediatelyCancelled.finished_at);
      await jobs.finishJob(late, 'succeeded', { blocks: 1 });
      assert.equal((await attempt()).rows[0].status, 'cancelled');
      const closed = (await db.query<{ status: string; result: unknown; lease_owner: string | null }>('SELECT status,result,lease_owner FROM research_jobs WHERE id=$1', [late.id])).rows[0]!;
      assert.deepEqual([closed.status, closed.result, closed.lease_owner], ['cancelled', null, null]);
      // Two retries of one stopped job queue it once; the loser cannot take the lease from a new attempt.
      const retries = await Promise.all([request('POST', `/api/v1/jobs/${late.id}/retry`), request('POST', `/api/v1/jobs/${late.id}/retry`)]);
      assert.ok(retries.some(response => response.statusCode === 200));
      const again = await claim(late.id);
      assert.equal((await request('POST', `/api/v1/jobs/${late.id}/retry`)).statusCode, 409);
      await jobs.heartbeat(again);
      await jobs.finishJob(again, 'succeeded', await indexer.runParse(again, context(again)));
      const listing = await request('GET', '/api/v1/jobs?limit=1&offset=0&status=succeeded');
      assert.equal(listing.json().items.length, 1); assert.ok(listing.json().total > 1); assert.equal(listing.json().has_more, true);
    });

    await t.test('unconfigured analysis stays waiting and never produces simulated content', async () => {
      const job = await enqueue.enqueueJob(alice, { kind: 'summary', document_id: shared.id, revision_id: shared.revision });
      assert.equal(job.status, 'waiting_authorization');
      assert.equal((await db.query('SELECT count(*) FROM analysis_artifacts WHERE job_id=$1', [job.id])).rows[0].count, '0');
      await request('POST', `/api/v1/jobs/${job.id}/cancel`);
      const chat = await seededProvider('chat'); chatProvider = chat.id; chatRevision = chat.revision; chatGrant = chat.grant;
      const incomplete = await enqueue.enqueueJob(alice, { kind: 'vibe', document_id: shared.id, revision_id: shared.revision, provider_id: chat.id });
      assert.equal(incomplete.status, 'waiting_authorization'); assert.equal(incomplete.provider_revision_id, chat.revision);
      await drainEnrichments();
      assert.equal(await jobs.claimJob(), null, 'partially configured Vibe jobs must not run with an unpinned embedding model');
      await request('POST', `/api/v1/jobs/${incomplete.id}/cancel`);
      embeddingProvider = (await seededProvider('embedding')).id;
    });

    await t.test('partial vector writes stay hidden; changed dimensions rebuild into an independent completed space', async () => {
      async function embeddingJob() { return claim((await enqueue.enqueueJob(alice, { kind: 'embed', document_id: shared.id, revision_id: shared.revision, embedding_provider_id: embeddingProvider })).id); }
      const first = await embeddingJob(); await jobs.finishJob(first, 'succeeded', await indexer.runEmbedding(first, context(first)));
      assert.equal((await search(alice, { q: 'cooling', mode: 'semantic', document_id: shared.id, provider_id: embeddingProvider })).length, 1);
      model.state.dimensions = 5; model.state.failEmbeddingsAfter = model.state.embeddingCalls + 1;
      const second = await embeddingJob(); await assert.rejects(indexer.runEmbedding(second, context(second))); await jobs.finishJob(second, 'failed', null);
      model.state.failEmbeddingsAfter = Infinity;
      await assert.rejects(search(alice, { q: 'cooling', mode: 'semantic', document_id: shared.id, provider_id: embeddingProvider }), /尚未完成/u);
      model.state.dimensions = 3;
      assert.equal((await search(alice, { q: 'cooling', mode: 'semantic', document_id: shared.id, provider_id: embeddingProvider })).length, 1, 'old completed index remains available');
      model.state.dimensions = 5;
      const third = await embeddingJob(); await jobs.finishJob(third, 'succeeded', await indexer.runEmbedding(third, context(third)));
      assert.equal((await db.query('SELECT count(*) FROM document_embedding_indexes WHERE revision_id=$1', [shared.revision])).rows[0].count, '2');
      assert.equal((await search(alice, { q: 'cooling', mode: 'hybrid', document_id: shared.id, provider_id: embeddingProvider })).length, 1);
      const denied = await app.inject({ method: 'GET', url: `/api/v1/documents/${shared.id}/blocks` }); assert.equal(denied.statusCode, 401);
    });

    await t.test('selection actions preserve source snapshots, private visibility and idempotent publication', async () => {
      const { runReadingAction } = await import('../../server/research/reading-actions.js');
      const bobToken = randomBytes(32).toString('base64url');
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), bob.id, hashToken(bobToken)]);
      const bobHeaders = { cookie: `ferae_session=${bobToken}` };
      const selection = { quote: 'Cooling research', locator: sharedBlocks[0]!.locator, context: [{ text: 'FORGED_CONTEXT' }] };
      const resolved = await request('POST', `/api/v1/documents/${shared.id}/selections/resolve`, { revision_id: shared.revision, selection });
      assert.equal(resolved.statusCode, 200, resolved.body);
      assert.equal(resolved.json().spans[0].source_block_id, sharedBlocks[0]!.id);
      assert.ok(!resolved.body.includes('FORGED_CONTEXT'));
      const invalid = await request('POST', `/api/v1/documents/${shared.id}/analyze`, { kind: 'dictionary', scope: 'selection', selection: { ...selection, quote: 'FORGED_CONTEXT' }, provider_id: chatProvider });
      assert.equal(invalid.statusCode, 400, invalid.body);
      const batch = await enqueue.enqueueJob(alice, { kind: 'summary', document_id: shared.id, revision_id: shared.revision, provider_id: chatProvider });
      const created = await request('POST', `/api/v1/documents/${shared.id}/analyze`, { kind: 'dictionary', scope: 'selection', selection, revision_id: shared.revision, provider_id: chatProvider }, { 'idempotency-key': randomUUID() });
      assert.equal(created.statusCode, 202, created.body);
      const job = (await jobs.claimJob('interactive'))!;
      assert.equal(job.id, created.json().id); assert.equal(job.queue, 'interactive');
      assert.ok(!JSON.stringify(job.payload).includes('FORGED_CONTEXT'));
      const batchClaim = (await jobs.claimJob('batch'))!; assert.equal(batchClaim.id, batch.id);
      await jobs.finishJob(batchClaim, 'cancelled', null);
      const result = await runReadingAction(job, context(job)) as { analysis_id: string; selection: { quote: string }; data: { definition: string } };
      const calls = model.state.chatCalls;
      assert.deepEqual(await runReadingAction(job, context(job)), result);
      assert.equal(model.state.chatCalls, calls, 'a persisted result resumes without charging the model again');
      await jobs.finishJob(job, 'succeeded', result);
      assert.equal(result.selection.quote, selection.quote);
      assert.equal((await request('GET', `/api/v1/documents/${shared.id}/analyses`)).json().items.find((item: { id: string }) => item.id === result.analysis_id).visibility, 'private');
      assert.ok(!(await request('GET', `/api/v1/documents/${shared.id}/analyses`, undefined, bobHeaders)).body.includes(result.analysis_id));
      await db.query("UPDATE users SET role='admin' WHERE id=$1", [bob.id]);
      assert.ok(!(await request('GET', `/api/v1/documents/${shared.id}/analyses`, undefined, bobHeaders)).body.includes(result.analysis_id), 'admin cannot read another user’s private action');
      await db.query("UPDATE users SET role='member' WHERE id=$1", [bob.id]);

      const mixedPath = `/api/v1/documents/${shared.id.toUpperCase()}/annotations`;
      const mixed = { revision_id: shared.revision, locator: { ...selection.locator, revision_id: shared.revision.toUpperCase() }, quote: selection.quote };
      const excerpt = await request('POST', mixedPath, mixed);
      assert.equal(excerpt.statusCode, 201, excerpt.body);
      assert.equal(excerpt.json().revision_id, shared.revision);
      assert.equal((await request('POST', mixedPath, { ...mixed, locator: { revision_id: randomUUID() } })).statusCode, 400);
      const linked = await request('POST', mixedPath, { revision_id: shared.revision.toUpperCase(), analysis_id: result.analysis_id });
      assert.equal(linked.statusCode, 201, linked.body);
      assert.equal(linked.json().analysis_snapshot.analysis_id, result.analysis_id);
      for (const saved of [excerpt, linked]) {
        assert.equal((await request('DELETE', `/api/v1/annotations/${saved.json().id}?version=1`)).statusCode, 200);
      }
      const body = { revision_id: shared.revision, analysis_id: result.analysis_id, kind: 'note', note: 'my learning', quote: 'FORGED_QUOTE', locator: { type: 'forged' } };
      const key = { 'idempotency-key': randomUUID() };
      const saves = await Promise.all(Array.from({ length: 5 }, () => request('POST', `/api/v1/documents/${shared.id}/annotations`, body, key)));
      saves.forEach(saved => assert.equal(saved.statusCode, 201, saved.body));
      assert.equal(new Set(saves.map(saved => saved.json().id)).size, 1);
      const note = saves[0]!.json(); assert.equal(note.quote, selection.quote); assert.equal(note.analysis_snapshot.analysis_id, result.analysis_id);
      assert.equal((await request('PATCH', `/api/v1/annotations/${note.id}`, { version: 1, quote: 'changed' })).statusCode, 400);
      assert.equal((await request('POST', `/api/v1/documents/${shared.id}/annotations`, { ...body, note: 'changed' }, key)).statusCode, 409);
      assert.ok(!(await request('GET', `/api/v1/documents/${shared.id}/annotations`, undefined, bobHeaders)).body.includes('my learning'));
      assert.ok((await search(alice, { q: result.data.definition, mode: 'fulltext', document_id: shared.id })).some(hit => hit.source === 'annotation'));

      const publishBody = { title: 'Shared reading result', annotation_id: note.id };
      const publishKey = { 'idempotency-key': randomUUID() };
      const published = await request('POST', `/api/v1/projects/${project}/notes`, publishBody, publishKey);
      assert.equal(published.statusCode, 201, published.body);
      assert.equal((await request('POST', `/api/v1/projects/${project}/notes`, publishBody, publishKey)).json().id, published.json().id);
      const otherNotes = (await request('GET', `/api/v1/projects/${project}/notes`, undefined, bobHeaders)).json().items;
      assert.equal(otherNotes.find((item: { id: string }) => item.id === published.json().id).attachments[0].quote, selection.quote);
      assert.equal((await request('POST', `/api/v1/projects/${privateProject}/notes`, publishBody)).statusCode, 403);
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, shared.id]);
      const redacted = (await request('GET', `/api/v1/projects/${project}/notes`, undefined, bobHeaders)).json().items.find((item: { id: string }) => item.id === published.json().id);
      assert.deepEqual(redacted.attachments, [{ unavailable: true }]);
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, shared.id]);
      assert.equal((await request('DELETE', `/api/v1/annotations/${note.id}?version=1`)).statusCode, 200);
      assert.equal((await request('POST', `/api/v1/documents/${shared.id}/annotations`, body, key)).json().error.code, 'annotation_deleted');
      assert.deepEqual(await search(alice, { q: 'my learning', mode: 'fulltext' }), []);
    });

    await t.test('reading action validation and cancellation never publish invalid or stale output', async () => {
      const { runReadingAction } = await import('../../server/research/reading-actions.js');
      const selection = { quote: 'Cooling research', locator: sharedBlocks[0]!.locator };
      async function action(kind: 'sentence_analysis' | 'passage_explanation' | 'translation') {
        return claim((await enqueue.enqueueJob(alice, { kind, document_id: shared.id, revision_id: shared.revision, provider_id: chatProvider, payload: { scope: 'selection', selection } })).id);
      }
      for (const kind of ['sentence_analysis', 'passage_explanation', 'translation'] as const) {
        const job = await action(kind); const result = await runReadingAction(job, context(job)); await jobs.finishJob(job, 'succeeded', result);
      }
      for (const failure of ['invalidSpans', 'invalidCitations'] as const) {
        const job = await action('sentence_analysis'); model.state[failure] = true;
        try { await assert.rejects(runReadingAction(job, context(job))); } finally { model.state[failure] = false; }
        assert.equal((await db.query('SELECT count(*) FROM analysis_artifacts WHERE job_id=$1', [job.id])).rows[0].count, '0');
        await jobs.finishJob(job, 'failed', null);
      }
      const stale = await action('passage_explanation');
      const fingerprint = (await db.query('SELECT fingerprint FROM document_indexes WHERE revision_id=$1', [shared.revision])).rows[0].fingerprint;
      await db.query("UPDATE document_indexes SET fingerprint='changed' WHERE revision_id=$1", [shared.revision]);
      await assert.rejects(runReadingAction(stale, context(stale)), /更新/u);
      await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1', [shared.revision, fingerprint]);
      await jobs.finishJob(stale, 'failed', null);
      const cancelled = await action('passage_explanation');
      const result = runReadingAction(cancelled, { ...context(cancelled), checkpoint: async progress => {
        if (progress.stage === 'validating') await request('POST', `/api/v1/jobs/${cancelled.id}/cancel`);
        await jobs.checkpoint(cancelled, progress);
      } });
      await assert.rejects(result, /取消|租约/u);
      assert.equal((await db.query('SELECT count(*) FROM analysis_artifacts WHERE job_id=$1', [cancelled.id])).rows[0].count, '0');
    });

    await t.test('reading paths pin scoped evidence, stay private, track manual progress and generate briefs', async () => {
      const paths = await import('../../server/research/reading-paths.js');
      const { runReadingAction } = await import('../../server/research/reading-actions.js');
      const waiting = await enqueue.enqueueJob(alice, { kind: 'reading_path', project_id: project, provider_id: chatProvider, payload: { question: 'Cooling research', retrieval_mode: 'hybrid' } });
      assert.equal(waiting.status, 'waiting_authorization');
      await drainEnrichments();
      assert.equal(await jobs.claimJob('batch'), null, 'hybrid paths may not resolve a later unpinned embedding default');
      await request('POST', `/api/v1/jobs/${waiting.id}/cancel`);
      const body = { question: 'How does cooling research relate to efficiency?', project_id: project, provider_id: chatProvider };
      const key = { 'idempotency-key': randomUUID() };
      const created = await request('POST', '/api/v1/reading-paths', body, key); assert.equal(created.statusCode, 202, created.body);
      assert.equal((await request('POST', '/api/v1/reading-paths', body, key)).json().id, created.json().id);
      const job = await claim(created.json().id);
      assert.deepEqual((job.payload.sources as { document_id: string }[]).map(source => source.document_id), [shared.id]);
      const result = await paths.runReadingPath(alice, job, context(job));
      const calls = model.state.chatCalls;
      assert.deepEqual(await paths.runReadingPath(alice, job, context(job)), result);
      assert.equal(model.state.chatCalls, calls);
      await jobs.finishJob(job, 'succeeded', result);
      const path = await paths.getReadingPath(alice, job.id);
      assert.equal(path.steps.length, 1); assert.equal(path.steps[0]!.status, 'unread'); assert.equal(path.stale, false);
      assert.equal(path.steps[0]!.evidence[0]!.revision_id, shared.revision);
      await assert.rejects(paths.getReadingPath(bob, job.id));
      const status = await request('PATCH', `/api/v1/reading-paths/${job.id}/steps/1`, { version: path.version, status: 'read' });
      assert.equal(status.statusCode, 200, status.body); assert.equal(status.json().steps[0].status, 'read');
      assert.equal((await request('PATCH', `/api/v1/reading-paths/${job.id}/steps/1`, { version: path.version, status: 'skipped' })).statusCode, 409);
      const brief = await claim((await enqueue.enqueueJob(alice, { kind: 'reading_brief', document_id: shared.id, revision_id: shared.revision, provider_id: chatProvider, payload: { source_block_ids: path.steps[0]!.evidence.map(item => item.source_block_id) } })).id);
      const briefResult = await runReadingAction(brief, context(brief)) as { data: { claims: unknown[] } };
      assert.equal(briefResult.data.claims.length, 1); await jobs.finishJob(brief, 'succeeded', briefResult);
      const original = (job.payload.sources as { source_fingerprint: string }[])[0]!.source_fingerprint;
      await db.query("UPDATE document_indexes SET fingerprint='stale' WHERE revision_id=$1", [shared.revision]);
      assert.equal((await paths.getReadingPath(alice, job.id)).stale, true);
      await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1', [shared.revision, original]);
      const hybrid = await claim((await enqueue.enqueueJob(alice, { kind: 'reading_path', document_id: shared.id, revision_id: shared.revision, provider_id: chatProvider, embedding_provider_id: embeddingProvider, payload: { question: 'cooling', retrieval_mode: 'hybrid' } })).id);
      await jobs.finishJob(hybrid, 'succeeded', await paths.runReadingPath(alice, hybrid, context(hybrid)));
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, shared.id]);
      await assert.rejects(paths.getReadingPath(alice, job.id));
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, shared.id]);
    });

    await t.test('concurrent identical idempotency keys create one job and replay its original provider revision after default switches', async () => {
      const scope = `personal:${alice.id}:-:chat`;
      await db.query("INSERT INTO provider_defaults(scope_key,scope,user_id,workspace_id,purpose,provider_id) VALUES($1,'personal',$2,$3,'chat',$4)", [scope,alice.id,workspace,chatProvider]);
      const key = randomUUID(); const endpoint = `/api/v1/documents/${shared.id}/analyze`; const headers = {'idempotency-key':key};
      const responses = await Promise.all(Array.from({length:8}, () => request('POST',endpoint,{kind:'summary'},headers)));
      for (const response of responses) assert.equal(response.statusCode,202,response.body);
      assert.equal(new Set(responses.map(response=>response.json().id)).size,1);
      assert.equal((await db.query('SELECT count(*) FROM research_jobs WHERE user_id=$1 AND idempotency_key=$2',[alice.id,key])).rows[0].count,'1');
      const original = responses[0]!.json(); const next = await seededProvider('chat');
      await db.query('UPDATE provider_defaults SET provider_id=$2 WHERE scope_key=$1',[scope,next.id]);
      const replay = await request('POST',endpoint,{kind:'summary'},headers);
      assert.equal(replay.json().id,original.id); assert.equal(replay.json().provider_revision_id,chatRevision);
      await request('POST',`/api/v1/jobs/${original.id}/cancel`);
    });

    await t.test('concurrent different requests sharing one key return a conflict without a second charged job', async () => {
      const key = randomUUID(); const headers = {'idempotency-key':key};
      const responses = await Promise.all(['summary','concepts'].map(kind=>request('POST','/api/v1/jobs',{kind,document_id:shared.id,provider_id:chatProvider},headers)));
      assert.deepEqual(responses.map(response=>response.statusCode).sort(),[202,409]);
      assert.equal(responses.find(response=>response.statusCode===409)!.json().error.code,'idempotency_conflict');
      assert.equal((await db.query('SELECT count(*) FROM research_jobs WHERE user_id=$1 AND idempotency_key=$2',[alice.id,key])).rows[0].count,'1');
      const created = responses.find(response=>response.statusCode===202)!.json(); await request('POST',`/api/v1/jobs/${created.id}/cancel`);
    });

    await t.test('analysis reuses persisted fragments, binds revisions, and graph concepts retain exact evidence', async () => {
      const job = await claim((await enqueue.enqueueJob(alice, { kind: 'concepts', document_id: shared.id, revision_id: shared.revision, provider_id: chatProvider })).id);
      assert.equal(job.provider_revision_id, chatRevision);
      await runAnalysis(job, context(job), 'concepts'); const calls = model.state.chatCalls;
      await runAnalysis(job, context(job), 'concepts'); assert.equal(model.state.chatCalls, calls);
      await jobs.finishJob(job, 'succeeded', {});
      const graph = await graphs.buildGraph(alice, project); const edge = graph.edges.find((candidate) => candidate.type === 'concept_evidence');
      assert.equal(edge!.evidence[0]!.source_block_id, sharedBlocks[0]!.id);
      assert.equal(edge!.evidence[0]!.revision_id, shared.revision);
      const suggestion = await claim((await enqueue.enqueueJob(alice, { kind: 'suggestions', project_id: project, provider_id: chatProvider })).id);
      await jobs.finishJob(suggestion, 'succeeded', await graphs.runSuggestions(alice, suggestion, context(suggestion)));
      assert.equal((await graphs.listSuggestions(alice, project)).length, 1);
    });

    await t.test('read-only readers keep document analyses private and cannot replace the shared parse', async () => {
      const bobToken = randomBytes(32).toString('base64url');
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), bob.id, hashToken(bobToken)]);
      const bobHeaders = { cookie: `ferae_session=${bobToken}` };
      const bobChat = await seededProvider('chat', bob);
      const analysesUrl = `/api/v1/documents/${shared.id}/analyses?revision_id=${shared.revision}`;
      async function summarize(): Promise<{ id: string; visibility: string; reported: string }> {
        const job = await claim((await enqueue.enqueueJob(bob, { kind: 'summary', document_id: shared.id, revision_id: shared.revision, provider_id: bobChat.id })).id);
        const active: WorkerContext = { signal: new AbortController().signal, checkpoint: (progress) => jobs.checkpoint(job, progress), assertActive: async () => { await jobs.heartbeat(job); await jobs.assertJobAccess(bob, job); } };
        const result = await runAnalysis(job, active, 'summary') as { visibility: string };
        await jobs.finishJob(job, 'succeeded', result);
        const artifact = (await db.query<{ id: string; visibility: string }>('SELECT id,visibility FROM analysis_artifacts WHERE job_id=$1', [job.id])).rows[0]!;
        return { ...artifact, reported: result.visibility };
      }
      const checkParseCapability = async (expected: boolean) => {
        const detail = (await request('GET', `/api/v1/documents/${shared.id}`, undefined, bobHeaders)).json();
        const list = (await request('GET', `/api/v1/documents?project_id=${project}`, undefined, bobHeaders)).json();
        assert.equal(detail.can_write, false);
        assert.equal(detail.can_reparse, expected);
        assert.equal(list.items.find((item: { id: string }) => item.id === shared.id)?.can_reparse, expected);
      };
      await checkParseCapability(false);
      // Bob is a read-only member of Alice's project: his result must not reach other readers.
      const personal = await summarize();
      assert.deepEqual([personal.visibility, personal.reported], ['private', 'private']);
      assert.ok(!(await request('GET', analysesUrl)).body.includes(personal.id), 'the document owner must not receive a reader’s analysis');
      assert.ok((await request('GET', analysesUrl, undefined, bobHeaders)).body.includes(personal.id), 'the requester still reads their own result');
      // An editor of the containing project publishes for every reader.
      await db.query("UPDATE project_members SET role='editor' WHERE project_id=$1 AND user_id=$2", [project, bob.id]);
      await checkParseCapability(true);
      const published = await summarize();
      assert.equal(published.visibility, 'document');
      assert.ok((await request('GET', analysesUrl)).body.includes(published.id));
      // A workspace viewer account stays private even with an editor membership row.
      await db.query("UPDATE users SET role='viewer' WHERE id=$1", [bob.id]);
      await checkParseCapability(false);
      const viewer = { ...bob, role: 'viewer' as const };
      const viewerJob = await claim((await enqueue.enqueueJob(viewer, { kind: 'summary', document_id: shared.id, revision_id: shared.revision, provider_id: bobChat.id })).id);
      const viewerContext: WorkerContext = { signal: new AbortController().signal, checkpoint: (progress) => jobs.checkpoint(viewerJob, progress), assertActive: async () => { await jobs.heartbeat(viewerJob); await jobs.assertJobAccess(viewer, viewerJob); } };
      assert.equal((await runAnalysis(viewerJob, viewerContext, 'summary') as { visibility: string }).visibility, 'private');
      await jobs.finishJob(viewerJob, 'succeeded', {});
      await db.query("UPDATE users SET role='member' WHERE id=$1", [bob.id]);
      await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, bob.id]);

      const before = (await db.query<{ id: string }>('SELECT id FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [shared.revision])).rows;
      await assert.rejects(enqueue.enqueueJob(bob, { kind: 'parse', document_id: shared.id, revision_id: shared.revision }), /重新解析/u);
      await assert.rejects(enqueue.enqueueJob(bob, { kind: 'summary', document_id: shared.id, revision_id: shared.revision, provider_id: bobChat.id, payload: { parser: 'docling' } }), /重新解析/u);
      const refused = await request('POST', '/api/v1/jobs', { kind: 'parse', document_id: shared.id, payload: { parser: 'docling' } }, bobHeaders);
      assert.equal(refused.statusCode, 403); assert.equal(refused.json().error.code, 'DOCUMENT_READ_ONLY');
      assert.deepEqual((await db.query<{ id: string }>('SELECT id FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [shared.revision])).rows, before);
      // The owner keeps the ability to queue an explicit re-parse.
      const allowed = await request('POST', '/api/v1/jobs', { kind: 'parse', document_id: shared.id });
      assert.equal(allowed.statusCode, 202);
      assert.equal((await request('POST', `/api/v1/jobs/${allowed.json().id}/cancel`)).json().status, 'cancelled');
    });

    await t.test('cancelling hybrid retrieval aborts the in-flight embedding request', async () => {
      const controller = new AbortController();
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      model.state.beforeEmbeddingResponse = async () => { controller.abort(); await blocked; };
      const chatCalls = model.state.chatCalls;
      const pending = converse(alice, { question: 'cooling', document_ids: [shared.id], provider_id: chatProvider, embedding_provider_id: embeddingProvider, retrieval_mode: 'hybrid' }, controller.signal);
      const timeout = new AbortController();
      try {
        await Promise.race([
          assert.rejects(pending),
          delay(2000, undefined, { signal: timeout.signal }).then(() => { throw new Error('Embedding request ignored cancellation'); }),
        ]);
        assert.equal(controller.signal.aborted, true, 'the request must reach the embedding fixture before cancellation');
        assert.equal(model.state.chatCalls, chatCalls);
      } finally {
        timeout.abort(); release(); model.state.beforeEmbeddingResponse = undefined;
        await pending.catch(() => undefined);
      }
    });

    await t.test('answers reject source blocks replaced or relocated while the model runs', async () => {
      const document = await seedDocument('Citation race fixture', '# Evidence\nUnique citation race evidence.', project);
      const blocks = await parseDocument(document);
      for (const change of ['text', 'locator'] as const) {
        await parseDocument(document);
        const count = (await db.query('SELECT count(*) FROM research_conversations WHERE user_id=$1', [alice.id])).rows[0].count;
        await assert.rejects(converse(alice, { question: 'citation race', document_ids: [document.id], provider_id: chatProvider, retrieval_mode: 'fulltext' }, undefined, async stage => {
          if (stage !== 'validating') return;
          const job = await claim(await enqueue.enqueueParse(document.id, document.revision, alice.id));
          const changed = blocks.map(block => change === 'text'
            ? { ...block, text: `${block.text} Additional extracted text.` }
            : { ...block, locator: { ...block.locator, start_line: 99 } });
          await jobs.finishJob(job, 'succeeded', await indexer.saveBlocks(job, changed, [], context(job)));
        }), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'source_index_changed');
        assert.equal((await db.query('SELECT count(*) FROM research_conversations WHERE user_id=$1', [alice.id])).rows[0].count, count);
      }
    });

    await t.test('cross-document answers contain only retrieved citations and reject invented source IDs', async () => {
      const answer = await converse(alice, { question: '燃气轮机', provider_id: chatProvider, retrieval_mode: 'fulltext' }) as { citations: { document_id: string; source_block_id: string; revision_id: string }[] };
      assert.deepEqual(new Set(answer.citations.map((citation) => citation.document_id)), new Set([shared.id, privateDoc.id]));
      for (const citation of answer.citations) assert.ok((await db.query('SELECT id FROM source_blocks WHERE id=$1 AND revision_id=$2', [citation.source_block_id, citation.revision_id])).rowCount);
      model.state.invalidCitations = true;
      await assert.rejects(converse(alice, { question: '燃气轮机', provider_id: chatProvider, retrieval_mode: 'fulltext' }), /未提供/u);
      model.state.invalidCitations = false;
      await db.query('UPDATE execution_grants SET revoked_at=now() WHERE id=$1', [chatGrant]);
      await assert.rejects(converse(alice, { question: '燃气轮机', provider_id: chatProvider, retrieval_mode: 'fulltext' }), /授权/u);
    });

    await t.test('HTTP event streams publish validated answers and stop after job cancellation or session revocation', async () => {
      await db.query('UPDATE execution_grants SET revoked_at=NULL WHERE id=$1', [chatGrant]);
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const response = await fetch(`${address}/api/v1/conversations/stream`, { method: 'POST', headers: { cookie: `ferae_session=${token}`, origin: config.publicOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ question: '燃气轮机', provider_id: chatProvider, retrieval_mode: 'fulltext' }) });
      assert.equal(response.status, 200); assert.match(response.headers.get('content-type')!, /text\/event-stream/u); assert.equal(response.headers.get('x-accel-buffering'), 'no');
      const transcript = await response.text(); assert.match(transcript, /retrieving/u); assert.match(transcript, /generating/u); assert.match(transcript, /validating/u); assert.match(transcript, /event: complete/u); assert.match(transcript, /source_block_id/u);
      const jobId = await enqueue.enqueueParse(shared.id, shared.revision, alice.id);
      const stream = await fetch(`${address}/api/v1/jobs/${jobId}/events`, { headers: { cookie: `ferae_session=${token}` } });
      const reader = stream.body!.getReader(); const first = new TextDecoder().decode((await reader.read()).value); assert.match(first, /event: job/u);
      await request('POST', `/api/v1/jobs/${jobId}/cancel`);
      let rest = ''; for (;;) { const next = await reader.read(); if (next.done) break; rest += new TextDecoder().decode(next.value); }
      assert.match(rest, /cancelled/u); assert.match(rest, /event: complete/u);
      const temporary = randomBytes(32).toString('base64url'); const session = randomUUID();
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [session, alice.id, hashToken(temporary)]);
      const nextJob = await enqueue.enqueueParse(shared.id, shared.revision, alice.id);
      const live = await fetch(`${address}/api/v1/jobs/${nextJob}/events`, { headers: { cookie: `ferae_session=${temporary}` } }); const liveReader = live.body!.getReader(); await liveReader.read();
      await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [session]);
      let closed = ''; for (;;) { const next = await liveReader.read(); if (next.done) break; closed += new TextDecoder().decode(next.value); }
      assert.match(closed, /session_expired/u); assert.doesNotMatch(closed, /event: complete/u);
      await request('POST', `/api/v1/jobs/${nextJob}/cancel`);
    });

    await t.test('source edits create immutable snapshots and reject stale revisions or resource paths', async () => {
      const tex = await seedDocument('Source paper', '\\documentclass{article}\n\\begin{document}Original\\end{document}', project, 'latex');
      const compiledId = randomUUID(); const pdfPath = path.join(directory, `${compiledId}.pdf`); const pdf = pdfFixture(); await writeFile(pdfPath, pdf);
      await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status) VALUES($1,$2,$3,'main.pdf','application/pdf',$4,$5,'ready')", [compiledId, tex.id, digest(pdf), pdfPath, pdf.byteLength]);
      await db.query("INSERT INTO latex_compilations(revision_id,document_id,main_file,pdf_revision_id,status) VALUES($1,$2,'main.tex',$3,'succeeded')", [tex.revision, tex.id, compiledId]);
      const reparsed = await parseDocument(tex);
      assert.equal(reparsed[0]!.locator.type, 'pdf'); assert.equal(reparsed[0]!.locator.revision_id, compiledId);
      assert.match(reparsed[0]!.text, /Gas turbine/u, 'reparsing a compiled source must preserve the PDF index rather than replacing it with TeX code');
      const coverPath = `/api/v1/documents/${tex.id}/cover?revision_id=${tex.revision}`;
      assert.equal((await app.inject({ method: 'GET', url: coverPath })).statusCode, 401);
      const firstCover = await request('GET', coverPath);
      assert.ok([200, 202].includes(firstCover.statusCode), firstCover.body);
      let cover = firstCover;
      for (let retry = 0; cover.statusCode === 202 && retry < 100; retry++) { await delay(50); cover = await request('GET', coverPath); }
      assert.equal(cover.statusCode, 200, cover.body);
      assert.equal(cover.headers['content-type'], 'image/png');
      assert.equal(cover.rawPayload.subarray(1, 4).toString(), 'PNG');
      assert.match(String(cover.headers['cache-control']), /private/u);
      assert.equal((await request('GET', `/api/v1/documents/${tex.id}/cover?revision_id=${privateDoc.revision}`)).statusCode, 404);
      const { resolveSelection, runReadingAction } = await import('../../server/research/reading-actions.js');
      const selectedPdf = { quote: 'Gas turbine research', locator: { type: 'pdf', page: 1, revision_id: compiledId, source_revision_id: tex.revision } };
      const resolvedPdf = await resolveSelection(alice, tex.id, tex.revision, selectedPdf);
      assert.equal(resolvedPdf.revision_id, tex.revision);
      assert.equal(resolvedPdf.locator.revision_id, compiledId);
      assert.equal(resolvedPdf.locator.source_revision_id, tex.revision);
      assert.ok(resolvedPdf.spans.every(span => reparsed.some(block => block.id === span.source_block_id)));
      const directPdf = await resolveSelection(alice, tex.id, compiledId, { quote: selectedPdf.quote, locator: { type: 'pdf', page: 1, revision_id: compiledId } });
      assert.equal(directPdf.revision_id, tex.revision, 'direct PDF opening resolves the source-owned index');
      await assert.rejects(resolveSelection(alice, tex.id, tex.revision, { ...selectedPdf, locator: { ...selectedPdf.locator, revision_id: tex.revision } }), /索引/u);
      await assert.rejects(resolveSelection(alice, tex.id, tex.revision, { ...selectedPdf, locator: { ...selectedPdf.locator, revision_id: privateDoc.revision } }), /版本/u);
      const pdfJob = await claim((await enqueue.enqueueJob(alice, { kind: 'dictionary', document_id: tex.id, revision_id: tex.revision, provider_id: chatProvider, payload: { scope: 'selection', selection: selectedPdf } })).id);
      const pdfResult = await runReadingAction(pdfJob, context(pdfJob)) as { analysis_id: string; selection: { revision_id: string; locator: { revision_id: string } } };
      await jobs.finishJob(pdfJob, 'succeeded', pdfResult);
      assert.equal(pdfResult.selection.revision_id, tex.revision);
      assert.equal(pdfResult.selection.locator.revision_id, compiledId);
      const pdfNote = await request('POST', `/api/v1/documents/${tex.id}/annotations`, { revision_id: compiledId, kind: 'note', analysis_id: pdfResult.analysis_id });
      assert.equal(pdfNote.statusCode, 201, pdfNote.body);
      assert.equal(pdfNote.json().revision_id, compiledId);
      assert.equal(pdfNote.json().locator.source_revision_id, tex.revision);
      const savedPdf = (await request('GET', `/api/v1/documents/${tex.id}/annotations`)).json().items.find((item: { id: string }) => item.id === pdfNote.json().id);
      assert.equal(savedPdf.stale, false, 'derived PDF notes use the source revision for staleness');
      const original = await latex.getSource(alice, tex.id, 'main.tex', tex.revision) as { content: string };
      assert.match(original.content, /Original/u);
      await assert.rejects(latex.putSource(bob, tex.id, tex.revision, 'main.tex', 'attack'));
      await assert.rejects(latex.putSource(alice, tex.id, tex.revision, '../escape.tex', 'attack'));
      // Same size and revision ID, different stored bytes. A version check
      // alone must not legitimize this file as the base of a fresh revision.
      await writeFile(path.join(directory, tex.filename), original.content.replace('Original', 'Tampered'));
      await assert.rejects(latex.putSource(alice, tex.id, tex.revision, 'main.tex', 'unsafe'), { code: 'source_changed' });
      await writeFile(path.join(directory, tex.filename), original.content);
      const updated = await latex.putSource(alice, tex.id, tex.revision, 'main.tex', original.content.replace('Original', 'Updated')) as { revision_id: string; job_id: string };
      assert.notEqual(updated.revision_id, tex.revision);
      assert.match((await latex.getSource(alice, tex.id, 'main.tex', tex.revision) as { content: string }).content, /Original/u);
      assert.match((await latex.getSource(alice, tex.id, 'main.tex', updated.revision_id) as { content: string }).content, /Updated/u);
      await assert.rejects(latex.putSource(alice, tex.id, tex.revision, 'main.tex', 'lost update'), /已被更新/u);
      const parse = await claim(updated.job_id); await jobs.finishJob(parse, 'succeeded', await indexer.runParse(parse, context(parse)));
      const failed = await claim((await enqueue.enqueueJob(alice, { kind: 'compile', document_id: tex.id, revision_id: updated.revision_id, payload: { main_file: 'main.tex' } })).id);
      await jobs.finishJob(failed, 'failed', null, 'latex_compile_failed', 'Test compile error');
      const fallback = await request('GET', `/api/v1/documents/${tex.id}/compiled?revision_id=${updated.revision_id}`);
      assert.equal(fallback.json().status, 'failed'); assert.equal(fallback.json().log, 'Test compile error'); assert.equal(fallback.json().pdf_revision_id, compiledId);
      assert.equal(fallback.json().pdf_source_revision_id, tex.revision); assert.equal(fallback.json().fallback, true);
      assert.equal((await request('GET', `/api/v1/documents/${tex.id}/compiled?revision_id=${tex.revision}`)).json().fallback, false);
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, bob.id]);
      assert.deepEqual(await search(bob, { q: '机', mode: 'fulltext' }), []);
    });
    await t.test('a running model job resumes after graceful worker shutdown without losing its pinned source', async () => {
      const { startResearchWorker } = await import('../../server/research/worker.js');
      const job = await enqueue.enqueueJob(alice,{kind:'summary',document_id:shared.id,revision_id:shared.revision,provider_id:chatProvider});
      model.state.chatDelay=1000; const calls=model.state.chatCalls; const stop=await startResearchWorker();
      const waitUntil=async(condition:()=>Promise<boolean>)=>{const deadline=Date.now()+5000;while(!await condition()){assert.ok(Date.now()<deadline,'worker timed out');await delay(20);}};
      try {await waitUntil(async()=>model.state.chatCalls>calls);} finally {await stop();model.state.chatDelay=0;}
      assert.equal((await jobs.getJob(alice,job.id)).status,'queued');
      const stopAgain=await startResearchWorker();
      try {await waitUntil(async()=>(await jobs.getJob(alice,job.id)).status==='succeeded');} finally {await stopAgain();}
      const resumed=await jobs.getJob(alice,job.id);assert.equal(resumed.revision_id,shared.revision);assert.equal(resumed.provider_revision_id,chatRevision);assert.equal(resumed.attempts,2);
      assert.equal((await db.query('SELECT count(*) FROM analysis_artifacts WHERE job_id=$1',[job.id])).rows[0].count,'1');
    });
  } finally {
    if (oldOrigins === undefined) delete process.env.MODEL_ALLOWED_ORIGINS; else process.env.MODEL_ALLOWED_ORIGINS = oldOrigins;
    await db.query('DELETE FROM model_usage WHERE user_id=ANY($1::uuid[])', [[alice.id, bob.id]]);
    await db.query('DELETE FROM execution_grants WHERE created_by=ANY($1::uuid[])', [[alice.id, bob.id]]);
    await db.query('DELETE FROM provider_defaults WHERE workspace_id=$1', [workspace]);
    await db.query('UPDATE provider_profiles SET current_revision_id=NULL WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM provider_revisions WHERE provider_id IN(SELECT id FROM provider_profiles WHERE workspace_id=$1)', [workspace]);
    await db.query('DELETE FROM provider_profiles WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM vaults WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM projects WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM documents WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM users WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM workspaces WHERE id=$1', [workspace]);
    await rm(directory, { recursive: true, force: true }); await app.close(); await model.close(); await closeDb(); await releaseDatabase();
  }
});
