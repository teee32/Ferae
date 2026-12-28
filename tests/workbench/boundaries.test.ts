import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { z } from 'zod';
import { createWorkbench } from '../../server/workbench/http.js';
import { sequence, tool, type Harness } from '../../server/workbench/sdk.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';

function client(app: ReturnType<typeof createWorkbench>, owner: string) {
  return async (url: string, body?: object, status = 200, token = owner) => {
    const result = await app.inject({ method: body ? 'POST' : 'GET', url: '/api/v1' + url,
      headers: { authorization: 'Bearer ' + token }, payload: body });
    assert.equal(result.statusCode, status, result.body);
    return result.headers['content-type']?.startsWith('application/json') ? result.json() : result.body;
  };
}

test('Workbench editor, proposals and atomic tool outputs use the same live boundaries', async t => {
  const owner = randomUUID(), editor = randomUUID();
  const path = 'chapter.md', config = 'config.json';
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const rewrite = tool({
    name: 'rewrite', reads: [path], writes: [path], description: 'rewrite', schema: z.strictObject({}),
    async run() {
      return { validation: 'human', summary: 'proposal', files: [
        { name: path, media: 'text/markdown', data: 'Changed.\n\nRevised draft.', proposal: true, independentParagraphs: true },
      ] };
    },
  });
  const replace = tool({
    name: 'replace', reads: [config,path], writes: [path,config], description: 'replace', schema: z.strictObject({}),
    async run({ goal }) {
      if (goal === 'stale') { started.resolve(); await resume.promise; }
      return { validation: 'passed', summary: 'tool', files: [
        { name: path, media: 'text/markdown', data: 'Final.\n\nAutomatic.' },
        { name: config, media: 'application/json', data: '{"voltage":12}' },
      ] };
    },
  });
  const app = createWorkbench({ database: ':memory:', tokens: { owner, editor }, environments: ['local'],
    host: new LocalEnvironment(), extensions: [{ id: 'edits', tools: [rewrite,replace],
      templates: [sequence('writing','',rewrite.name), sequence('config','',replace.name)] }] });
  t.after(() => app.close());
  const request = client(app, owner);
  const root = '/workspaces/' + (await request('/workspaces', { title: 'edit' })).id;
  const session = (await request(root + '/sessions', { title: 'author' })).id;
  const versions = root + '/versions', tasks = root + '/tasks', rules = root + '/edit-boundaries';
  const chapter = await request(versions, { name: path, media: 'text/markdown', content: 'Final.\n\nDraft.', base: null });
  const context = await request(versions + '/' + chapter.id + '/edit-context');
  const task = await request(tasks, { session, goal: 'draft', template: 'writing', tools: ['rewrite'], inputs: [chapter.id] });
  async function settled(id: string) {
    const url = tasks + '/' + id;
    await request(url + '/events');
    return request(url);
  }
  const choice = (await settled(task.id)).steps[0].outputs[0];
  const lock = await request(rules, { revision_id: chapter.id, kind: 'paragraph', object_id: context.objects[1].object_id });
  await request(root + '/access', { actor: 'editor', allow: true });
  await request(rules + '/' + lock.id + '/remove', {}, 403, editor);
  const review = tasks + '/' + task.id + '/review';
  assert.equal((await request(review, { choice }, 409, editor)).error, 'edit_blocked');
  const restore = versions + '/' + choice + '/restore';
  assert.equal((await request(restore, { base: chapter.id }, 409, editor)).error, 'review_required');
  assert.equal((await request(root)).heads[path], chapter.id);
  const diff = await request(versions + '/' + choice + '/edit-diff');
  assert.equal(diff.groups[0].conflicts[0].boundary_id, lock.id);
  assert.equal((await request(review, { choice, groups: [diff.groups[0].id] }, 409, editor)).error, 'edit_blocked');
  assert.equal((await request(tasks + '/' + task.id)).status, 'waiting');
  await request(root + '/access', { actor: 'editor', allow: false });
  await request(versions + '/' + chapter.id + '/edit-context', undefined, 404, editor);
  await request(versions + '/' + choice + '/edit-diff', undefined, 404, editor);
  await request(review, { choice, groups: [diff.groups[1].id] }, 404, editor);
  await request(root + '/access', { actor: 'editor', allow: true });
  const accepted = await request(review, { choice, groups: [diff.groups[1].id] }, 200, editor);
  const read = (id: string) => request(versions + '/' + id + '/content');
  assert.equal(await read(accepted.accepted), 'Final.\n\nRevised draft.');
  await request(restore, { base: accepted.accepted }, 409, owner);
  assert.equal((await request(root)).heads[path], accepted.accepted);
  const board = { name: config, media: 'application/json', content: '{"voltage":5}', base: null };
  const source = await request(versions, board);
  await request(rules, { revision_id: source.id, kind: 'field', object_id: '/voltage' });
  const run = (goal: string) => request(tasks, { session, goal, template: 'config', tools: ['replace'], inputs: [source.id,accepted.accepted] });
  assert.equal((await settled((await run('blocked')).id)).reason, 'edit_blocked');
  assert.equal((await request(root)).heads[path], accepted.accepted);
  const stale = await run('stale');
  await started.promise;
  const later = await request(versions, { ...board, base: source.id, content: '{"voltage":9}' }, 200, editor);
  resume.resolve();
  assert.equal((await settled(stale.id)).reason, 'version_conflict');
  assert.equal((await request(root)).heads[config], later.id);
  assert.equal(await read(later.id), '{"voltage":9}');
  const opaque = await request(versions, { ...board, base: later.id, content: '/wA=', encoding: 'base64' });
  const binaryContext = await request(versions + '/' + opaque.id + '/edit-context');
  assert.deepEqual(binaryContext.objects, [{ kind: 'file', object_id: 'file', start: 0, end: 2 }]);
  assert.equal(binaryContext.boundaries[0].status, 'needs_confirmation');
  const whole = { revision_id: opaque.id, kind: 'file', object_id: 'file' };
  await request(rules, whole);
  assert.equal((await request(rules, whole, 409)).error, 'already_protected');
  const binary = await request(tasks, { session, goal: 'guard binary', template: 'config',
    tools: ['replace'], inputs: [opaque.id, accepted.accepted] });
  assert.equal((await settled(binary.id)).reason, 'edit_blocked');
  assert.equal((await request(root)).heads[config], opaque.id);
  const large = await request(versions, { name: 'long.md', media: 'text/markdown', content: 'x'.repeat(2097153), base: null });
  await request(rules, { ...whole, revision_id: large.id });
  const largeContext = await request(versions + '/' + large.id + '/edit-context');
  assert.equal(largeContext.boundaries[0].status, 'protected');
  assert.deepEqual(largeContext.objects, [{ kind: 'file', object_id: 'file', start: 0, end: 2097153 }]);
});

