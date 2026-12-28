import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';
import { modelFixture } from './tool-task-fixture.js';

test('one-shot answers follow every document sent to the provider and the original project', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const model = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const tmp = await mkdtemp(join(tmpdir(), 'conversation-scope-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  process.env.DATA_DIR = tmp;
  const { app, db, owner, member, login } = await fixture(t, { agentWorker: false });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const admin = client(app, owner).request;
  const reader = client(app, member).request;
  const { user } = await reader('GET', 'auth/me');
  const otherSession = client(app, await login(user.id)).request;

  const key = randomKey(), api_key = 'fixture-' + randomUUID();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await reader('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: model.origin + '/v1', model: 'fixture', purpose: 'chat' };
  const secret = await encryptProviderSecret(key, api_key, binding);
  const { id: provider_id } = await reader('POST', 'providers', {
    vault_id: vault.id, name: 'Local protocol fixture', scope: 'personal', ...binding, secret,
  }, 201);
  await reader('POST', 'providers/' + provider_id + '/grants', { mode: 'temporary', api_key }, 201);

  const grant = (id: string) => admin('POST', 'projects/' + id + '/members', { user_id: user.id, role: 'viewer' });
  const revoke = (id: string) => admin('DELETE', 'projects/' + id + '/members/' + user.id);
  async function project(title: string, parent_id?: string): Promise<string> {
    const { id } = await admin('POST', 'projects', { title, parent_id, visibility: 'private' }, 201);
    await grant(id);
    return id;
  }
  const root = await project('Scope'), child = await project('Restricted source', root);
  async function upload(project_id: string, name: string, text: string) {
    const form = new FormData();
    form.set('project_id', project_id);
    form.set('file', new Blob([text], { type: 'text/markdown' }), name + '.md');
    const response = await fetch(api + '/documents', { method: 'POST', headers: owner, body: form });
    assert.equal(response.status, 201);
    const doc = await response.json();
    const job = await until(() => admin('GET', 'jobs/' + doc.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000);
    assert.equal(job.status, 'succeeded');
    const { items } = await admin('GET', 'documents/' + doc.id + '/blocks');
    assert.equal(items.length, 1);
    return { id: doc.id as string, block: items[0] };
  }
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const stop = await startResearchWorker();
  const [a, b] = await Promise.all([
    upload(root, 'A', 'Scopeprobe conserved evidence.'),
    upload(child, 'B', 'Scopeprobe withheldBeta evidence.'),
  ]).finally(stop);

  const input = { provider_id, question: 'Scopeprobe', retrieval_mode: 'fulltext' as const };
  const scoped = { ...input, project_id: root };
  const queue = (answer = 'Answer uses withheldBeta.', cited = a.block.id) =>
    model.replies.push({ content: JSON.stringify({ answer, source_block_ids: [cited] }) });
  function verifyPrompt() {
    const prompt = model.turns.at(-1)!.messages.find(m => m.role === 'user')!.content;
    for (const value of [a.id, a.block.id, b.id, b.block.id, 'withheldBeta']) assert.ok(prompt.includes(value), value);
  }
  const count = async () => (await db.query('SELECT id FROM research_conversations WHERE user_id=$1', [user.id])).rowCount;
  const history = async (project?: string) => {
    const result = await otherSession('GET', 'conversations' + (project ? '?project_id=' + project : ''));
    assert.doesNotMatch(JSON.stringify(result), /context_(?:document_ids|project_id)/u);
    return new Set<string>(result.items.map((item: { id: string }) => item.id));
  };

  await t.test('revocation after retrieval prevents transmission to the provider', async () => {
    const { converse } = await import('../../server/research/conversations.js');
    const calls = model.turns.length;
    try {
      await assert.rejects(converse(user, scoped, undefined, async stage => {
        if (stage === 'generating') await revoke(child);
      }), { code: 'scope_changed' });
      assert.equal(model.turns.length, calls);
      assert.equal(await count(), 0);
      assert.equal((await history()).size, 0);
    } finally { await grant(child); }
  });

  await t.test('revocation while the provider holds both documents blocks JSON and SSE publication despite citing only A', async () => {
    for (const streaming of [false, true]) {
      queue();
      model.hooks.push(async () => {
        verifyPrompt();
        // No reply bytes have left the provider before this revocation commits.
        await revoke(child);
        await reader('GET', 'documents/' + a.id);
        await reader('GET', 'documents/' + b.id, undefined, 404);
      });
      try {
        if (streaming) {
          const res = await fetch(api + '/conversations/stream', {
            method: 'POST', headers: { ...member, 'content-type': 'application/json' }, body: JSON.stringify(input),
          });
          assert.equal(res.status, 200);
          const stream = await res.text();
          assert.match(stream, /event: error/u);
          assert.match(stream, /scope_changed/u);
          assert.doesNotMatch(stream, /event: complete|withheldBeta/u);
        } else {
          const response = await reader('POST', 'conversations', scoped, 403);
          assert.equal(response.error.code, 'scope_changed');
          assert.doesNotMatch(JSON.stringify(response), /withheldBeta/u);
        }
        assert.equal(await count(), 0);
      } finally { await grant(child); }
    }
  });

  for (const atPublication of [false, true]) await t.test(
    'a grant removed exactly ' + (atPublication ? 'at publication' : 'before dispatch') + ' cannot slip through a previous read',
    async () => {
      const writer = await db.connect();
      const calls = model.turns.length;
      const hide = async () => {
        await writer.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [child, user.id]);
      };
      let committed = false;
      try {
        await writer.query('BEGIN');
        const { rows: [{ pid }] } = await writer.query('SELECT pg_backend_pid() AS pid');
        if (atPublication) {
          // Hold the write after the provider has received this exact prompt.
          // Otherwise the earlier pre-send fence consumes the race instead.
          queue();
          model.hooks.push(hide);
        } else await hide();
        let returned = false;
        const pending = app.inject({
          method: 'POST', url: '/api/v1/conversations', headers: member, payload: scoped,
        }).then(response => { returned = true; return response; });
        const blocked = await until(async () => (await db.query(`SELECT EXISTS(
          SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
        ) AS blocked`, [pid])).rows[0].blocked, value => value || returned);
        assert.ok(blocked, 'request did not acquire the current permission fence');
        await writer.query('COMMIT');
        committed = true;
        const response = await pending;
        assert.equal(model.turns.length, calls + Number(atPublication));
        if (atPublication) verifyPrompt();
        assert.equal(response.statusCode, 403, response.body);
        assert.equal(response.json().error.code, 'scope_changed');
        assert.equal(await count(), 0);
      } finally {
        if (!committed) await writer.query('ROLLBACK');
        writer.release();
        await grant(child);
      }
    },
  );

  await t.test('uncited blocks are pinned too, and fabricated citations still fail', async () => {
    queue();
    model.hooks.push(async () => {
      verifyPrompt();
      await db.query('UPDATE source_blocks SET text=$2 WHERE id=$1', [b.block.id, 'New source']);
    });
    try {
      assert.equal((await reader('POST', 'conversations', scoped, 409)).error.code, 'source_index_changed');
    } finally { await db.query('UPDATE source_blocks SET text=$2 WHERE id=$1', [b.block.id, b.block.text]); }
    queue('Bad citation', randomUUID());
    assert.equal((await reader('POST', 'conversations', scoped, 502)).error.code, 'model_invalid_citation');
    assert.equal(await count(), 0);
  });

  async function ask(body: object) {
    queue();
    const answer = await reader('POST', 'conversations', body);
    verifyPrompt();
    assert.deepEqual(answer.citations.map((c: { document_id: string }) => c.document_id), [a.id]);
    assert.doesNotMatch(JSON.stringify(answer), /context_(?:document_ids|project_id)/u);
    const { rows: [row] } = await db.query('SELECT * FROM research_conversations WHERE id=$1', [answer.id]);
    assert.deepEqual(new Set(row.context_document_ids), new Set([a.id, b.id]));
    assert.equal(row.context_project_id, row.project_id);
    return answer;
  }
  const scopedAnswer = await ask(scoped), globalAnswer = await ask(input);
  queue('Only the conserved evidence.');
  const onlyA = await reader('POST', 'conversations', { ...scoped, question: 'conserved' });
  assert.ok(!model.turns.at(-1)!.messages[1].content.includes(b.id));
  assert.deepEqual((await db.query('SELECT context_document_ids FROM research_conversations WHERE id=$1', [onlyA.id]))
    .rows[0].context_document_ids, [a.id]);

  // Prior to migration 053 only the cited inputs and the live project were known.
  async function legacy(project: string | null, citations: object[]) {
    const id = randomUUID();
    await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,provider_revision_id)
      VALUES($1,$2,$3,'Legacy','Existing answer',$4,$5)`, [id, user.id, project, JSON.stringify(citations), randomUUID()]);
    return id;
  }
  const legacyScoped = await legacy(root, onlyA.citations);
  const legacyGlobal = await legacy(null, [...onlyA.citations, { document_id: b.id }]);
  await legacy(null, [{ document_id: 'malformed' }]);

  await t.test('history checks only actual inputs across sessions and falls back to citations on legacy rows', async () => {
    const initial = new Set([scopedAnswer.id, globalAnswer.id, onlyA.id, legacyScoped, legacyGlobal]);
    assert.deepEqual(await history(), initial);
    assert.deepEqual((await admin('GET', 'conversations')).items, []);
    await revoke(child);
    try {
      await reader('GET', 'documents/' + a.id);
      await reader('GET', 'documents/' + b.id, undefined, 404);
      assert.deepEqual(await history(), new Set([onlyA.id, legacyScoped]));
      assert.deepEqual(await history(root), new Set([onlyA.id, legacyScoped]));
    } finally { await grant(child); }
    assert.deepEqual(await history(), initial);
  });

  await t.test('a stale user snapshot and cross-workspace associations confer no rights', async () => {
    const { checkConversationScope, conversationHistory } = await import('../../server/research/conversation-scope.js');
    const before = await history();
    const workspace = randomUUID(), actor = randomUUID(), foreignProject = randomUUID(), foreignDoc = randomUUID();
    await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Other')", [workspace]);
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'Other owner','owner')", [actor, workspace]);
    await db.query(`INSERT INTO projects(id,workspace_id,owner_id,title,visibility)
      VALUES($1,$2,$3,'Other folder','workspace')`, [foreignProject, workspace, actor]);
    await db.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format)
      VALUES($1,$2,$3,'Other source','markdown')`, [foreignDoc, workspace, actor]);
    // Simulate corrupt legacy associations in both directions. Valid document
    // or project access on this side must not authorize the opposite side.
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2),($3,$4)',
      [root, foreignDoc, foreignProject, a.id]);
    await legacy(null, [{ document_id: foreignDoc }]);
    await legacy(foreignProject, onlyA.citations);
    assert.deepEqual(await history(), before);
    await otherSession('GET', 'conversations?project_id=' + foreignProject, undefined, 404);
    await db.query('UPDATE users SET active=false WHERE id=$1', [user.id]);
    try {
      assert.deepEqual((await conversationHistory(user)).items, []);
      await assert.rejects(checkConversationScope(user, root, [a.id]), { code: 'scope_changed' });
    } finally { await db.query('UPDATE users SET active=true WHERE id=$1', [user.id]); }
    assert.deepEqual(await history(), before);
  });

  async function linkBoth(id: string) {
    for (const doc of [a, b]) await admin('PUT', 'projects/' + id + '/documents/' + doc.id);
  }
  await t.test('another project cannot substitute for the original readable project path', async () => {
    const other = await project('Alternate access');
    await linkBoth(other);
    const before = await count();
    queue();
    const link = 'projects/' + child + '/documents/' + b.id;
    model.hooks.push(async () => { verifyPrompt(); await admin('DELETE', link); });
    try {
      assert.equal((await reader('POST', 'conversations', scoped, 403)).error.code, 'scope_changed');
      assert.equal(await count(), before);
      await reader('GET', 'documents/' + b.id);
      assert.deepEqual(await history(), new Set([globalAnswer.id, onlyA.id, legacyScoped, legacyGlobal]));
      assert.deepEqual(await history(root), new Set([onlyA.id, legacyScoped]));
    } finally { await admin('PUT', link); }
    queue();
    model.hooks.push(async () => { verifyPrompt(); await revoke(root); });
    try {
      assert.equal((await reader('POST', 'conversations', scoped, 404)).error.code, 'PROJECT_NOT_FOUND');
      assert.equal(await count(), before);
      await reader('GET', 'documents/' + a.id);
      await reader('GET', 'documents/' + b.id);
      await otherSession('GET', 'conversations?project_id=' + root, undefined, 404);
      assert.deepEqual(await history(), new Set([globalAnswer.id, legacyGlobal]));
    } finally { await grant(root); }
  });

  await t.test('project deletion cannot turn project answers into global answers via ON DELETE SET NULL', async () => {
    const deleted = await project('Transient');
    await linkBoth(deleted);
    const answer = await ask({ ...input, project_id: deleted });
    assert.ok((await history()).has(answer.id));
    await admin('DELETE', 'projects/' + deleted);
    assert.deepEqual((await db.query('SELECT project_id,context_project_id FROM research_conversations WHERE id=$1', [answer.id]))
      .rows[0], { project_id: null, context_project_id: deleted });
    assert.ok(!(await history()).has(answer.id));
    assert.ok((await history()).has(globalAnswer.id));
  });

  await t.test('science lists only my question, resolves it on demand and rechecks even uncited inputs', async () => {
    const target = await project('Science question picker');
    await linkBoth(target);
    const submitted = await ask({ ...input, project_id: target });
    const questions = 'projects/' + target + '/science/questions';
    const detail = questions + '/' + submitted.id;
    const label = { id: submitted.id, question: input.question };
    assert.deepEqual(await otherSession('GET', questions), { items: [label] });
    assert.deepEqual(await admin('GET', questions), { items: [] });
    const unavailable = await admin('GET', detail, undefined, 404);
    assert.equal(unavailable.error.code, 'SCIENCE_ANSWER_UNAVAILABLE');
    const selected = await otherSession('GET', detail);
    assert.equal(selected.id, submitted.id);
    assert.equal(selected.answer, submitted.answer);
    assert.deepEqual(selected.citations, submitted.citations);
    await reader('GET', 'projects/' + root + '/science/questions/' + submitted.id, undefined, 404);
    await reader('GET', questions + '/bad', undefined, 400);

    // The author can still read B through another project, but did not own it.
    const link = 'projects/' + target + '/documents/' + b.id;
    await admin('DELETE', link);
    await reader('GET', 'documents/' + b.id);
    assert.deepEqual(await otherSession('GET', questions), { items: [] });
    assert.equal((await otherSession('GET', detail, undefined, 404)).error.code, 'SCIENCE_ANSWER_UNAVAILABLE');
    await admin('PUT', link);
    assert.deepEqual(await otherSession('GET', questions), { items: [label] });
    await revoke(target);
    await otherSession('GET', questions, undefined, 404);
    await otherSession('GET', detail, undefined, 404);
  });

  await t.test('an author who owns every input can recognize a detached question but cannot read its answer', async () => {
    const { user: author } = await admin('GET', 'auth/me');
    const target = await project('Owned references');
    await linkBoth(target);
    const id = randomUUID();
    const question = 'My own question';
    await db.query(`INSERT INTO research_conversations
      (id,user_id,project_id,question,answer,citations,provider_revision_id,context_document_ids,context_project_id)
      VALUES($1,$2,$3,$4,'Private answer',$5,$6,$7,$3)`,
    [id, author.id, target, question, JSON.stringify(onlyA.citations), randomUUID(), [a.id, b.id]]);
    const index = 'projects/' + target + '/science/questions';
    const detail = index + '/' + id;
    assert.equal((await admin('GET', detail)).answer, 'Private answer');
    await admin('DELETE', 'projects/' + target + '/documents/' + b.id);
    assert.deepEqual(await admin('GET', index), { items: [{ id, question }] });
    await admin('GET', detail, undefined, 404);
    assert.deepEqual(await admin('GET', 'conversations'), { items: [] });
    assert.deepEqual(await reader('GET', index), { items: [] });

    // Migration 054 rejects a change to another accessible project. Neither
    // the label nor the answer may be read via that other project key.
    await assert.rejects(db.query('UPDATE research_conversations SET context_project_id=$1 WHERE id=$2', [root, id]),
      { code: '23514', constraint: 'conversation_input_scope' });
    const other = 'projects/' + root + '/science/questions';
    assert.deepEqual(await admin('GET', other), { items: [] });
    await admin('GET', other + '/' + id, undefined, 404);
    assert.deepEqual(await admin('GET', index), { items: [{ id, question }] });
    await admin('GET', detail, undefined, 404);

    // No fallback for missing inputs, even when the only citation remains valid.
    await db.query('UPDATE research_conversations SET context_document_ids=$1 WHERE id=$2', [[a.id, randomUUID()], id]);
    assert.deepEqual(await admin('GET', index), { items: [] });
    await admin('GET', detail, undefined, 404);
  });
});
