import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createWorkbench } from '../../server/workbench/http.js';
import { extensions } from '../../server/workbench/registry.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';

const tokens = { owner: randomUUID(), editor: randomUUID() };
function boot(database = ':memory:', enabled = extensions) {
  const app = createWorkbench({
    database,
    tokens,
    extensions: enabled,
    environments: ['local'],
    host: new LocalEnvironment(),
  });
  async function request(path: string, body?: object, status = 200, token = tokens.owner, raw = false) {
    const res = await app.inject({
      url: '/api/v1' + path,
      method: body ? 'POST' : 'GET',
      payload: body,
      headers: { authorization: 'Bearer ' + token },
    });
    assert.equal(res.statusCode, status, res.body);
    return raw ? res.body : res.json();
  }
  return { app, request };
}

test('grant and revoke cover old URLs, sessions, artifacts, events and cross-project references', async (t) => {
  const { app, request } = boot();
  t.after(() => app.close());
  const title = { title: 'test' };
  const path = '/workspaces/' + (await request('/workspaces', title)).id;
  const other = '/workspaces/' + (await request('/workspaces', title)).id;
  await request(path, undefined, 401, randomUUID());
  await request(path, undefined, 404, tokens.editor);
  await request(path + '/access', { actor: 'editor', allow: true });
  const session = (await request(path + '/sessions', title, 200, tokens.editor)).id;
  const file = { name: 'chapter.md', media: 'text/markdown', base: null, content: '一\n二\n' };
  const rev = await request(path + '/versions', file);
  await request(path + '/versions', file, 409);
  const edit = await request(path + '/versions', { ...file, base: rev.id, content: '一\n三\n' });
  assert.equal(edit.artifactId, rev.artifactId);
  const version = '/versions/' + edit.id;
  const diff = await request(path + '/versions/' + rev.id + '/diff/' + edit.id);
  assert.equal(diff.lines.at(-1).value, '三\n');
  await request(other + version, undefined, 404);
  const body = { session, goal: '继续', template: 'outline', tools: ['outline_endings'], inputs: [edit.id] };
  await request(other + '/tasks', { ...body, session: (await request(other + '/sessions', title)).id }, 404);
  const task = await request(path + '/tasks', body, 200, tokens.editor);
  const events = path + '/tasks/' + task.id + '/events';
  const log = await request(events, undefined, 200, tokens.editor, true);
  assert.match(log, /waiting/);
  const first = Number(log.match(/^id: (\d+)/)[1]);
  const after = await request(events + '?after=' + first, undefined, 200, tokens.editor, true);
  assert(!after.includes('queued'));
  await request(path + '/access', { actor: 'editor', allow: false });
  for (const url of [path, path + version, path + version + '/content', events])
    await request(url, undefined, 404, tokens.editor);
  await request(path + '/sessions', title, 404, tokens.editor);
  assert.equal((await request(path + '/tasks/' + task.id)).status, 'cancelled');
});

test('restoring history never promotes a proposal, even after review', async (t) => {
  const { app, request } = boot();
  t.after(() => app.close());
  const title = { title: 'History' };
  const path = '/workspaces/' + (await request('/workspaces', title)).id;
  const session = (await request(path + '/sessions', title)).id;
  const file = { name: 'chapter.md', media: 'text/markdown', base: null, content: '开头' };
  const input = await request(path + '/versions', file);
  const task = await request(path + '/tasks', {
    session, goal: '写结尾', template: 'outline', tools: ['outline_endings'], inputs: [input.id],
  });
  const url = path + '/tasks/' + task.id;
  await request(url + '/events', undefined, 200, tokens.owner, true);
  const [one, two] = (await request(url)).steps[0].outputs;
  const restore = (id: string) => path + '/versions/' + id + '/restore';
  const before = await request(path);
  assert.equal((await request(restore(one), { base: input.id }, 409)).error, 'review_required');
  assert.deepEqual(await request(path), before);
  const { accepted } = await request(url + '/review', { choice: one });
  assert.ok(accepted && accepted !== one);
  for (const candidate of [one, two]) {
    assert.equal((await request(restore(candidate), { base: accepted }, 409)).error, 'review_required');
  }
  const original = await request(restore(input.id), { base: accepted });
  const reviewed = await request(restore(accepted), { base: original.id });
  assert.equal(reviewed.origin, 'restore');
  assert.equal(reviewed.parent, original.id);
  assert.deepEqual(reviewed.sources, [accepted]);
  assert.equal(reviewed.hash, (await request(path + '/versions/' + one)).hash);
});

test('disabled extension preserves immutable exports and sessions after reopen', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'test.sqlite');
  const { app, request } = boot(db);
  const title = { title: 'reopen' };
  const path = '/workspaces/' + (await request('/workspaces', title)).id;
  const session = (await request(path + '/sessions', title)).id;
  const body = { session, template: 'design', goal: '1 kHz', tools: ['design_rc'] };
  const id = (await request(path + '/tasks', body)).id;
  await request(path + '/tasks/' + id + '/events', undefined, 200, tokens.owner, true);
  const version = (await request(path)).heads['circuit.json'];
  const content = path + '/versions/' + version + '/content';
  const bytes = await request(content, undefined, 200, tokens.owner, true);
  await app.close();
  const next = boot(db, []);
  t.after(() => next.app.close());
  assert.equal(await next.request(content, undefined, 200, tokens.owner, true), bytes);
  assert.equal(
    (await next.request(path + '/tasks/' + id + '/continue', body, 409)).error,
    'extension_unavailable',
  );
});

test('portable graph validation accepts edges only and never starts a task', async t => {
  const { app, request } = boot();
  t.after(() => app.close());
  const route = '/agent-graphs/validate';
  const graph = { tasks: [{ key: 'review', depends_on: ['a', 'b'], share_from: ['b'] }, { key: 'a' }, { key: 'b' }] };
  await request(route, graph, 401, randomUUID());
  assert.deepEqual(await request(route, graph), { layers: [['a', 'b'], ['review']], depth: 2, count: 3 });
  assert.equal((await request(route, { tasks: [{ key: 'x', depends_on: ['x'] }] }, 400)).error, 'dependency_cycle');
  assert.equal((await request(route, { tasks: [{ key: 'x', share_from: ['y'] }, { key: 'y' }] }, 400)).error, 'context_forbidden');
  await request(route, { tasks: [{ key: 'x', provider_id: randomUUID() }] }, 400);
  assert.deepEqual(await request('/workspaces'), []);
});
