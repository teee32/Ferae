import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { connect } from '../../domain-sdk/client.js';
import { agentCalls } from '../../domain-sdk/harness.js';
import { demo } from '../../examples/agent-harness/demo.js';
import { specimenLab } from '../../examples/agent-harness/specimen.js';
import { Engine } from '../../server/workbench/engine.js';
import { Store } from '../../server/workbench/store.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';
import { syntax } from '../../server/workbench/examples/syntax.js';
import { context } from '../../server/workbench/extensions/context.js';
import { writing } from '../../server/workbench/extensions/writing.js';
import { createWorkbench } from '../../server/workbench/http.js';
import { chatProvider } from '../../server/workbench/provider.js';

test('old and new clients share the same HTTP host, direct model traffic and pinned tool loop', async t => {
  const key = randomUUID();
  const failures: unknown[] = [];
  let turns = 0;
  // Explicit protocol fixture. The agent must retrieve the actual input through
  // read_text. No preloaded file content or expected answer in the fixture.
  const model = createServer(async (req, res) => {
    try {
      turns++;
      assert.equal(req.headers.authorization, 'Bearer ' + key);
      const chunks: Buffer[] = [];
      for await (const bytes of req) chunks.push(bytes);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.model, 'fixture');
      assert.equal(body.max_tokens, 256);
      assert.equal(body.temperature, 0.25);
      const last = body.messages.at(-1);
      let message;
      if (body.tools) {
        assert.deepEqual(body.tools.map((v: { function: { name: string } }) => v.function.name), ['read_text']);
        message = last.role === 'tool'
          ? { content: JSON.parse(last.content).observation }
          : { content: null, tool_calls: [
              { id: '1', function: { name: 'read_text', arguments: '{"name":"chapter.md"}' } },
            ] };
      } else {
        assert.equal(body.messages.length, 1);
        if (last.content === 'fail') {
          res.writeHead(503);
          res.end();
          return;
        }
        message = { content: 'echo: ' + last.content };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }] }));
    } catch (error) {
      failures.push(error);
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => model.close(() => resolve()));
    assert.deepEqual(failures, []);
  });
  const address = model.address();
  assert(address && typeof address !== 'string');
  const provider = chatProvider('http://127.0.0.1:' + address.port + '/v1', 'fixture', key, {
    maxTokens: 256, temperature: 0.25,
  });
  const token = randomUUID();
  const app = createWorkbench({
    database: ':memory:', provider, extensions: [syntax, context, writing],
    tokens: { writer: token }, host: new LocalEnvironment(), environments: ['local'],
  });
  t.after(() => app.close());
  const api = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/v1';
  const headers = { authorization: 'Bearer ' + token };
  const create = async (path: string) => {
    const result = await app.inject({ method: 'POST', url: '/api/v1' + path, headers, payload: { title: 'demo' } });
    assert.equal(result.statusCode, 200);
    return result.json().id;
  };
  const space = await create('/workspaces');
  const session = await create('/workspaces/' + space + '/sessions');
  const sdk = connect({ api, headers, space, session });
  const calls = agentCalls(sdk);
  const old = await sdk.save({
    name: 'chapter.md', content: randomUUID(), media: 'text/markdown', encoding: 'utf8', base: null,
  });
  const earlier = await sdk.read(old);
  const latest = await sdk.commit(old, 'later');
  assert.equal(await calls.ask('hello'), 'echo: hello');
  assert.equal(turns, 1);
  await assert.rejects(calls.ask('fail'), { code: 'model_failed' });
  assert.equal(turns, 2);
  const agent = await calls.agent('read', { tools: ['read_text'], inputs: [old.id] });
  assert.equal(agent.status, 'succeeded');
  assert.equal(agent.answer, earlier.text);
  assert.deepEqual(agent.steps[0].inputs, [old.id]);
  assert.equal(turns, 4);

  const source = await sdk.save({
    name: 'main.mjs', content: 'export const answer = 42', media: 'text/javascript', encoding: 'utf8', base: null,
  });
  const original = await sdk.start({ template: 'syntax', tools: ['check_javascript'], goal: 'check', inputs: [source.id] });
  const task = await calls.wait(original.id);
  const direct = await calls.tool('check_javascript', [source.id]);
  assert.equal(task.steps[0].validation, 'passed');
  assert.deepEqual(direct.steps[0].inputs, task.steps[0].inputs);
  assert.equal(direct.models, 0);
  assert.equal(turns, 4);
  assert.equal((await calls.wait(original.id)).steps[0].outputs[0], task.steps[0].outputs[0]);
  await assert.rejects(sdk.resume(task.id, { confirmRetry: true }), { code: 'not_resumable' });
  const proposal = await calls.run({
    template: 'outline', tools: ['outline_endings'], goal: 'outline', inputs: [latest.id],
  });
  assert.equal(proposal.status, 'waiting');
  const approved = await sdk.review(proposal.id, proposal.steps[0].outputs[0]);
  assert.equal(approved.status, 'succeeded');
  assert.equal((await sdk.project()).heads['chapter.md'], approved.accepted);
  assert(!JSON.stringify(await sdk.project()).includes(key));
});

