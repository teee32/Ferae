import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { z } from 'zod';
import { Engine } from '../../server/workbench/engine.js';
import { Store, type Workspace } from '../../server/workbench/store.js';
import { LocalEnvironment, Fault } from '../../server/workbench/environment.js';
import { chatProvider } from '../../server/workbench/provider.js';
import { sequence, tool, type Extension, type Provider } from '../../server/workbench/sdk.js';
import { extensions } from '../../server/workbench/registry.js';

function setup(t: TestContext, extra: Extension[] = [], provider?: Provider) {
  const store = new Store(':memory:');
  const space = store.open('author', store.create('author', 'sample').id);
  const session = space.session('one').id;
  const engine = new Engine({
    extensions: [...extensions, ...extra],
    provider,
    environments: ['local'],
    host: new LocalEnvironment(),
  });
  t.after(async () => {
    await engine.close();
    store.db.close();
  });
  return { space, session, engine };
}
async function finish(space: Workspace, id: string) {
  const signal = AbortSignal.timeout(20000);
  while (['running', 'queued'].includes(space.task(id).status)) await delay(10, null, { signal });
  return space.task(id);
}
const goal = 'continue';
const file = { name: 'chapter.md', media: 'text/markdown', base: null, content: 'original' };
const create = (data: string) => ({ name: 'note.md', media: 'text/markdown', data });
const options = { host: new LocalEnvironment(), environments: ['local'] };

test('model calls the allowed tool over HTTP, receives the pinned edit and cannot reflect its credential', async (t) => {
  const key = randomUUID();
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(req.headers.authorization, 'Bearer ' + key);
    assert.equal(req.url, '/v1/chat/completions');
    assert.deepEqual(
      body.tools.map((tool: { function: { name: string } }) => tool.function.name),
      ['read_text'],
    );
    const last = body.messages.at(-1);
    let message;
    if (last.role === 'tool') {
      assert.equal(last.tool_call_id, 'turn');
      seen.push(JSON.parse(last.content).observation);
      message = { content: 'ok' };
    } else if (last.content.includes('reflect')) message = { content: key };
    else
      message = {
        content: null,
        tool_calls: [
          {
            id: 'turn',
            function: {
              name: last.content.includes('forbid') ? 'design_rc' : 'read_text',
              arguments: JSON.stringify({
                name: 'chapter.md',
                ...(last.content.includes('invalid') ? { secret: true } : {}),
              }),
            },
          },
        ],
      };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { space, session, engine } = setup(
    t,
    [],
    chatProvider('http://127.0.0.1:' + address.port + '/v1', 'fixture', key),
  );
  const first = engine.edit(space, file);
  const edited = engine.edit(space, { ...file, base: first.id, content: 'new dialogue' });
  const extra = engine.edit(space, { ...file, name: 'notes.md', content: 'unused' });
  const request = { session, tools: ['read_text'], template: 'agent', inputs: [extra.id, edited.id], goal };
  const done = await finish(space, engine.submit(space, request).id);
  assert.equal(done.models, 2);
  assert.equal(done.answer, 'ok');
  assert.deepEqual(seen, ['new dialogue']);
  assert.deepEqual(done.steps[0].inputs, [edited.id]);
  const events = space.events(done.id, 0);
  assert.deepEqual(events.find((e) => e.kind === 'tool_started')?.detail.inputs, request.inputs);
  assert.deepEqual(
    events.filter((e) => e.kind === 'input_read').map((e) => e.detail.version),
    [edited.id],
  );
  for (const [goal, reason] of [
    ['reflect', 'invalid_model_output'],
    ['forbid', 'tool_denied'],
    ['invalid', 'arguments_invalid'],
    ['budget', 'budget_exhausted'],
  ]) {
    const task = await finish(space, engine.submit(space, { ...request, goal, budget: { models: 1 } }).id);
    assert.equal(task.reason, reason);
    assert(!JSON.stringify([task, space.events(task.id, 0)]).includes(key));
  }
  assert(!JSON.stringify(space.events(done.id, 0)).includes('new dialogue'));
  assert(!space.heads()['circuit.json']);
});

