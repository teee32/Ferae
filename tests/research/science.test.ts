import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { parseSource } from '../../server/research/sources.js';
import { blockId, digest, normalizeSearch, tokenize } from '../../server/research/text.js';
import type { Evidence } from '../../server/research/types.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { startResearchModelFixture } from './research-model-fixture.js';

function citation({ document_id, revision_id, source_block_id, quote, locator }: Evidence) {
  return { document_id, revision_id, source_block_id, quote, locator };
}

test('science: private drafts, source validation and version-bound report export on a fresh database', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60_000,
}, async t => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL!;
  const schema = 'science_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(original);
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = url.href;
  const { db, migrate, closeDb, transaction } = await import('../../server/db.js');
  const { createApp } = await import('../../server/app.js');
  const { hashToken } = await import('../../server/auth.js');
  const { config } = await import('../../server/config.js');
  const app = await createApp({ logger: false });
  const workspace = randomUUID(), project = randomUUID(), other = randomUUID();
  const author = randomUUID(), owner = randomUUID(), manager = randomUUID();
  const sessions = new Map<string, string>();
  const base = `/projects/${project}/science`;
  async function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, payload?: object, user = author) {
    const response = await app.inject({
      method, url: '/api/v1' + path,
      headers: { cookie: `ferae_session=${sessions.get(user)}`, origin: config.publicOrigin },
      ...(payload ? { payload } : {}),
    });
    assert.equal(response.headers['cache-control'], 'private, no-store');
    return response;
  }
  async function seed(title: string, quote: string, projectId = project) {
    const document_id = randomUUID(), revision_id = randomUUID(), filename = title + '.md';
    const source_block_id = blockId(revision_id, 0, quote);
    const [block] = parseSource(quote, filename, 'markdown');
    const locator = { ...block!.locator, revision_id };
    const source_fingerprint = digest(JSON.stringify([{ ...block, locator }]));
    const content_hash = digest(quote);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,$4,'markdown')", [document_id, workspace, owner, title]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
      VALUES($1,$2,$3,$4,'text/markdown','fixture-only',$5,'ready')`, [revision_id, document_id, content_hash, filename, Buffer.byteLength(quote)]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document_id, revision_id]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [projectId, document_id]);
    await db.query(`INSERT INTO source_blocks(id,document_id,revision_id,ordinal,text,normalized_text,search_vector,heading,locator,content_hash,parser_version)
      VALUES($1,$2,$3,0,$4,$5,to_tsvector('simple',$6),$7,$8,$9,'vibe-native-1')`,
    [source_block_id, document_id, revision_id, quote, normalizeSearch(quote), tokenize(quote).join(' '), block!.heading, locator, content_hash]);
    await db.query("INSERT INTO document_indexes(revision_id,parser_version,fingerprint,block_count) VALUES($1,'vibe-native-1',$2,1)", [revision_id, source_fingerprint]);
    return { document_id, revision_id, source_block_id, quote, locator, source_fingerprint, content_hash, title };
  }
  try {
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    });
    await migrate();
    await app.ready();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Science')", [workspace]);
    for (const [user, role] of [[author, 'member'], [owner, 'owner'], [manager, 'admin']] as const) {
      await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user, workspace, role, role]);
      const token = randomBytes(32).toString('base64url');
      sessions.set(user, token);
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), user, hashToken(token)]);
    }
    for (const id of [project, other]) {
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Review')", [id, workspace, owner]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor'),($1,$3,'editor')", [id, author, manager]);
    }
    const a = await seed('Study Alpha', 'Cooling improves efficiency at partial load');
    const b = await seed('Study Beta', 'Cooling reduces efficiency at peak load');
    const outside = await seed('Study Gamma', 'Cooling outside this project', other);
    const question = 'How does cooling affect efficiency?';
    const created = await request('POST', base, { question });
    assert.equal(created.statusCode, 201, created.body);
    const record = created.json();
    const path = base + '/' + record.id;
    const save = (draft: object, version = record.version) => request('PUT', path, { draft, version });
    const report = (version: number, user = author) => request('GET', path + '/export?version=' + version, undefined, user);
    const hypothesis = randomUUID();
    const evidence = [
      { id: randomUUID(), hypothesis_id: hypothesis, stance: 'support', note: 'Partial load', source: a },
      { id: randomUUID(), hypothesis_id: hypothesis, stance: 'refute', note: 'Peak load', source: b },
    ];
    const draft = {
      question, scope: 'Two studies', goal: 'Check load effects',
      hypotheses: [
        { id: hypothesis, statement: 'Cooling improves efficiency', rationale: 'Thermal protection', counterexample: 'Peak load' },
        { id: randomUUID(), statement: 'Load is a moderator', rationale: 'Different regimes', counterexample: '' },
      ],
      selected_id: hypothesis, evidence,
      plan: { data_sources: 'Operating logs', variables: 'Load', controls: 'Cooling off', steps: 'Match operating points',
        metrics: 'Efficiency', criteria: 'Consistent change', risks: 'Confounding', limitations: 'Limited scope', pending: 'Calibration', confirmed: true },
      claims: [
        { kind: 'fact', text: 'The studies disagree', evidence_ids: evidence.map(item => item.id) },
        { kind: 'inference', text: 'Load may matter', evidence_ids: [evidence[1]!.id] },
      ],
      results: '',
    };

    await t.test('multiple records are private even from the project owner and administrator', async () => {
      assert.deepEqual(record.draft.evidence, []);
      assert.equal(record.draft.results, '');
      assert.equal((await report(record.version)).statusCode, 409);
      const second = await request('POST', base, { question: 'Alternative topic' });
      assert.equal(second.statusCode, 201, second.body);
      assert.notEqual(second.json().id, record.id);
      const list = await request('GET', base);
      assert.deepEqual(list.json().items.map((item: { id: string }) => item.id).sort(), [record.id, second.json().id].sort());
      assert.equal((await request('GET', path.replace(project, other))).statusCode, 404);
      for (const user of [owner, manager]) {
        assert.deepEqual((await request('GET', base, undefined, user)).json().items, []);
        assert.equal((await request('GET', path, undefined, user)).statusCode, 404);
        assert.equal((await request('PUT', path, { draft, version: record.version }, user)).statusCode, 404);
        assert.equal((await report(record.version, user)).statusCode, 404);
      }
      assert.equal((await request('GET', '/projects/' + other + '/science')).json().items.length, 0);
      assert.equal((await request('GET', '/projects/' + project + '/notes')).json().items.length, 0);
    });

    await t.test('manual search and citation import use project sources, never another readable project', async () => {
      const sources = await request('GET', base + '/sources?q=cooling');
      assert.equal(sources.statusCode, 200, sources.body);
      assert.deepEqual(sources.json().items.map((item: Evidence) => item.document_id).sort(), [a.document_id, b.document_id].sort());
      assert.deepEqual((await request('GET', base + '/sources?q=absentword')).json().items, []);
      const pin = (citations: Evidence[]) => request('POST', base + '/sources', { citations });
      const valid = await pin([citation(a), citation(b)]);
      assert.equal(valid.statusCode, 200, valid.body);
      assert.deepEqual(valid.json().items, [a, b]);
      for (const invalid of [citation(outside), { ...citation(a), quote: 'Not in the original' }, { ...citation(a), source_block_id: b.source_block_id }]) {
        const result = await pin([citation(a), invalid]);
        assert.equal(result.statusCode, 409, result.body);
        assert.ok(!result.body.includes(a.quote));
      }
    });

    await t.test('recheck masks unavailable unsaved references and a local copy must pass full validation', async () => {
      const verified = await request('POST', base + '/sources/verify', { sources: [a, outside, null, { ...b, quote: 'invented' }] });
      assert.deepEqual(verified.json().items, [true, false, false, false]);
      const clone = await request('POST', base, { draft });
      assert.equal(clone.statusCode, 201, clone.body);
      assert.notEqual(clone.json().id, record.id);
      assert.deepEqual(clone.json().draft, draft);
      const forged = await request('POST', base, { draft: { ...draft, evidence: [{ ...evidence[0], source: outside }, evidence[1]] } });
      assert.equal(forged.statusCode, 409);
      const stored = (await db.query('SELECT draft FROM science_records WHERE id=$1', [clone.json().id])).rows[0].draft;
      assert.ok(!JSON.stringify(stored).includes(a.quote));
      assert.ok(!JSON.stringify(stored).includes(b.title));
    });

    await t.test('forged citations and dangling claim references do not modify the draft', async () => {
      for (const change of [
        { document_id: b.document_id }, { revision_id: b.revision_id }, { source_block_id: randomUUID() },
        { title: 'Unrelated study' }, { quote: 'Invented excerpt' }, { locator: { ...a.locator, start_line: 20 } },
        { source_fingerprint: digest('stale index') }, { content_hash: digest('forged hash') }, outside,
      ]) {
        const source = { ...a, ...change };
        const result = await save({ ...draft, evidence: [{ ...evidence[0], source }, evidence[1]] });
        assert.equal(result.statusCode, 409, result.body);
      }
      assert.equal((await save({ ...draft, evidence: [{ ...evidence[0], source: null }, evidence[1]] })).statusCode, 409);
      const claims = [{ kind: 'fact', text: 'No source', evidence_ids: [randomUUID()] }];
      assert.equal((await save({ ...draft, claims })).statusCode, 400);
      assert.equal((await save({ ...draft, selected_id: randomUUID() })).statusCode, 400);
      assert.deepEqual((await request('GET', path)).json().draft, record.draft);
    });

    await t.test('only confirmed plans with checked evidence are exportable and results come from the author', async () => {
      const study = (await request('POST', base, { question })).json();
      const url = base + '/' + study.id;
      let version = study.version;
      const update = (changes: object) => request('PUT', url, { version, draft: { ...draft, ...changes } });
      assert.equal((await update({ plan: { ...draft.plan, controls: ' ' } })).statusCode, 400);
      assert.equal((await update({ evidence: [{ ...evidence[0], stance: 'pending' }, evidence[1]] })).statusCode, 400);
      for (const changes of [
        { plan: { ...draft.plan, confirmed: false } },
        { evidence: [], claims: [] },
        { evidence: [{ ...evidence[0], stance: 'pending' }], claims: [] },
      ]) {
        const saved = await update(changes);
        assert.equal(saved.statusCode, 200, saved.body);
        version = saved.json().version;
        assert.equal((await request('GET', url + '/export?version=' + version)).statusCode, 409);
      }
      const results = 'Operator log submitted for review';
      const saved = await update({ results });
      assert.equal(saved.statusCode, 200, saved.body);
      const result = await request('GET', url + '/export?version=' + saved.json().version);
      assert.equal(result.statusCode, 200, result.body);
      assert.ok(result.json().markdown.includes(results));
    });

    await t.test('without an execution grant cited answers are unavailable and manual work remains usable', async () => {
      const model = await startResearchModelFixture();
      const previous = process.env.MODEL_ALLOWED_ORIGINS;
      process.env.MODEL_ALLOWED_ORIGINS = model.origin;
      try {
        const vault = randomUUID(), provider = randomUUID(), revision = randomUUID();
        await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Fixture','personal')", [vault, workspace, author]);
        await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'Fixture','personal')", [provider, workspace, author, vault]);
        await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,'fixture-chat','chat','{}')", [revision, provider, model.origin + '/v1']);
        await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, revision]);
        const ask = () => request('POST', '/conversations', { project_id: project, provider_id: provider, question: 'cooling', retrieval_mode: 'fulltext' });
        const denied = await ask();
        assert.equal(denied.statusCode, 409, denied.body);
        assert.equal(denied.json().error.code, 'authorization_required');
        assert.equal(model.state.chatCalls, 0);
        const grant = await request('POST', `/providers/${provider}/grants`, { mode: 'temporary', api_key: 'test-fixture-only' });
        assert.equal(grant.statusCode, 201, grant.body);
        model.state.invalidCitations = true;
        assert.equal((await ask()).json().error.code, 'model_invalid_citation');
        model.state.invalidCitations = false;
        const answer = await ask();
        assert.equal(answer.statusCode, 200, answer.body);
        const pinned = await request('POST', base + '/sources', { citations: answer.json().citations.map(citation) });
        assert.equal(pinned.statusCode, 200, pinned.body);
        assert.deepEqual(pinned.json().items.map((item: Evidence) => item.quote).sort(), [a.quote, b.quote].sort());
        assert.ok(!pinned.body.includes(answer.json().answer));
        const labels = base + '/questions';
        const selected = labels + '/' + answer.json().id;
        const listed = { items: [{ id: answer.json().id, question: 'cooling' }] };
        assert.deepEqual((await request('GET', labels)).json(), listed);
        const current = await request('GET', selected);
        assert.equal(current.statusCode, 200, current.body);
        assert.equal(current.json().answer, answer.json().answer);
        assert.deepEqual(current.json().citations, answer.json().citations);
        assert.deepEqual((await request('GET', labels, undefined, owner)).json(), { items: [] });
        assert.equal((await request('GET', selected, undefined, manager)).statusCode, 404);
        assert.equal((await request('GET', selected.replace(project, other))).statusCode, 404);
        await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, a.document_id]);
        try {
          // A missing shared input hides even the title. If the author owns
          // every input, the question alone remains available for a retry.
          assert.deepEqual((await request('GET', labels)).json(), { items: [] });
          await db.query('UPDATE documents SET owner_id=$1 WHERE id=ANY($2)', [author, [a.document_id, b.document_id]]);
          assert.deepEqual((await request('GET', labels)).json(), listed);
          const unavailable = await request('GET', selected);
          assert.equal(unavailable.statusCode, 404, unavailable.body);
          assert.equal(unavailable.json().error.code, 'SCIENCE_ANSWER_UNAVAILABLE');
          assert.ok(!unavailable.body.includes(answer.json().answer) && !unavailable.body.includes(a.quote));
          assert.deepEqual((await request('GET', '/conversations?project_id=' + project)).json(), { items: [] });
        } finally {
          await db.query('UPDATE documents SET owner_id=$1 WHERE id=ANY($2)', [owner, [a.document_id, b.document_id]]);
          await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, a.document_id]);
        }
        assert.equal((await request('GET', selected)).json().answer, answer.json().answer);
        await request('DELETE', '/grants/' + grant.json().id);
        assert.equal((await ask()).json().error.code, 'authorization_required');
      } finally {
        await model.close();
        if (previous === undefined) delete process.env.MODEL_ALLOWED_ORIGINS;
        else process.env.MODEL_ALLOWED_ORIGINS = previous;
      }
    });

    await t.test('concurrent windows keep the winner and require a new version before export', async () => {
      const attempts = await Promise.all([save(draft), save({ ...draft, goal: 'Compare operating regimes' })]);
      assert.deepEqual(attempts.map(result => result.statusCode).sort(), [200, 409]);
      const winner = attempts.find(result => result.statusCode === 200)!.json();
      assert.equal(winner.version, record.version + 1);
      assert.deepEqual((await request('GET', path)).json().draft, winner.draft);
      for (const user of [owner, manager]) {
        const denied = await report(winner.version, user);
        assert.equal(denied.statusCode, 404);
        assert.ok(!denied.body.includes(a.quote));
      }
      const stored = (await db.query('SELECT draft::text FROM science_records WHERE id=$1', [record.id])).rows[0].draft;
      assert.ok(!stored.includes(a.quote) && !stored.includes(b.quote), 'the saved draft must not duplicate original excerpts');
      assert.equal((await report(record.version)).statusCode, 409);
      const result = await report(winner.version);
      assert.equal(result.statusCode, 200, result.body);
      const { markdown } = result.json();
      for (const item of [question, 'The studies disagree', 'Load may matter', '支持', '反驳', '待验证', a.quote, b.quote, a.source_block_id, b.revision_id]) {
        assert.ok(markdown.includes(item), item);
      }
      assert.ok(!markdown.includes('test-fixture-only'));
    });

    const version = record.version + 1;
    async function checkRedacted() {
      const read = await request('GET', path);
      assert.equal(read.statusCode, 200, read.body);
      assert.equal(read.json().draft.evidence[0].source, null);
      assert.equal(read.json().draft.evidence[1].source.quote, b.quote);
      const verified = await request('POST', base + '/sources/verify', { sources: [a, b] });
      assert.deepEqual(verified.json().items, [false, true]);
      const blocked = await report(version);
      assert.equal(blocked.statusCode, 409, blocked.body);
      for (const result of [read, blocked, await request('GET', base)]) {
        for (const value of [a.quote, a.title, a.source_block_id, a.source_fingerprint]) assert.ok(!result.body.includes(value), value);
      }
      assert.equal((await save(draft, version)).statusCode, 409);
    }

    await t.test('redacted edits retain only a previously unavailable pin and never revive an old source', async () => {
      const copy = (await request('POST', base, { draft })).json();
      const url = base + '/' + copy.id;
      const local = { ...draft, goal: 'Check replacement', evidence: [{ ...evidence[0], source: null }, evidence[1]] };
      const refused = await request('PUT', url, { version: copy.version, draft: local });
      assert.equal(refused.statusCode, 409);
      assert.equal(refused.json().error.code, 'SCIENCE_SOURCE_CHANGED');
      assert.deepEqual((await request('GET', url)).json().draft, draft);
      await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1', [a.revision_id, digest('temporary')]);
      try {
        const saved = await request('PUT', url, { version: copy.version, draft: local });
        assert.equal(saved.statusCode, 200, saved.body);
        assert.deepEqual(saved.json().draft, local);
        assert.ok(!saved.body.includes(a.quote));
      } finally {
        await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1', [a.revision_id, a.source_fingerprint]);
      }
      assert.equal((await request('GET', url)).json().draft.evidence[0].source.quote, a.quote);
    });

    await t.test('reparse, locator drift and replacement revisions redact stale excerpts and block export', async () => {
      await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1', [a.revision_id, digest('reparsed')]);
      await checkRedacted();
      await db.query('UPDATE document_indexes SET fingerprint=$2 WHERE revision_id=$1', [a.revision_id, a.source_fingerprint]);
      await db.query("UPDATE source_blocks SET locator=jsonb_set(locator,'{start_line}','99') WHERE id=$1", [a.source_block_id]);
      await checkRedacted();
      await db.query('UPDATE source_blocks SET locator=$2 WHERE id=$1', [a.source_block_id, a.locator]);
      const next = randomUUID();
      await db.query("INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size) VALUES($1,$2,'next','next.md','text/markdown','fixture-only',12)", [next, a.document_id]);
      await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [a.document_id, next]);
      await checkRedacted();
      await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [a.document_id, a.revision_id]);
      assert.equal((await report(version)).statusCode, 200);
    });

    await t.test('removal from this project invalidates evidence even when another project still grants access', async () => {
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [other, a.document_id]);
      await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, a.document_id]);
      await checkRedacted();
      await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, a.document_id]);
      assert.equal((await report(version)).statusCode, 200);
    });

    await t.test('loss of edit access prevents changes and loss of membership prevents reading and export', async () => {
      await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, author]);
      assert.equal((await save(draft, version)).statusCode, 403);
      assert.equal((await request('POST', base, { question })).statusCode, 403);
      assert.equal((await report(version)).statusCode, 200);
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, author]);
      for (const url of [base, path, path + '/export?version=' + version, base + '/sources?q=cooling']) {
        const result = await request('GET', url);
        assert.equal(result.statusCode, 404, result.body);
        assert.ok(!result.body.includes(a.quote) && !result.body.includes(question));
      }
    });
  } finally {
    await app.close();
    await closeDb();
    process.env.DATABASE_URL = original;
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
