import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.ts';
import { inputsOf, manifest, planReplay } from '../../sdk/client/src/protocol/provenance/lineage.ts';
import { replay } from '../../sdk/client/src/protocol/provenance/replay.ts';
import { replayReceipt, resumePlan, verifyPins } from '../../sdk/client/src/protocol/provenance/receipt.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('replay cuts only changed branches, preserves input order and refuses to infer a manual edit', () => {
  const node = (id, input_version_ids, head_id = id, run = { id: 'run-' + id }) => ({ id, input_version_ids, head_id, run });
  const graph = { nodes: [
    node('raw', [], 'raw2', null), node('lookup', []), node('reused', ['lookup']),
    node('calc', ['raw'], 'calc2'), node('plot', ['calc']), node('note', ['calc', 'raw'], 'note', null),
    node('report', ['reused', 'plot', 'calc', 'plot']),
  ] };
  assert.deepEqual(inputsOf(graph, 'report').map(row => row.id), ['lookup', 'reused', 'raw', 'calc', 'plot', 'report']);
  assert.deepEqual(planReplay(graph, 'report', new Set()).steps.map(n => n.id), ['report']);
  const plan = planReplay(graph, 'report', new Set(['raw']));
  assert.deepEqual([...plan.changes], [['raw', 'raw2']]);
  assert.deepEqual(plan.steps.map(n => n.id), ['calc', 'plot', 'report']);
  assert.throws(() => planReplay(graph, 'note', new Set(['raw'])), /手动/);
  assert.throws(() => planReplay(graph, 'report', new Set(['note'])), /不属于/);
  assert.throws(() => planReplay(graph, 'report', new Set(['calc', 'raw'])), /独立/);
  assert.throws(() => inputsOf({ nodes: [node('loop', ['loop'])] }, 'loop'));
  assert.throws(() => inputsOf({ nodes: [node('out', ['hidden'])] }, 'out'));
});

test('a replay receipt is scoped, temporary, content-free and keeps the chosen replacement across head changes', async () => {
  const user = randomUUID(), project = randomUUID(), target = randomUUID();
  const source = randomUUID(), pin = randomUUID(), artifact = randomUUID();
  const graph = { project_id: project, nodes: [
    { id: source, artifact_id: artifact, kind: 'csv', head_id: pin, input_version_ids: [], run: null },
    { id: target, kind: 'svg', head_id: target, input_version_ids: [source],
      run: { id: randomUUID(), tool: 'plot_csv', version: '1', environment: 'local' } },
  ] };
  const map = new Map();
  const store = () => ({
    getItem: key => map.get(key), setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key),
  });
  const journal = replayReceipt(user, project, target, store);
  const entry = await journal.bind(planReplay(graph, target, new Set([source])));
  assert.equal(journal.save(entry), true);
  assert.deepEqual(journal.read(), entry);
  assert.deepEqual(Object.keys(entry).sort(), ['attempt', 'changes', 'created', 'digest']);
  assert.deepEqual(entry.changes, [[source, pin]]);
  assert.equal(map.size, 1);
  assert.ok(![...map.values()][0].includes('plot_csv'));
  for (const other of [
    replayReceipt(randomUUID(), project, target, store), replayReceipt(user, randomUUID(), target, store),
    replayReceipt(user, project, randomUUID(), store),
  ]) assert.equal(other.read(), undefined);
  const third = randomUUID();
  graph.nodes[0].head_id = third;
  const resumed = resumePlan(graph, target, journal.read());
  assert.deepEqual([...resumed.changes], [[source, pin]]);
  assert.equal(graph.nodes[0].head_id, third);
  assert.deepEqual(await journal.bind(resumed, entry), entry);
  const version = { id: pin, artifact_id: artifact, project_id: project, kind: 'csv', sealed_at: '2026-12-20' };
  const check = patch => verifyPins({ version: async id => {
    assert.equal(id, pin);
    return { ...version, ...patch };
  } }, graph, resumed, new AbortController().signal);
  await check({});
  for (const patch of [{ artifact_id: randomUUID() }, { project_id: randomUUID() }, { id: third }, { sealed_at: null }]) {
    await assert.rejects(check(patch), /核对/);
  }
  const newPlan = planReplay(graph, target, new Set([source]));
  await assert.rejects(journal.bind(newPlan, entry), /不一致/);
  await assert.rejects(replayReceipt(randomUUID(), project, target, store).bind(resumed, entry), /不一致/);
  graph.nodes[1].run.environment = 'other';
  await assert.rejects(journal.bind(resumePlan(graph, target, entry), entry), /不一致/);
  assert.throws(() => journal.save({ ...entry, attempt: randomUUID() }), /其他重跑/);
  journal.clear({ ...entry, attempt: randomUUID() });
  assert.deepEqual(journal.read(), entry);
  journal.clear(entry);
  assert.equal(map.size, 0);
  const expired = { ...entry, created: Date.now() - 86_400_000 };
  await assert.rejects(journal.bind(resumed, expired), /过期/);
  for (const invalid of [expired, { ...entry, changes: [['', pin]] }, { ...entry, attempt: null }]) {
    journal.save(invalid);
    assert.equal(journal.read(), undefined);
  }
  const blocked = replayReceipt(user, project, target, () => { throw new Error('Storage disabled'); });
  assert.equal(blocked.read(), undefined);
  assert.equal(blocked.save(entry), false);
  blocked.clear(entry);
});