test('independent Python application runs without a model, retries only verified precision failures, keeps history',
  async t => {
    if (!(await new LocalEnvironment().capabilities('local')).programs.includes('python'))
      return t.skip('requires Python 3 for the specimen calculation');
    const { engineering, model } = await demo();
    assert.deepEqual(engineering, {
      direct: '30 MPa', first: '33.33333333 MPa', second: '25 MPa', denied: 'validation_failed', programRuns: 4,
    });
    assert.equal(model, null);
  });

test('the specimen app refuses a material change before dispatch and a policy revision before publication', async t => {
  const host = new LocalEnvironment();
  if (!(await host.capabilities('local')).programs.includes('python')) return t.skip('requires Python 3');
  const store = new Store(':memory:');
  const space = store.open('reader', store.create('reader', 'specimens').id);
  const limits = { revision: 1, material: '6061', maxAppliedLoadN: 500, maxStressMPa: 60 };
  const { extension, harness } = specimenLab((id) => id === space.id ? limits : undefined);
  const collect = host.collect.bind(host);
  host.collect = async (environment, id) => {
    const files = await collect(environment, id);
    limits.revision++;
    return files;
  };
  const engine = new Engine({ host, environments: ['local'], extensions: [extension], harness });
  t.after(async () => {
    await engine.close();
    store.db.close();
  });
  const enter = (material: string, base: string | null = null) => engine.edit(space, {
    name: 'specimen.json', media: 'application/json', base, content: JSON.stringify({ areaMm2: 3, material }),
  });
  const first = enter('6061');
  const other = enter('steel', first.id);
  const session = space.session('test').id;
  async function attempt(input: string) {
    const id = engine.submit(space, {
      session, goal: 'check', tools: ['axial_stress'], template: 'measure', inputs: [input],
      parameters: { forceN: 90 },
    }).id;
    const signal = AbortSignal.timeout(5000);
    while (['queued', 'running'].includes(space.task(id).status)) await delay(5, undefined, { signal });
    return space.task(id);
  }
  const refused = await attempt(other.id);
  assert.equal(refused.reason, 'input_constraint');
  assert(!space.events(refused.id, 0).some(e => e.kind === 'execution_started'));
  const invalidated = await attempt(first.id);
  assert.equal(limits.revision, 2);
  assert.equal(invalidated.reason, 'validation_failed');
  assert.equal(invalidated.steps.length, 0);
  assert.deepEqual(space.heads(), { 'specimen.json': other.id });
});