const original = '原始载荷。\n\n原始结果。';
const complete = '新载荷。\n\n重算后的结果。';

async function proposal(t: TestContext, harness: Harness,
  { data = Buffer.from(complete), reopen }: { data?: Uint8Array; reopen?: Harness } = {}) {
  const owner = randomUUID(), name = 'chapter.md', media = 'text/markdown';
  const revise = tool({
    name: 'revise', description: 'revise', reads: [name], writes: [name], schema: z.strictObject({}),
    async run(ctx) {
      assert.equal(ctx.read(name).toString(), original);
      return { validation: 'human', summary: 'review', files: [
        { name, media, data, proposal: true, independentParagraphs: true },
      ] };
    },
  });
  const directory = reopen && await mkdtemp(join(tmpdir(), 'review-'));
  const database = directory ? join(directory, 'workbench.sqlite') : ':memory:';
  const boot = (policy: Harness) => createWorkbench({ database, tokens: { owner }, host: new LocalEnvironment(),
    environments: ['local'], harness: policy, extensions: [{ id: 'review', tools: [revise],
      templates: [sequence('rewrite', '', revise.name)] }] });
  let app = boot(harness);
  t.after(async () => {
    await app.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  let request = client(app, owner);
  const root = '/workspaces/' + (await request('/workspaces', { title: 'review' })).id;
  const session = (await request(root + '/sessions', { title: 'lab' })).id;
  const versions = root + '/versions/';
  const base = await request(root + '/versions', { name, media, base: null, content: original });
  const task = await request(root + '/tasks', {
    session, goal: 'revise', template: 'rewrite', tools: [revise.name], inputs: [base.id],
  });
  const url = root + '/tasks/' + task.id;
  await request(url + '/events');
  const waiting = await request(url);
  assert.equal(waiting.status, 'waiting', waiting.reason);
  const choice = waiting.steps[0].outputs[0];
  if (reopen) {
    await app.close();
    app = boot(reopen);
    request = client(app, owner);
  }
  const read = (id: string) => request(versions + id + '/content');
  assert.equal(await read(choice), complete);
  const { groups } = await request(versions + choice + '/edit-diff');
  assert.equal(groups.length, 2);
  const review = (ids?: string[], status = 200) => request(url + '/review', { choice, groups: ids }, status);
  return { request, root, base, choice, read, review, first: groups[0].id, second: groups[1].id };
}

test('async validation binds both paragraphs, with live protection even after validation', async t => {
  const checked: string[] = [];
  const { request, root, base, choice, read, review, first, second } = await proposal(t, {
    version: '1',
    async validate(_state, _tool, result) {
      await nextTurn();
      checked.push(Buffer.from(result.files[0].data).toString());
      return checked.at(-1) === complete;
    },
  });
  const before = await request(root);
  for (const id of [first, second])
    assert.equal((await review([id], 409)).error, 'validation_failed');
  const rules = root + '/edit-boundaries';
  const lock = await request(rules, { revision_id: base.id, kind: 'paragraph', object_id: first });
  assert.equal((await review(undefined, 409)).error, 'edit_blocked');
  assert.equal((await review([second, first], 409)).error, 'edit_blocked');
  assert.equal((await review([second], 409)).error, 'validation_failed');
  assert.deepEqual(await request(root), before);
  await request(rules + '/' + lock.id + '/remove', {});
  const accepted = await review([second, first]);
  assert.equal(accepted.status, 'succeeded');
  assert.equal(accepted.choice, choice);
  assert.equal((await request(root)).heads['chapter.md'], accepted.accepted);
  assert.equal(await read(accepted.accepted), complete);
  assert.equal(await read(base.id), original);
  assert.deepEqual(checked, [complete]);
});

test('a harness without validate still permits either independent paragraph', async t => {
  for (const part of ['first', 'second'] as const) {
    const draft = await proposal(t, { version: '1' });
    const accepted = await draft.review([draft[part]]);
    assert.equal(await draft.read(accepted.accepted), part === 'first' ? '新载荷。\n\n原始结果。' : '原始载荷。\n\n重算后的结果。');
  }
});

test('a restart without the validator does not turn a checked proposal into optional parts', async t => {
  const { request, root, read, review, first } = await proposal(t, {
    version: '1', async validate() { return true; },
  }, { reopen: { version: '1' } });
  const before = await request(root);
  assert.equal((await review([first], 409)).error, 'validation_failed');
  assert.deepEqual(await request(root), before);
  assert.equal(await read((await review()).accepted), complete);
});

test('a tool recycling its buffer during async validation cannot replace approved bytes', async t => {
  const buffer = Buffer.from(complete);
  const { read, review } = await proposal(t, {
    version: '1',
    async validate(_state, _tool, result) {
      // The tool still owns the original output buffer while the check awaits evidence.
      await nextTurn();
      buffer.fill(0x78);
      return Buffer.from(result.files[0].data).toString() === complete;
    },
  }, { data: buffer });
  assert.equal(await read((await review()).accepted), complete);
});