test('a replay with uncertain remote state checks the existing task and never accepts a mismatched output', async () => {
  const binding = { tool: 'measure', version: '2', environment: 'machine' };
  const run = { id: 'job', project_id: 'project', input: binding, status: 'unknown' };
  const output = {
    id: 'result', project_id: 'project', run_id: run.id, kind: 'sample', artifact_id: 'artifact',
    input_version_ids: ['fixed'], sealed_at: '2026-12-20',
  };
  let submits = 0;
  const client = {
    catalog: async () => ({ items: [binding] }),
    async run() { submits++; return run; },
    async *subscribe() { yield run; },
    task: async () => ({ ...run, status: 'succeeded', result: { artifact_id: 'artifact', version_id: 'result' } }),
    version: async () => output,
  };
  const steps = [{ id: 'first', kind: 'sample', run: binding, input_version_ids: ['fixed'] }];
  const events = [];
  const resume = () => replay(client, 'project', { steps, changes: new Map() }, 'attempt',
    new AbortController().signal, snapshot => events.push(snapshot.status));
  assert.equal((await resume()).get('first'), 'result');
  assert.equal(events.at(-1), 'succeeded');
  assert.equal(submits, 1);
  output.id = 'other';
  await assert.rejects(resume(), /不匹配/);
});