test('preserve the manual edit during a delayed result, cancellation, and revoked access', async (t) => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const build = tool({
    name: 'build',
    description: 'blocked tool',
    schema: z.strictObject({}),
    reads: [file.name],
    writes: ['note.md'],
    async run(ctx) {
      const content = ctx.read(file.name).toString();
      started.resolve();
      await release.promise;
      return { summary: 'built', validation: 'pending', files: [create(content)] };
    },
  });
  const { space, session, engine } = setup(t, [
    { id: 'race', tools: [build], templates: [sequence('race', 'build', 'build')] },
  ]);
  const input = engine.edit(space, file);
  const body = { session, template: 'race', tools: ['build'], inputs: [input.id], goal };
  engine.membership(space, 'editor', true);
  const editor = space.store.open('editor', space.id);
  const pending = engine.submit(space, body);
  const cancel = engine.submit(space, body);
  const revoked = engine.submit(editor, body);
  await started.promise;
  await delay(20);
  engine.cancel(space, cancel.id);
  engine.membership(space, 'editor', false);
  const newer = engine.edit(space, { ...file, base: input.id, content: 'do not overwrite' });
  release.resolve();
  assert.equal((await finish(space, pending.id)).reason, 'version_conflict');
  assert.equal((await finish(space, cancel.id)).status, 'cancelled');
  assert.equal((await finish(space, revoked.id)).reason, 'access_revoked');
  assert.deepEqual(space.heads(), { [file.name]: newer.id });
  assert.throws(() => engine.resume(space, cancel.id), { code: 'version_conflict' });
  assert.throws(() => editor.authorize());
});

test('an open workspace handle cannot outlive revocation and a later grant', async (t) => {
  const { space, session, engine } = setup(t);
  const original = engine.edit(space, file);
  engine.membership(space, 'guest', true);
  const guest = space.store.open('guest', space.id);
  assert.equal(guest.read(original.id).toString(), file.content);
  engine.membership(space, 'guest', false);
  assert.throws(() => guest.read(original.id));
  engine.membership(space, 'guest', true);
  const next = space.store.open('guest', space.id);
  assert.notEqual(guest.grantId, next.grantId);
  const waiting = await finish(space, engine.submit(space, {
    goal, session, template: 'outline', tools: ['outline_endings'], inputs: [original.id],
  }).id);
  const before = space.history();
  const stale = { code: 'access_revoked' };
  for (const action of [
    () => guest.read(original.id), () => guest.history(), () => guest.sessions(),
    () => guest.session('stale'), () => guest.task(waiting.id), () => guest.events(waiting.id, 0),
    () => engine.cancel(guest, waiting.id), () => engine.review(guest, waiting.id, null),
    () => engine.review(guest, waiting.id, waiting.steps[0].outputs[0]),
    () => engine.restore(guest, original.id, original.id),
    () => engine.edit(guest, { ...file, base: original.id, content: 'stale' }),
  ]) assert.throws(action, stale);
  assert.deepEqual(space.history(), before);
  assert.equal(space.sessions().length, 1);
  assert.equal(space.task(waiting.id).status, 'waiting');
  assert.ok(engine.review(next, waiting.id, waiting.steps[0].outputs[0]).accepted);
});

