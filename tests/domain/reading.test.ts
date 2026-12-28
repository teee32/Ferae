import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import type { Executor } from '../../server/runs/executor.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';

// Requires the project artifact API from feat/backend-performance-foundation.
test('Reading browser transport uses authorized, durable versions and run cursors', {
  skip: process.env.VIBE_INTEGRATION_TESTS !== '1',
}, async t => {
  let enabled = true, unbound = '';
  const executor: Executor = {
    tool: 'sdk_character_count', version: '1', environment: 'local', enabled: () => enabled, idempotent: true,
    async lookup() { return { status: 'missing' }; },
    async cancel() {},
    async submit(request) {
      // The adapter receives a copy, not the dispatcher's private allowlist
      // or the provenance that will be committed with the result.
      request.input.input_version_ids.push(unbound);
      await assert.rejects(request.describe(unbound), { code: 'input_forbidden' });
      await assert.rejects(Array.fromAsync(request.read(unbound)), { code: 'input_forbidden' });
      const input = [];
      for await (const part of request.read(request.input.input_version_ids[0])) input.push(part);
      if (held) await held;
      const output = Buffer.from(JSON.stringify({ characters: Array.from(Buffer.concat(input).toString()).length }));
      return {
        status: 'succeeded', content: { byte_size: output.length, sha256: createHash('sha256').update(output).digest('hex') },
        bytes: (async function* () { yield output; })(),
      };
    },
  };
  let held: Promise<void> | undefined;
  const { owner, member, app, db, workspace } = await fixture(t, { executors: [executor] });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const project_id = randomUUID(), other = randomUUID();
  const account = async (role: string) => (await db.query('SELECT id FROM users WHERE workspace_id=$1 AND role=$2', [workspace, role])).rows[0].id;
  for (const id of [project_id, other]) {
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'SDK')", [id, workspace, await account('owner')]);
  }
  const editor = await account('member');
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project_id, editor]);
  const sdk = connectReading({ api, project_id, headers: member });
  assert.equal((await sdk.project()).id, project_id);
  const key = randomUUID();
  const first = await sdk.save({ kind: 'markdown' }, '第一章', key);
  assert.deepEqual(await sdk.head(first.artifact_id.toUpperCase()), first);
  assert.equal((await sdk.save({ kind: 'markdown' }, '第一章', key)).id, first.id);
  const sameProject = connectReading({ api, project_id: project_id.toUpperCase(), headers: member });
  assert.equal((await sameProject.version(first.id.toUpperCase())).id, first.id);
  assert.equal((await sameProject.save({ kind: 'markdown' }, '第一章', key)).id, first.id);
  const second = await sdk.commit(first, '第二章');
  unbound = second.id;
  assert.equal(second.artifact_id, first.artifact_id);
  await assert.rejects(sdk.commit(first, 'stale'), { code: 'version_conflict' });
  assert.deepEqual(await sdk.head(first.artifact_id), second);
  const outside = connectReading({ api, project_id: other, headers: owner });
  await assert.rejects(outside.download(first.id), { status: 404 });
  await assert.rejects(outside.head(first.artifact_id), { status: 404 });
  const binding = (await sdk.catalog()).items.find(i => i.tool === executor.tool)!;
  const input = { kind: 'stats', input_version_ids: [first.id] };
  await assert.rejects(outside.run(binding, input), { status: 404 });
  const action = randomUUID();
  const run = await sdk.run(binding, input, action);
  assert.equal((await sdk.run(binding, input, action)).id, run.id);
  const events = await Array.fromAsync(sdk.subscribe(run.id, '', AbortSignal.timeout(30000)));
  const done = events.at(-1)!;
  assert.equal(done.status, 'succeeded');
  assert.deepEqual((await sdk.version(done.result!.version_id)).input_version_ids, [first.id]);
  assert.equal((await Array.fromAsync(sdk.subscribe(run.id, done.event_cursor))).at(-1)?.id, run.id);
  assert.equal(Buffer.from(await sdk.download(done.result!.version_id)).toString(), '{"characters":3}');
  // A completed run keeps its original outcome even if cancellation arrives late.
  const receipt = await sameProject.cancel(run.id.toUpperCase());
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.kind, 'external_run');
  assert.equal(receipt.project_id, project_id);
  assert.equal(receipt.id, run.id);
  assert.equal(receipt.document_id, null);
  // The cancellation endpoint returns a Job. A finished run must retain
  // its original terminal state even if another client asks to cancel it.
  const finished = await sdk.cancel(run.id);
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.project_id, project_id);
  assert.equal(finished.id, run.id);
  assert.ok(finished.result);
  const release = Promise.withResolvers<void>();
  held = release.promise;
  try {
    const otherRun = await sdk.run(binding, input);
    for (let i = 0; i < 2; i++) {
      const receipt = await sdk.cancel(otherRun.id);
      assert.equal(receipt.id, otherRun.id);
      assert.equal(receipt.kind, 'external_run');
      assert.equal(receipt.project_id, project_id);
      assert.equal(receipt.status, 'cancelled');
      assert.equal(receipt.result, null);
      assert.equal(receipt.provider_id, null);
      assert.equal(receipt.document_id, null);
    }
    assert.equal((await sdk.task(otherRun.id)).status, 'cancelled');
  } finally {
    release.resolve();
    held = undefined;
  }
  enabled = false;
  await assert.rejects(sdk.run(binding, input), { code: 'tool_unavailable' });
  assert.equal(Buffer.from(await sdk.download(first.id)).toString(), '第一章');
  assert.ok((await sdk.artifacts()).items.some(item => item.head_id === second.id));
  await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project_id, editor]);
  await assert.rejects(sdk.download(first.id), { status: 404 });
  await assert.rejects(sdk.head(first.artifact_id), { status: 404 });
  await assert.rejects(sdk.task(run.id), { status: 404 });
});

test('Reading cancel and subscription keep the selected run when the host returns a different receipt', async t => {
  const id = randomUUID(), project_id = randomUUID();
  const sdk = connectReading({ project_id });
  const selected = { id, project_id };
  const other = { ...selected, id: randomUUID() };
  let task = other, posts = 0;
  let job = { ...selected, kind: 'external_run' };
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit) => {
    if (path === '/api/v1/runs/' + id) return Response.json(task);
    if (path === '/api/v1/runs/' + id + '/events') {
      return new Response('event: run\ndata: ' + JSON.stringify(other) + '\n\n');
    }
    assert.equal(path, '/api/v1/jobs/' + id + '/cancel');
    assert.equal(options.method, 'POST');
    posts++;
    return Response.json(job);
  });
  const mismatch = { code: 'run_receipt_mismatch' };
  await assert.rejects(sdk.cancel(id), mismatch);
  assert.equal(posts, 0);
  task = selected;
  for (const change of [{ kind: 'workflow' }, { project_id: randomUUID() }, { id: other.id }]) {
    job = { ...selected, kind: 'external_run', ...change };
    await assert.rejects(sdk.cancel(id), mismatch);
  }
  assert.equal(posts, 3);
  await assert.rejects(Array.fromAsync(sdk.subscribe(id)), mismatch);
});