test('real project provenance, portable evidence and partial replay through the Reading SDK', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const executors = [];
  const { db, app, owner, editor, outsider, project, api, save, workspace } = await capabilityProject(t, { executors });
  const { projectExecutors } = await import('../../server/handoff/domains.ts');
  const { startExecutors } = await import('../../server/runs/executor.ts');
  const { config } = await import('../../server/config.ts');
  const { hashToken } = await import('../../server/auth.ts');
  executors.push(...projectExecutors());
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const token = randomUUID();
  await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), editor.id, hashToken(token)]);
  const client = connectReading({ project_id: project, api: address + '/api/v1',
    headers: { cookie: 'ferae_session=' + token, origin: config.publicOrigin } });
  const path = id => '/projects/' + project + '/provenance/' + id;
  const stop = startExecutors(executors);
  const signal = AbortSignal.timeout(30_000);
  try {
    const run = async (tool, kind, input_version_ids) => {
      const job = await client.run({ tool, version: '1', environment: 'local' }, { kind, input_version_ids });
      for await (const event of client.subscribe(job.id, '', signal)) {
        if (event.status === 'succeeded') return client.version(event.result.version_id);
        assert.ok(['queued', 'running'].includes(event.status), JSON.stringify(event));
      }
      assert.fail('no published output');
    };
    const limits = '/projects/' + project + '/constraints';
    const activate = async (check, previous) => {
      const proposed = await api(editor, limits, {
        ...(previous && { constraint_id: previous.constraint_id, expected_revision: previous.revision }),
        rule: { scope: { tool: 'plot_csv' }, check }, title: '核对制图环境', reason: '限定运行环境',
      });
      return api(owner, limits + '/' + proposed.constraint_id + '/review',
        { action: 'approve', revision: proposed.revision, reason: '已核对环境' });
    };
    const environment = await activate({ type: 'environment', values: ['local'] });
    const original = await save(owner, 'csv', 'day,total\nA,12\nB,23');
    const draft = await save(owner, 'draft', '# Author observation');
    const plot = await run('plot_csv', 'svg', [original.id]);
    const note = await run('markdown_note', 'markdown', [draft.id, original.id, plot.id]);
    const manual = await save(owner, 'markdown', '# Manual', { input_version_ids: [plot.id, plot.id] });
    const edit = await save(owner, 'csv', 'day,total\nA,16\nB,29', { artifact_id: original.artifact_id, expected_version_id: original.id });
    const pending = await save(owner, 'csv', 'private', { input_version_ids: [plot.id] }, false);

    await t.test('bounded project walk distinguishes declared inputs, successful executions and version history', async () => {
      const graph = await api(editor, path(original.id));
      assert.equal(graph.version_id, original.id);
      assert.equal(graph.can_write, true);
      assert.equal(graph.scope, 'impact');
      const byId = new Map(graph.nodes.map(node => [node.id, node]));
      assert.equal(byId.size, 5);
      assert.equal(byId.get(draft.id).relation, 'dependency');
      assert.equal(byId.get(original.id).head_id, edit.id);
      assert.equal(byId.get(plot.id).run.id, plot.run_id);
      assert.deepEqual(byId.get(plot.id).checks, [{ constraint_id: environment.constraint_id, revision: environment.revision }]);
      assert.equal(byId.get(plot.id).relation, 'downstream');
      assert.equal(byId.get(note.id).run.environment, 'local');
      assert.deepEqual(byId.get(note.id).stale_input_ids, [original.id, plot.id]);
      assert.deepEqual(byId.get(manual.id).input_version_ids, [plot.id, plot.id]);
      assert.deepEqual(byId.get(manual.id).stale_input_ids, [plot.id]);
      assert.equal(byId.get(manual.id).origin, 'upload');
      assert.equal(byId.get(manual.id).run, null);
      assert.ok(!JSON.stringify(graph).includes(pending.id));
      const history = await api(editor, path(edit.id));
      assert.equal(history.nodes.length, 1);
      assert.equal(history.nodes[0].parent_id, original.id);
      const only = await api(owner, path(plot.id) + '?scope=inputs');
      assert.equal(only.nodes.length, 2);
      assert.equal(only.nodes.find(node => node.id === original.id).relation, 'upstream');
      const exported = manifest(graph, note.id)['@graph'];
      assert.equal(exported.filter(entry => entry['@type'] === 'MediaObject').length, 4);
      assert.equal(exported.filter(entry => entry['@type'] === 'CreateAction').length, 2);
      assert.ok(!JSON.stringify(exported).includes(manual.id));
      assert.ok(!JSON.stringify(exported).includes('Author observation'));
      assert.equal(exported.find(entry => entry['@id'] === 'urn:uuid:' + plot.id).sha256, plot.sha256);
      assert.deepEqual(exported.find(entry => entry['@id'] === 'urn:uuid:' + note.run_id).object,
        note.input_version_ids.map(id => ({ '@id': 'urn:uuid:' + id })));
    });
    await t.test('rerun on an old pin, then replace only one input and retain both original heads', async () => {
      const graph = await api(editor, path(note.id));
      const retry = async (changes, key) => replay(client, project, planReplay(graph, note.id, changes), key, signal, () => {});
      const exact = await retry(new Set(), randomUUID());
      assert.equal(exact.size, 1);
      assert.equal((await client.version(exact.get(note.id))).sha256, note.sha256);
      const attempt = randomUUID();
      const computed = await retry(new Set([original.id]), attempt);
      assert.equal(computed.size, 3);
      assert.deepEqual(await retry(new Set([original.id]), attempt), computed);
      const result = await client.version(computed.get(note.id));
      assert.deepEqual(result.input_version_ids, [draft.id, edit.id, computed.get(plot.id)]);
      assert.notEqual(result.artifact_id, note.artifact_id);
      assert.notEqual((await client.version(computed.get(plot.id))).sha256, plot.sha256);
      assert.equal((await api(owner, '/artifacts/' + note.artifact_id)).id, note.id);
      assert.equal((await api(owner, '/artifacts/' + plot.artifact_id)).id, plot.id);
      assert.deepEqual((await api(editor, path(result.id))).nodes.find(n => n.id === result.id).stale_input_ids, []);
      assert.equal((await api(editor, '/projects/' + project + '/runs')).items.length, 5);
      const prior = process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
      try {
        process.env.FERAE_DISABLED_DOMAIN_PACKAGES = 'csv-charts';
        assert.equal((await api(editor, path(plot.id))).nodes.find(n => n.id === plot.id).sha256, plot.sha256);
        await assert.rejects(retry(new Set([original.id]), randomUUID()), /不可用/);
      } finally {
        if (prior === undefined) delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
        else process.env.FERAE_DISABLED_DOMAIN_PACKAGES = prior;
      }
    });
    await t.test('a new decision blocks replay without changing the original approval record', async () => {
      const graph = await api(editor, path(plot.id));
      await activate({ type: 'forbid', operation: 'execute' }, environment);
      await assert.rejects(replay(client, project, planReplay(graph, plot.id, new Set()), randomUUID(), signal, () => {}),
        { status: 422, code: 'constraint_violation' });
      const selected = (await api(editor, path(plot.id))).nodes.find(row => row.id === plot.id);
      assert.deepEqual(selected.checks, [{ constraint_id: environment.constraint_id, revision: environment.revision }]);
    });
    await t.test('a broad downstream fanout cannot silently yield an incomplete manifest', async () => {
      const root = await save(owner, 'draft', 'Broad fanout');
      await db.query(`WITH additions AS (
        INSERT INTO work_artifacts (id,project_id,kind,head_id)
        SELECT gen_random_uuid(),$1,'draft',gen_random_uuid() FROM generate_series(1,512)
        RETURNING id,head_id
      )
      INSERT INTO work_versions(id,artifact_id,author_id,input_ids,byte_size,sha256,sealed_at)
        SELECT head_id,id,$2,ARRAY[$3::uuid],0,encode(sha256(''::bytea),'hex'),now() FROM additions`,
        [project, owner.id, root.id]);
      const tooLarge = await api(owner, path(root.id), undefined, 413);
      assert.equal(tooLarge.error.code, 'provenance_too_large');
      assert.equal((await api(owner, path(root.id) + '?scope=inputs')).nodes.length, 1);
    });
    await t.test('deny drafts, foreign project IDs and malformed cross-project dependencies, observe withdrawal', async () => {
      await api(outsider, path(note.id), undefined, 404);
      await api(owner, path(pending.id), undefined, 404);
      await api(owner, path(original.id) + '?scope=invalid', undefined, 400);
      const foreign = randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'other')",
        [foreign, workspace, owner.id]);
      await api(owner, '/projects/' + foreign + '/provenance/' + note.id, undefined, 404);
      const corrupt = await save(owner, 'draft', 'other', { project_id: foreign });
      await db.query('UPDATE work_versions SET input_ids=$1 WHERE id=$2', [[original.id], corrupt.id]);
      const graph = await api(editor, path(original.id));
      assert.ok(!JSON.stringify(graph).includes(corrupt.id));
      const response = await api(owner, '/projects/' + foreign + '/provenance/' + corrupt.id, undefined, 409);
      assert.ok(!JSON.stringify(response).includes(original.id));
      await db.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, editor.id]);
      assert.equal((await api(editor, path(plot.id))).can_write, false);
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, editor.id]);
      await api(editor, path(plot.id), undefined, 404);
      await assert.rejects(client.version(plot.id), { status: 404 });
    });
  } finally {
    await stop();
  }
});