test('waiting proposals are siblings and stale acceptance cannot replace later prose', async (t) => {
  const { space, session, engine } = setup(t);
  const rev = engine.edit(space, file);
  const req = { session, template: 'outline', tools: ['outline_endings'], inputs: [rev.id], goal };
  const task = await finish(space, engine.submit(space, req).id);
  assert.equal(task.status, 'waiting');
  assert.equal(task.steps[0].validation, 'human');
  for (const id of task.steps[0].outputs) assert.equal(space.revision(id).parent, rev.id);
  const edited = engine.edit(space, { ...file, base: rev.id, content: 'new prose' });
  assert.throws(() => engine.review(space, task.id, task.steps[0].outputs[0]), { code: 'version_conflict' });
  engine.review(space, task.id, null);
  const old = await finish(space, engine.submit(space, req).id);
  assert.throws(() => engine.review(space, old.id, old.steps[0].outputs[0]), { code: 'restore_required' });
  assert.equal(space.heads()[file.name], edited.id);
  const restored = engine.restore(space, rev.id, edited.id);
  assert.equal(restored.parent, edited.id);
  assert.equal(space.read(restored.id).toString(), file.content);
  assert.equal(space.read(edited.id).toString(), 'new prose');
});

test('restart after a failed external step: resume keeps the previous step and its pinned output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'resume-'));
  const path = join(dir, 'db.sqlite');
  let calls = 0,
    attempts = 0;
  const prepare = tool({
    name: 'prepare',
    description: 'prepare',
    schema: z.strictObject({}),
    reads: [],
    writes: ['note.md'],
    async run() {
      calls++;
      return { summary: 'prepared', validation: 'pending', files: [create('prepared')] };
    },
  });
  const fail = tool({
    name: 'attempt',
    description: 'attempt',
    schema: z.strictObject({}),
    reads: ['note.md'],
    writes: [],
    async run(ctx) {
      if (!attempts++) throw new Fault('program_unavailable');
      return { summary: ctx.read('note.md').toString(), validation: 'passed', files: [] };
    },
  });
  const extension = {
    id: 'testing',
    tools: [prepare, fail],
    templates: [sequence('both', 'do both', 'prepare', 'attempt')],
  };
  let store = new Store(path);
  const id = store.create('owner', 'test').id;
  let space = store.open('owner', id);
  let engine = new Engine({ ...options, extensions: [extension] });
  t.after(async () => {
    await engine.close();
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const req = { session: space.session('demo').id, goal, template: 'both', tools: ['prepare', 'attempt'] };
  const previous = await finish(space, engine.submit(space, req).id);
  assert.equal(previous.reason, 'program_unavailable');
  await engine.close();
  store.db.close();
  store = new Store(path);
  space = store.open('owner', id);
  engine = new Engine({ ...options, extensions: [{ ...extension, version: '2' }] });
  assert.throws(() => engine.resume(space, previous.id), { code: 'plan_changed' });
  engine = new Engine({ ...options, extensions: [extension] });
  engine.resume(space, previous.id);
  assert.throws(() => engine.resume(space, previous.id), { code: 'not_resumable' });
  const done = await finish(space, previous.id);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.steps[1].summary, 'prepared');
  assert.deepEqual(done.steps[1].inputs, previous.steps[0].outputs);
  assert.equal(calls, 1);
  assert.equal(attempts, 2);
  assert.equal(space.events(done.id, 0).filter((e) => e.kind === 'resumed').length, 1);
});

test('expired leases become interrupted without automatic replay or late publication', async (t) => {
  const { space, engine, session } = setup(t);
  const task = engine.submit(space, { session, template: 'design', tools: ['design_rc'], goal: '1kHz' });
  space.store.db.prepare('UPDATE tasks SET until_ms=0 WHERE id=?').run(task.id);
  space.store.recover();
  await delay(30);
  assert.equal(space.task(task.id).status, 'interrupted');
  assert.equal(space.history().length, 0);
  engine.resume(space, task.id);
  assert.equal((await finish(space, task.id)).status, 'succeeded');
});