test('the specimen app applies the exact decimal stress boundary and never reports a positive load as zero', async t => {
  const host = new LocalEnvironment();
  if (!(await host.capabilities('local')).programs.includes('python')) return t.skip('requires Python 3');
  const store = new Store(':memory:');
  const space = store.open('reader', store.create('reader', 'decimal loads').id);
  const limits = { revision: 1, material: '6061', maxAppliedLoadN: 500, maxStressMPa: 60 };
  const { extension, harness } = specimenLab(id => id === space.id ? limits : undefined);
  const engine = new Engine({ host, environments: ['local'], extensions: [extension], harness });
  t.after(async () => { await engine.close(); store.db.close(); });
  const session = space.session('measure').id;
  const input = (areaMm2: number) => engine.edit(space, {
    name: 'specimen.json', media: 'application/json', base: space.heads()['specimen.json'] ?? null,
    content: JSON.stringify({ areaMm2, material: '6061' }),
  }).id;
  async function solve(version: string, forceN: number) {
    const { id } = engine.submit(space, {
      session, goal: 'check', tools: ['axial_stress'], template: 'measure', inputs: [version], parameters: { forceN },
    });
    const signal = AbortSignal.timeout(5000);
    while (['queued', 'running'].includes(space.task(id).status)) await delay(5, undefined, { signal });
    return space.task(id);
  }

  const small = input(0.41);
  const atLimit = await solve(small, 24.6);
  assert.equal(atLimit.status, 'succeeded');
  assert.equal(atLimit.answer, '60 MPa');
  assert.deepEqual(atLimit.steps[0]!.inputs, [small]);
  const accepted = space.heads();
  assert.ok(accepted['report.md']);
  // Both cases round to 60 MPa in a report. Only the former is within the rule.
  const over = await solve(small, 24.600000000000005);
  assert.equal(over.reason, 'validation_failed');
  assert.deepEqual(space.heads(), accepted);

  const large = input(1e6);
  for (const [force, answer] of [[0.5, '5e-7 MPa'], [0.001, '1e-9 MPa']] as const) {
    const tiny = await solve(large, force);
    assert.equal(tiny.status, 'succeeded');
    assert.deepEqual(tiny.steps.map(s => s.validation), ['failed', 'passed']);
    assert.deepEqual(tiny.steps[0]!.outputs, []);
    assert.equal(tiny.answer, answer);
  }
  const before = space.heads();
  const unrepresentable = await solve(large, Number.MIN_VALUE);
  assert.equal(unrepresentable.reason, 'numerical_check_failed');
  assert.deepEqual(unrepresentable.steps.map(s => s.outputs), [[], []]);
  assert.deepEqual(space.heads(), before);
});

test('a retained Harness workspace follows its original grant and can restore only published inputs', async t => {
  const store = new Store(':memory:');
  const engine = new Engine({ host: new LocalEnvironment(), environments: ['local'], extensions: [writing] });
  t.after(async () => { await engine.close(); store.db.close(); });
  const owner = store.open('author', store.create('author', 'Editorial').id);
  const session = owner.session('Review').id;
  const draft = engine.edit(owner, { name: 'chapter.md', media: 'text/markdown', content: 'Draft', base: null });
  engine.membership(owner, 'reviewer', true);
  const reviewer = store.open('reviewer', owner.id);
  const { id } = engine.submit(owner, {
    session, template: 'outline', goal: 'continue', tools: ['outline_endings'], inputs: [draft.id],
  });
  const signal = AbortSignal.timeout(10_000);
  while (['queued', 'running'].includes(reviewer.task(id).status)) await delay(10, undefined, { signal });
  const task = reviewer.task(id);
  assert.equal(task.status, 'waiting');
  const proposal = task.steps[0]!.outputs[0]!;
  const reviewed = owner.taskEventDetail(id, 'queued');
  assert.ok(reviewed?.plan);
  assert.deepEqual(reviewer.taskEventDetail(id, 'queued'), reviewed);
  engine.membership(owner, 'reviewer', false);
  assert.throws(() => reviewer.taskEventDetail(id, 'step'), { code: 'not_found' });
  engine.membership(owner, 'reviewer', true);
  for (const access of [
    () => reviewer.read(draft.id), () => reviewer.task(id), () => reviewer.taskEventDetail(id, 'queued'),
    () => reviewer.events(id, 0), () => reviewer.session('Another review'),
  ]) assert.throws(access, { code: 'access_revoked' });
  const reopened = store.open('reviewer', owner.id);
  assert.deepEqual(reopened.taskEventDetail(id, 'queued'), reviewed);
  const accepted = engine.review(owner, id, proposal).accepted!;
  assert.throws(() => store.atomic(() => reopened.write({
    name: draft.name, media: draft.media, data: reopened.read(proposal),
  }, accepted, 'restore', [proposal], null)), { code: 'review_required' });
  const original = engine.restore(reopened, draft.id, accepted);
  const restored = engine.restore(reopened, accepted, original.id);
  assert.deepEqual(reopened.read(restored.id), reopened.read(accepted));
  assert.deepEqual(restored.sources, [accepted]);
});
