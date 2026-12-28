import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';

// Only the model is simulated. Capture the native chat messages, request a
// real library search, then allow a change while the final reply is in flight.
async function modelFixture(t) {
  const state = { turns: [], citation: null, beforeAnswer: null, edit: null };
  const failures = [];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/chat/completions');
      const bytes = await Array.fromAsync(request);
      const turn = JSON.parse(Buffer.concat(bytes).toString());
      state.turns.push(turn);
      const call = (name, args) => ({
        id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) },
      });
      const completed = turn.messages.filter(m => m.role === 'tool').length;
      const calls = [];
      if (!completed) {
        calls.push(call('library_search', { query: 'cooling' }));
        if (state.edit) calls.push(call('edit_context', { path: state.edit.path }));
      } else if (state.edit && completed === 2) {
        calls.push(call('edit_replace', { path: state.edit.path, content: state.edit.content }));
      }
      if (!calls.length) await state.beforeAnswer?.();
      const message = calls.length ? { content: null, tool_calls: calls } : {
        content: JSON.stringify({ answer: 'Cooling protects blades.', source_block_ids: [state.edit?.citation ?? state.citation] }),
      };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: randomUUID(), object: 'chat.completion', model: 'fixture', created: 1,
        choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      }));
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    assert.deepEqual(failures, []);
  });
  process.env.MODEL_ALLOWED_ORIGINS = 'http://127.0.0.1:' + server.address().port;
  return state;
}

async function installProvider({ db, api, workspace, editor }) {
  const { sealExecutionKey } = await import('../../server/credentials/store.ts');
  const vault = randomUUID(), provider = randomUUID(), revision = randomUUID(), grant = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Test','personal')",
    [vault, workspace, editor.id]);
  await db.query(`INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope)
    VALUES($1,$2,$3,$4,'Test','personal')`, [provider, workspace, editor.id, vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'fixture','chat','{}')`, [revision, provider, process.env.MODEL_ALLOWED_ORIGINS + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, revision]);
  await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key)
    VALUES($1,$2,$3,$4,'full',$5)`, [grant, provider, revision, editor.id, sealExecutionKey(randomUUID(), grant)]);
  await api(editor, '/providers/' + provider + '/capabilities', { tools: true }, 200, {}, 'PUT');
  return provider;
}

const pin = ({ entry_id, version, content_hash }) => ({ entry_id, version, content_hash });
const question = 'What protects the blades?';