test('manifest rejects executable checks and secrets; exports replay across fresh workspaces', async (t) => {
  const { engine, session, space } = setup(t);
  const m = { name: 'environment.json', media: 'application/json', base: null };
  for (const unsafe of [
    { key: 'secret' },
    { command: 'invalid' },
    { verify: 'shell' },
    { version: 'token' },
  ]) {
    const content = JSON.stringify({ format: 1, tools: [{ tool: 'node', verify: 'version', ...unsafe }] });
    assert.throws(() => engine.edit(space, { ...m, content }), { code: 'invalid_manifest' });
  }
  assert.equal(space.history().length, 0);
  const proposal = await finish(
    space,
    engine.submit(space, { session, template: 'configure', tools: ['plan_environment'], goal: 'node' }).id,
  );
  const accepted = engine.review(space, proposal.id, proposal.steps[0].outputs[0]).accepted!;
  const second = space.store.open('author', space.store.create('author', 'destination').id);
  const input = engine.edit(second, { ...m, content: space.read(accepted).toString() });
  assert.equal(input.hash, space.revision(accepted).hash);
  const verified = await finish(
    second,
    engine.submit(second, {
      session: second.session('verify').id,
      template: 'verify',
      tools: ['verify_environment'],
      goal: 'verify',
      inputs: [input.id],
    }).id,
  );
  assert.equal(verified.steps[0].validation, 'passed');
  const locked = second.read(verified.pins['environment.lock.json']).toString();
  assert.equal(JSON.parse(locked).tools[0].version, process.versions.node);
  const pinned = engine.edit(space, { ...m, base: accepted, content: locked });
  const replay = await finish(
    space,
    engine.submit(space, {
      session,
      goal,
      template: 'verify',
      tools: ['verify_environment'],
      inputs: [pinned.id],
    }).id,
  );
  assert.equal(replay.steps[0].validation, 'passed');
  assert.match(verified.answer!, /node \d+\.\d+\.\d+/);
});

test('deadline fences a provider that ignores cancellation and never publishes its late response', async (t) => {
  const turn = Promise.withResolvers<string>();
  const { space, session, engine } = setup(t, [], {
    id: 'delayed',
    generate: () => turn.promise,
    decide: async () => ({ text: '', calls: [] }),
  });
  const cast = engine.edit(space, { ...file, name: 'characters.md' });
  const task = engine.submit(space, {
    session,
    goal,
    template: 'draft',
    tools: ['draft_chapter'],
    inputs: [cast.id],
    budget: { seconds: 1 },
  });
  const done = await finish(space, task.id);
  assert.equal(done.reason, 'budget_exhausted');
  turn.resolve('too late');
  await delay(10);
  assert.equal(space.history().length, 1);
  assert.equal(space.events(task.id, 0).at(-1)?.kind, 'failed');
});

test('a real external run can be cancelled, and step outputs roll back together', async (t) => {
  const wait = tool({
    name: 'pause',
    description: 'long command',
    schema: z.strictObject({}),
    reads: [],
    writes: [],
    requires: ['node'],
    async run(ctx) {
      await ctx.execute({
        program: 'node',
        args: ['-e', 'setInterval(()=>{},5000)'],
        inputs: {},
        outputs: [],
      });
      return { validation: 'passed', summary: 'unexpected', files: [] };
    },
  });
  const bad = tool({
    name: 'write_invalid',
    description: 'rollback',
    schema: z.strictObject({}),
    reads: [],
    writes: ['note.md', 'other.bin'],
    async run() {
      return {
        validation: 'pending',
        summary: 'large',
        files: [
          create('ignore'),
          { name: 'other.bin', media: 'application/octet-stream', data: new Uint8Array(8 * 1024 * 1024 + 1) },
        ],
      };
    },
  });
  const { space, engine, session } = setup(t, [
    {
      id: 'cancel',
      tools: [wait, bad],
      templates: [sequence('pause', goal, 'pause'), sequence('large', goal, 'write_invalid')],
    },
  ]);
  // Hold the real host at the submission boundary. Before it acknowledges
  // the run, observers must not be told to query the new execution ID.
  const host = engine.options.host;
  const forward = host.submit.bind(host);
  const gate = Promise.withResolvers<void>();
  let pending: string | undefined;
  host.submit = async (environment, request) => {
    pending = request.id;
    await gate.promise;
    return forward(environment, request);
  };
  const task = engine.submit(space, { session, goal, template: 'pause', tools: ['pause'] });
  const signal = AbortSignal.timeout(5000);
  try {
    while (!pending) await delay(10, undefined, { signal });
    const events = space.events(task.id, 0).filter((event) => event.detail.run === pending);
    assert.deepEqual(events.map((event) => event.kind), ['execution_started']);
  } finally {
    gate.resolve();
  }
  let id: string | undefined;
  while (!id) {
    await delay(10, undefined, { signal });
    id = space.events(task.id, 0).find((e) => e.kind === 'execution_submitted')?.detail.run as
      string | undefined;
  }
  assert.equal(id, pending);
  assert.deepEqual(
    space.events(task.id, 0).filter((event) => event.detail.run === id).map((event) => event.kind),
    ['execution_started', 'execution_submitted'],
  );
  assert.equal(await host.status('local', id), 'running');
  engine.cancel(space, task.id);
  while ((await host.status('local', id)) === 'running') await delay(10, undefined, { signal });
  assert.equal(await host.status('local', id), 'cancelled');
  const large = await finish(
    space,
    engine.submit(space, { session, goal, template: 'large', tools: ['write_invalid'] }).id,
  );
  assert.equal(large.reason, 'file_too_large');
  assert.equal(large.steps.length, 0);
  assert.equal(space.history().length, 0);
});

