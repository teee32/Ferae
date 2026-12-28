import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

test('a member draft cannot follow a shared provider to a new endpoint or revision', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const calls: { path: string; model: string; prompt: string }[] = [];
  // Protocol fixture only. Both URLs are allowed, authorized and reachable.
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const prompt = Buffer.concat(chunks).toString();
    const { model } = JSON.parse(prompt);
    calls.push({ path: req.url!, model, prompt });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'receipt', object: 'chat.completion', model, created: 1,
      choices: [{ index: 0, message: { role: 'assistant', content: 'received' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const origin = 'http://127.0.0.1:' + addr.port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  const { db, app, owner, member } = await fixture(t, { agentWorker: true });
  const admin = client(app, owner);
  const { user } = await admin.request('GET', 'auth/me');
  const { id: project_id } = await client(app, member).request('POST', 'projects', { title: 'Revision draft' }, 201);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { agents } = connectReading({ project_id, api, headers: member });
  const key = randomKey();
  t.after(() => { key.fill(0); });
  const token = 'grant-' + randomUUID();
  const { id: vault_id } = await admin.request('POST', 'vaults', { name: 'Shared', scope: 'workspace',
    envelopes: [(await createRecoveryEnvelope(key, user.id)).envelope] }, 201);
  async function profile(label: string) {
    const binding = { protocol: 'openai' as const, purpose: 'chat' as const,
      model: 'fixture-' + label, base_url: origin + '/' + label + '/v1' };
    return { vault_id, ...binding, scope: 'workspace', name: 'Same label', secret: await encryptProviderSecret(key, token, binding) };
  }
  const old = await admin.request('POST', 'providers', await profile('original'), 201);
  const path = 'providers/' + old.id;
  const authorize = () => admin.request('POST', path + '/grants', { mode: 'full', api_key: token }, 201);
  await authorize();
  const [choice] = (await agents.options()).models;
  assert.equal(choice.revision_id, old.revision_id);
  assert.ok(!JSON.stringify(choice).includes(token));
  const task = { key: 'check', goal: 'Only the chosen model may read this', kind: 'model' as const,
    provider_id: choice.id, expected_provider_revision_id: choice.revision_id };
  const spec = { goal: 'Queued before revision', tasks: [{ ...task, approval: true }] };
  const idempotency = randomUUID();
  const queued = await agents.start(spec, idempotency);
  assert.equal(queued.status, 'waiting_approval');

  const changed = await app.inject({ method: 'PATCH', url: '/api/v1/' + path, headers: owner,
    payload: { ...await profile('replacement'), revision_id: choice.revision_id } });
  assert.equal(changed.statusCode, 200);
  await authorize();
  const [next] = (await agents.options()).models;
  assert.equal(next.id, choice.id);
  assert.equal(next.name, choice.name);
  assert.notEqual(next.revision_id, choice.revision_id);
  const conflict = { status: 409, code: 'provider_revision_changed' };
  const updated = { ...task, goal: 'Reviewed new model', expected_provider_revision_id: next.revision_id };
  await assert.rejects(agents.start({ goal: 'Stale draft', tasks: [task] }), conflict);
  await assert.rejects(agents.start({ goal: 'Stale proposal', mode: 'dynamic',
    tasks: [{ ...updated, kind: 'plan', key: 'planner' }], agents: [task] }), conflict);
  await assert.rejects(agents.act(queued.id, { action: 'add', revision: queued.revision, task: { ...task, key: 'late' } }), conflict);
  assert.equal((await agents.start(spec, idempotency)).id, queued.id);
  assert.equal((await agents.show(queued.id)).revision, queued.revision);
  assert.equal((await agents.list()).items.length, 1);
  assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE queue=$1', ['agent'])).rowCount, 1);
  assert.equal(calls.length, 0);

  // Authorization still exists for the previously pinned original endpoint.
  const finish = (id: string) => until(() => agents.show(id), group => group.status !== 'running');
  await agents.act(queued.id, { action: 'approve', task_key: task.key, revision: queued.revision });
  const first = await finish(queued.id);
  assert.equal(first.status, 'succeeded', first.tasks[0].error_code ?? '');
  assert.equal(first.tasks[0].provider_revision_id, choice.revision_id);
  const last = await finish((await agents.start({ goal: 'New choice', tasks: [updated] })).id);
  assert.equal(last.status, 'succeeded');
  assert.equal(last.tasks[0].provider_revision_id, next.revision_id);
  assert.deepEqual(calls.map(c => [c.path, c.model]), [
    ['/original/v1/chat/completions', 'fixture-original'],
    ['/replacement/v1/chat/completions', 'fixture-replacement'],
  ]);
  assert.ok(!calls[1].prompt.includes(task.goal));
});