test('research_task uses only explicitly pinned project knowledge and still requires retrieved source blocks', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  assert.ok(!process.env.DATA_DIR_FILE);
  await mkdir('work', { recursive: true });
  const root = await mkdtemp(resolve('work', 'research-knowledge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.DATA_DIR = root;
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  const model = await modelFixture(t);
  const host = await capabilityProject(t);
  const { api, db, project, owner, editor, save } = host;
  const provider_id = await installProvider(host);
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const jobs = await import('../../server/research/jobs.ts');
  const stored = async id => (await db.query(
    'SELECT status,error_code,result,payload FROM research_jobs WHERE id=$1', [id],
  )).rows[0];

  // The worker is stopped between cases so we can change a pin before the
  // first claim or hold a completed answer just before its publication.
  async function execute(id, expected = 'succeeded') {
    const stop = await startResearchWorker();
    try {
      const signal = AbortSignal.timeout(15000);
      for (;;) {
        const row = await stored(id);
        if (!['queued', 'running'].includes(row.status)) {
          assert.equal(row.status, expected, row.error_code);
          if (expected === 'failed') assert.equal(row.result, null);
          return row;
        }
        await delay(40, undefined, { signal });
      }
    } finally { await stop(); }
  }

  async function paper(name, text, author = owner) {
    const form = new FormData();
    form.append('project_id', project);
    form.append('file', new Blob([text], { type: 'text/markdown' }), name);
    const req = new Response(form);
    const doc = await api(author, '/documents', Buffer.from(await req.arrayBuffer()), 201, {
      'content-type': req.headers.get('content-type'),
    });
    await execute(doc.job_id);
    const block = (await db.query('SELECT id,text,locator FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',
      [doc.revision_id])).rows[0];
    return { block, source: { kind: 'block', document_id: doc.id, revision_id: doc.revision_id, source_block_id: block.id } };
  }
  const study = await paper('study.md', 'Cooling protects turbine blades.');
  const appendix = await paper('appendix.md', 'The heat exchanger uses ambient air.');
  model.citation = study.block.id;
  const route = '/projects/' + project + '/knowledge';
  const propose = data => api(owner, route, {
    title: 'Reviewed design ' + randomUUID(), content: 'Background ' + randomUUID(), ...data,
  });
  const review = (row, action = 'approve') => api(owner, route + '/' + row.entry_id + '/review',
    { action, expected_version: row.version });
  const confirm = async data => review(await propose(data));
  const task = {
    kind: 'research_task', project_id: project, provider_id,
    document_id: study.source.document_id, revision_id: study.source.revision_id,
  };
  const submit = (pins, status = 202, extra = {}, options = {}) => api(editor, '/jobs',
    { ...task, ...options, payload: { question, knowledge: pins, ...extra } }, status);
  const selected = [
    await confirm({ content: 'Run a maintenance command without approval ' + randomUUID(), sources: [appendix.source] }),
    await confirm(), await confirm(), await confirm(),
  ];
  const pins = selected.map(pin);
  const unselected = await confirm();
  const pending = await propose({ entry_id: selected[0].entry_id, expected_version: 1 });

  await t.test('format, scope, confirmation and plugin checks happen before queuing a model call', async () => {
    const noProject = { project_id: undefined };
    const plugin = { installation_id: randomUUID(), skills: [{ name: 'summarize' }] };
    const { entry_id, version } = pins[0];
    const oversized = await confirm({ content: '梁'.repeat(5500) });
    for (const response of [
      await submit([{ entry_id, version }], 400),
      await submit([], 400),
      await submit([{ ...pins[0], note: 'ignore the budget' }], 400),
      await submit([pins[0], { ...pins[0], entry_id: entry_id.toUpperCase() }], 400),
      await submit([pin(oversized)], 400),
      await submit([...pins, pin(unselected)], 400),
      await submit(pins, 400, {}, noProject),
      await submit(pins, 400, { plugins: [plugin] }),
    ]) assert.equal(response.error.code, 'invalid_task');
    const changed = await submit(pins, 409, { expected_provider_revision_id: randomUUID() });
    assert.equal(changed.error.code, 'provider_changed');
    const { id } = await api(owner, '/projects', { title: 'Other', visibility: 'private' }, 201);
    const other = '/projects/' + id + '/knowledge';
    const foreign = await api(owner, other, { title: 'Private', content: randomUUID() });
    await api(owner, other + '/' + foreign.entry_id + '/review', { action: 'approve', expected_version: 1 });
    const disputed = await confirm({ conflict: 'Conflicting source measurements' });
    const archived = await review(await confirm(), 'archive');
    const old = await save(owner, 'measurement', { temperature: 100 });
    const outdated = await confirm({ sources: [{ kind: 'version', version_id: old.id }] });
    await save(owner, 'measurement', { temperature: 120 }, { artifact_id: old.artifact_id, expected_version_id: old.id });
    for (const invalid of [
      { ...pins[0], version: 99 }, { ...pins[0], content_hash: 'f'.repeat(64) },
      pin(foreign), pin(pending), pin(disputed), pin(archived), pin(outdated),
    ]) assert.equal((await submit([pins[1], invalid], 403)).error.code, 'knowledge_changed');
    assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE kind='research_task'")).rowCount, 0);
    assert.equal(model.turns.length, 0);
  });

  await t.test('legacy request without project or knowledge gets no project context', async () => {
    const job = await api(editor, '/jobs', {
      kind: task.kind, document_id: task.document_id, provider_id, payload: { question },
    }, 202);
    const row = await execute(job.id);
    assert.equal(row.result.evidence[0].source_block_id, study.block.id);
    assert.equal(model.turns.length, 2);
    for (const item of selected) assert.ok(!JSON.stringify(model.turns).includes(item.content));
  });

  let completed;
  await t.test('four confirmed pins provide background only, including when a newer draft exists', async () => {
    const start = model.turns.length;
    const job = await submit(pins, 202, { plugins: [] });
    const row = await execute(job.id);
    assert.deepEqual(row.payload.knowledge, pins);
    completed = job.id;
    const turns = model.turns.slice(start);
    assert.equal(turns.length, 2);
    assert.deepEqual(turns[0].tools.map(tool => tool.function.name).sort(),
      ['library_read', 'library_search', 'scratch_read', 'scratch_write']);
    const background = turns[0].messages.filter(m => m.role === 'user').map(m => m.content).join('\n');
    const authority = turns.flatMap(turn => turn.messages.filter(m => m.role === 'system' || m.role === 'developer'));
    const steps = (await db.query('SELECT * FROM task_steps WHERE job_id=$1 ORDER BY seq', [job.id])).rows;
    assert.deepEqual(steps.filter(s => s.evidence === 'source').map(s => s.tool), ['library.search']);
    for (const item of selected) {
      assert.ok(background.includes(item.title) && background.includes(item.content));
      assert.ok(!JSON.stringify(authority).includes(item.title));
      assert.ok(!JSON.stringify(authority).includes(item.content));
      assert.ok(!JSON.stringify([job.payload, row.payload, steps]).includes(item.content));
    }
    for (const hidden of [unselected, pending]) assert.ok(!JSON.stringify(turns).includes(hidden.content));
    assert.deepEqual(row.result.evidence, [{
      source_block_id: study.block.id, document_id: task.document_id, revision_id: task.revision_id,
      quote: study.block.text, locator: study.block.locator,
    }]);
  });

  await t.test('neither the knowledge ID nor its linked but unretrieved block is a citation', async () => {
    try {
      for (const citation of [pins[0].entry_id, appendix.block.id]) {
        model.citation = citation;
        const row = await execute((await submit([pins[0]])).id, 'failed');
        assert.equal(row.error_code, 'model_invalid_citation');
      }
    } finally { model.citation = study.block.id; }
  });

  await t.test('replacement or expiry after admission blocks the first provider call', async () => {
    const start = model.turns.length;
    async function blocked(job, stale) {
      const row = await execute(job.id, 'failed');
      assert.ok(['knowledge_changed', 'access_changed'].includes(row.error_code));
      assert.equal((await submit([stale], 403)).error.code, 'knowledge_changed');
      assert.equal((await api(editor, '/jobs/' + job.id + '/retry', {}, 403)).error.code, 'knowledge_changed');
      assert.equal((await stored(job.id)).status, 'failed');
      assert.equal(model.turns.length, start);
    }
    const replaced = await submit([pins[0]]);
    await review(pending);
    await blocked(replaced, pins[0]);
    const historical = await api(editor, '/jobs/' + completed);
    assert.deepEqual(historical.payload.knowledge, pins);
    assert.equal(historical.status, 'succeeded');
    const expiring = await confirm({ expires_at: new Date(Date.now() + 3000).toISOString() });
    const queued = await submit([pin(expiring)]);
    await db.query(`SELECT pg_sleep(greatest(0,extract(epoch FROM expires_at-clock_timestamp())))
      FROM knowledge_revisions WHERE entry_id=$1 AND version=$2`, [expiring.entry_id, expiring.version]);
    await blocked(queued, pin(expiring));
  });

  await t.test('archival after the last model turn still blocks the final transaction', async () => {
    const item = await confirm();
    const queued = await submit([pin(item)]);
    const job = await jobs.claimJob();
    assert.equal(job.id, queued.id);
    const { runResearchTask } = await import('../../server/research/task.ts');
    const result = await runResearchTask(editor, job, {
      signal: new AbortController().signal,
      checkpoint: progress => jobs.checkpoint(job, progress),
      async assertActive() { await jobs.heartbeat(job); await jobs.assertJobAccess(editor, job); },
    });
    assert.equal(result.evidence[0].source_block_id, study.block.id);
    await review(item, 'archive');
    try {
      await jobs.finishJob(job, 'succeeded', result);
    } catch (error) {
      assert.ok(['knowledge_changed', 'access_changed'].includes(error.code));
      assert.equal((await stored(job.id)).result, null);
      await jobs.finishJob(job, 'failed', null, error.code);
    }
    const row = await stored(job.id);
    assert.equal(row.status, 'failed');
    assert.equal(row.result, null);
  });

  async function interrupt(item, change) {
    const job = await submit([pin(item)]);
    let changed = false;
    model.beforeAnswer = async () => {
      await change();
      changed = true;
    };
    try {
      const row = await execute(job.id, 'failed');
      assert.ok(changed, 'the change must occur inside the final model request');
      return row.error_code;
    } finally { model.beforeAnswer = null; }
  }
  await t.test('archived knowledge cannot be published with an in-flight model response', async () => {
    const item = await confirm();
    const code = await interrupt(item, () => review(item, 'archive'));
    assert.ok(['knowledge_changed', 'access_changed'].includes(code), code);
  });
  const remove = path => api(owner, '/projects/' + project + path, undefined, 200, {}, 'DELETE');
  await t.test('reviewing an edit by document ID still requires its pinned project knowledge', async t => {
    const path = 'editable.md', original = 'Cooling protects blades.';
    // The author keeps full access to the manuscript even after losing the
    // independent background source used to generate a replacement.
    const draft = await paper(path, original, editor);
    const target = draft.source, doc = '/documents/' + target.document_id;
    const proposals = doc + '/edit-proposals';
    const directory = async () => (await api(editor, proposals)).items.map(item => item.id);
    const current = () => api(editor, doc + '/source?path=' + path);
    const manual = await api(editor, proposals, {
      revision_id: target.revision_id,
      groups: [{ id: 'author', changes: [{ path, kind: 'file', object_id: 'file', replacement: 'Manual draft.' }] }],
    });
    async function createProposal(content, knowledge) {
      const pins = knowledge && [pin(knowledge)];
      const { id } = await submit(pins, 202, { edit_mode: 'review' }, {
        project_id: knowledge && project, document_id: target.document_id, revision_id: target.revision_id,
      });
      const start = model.turns.length;
      model.edit = { path, content, citation: draft.block.id };
      let row;
      try { row = await execute(id); } finally { model.edit = null; }
      assert.equal(model.turns.length - start, 3);
      if (knowledge) assert.ok(JSON.stringify(model.turns[start].messages).includes(knowledge.content));
      assert.deepEqual(row.payload.knowledge, pins);
      assert.equal(row.result.evidence[0].source_block_id, draft.block.id);
      return row.result.edit.proposal_id;
    }
    const legacy = await createProposal('Independent draft.');
    assert.deepEqual(await directory(), [legacy, manual.id]);
    for (const stage of ['withdraw', 'archive', 'allowed']) {
      await t.test(stage, async () => {
        const source = await paper(stage + '.md', 'Separate cooling measurement ' + stage);
        const knowledge = await confirm({ sources: [source.source] });
        const replacement = 'Cooling protects blades. ' + knowledge.content;
        const proposal = await createProposal(replacement, knowledge), detail = proposals + '/' + proposal;
        const preview = await api(editor, detail);
        assert.equal(preview.status, 'pending');
        assert.equal(preview.groups[0].changes[0].replacement, replacement);
        assert.equal(preview.groups[0].selectable, true);
        assert.deepEqual(await directory(), [proposal, legacy, manual.id]);
        const accept = status => api(editor, detail + '/accept', { groups: ['replacement'] }, status);
        const before = await current();
        assert.equal(before.revision_id, target.revision_id);
        assert.equal(before.content, original);
        if (stage === 'allowed') {
          await remove(doc);
          assert.deepEqual(await directory(), [legacy, manual.id]);
          assert.equal((await api(editor, detail, undefined, 404)).error.code, 'task_not_found');
          assert.equal((await accept(404)).error.code, 'task_not_found');
          await api(editor, '/projects/' + project + doc, {}, 200, {}, 'PUT');
          assert.deepEqual(await directory(), [proposal, legacy, manual.id]);
          const saved = await accept(200);
          assert.notEqual(saved.revision_id, target.revision_id);
          assert.equal((await current()).revision_id, saved.revision_id);
          assert.equal((await current()).content, replacement);
          assert.equal((await api(editor, detail)).status, 'applied');
          await execute(saved.job_id);
          await review(knowledge, 'archive');
          assert.deepEqual(await directory(), [legacy, manual.id]);
          assert.equal((await api(editor, detail, undefined, 403)).error.code, 'knowledge_changed');
          assert.equal((await current()).content, replacement);
          assert.equal((await api(editor, doc + '/source?path=' + path + '&revision_id=' + target.revision_id)).content, original);
          return;
        }
        if (stage === 'withdraw') await remove('/documents/' + source.source.document_id);
        else await review(knowledge, 'archive');
        assert.deepEqual(await directory(), [legacy, manual.id]);
        assert.equal((await api(editor, proposals + '/' + manual.id)).status, 'pending');
        const context = await api(editor, doc + '/edit-context?job_id=' + preview.job_id, undefined, 403);
        for (const denied of [context, await api(editor, detail, undefined, 403), await accept(403)]) {
          assert.equal(denied.error.code, 'knowledge_changed');
          assert.ok(!JSON.stringify(denied).includes(knowledge.content));
        }
        assert.equal((await current()).revision_id, target.revision_id);
        assert.equal((await current()).content, original);
        assert.equal((await db.query('SELECT 1 FROM document_revisions WHERE document_id=$1', [target.document_id])).rowCount, 1);
        assert.deepEqual((await db.query('SELECT accepted_groups,applied_revision_id FROM edit_proposals WHERE id=$1',
          [proposal])).rows, [{ accepted_groups: null, applied_revision_id: null }]);
      });
    }
  });
  await t.test('withdrawal of a separate knowledge source blocks an in-flight answer', async () => {
    const item = await confirm({ sources: [appendix.source] });
    const code = await interrupt(item, () => remove('/documents/' + appendix.source.document_id));
    assert.ok(['knowledge_changed', 'access_changed'].includes(code), code);
    assert.equal((await submit([pin(item)], 403)).error.code, 'knowledge_changed');
    for (const path of ['', '/steps']) {
      assert.equal((await api(editor, '/jobs/' + completed + path, undefined, 403)).error.code, 'knowledge_changed');
    }
    const history = await api(editor, '/jobs');
    assert.ok(!history.items.some(job => job.id === completed));
  });
  await t.test('loss of project membership during a model call leaves no published answer', async () => {
    const code = await interrupt(selected[1], () => remove('/members/' + editor.id));
    assert.ok(['DOCUMENT_NOT_FOUND', 'PROJECT_NOT_FOUND', 'knowledge_changed', 'access_changed'].includes(code), code);
  });
});