test('the writing prompt carries the edited manuscript and cast; prompt echoes never become proposals', async (t) => {
  const prompts: string[] = [];
  let outputs = ['他收起了车票。', '门外，有钥匙转动的声音。'];
  const provider: Provider = {
    id: 'writing',
    async generate(prompt) {
      prompts.push(prompt);
      return outputs.shift()!;
    },
    async decide() {
      throw Error();
    },
  };
  const { space, engine, session } = setup(t, [], provider);
  const draft = engine.edit(space, file);
  const body = '车已经开走了。\n\n“我改签了，周五去秦岭。”';
  const edited = engine.edit(space, { ...file, base: draft.id, content: body });
  const cast = engine.edit(space, { ...file, name: 'characters.md', content: '阿文是列车员。' });
  const request = {
    session,
    template: 'endings',
    goal,
    tools: ['suggest_endings'],
    inputs: [edited.id, cast.id],
  };
  const task = await finish(space, engine.submit(space, request).id);
  assert.equal(task.status, 'waiting');
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert(prompt.includes(body));
    assert(prompt.includes('阿文是列车员。'));
    assert(!prompt.includes('original'));
  }
  for (const id of task.steps[0].outputs)
    assert(
      space
        .read(id)
        .toString()
        .startsWith(body + '\n\n'),
    );
  for (const response of [body + '\n重复', '作者要求：重复', '车门又打开了。\n'.repeat(3), '']) {
    outputs = ['第一种结尾。', response];
    const failed = await finish(space, engine.submit(space, request).id);
    assert.equal(failed.reason, 'invalid_continuation');
    assert(!space.history().some((r) => r.task === failed.id));
    assert.equal(space.heads()['chapter.md'], edited.id);
  }
});

test('Markdown continuations preserve BOM and CRLF and refuse invalid UTF-8 bytes', async (t) => {
  const { space, engine, session } = setup(t);
  const bytes = Buffer.from('\uFEFF正文\r\n\r\n“保留这一行。”\r\n');
  const initial = engine.edit(space, { ...file, encoding: 'base64', content: bytes.toString('base64') });
  const task = await finish(
    space,
    engine.submit(space, {
      session,
      goal,
      template: 'outline',
      tools: ['outline_endings'],
      inputs: [initial.id],
    }).id,
  );
  assert.equal(task.status, 'waiting');
  for (const id of task.steps[0].outputs) assert.deepEqual(space.read(id).subarray(0, bytes.length), bytes);
  assert.throws(
    () => engine.edit(space, { ...file, base: initial.id, encoding: 'base64', content: '/w==' }),
    { code: 'invalid_utf8' },
  );
  assert.deepEqual(space.read(space.heads()[file.name]), bytes);
});
