import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroupInput, TaskSpec } from '../../server/platform/orchestration/types.js';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';
import { answer, call, modelFixture, tools } from './tool-task-fixture.js';

// The provider speaks the OpenAI chat protocol on loopback. Authentication,
// upload, parsing, search, tool invocation, versions and counters are real.
test('one model node can run only the selected read operations and meter every turn', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const server = await modelFixture(t);
  process.env.MODEL_ALLOWED_ORIGINS = server.origin;
  const tmp = await mkdtemp(join(tmpdir(), 'platform-readonly-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  process.env.DATA_DIR = tmp;
  const { app, db, owner, member } = await fixture(t, { agentWorker: true });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { request } = client(app, owner);
  const { user } = await request('GET', 'auth/me');
  const { id: project_id } = await request('POST', 'projects', { title: 'Read only', visibility: 'private' }, 201);
  const sdk = connectReading({ api, project_id, headers: owner });
  const { agents } = sdk;
  const key = randomKey(), token = 'fixture-' + randomUUID();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', 'vaults', { name: 'Private', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: server.origin + '/v1', model: 'fixture', purpose: 'chat' };
  const secret = await encryptProviderSecret(key, token, binding);
  const provider = await request('POST', 'providers', { vault_id: vault.id, name: 'Fixture', scope: 'personal', ...binding, secret }, 201);
  const profile = 'providers/' + provider.id;
  await request('POST', profile + '/grants', { mode: 'temporary', api_key: token }, 201);
  const capabilities = (tools: boolean) => request('PUT', profile + '/capabilities', { tools });
  const csv = await sdk.save({ kind: 'csv' }, 'sample,value\nnot-model-input,4\nother-sample,8\n');
  const text = await sdk.save({ kind: 'markdown' }, 'Unrelated private file');
  const { startResearchWorker } = await import('../../server/research/worker.js');
  const stop = await startResearchWorker();
  async function upload(body: string) {
    const form = new FormData();
    form.set('project_id', project_id);
    form.set('file', new Blob([body], { type: 'text/markdown' }), randomUUID() + '.md');
    const res = await fetch(api + '/documents', { method: 'POST', headers: owner, body: form });
    assert.equal(res.status, 201);
    const doc = await res.json();
    const job = await until(() => request('GET', 'jobs/' + doc.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000);
    assert.equal(job.status, 'succeeded');
    const blocks = (await request('GET', 'documents/' + doc.id + '/blocks')).items;
    return { id: doc.id, revision: doc.revision_id, block: blocks[0].id };
  }
  const [source, hidden, manuscript] = await Promise.all([
    upload('Cooling protects blades in the selected trial.'),
    upload('Cooling. Unselected companion manuscript.'),
    upload('Cooling. Selected detail. ' + 'a'.repeat(1024) + '\n\nCooling Private appendix ' + 'b'.repeat(1024)),
  ]).finally(stop);
  const task: TaskSpec = { key: 'reader', kind: 'model', provider_id: provider.id, goal: 'Compare the trials',
    model_tools: ['library.search', 'csv.stats'], document_ids: [source.id], input_version_ids: [csv.id], output_kind: 'markdown' };
  const graph = (changes: Partial<TaskSpec> = {}): AgentGroupInput => ({ goal: 'Review', tasks: [{ ...task, ...changes }] });
  const wait = (id: string) => until(() => agents.show(id), g => g.status !== 'running');
  const delegated = () => tools(call('library_search', { query: 'cooling' }), call('csv_stats', {}));
  const forbidden = (value: unknown) => {
    const json = JSON.stringify(value);
    for (const item of ['Unselected companion', hidden.id, 'not-model-input', 'Unrelated private file', token]) {
      assert.ok(!json.includes(item), 'Private input was exposed');
    }
  };

  await t.test('capability, explicit selection, tool budget and CSV type are checked before dispatch', async () => {
    assert.equal((await agents.options()).models[0].tools, false);
    await assert.rejects(agents.start(graph()), { code: 'tools_capability_required' });
    await capabilities(true);
    assert.equal((await agents.options()).models[0].tools, true);
    await assert.rejects(agents.start(graph({ document_ids: [] })), { code: 'model_source_required' });
    await assert.rejects(agents.start(graph({ input_version_ids: [text.id] })), { code: 'tool_unavailable' });
    await assert.rejects(agents.start(graph({ edit_version_id: csv.id })), { code: 'unexpected_tool' });
    await assert.rejects(agents.start(graph({ model_tools: ['csv.stats', 'csv.stats'] })), { status: 400 });
    for (const budget of [{ model_calls: 1 }, { tool_calls: 0 }]) {
      const done = await wait((await agents.start({ ...graph(), budget })).id);
      assert.equal(done.tasks[0].error_code, 'budget_exhausted');
    }
    // Both selected actions are mandatory. A single tool credit cannot
    // pay for this sequence, even if the provider batches its requests.
    for (const input of [graph({ budget: { tool_calls: 1 } }), { ...graph(), budget: { tool_calls: 1 } }]) {
      const done = await wait((await agents.start(input)).id);
      const item = done.tasks[0];
      assert.equal(item.status, 'failed');
      assert.equal(item.error_code, 'budget_exhausted');
      assert.equal(item.attempts, 0);
      assert.equal(item.retry_blocked_by, 'budget_exhausted');
      assert.equal(item.result, null);
      assert.equal(done.charged.model_calls, 0);
      assert.equal(done.charged.tool_calls, 0);
      assert.equal((await agents.steps(done.id, item.run_id)).items.length, 0);
      await assert.rejects(agents.act(done.id, { revision: done.revision, action: 'retry', task_key: item.key }),
        { code: 'budget_exhausted' });
      for (const query of ['SELECT id FROM model_usage WHERE job_id=$1', 'SELECT id FROM work_versions WHERE run_id=$1']) {
        assert.equal((await db.query(query, [item.run_id])).rowCount, 0);
      }
    }
    assert.equal(server.turns.length, 0);
  });

  await t.test('drive, ledger and provider agree on two calls, two actions and one fixed citation', async () => {
    server.replies.push(delegated(), answer(source.block));
    const key = randomUUID();
    const initial = await agents.start(graph(), key);
    const events = [];
    for await (const event of agents.watch(initial.id, '0', AbortSignal.timeout(15_000))) events.push(event);
    const group = await wait(initial.id);
    const result = group.tasks[0];
    assert.equal(group.status, 'succeeded', result.error_code ?? result.status);
    for (const stage of ['library.search', 'csv.stats']) assert.ok(events.some(e => e.stage === stage));
    assert.equal(server.turns.length, 2);
    assert.deepEqual(server.turns[0].tools.map(item => item.function.name), ['library_search', 'csv_stats']);
    assert.ok(!JSON.stringify(server.turns[0]).includes('selected trial'));
    const returned = server.turns[1].messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    assert.equal(returned[0].blocks.length, 1);
    assert.equal(returned[0].blocks[0].source_block_id, source.block);
    assert.equal(returned[1].statistics.columns[1].mean, 6);
    const citations = result.result!.citations!;
    assert.equal(citations.length, 1);
    assert.equal(citations[0].document_id, source.id);
    assert.equal(citations[0].revision_id, source.revision);
    assert.equal(citations[0].source_block_id, source.block);
    assert.match(citations[0].quote, /Cooling protects blades/);
    const file = await sdk.version(result.result!.version_id!);
    assert.deepEqual(file.input_version_ids, [csv.id]);
    assert.ok(Buffer.from(await sdk.download(file.id)).toString().includes(source.block));
    const { items } = await agents.steps(group.id, result.run_id);
    assert.deepEqual(items.map(row => row.tool), ['model.agent', 'fixture', 'library.search', 'csv.stats', 'fixture']);
    assert.equal(items[2].evidence, 'source');
    assert.ok(items.every(row => row.status === 'succeeded'));
    for (const [key, value] of Object.entries({ input_tokens: 100, output_tokens: 40, model_calls: 2, tool_calls: 2 })) {
      assert.equal(Reflect.get(result.usage, key), value);
      assert.equal(Reflect.get(group.charged, key), value);
      assert.equal(items.reduce((sum, row) => sum + Number(Reflect.get(row.usage, key) ?? 0), 0), value);
    }
    forbidden([server.turns, group, events, items]);
    await client(app, member).request('GET', 'agent-runs/' + result.run_id + '/steps', undefined, 404);
    assert.equal((await agents.start(graph(), key)).id, group.id);
    assert.equal((await db.query('SELECT id FROM model_usage WHERE job_id=$1', [result.run_id])).rowCount, 2);
    assert.equal(server.turns.length, 2);
  });

  await t.test('unselected tools, arbitrary paths, false provenance and overspending never produce a version', async () => {
    for (const [code, replies, changes] of [
      ['unknown_tool', [tools(call('unselected', {}))], {}],
      ['arguments_invalid', [tools(call('csv_stats', { path: 'unselected.csv' }))], {}],
      ['invalid_model_turn', [tools(call('library_search', { query: token }))], {}],
      ['invalid_agent_output', [tools(call('library_search', { query: 'Bearer fixture-only-value' }))], {}],
      ['model_invalid_citation', [delegated(), answer(hidden.block)], {}],
      ['missing_tool_result', [answer(source.block)], {}],
      ['budget_exhausted', [tools(call('library_search', { query: 'cooling' }), call('csv_stats', {}),
        call('library_search', { query: 'trial' }))], { budget: { tool_calls: 2 } }],
      ['budget_exhausted', [tools(call('csv_stats', {})), tools(call('library_search', { query: 'cooling' }))],
        { budget: { model_calls: 2 } }],
    ] as const) {
      server.replies.push(...replies);
      const group = await wait((await agents.start(graph(changes))).id);
      const result = group.tasks[0];
      assert.equal(result.status, 'failed', code + ': ' + result.error_code);
      assert.equal(result.error_code, code);
      assert.equal(result.result, null);
      assert.equal(server.replies.length, 0);
      const steps = await agents.steps(group.id, result.run_id);
      forbidden(steps);
      assert.ok(!JSON.stringify(steps).includes(hidden.block));
      assert.ok(!JSON.stringify(steps).includes('unselected.csv'));
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [result.run_id])).rowCount, 0);
    }
  });

  await t.test('an explicit retry meters a fresh attempt once and preserves the refused call', async () => {
    const before = server.turns.length;
    server.replies.push(tools(call('unselected', {})));
    const first = await wait((await agents.start(graph())).id);
    assert.equal(first.tasks[0].error_code, 'unknown_tool');
    assert.equal(first.charged.model_calls, 1);
    assert.equal(first.charged.tool_calls, 0);
    server.replies.push(delegated(), answer(source.block));
    await agents.act(first.id, { action: 'retry', revision: first.revision, task_key: 'reader' });
    const second = await wait(first.id);
    const row = second.tasks[0];
    assert.equal(row.status, 'succeeded', row.error_code ?? row.status);
    assert.equal(row.run_id, first.tasks[0].run_id);
    assert.equal(row.attempts, 2);
    assert.equal(second.charged.model_calls, 3);
    assert.equal(second.charged.tool_calls, 2);
    assert.equal(server.turns.length - before, 3);
    const { items } = await agents.steps(first.id, row.run_id);
    assert.equal(items.filter(step => step.attempt === 1 && step.status === 'refused').length, 1);
    assert.equal(items.filter(step => step.attempt === 2 && step.status === 'succeeded').length, 5);
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [row.run_id])).rowCount, 1);
  });

  await t.test('selected blocks and confirmed handoff fields stay pinned across approval and resumption', async () => {
    const before = server.turns.length;
    const query = 'search?mode=fulltext&q=Cooling&project_id=' + project_id;
    const { items } = await request('GET', query);
    const hit = items.find((item: { source_block_id: string }) => item.source_block_id === manuscript.block);
    assert.ok(hit?.text.includes('Selected detail') && !hit.text.includes('Private appendix'));
    assert.ok(items.some((v: { document_id: string; text: string }) =>
      v.document_id === manuscript.id && v.text.includes('Private appendix')));
    const block = { document_id: hit.document_id, revision_id: hit.revision_id,
      source_block_id: hit.source_block_id, content_hash: hit.content_hash };
    const first = await sdk.saveHandoff({ version: 0, decisions: 'Use the checked trial only.', todos: 'Unselected todo',
      selected: [{ artifact_id: text.artifact_id, version_id: text.id }], suggestions: ['Unconfirmed idea'] });
    const selected: TaskSpec = { key: 'focused', provider_id: provider.id, goal: 'Cooling', kind: 'model',
      approval: true, source_blocks: [block], handoff: { version: first.version, fields: ['decisions'] } };
    const begin = (changes: Partial<TaskSpec>) => agents.start({ goal: 'Focused', tasks: [{ ...selected, ...changes }] });
    await assert.rejects(begin({ document_ids: [manuscript.id] }), { code: 'ambiguous_source_scope' });
    await assert.rejects(begin({ model_tools: ['library.search'] }), { code: 'ambiguous_source_scope' });
    await assert.rejects(begin({ source_blocks: [block, block] }), { status: 400 });
    await assert.rejects(begin({ handoff: { version: 2, fields: ['todos'] } }), { code: 'agent_context_changed' });
    for (const malformed of [{ content_hash: '0'.repeat(64) }, { document_id: hidden.id },
      { revision_id: randomUUID() }, { source_block_id: hidden.block }]) {
      await assert.rejects(begin({ source_blocks: [{ ...block, ...malformed }] }), { code: 'agent_context_changed' });
    }
    const other = await request('POST', 'projects', { title: 'Other', visibility: 'private' }, 201);
    const elsewhere = connectReading({ api, project_id: other.id, headers: owner });
    await assert.rejects(elsewhere.agents.start({ goal: 'Wrong project', tasks: [selected] }), { code: 'agent_context_changed' });
    const pending = await begin({});
    assert.equal(pending.status, 'waiting_approval');
    await sdk.saveHandoff({ version: first.version, decisions: 'Different decision', todos: 'Different task',
      selected: [], suggestions: [] });
    const pins = (await db.query('SELECT spec,pin FROM agent_tasks WHERE group_id=$1', [pending.id])).rows[0];
    assert.match(pins.pin.selection_digest, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(pins).includes('Selected detail') && !JSON.stringify(pins).includes(first.decisions));
    assert.equal(server.turns.length, before);
    server.replies.push({ content: 'Confirmed' });
    await agents.act(pending.id, { action: 'approve', revision: pending.revision, task_key: selected.key });
    const done = await wait(pending.id);
    assert.equal(done.status, 'succeeded', done.tasks[0].error_code ?? done.status);
    assert.equal(server.turns.length, before + 1);
    const sent = JSON.parse(server.turns[before].messages.find(m => m.role === 'user')!.content);
    assert.deepEqual(sent.excerpts, [{ ...block, quote: hit.text }]);
    assert.deepEqual(sent.handoff, { version: first.version, decisions: first.decisions });
    assert.deepEqual(sent.evidence, []);
    for (const value of [text.id, 'Unconfirmed idea', 'Unselected todo', 'Different decision', 'Private appendix']) {
      assert.ok(!JSON.stringify(sent).includes(value));
    }
    forbidden(sent);
    server.replies.push(tools(call('csv_stats', {})), { content: 'Combined' });
    const another = await begin({ approval: false, model_tools: ['csv.stats'], input_version_ids: [csv.id] });
    assert.equal((await wait(another.id)).status, 'succeeded');
    const withTools = JSON.parse(server.turns[before + 1].messages.find(m => m.role === 'user')!.content);
    assert.deepEqual(withTools.excerpts, sent.excerpts);
    assert.deepEqual(withTools.handoff, sent.handoff);
    forbidden(withTools);
    // A damaged historical snapshot must not silently change what reaches
    // the provider. This direct DB change is confined to the fixture schema.
    const damaged = await begin({});
    const count = server.turns.length;
    await db.query("UPDATE project_handoffs SET decisions='Changed' WHERE project_id=$1 AND version=$2",
      [project_id, first.version]);
    await agents.act(damaged.id, { action: 'approve', revision: damaged.revision, task_key: selected.key });
    const failed = await wait(damaged.id);
    assert.equal(failed.tasks[0].error_code, 'agent_context_changed');
    assert.equal(failed.charged.model_calls, 0);
    assert.equal(server.turns.length, count);
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project_id, manuscript.id]);
    await assert.rejects(agents.show(done.id), { status: 403, code: 'access_changed' });
    await assert.rejects(agents.steps(another.id, another.tasks[0].run_id), { status: 403, code: 'access_changed' });
    await assert.rejects(begin({}), { code: 'agent_context_changed' });
  });

  await t.test('capability revocation during a provider turn fences the next action and its response', async () => {
    const count = server.turns.length;
    server.replies.push(delegated());
    server.hooks.push(async () => { await capabilities(false); });
    const group = await wait((await agents.start(graph())).id);
    const result = group.tasks[0];
    assert.equal(result.status, 'failed');
    assert.equal(result.error_code, 'authorization_required');
    assert.equal(server.turns.length, count + 1);
    const steps = await agents.steps(group.id, result.run_id);
    assert.ok(!steps.items.some(step => step.kind === 'tool' || step.output));
    assert.equal((await agents.options()).models[0].tools, false);
  });
});
