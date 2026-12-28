import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { disposable } from './memory-bench-cluster.mjs';

const report = (event, data) => console.log(JSON.stringify({ event, ...data }));

async function setup(socket, endpoints, { title, persona, outputLimit }) {
  const { client } = await import('./memory-upgrade-client.mjs');
  const { createRecoveryEnvelope, encryptProviderSecret, randomKey } = await import('../../sdk/client/src/crypto/vault.ts');
  const api = client(socket);
  const { user } = await api.register({ name: 'Reviewer', bootstrap_token: process.env.BOOTSTRAP_TOKEN });
  const { id: project_id } = await api.post('/projects', { title, visibility: 'private' });
  const audience = { project_id };
  if (persona) {
    const agent = await api.post('/memory/agents', {
      name: 'Analyst', role: 'reader', template_key: 'research', template_version: '1',
    });
    audience.agent_id = agent.id;
  }
  const scope = 'workspace', key = randomKey();
  try {
    const { envelope } = await createRecoveryEnvelope(key, user.id);
    const vault = await api.post('/vaults', { name: 'Local models', scope, envelopes: [envelope] });
    for (const endpoint of endpoints) {
      const { origin, model, ctx } = endpoint;
      const binding = { protocol: 'openai', base_url: origin + '/v1', model, purpose: 'chat' };
      // The offline servers are keyless. Use real encrypted profiles and
      // separate execution grants before granting any memory consent.
      const secret = await encryptProviderSecret(key, '', binding);
      const profile = await api.post('/providers', { ...binding, name: model, vault_id: vault.id, scope, secret });
      const grant = await api.post('/providers/' + profile.id + '/grants', { mode: 'temporary', api_key: '' });
      assert.equal(grant.revision_id, profile.revision_id);
      await api.put('/providers/' + profile.id + '/capabilities', {
        revision_id: profile.revision_id, context_window: ctx, max_output_tokens: outputLimit,
      });
      Object.assign(endpoint, { provider_id: profile.id, revision_id: profile.revision_id, grant_id: grant.id,
        totals: { calls: 0, prompt: 0, generated: 0 } });
    }
  } finally { key.fill(0); }
  for (const field of ['origin', 'model', 'provider_id', 'revision_id', 'grant_id'])
    assert.equal(new Set(endpoints.map(item => item[field])).size, endpoints.length);
  return { api, user_id: user.id, scope: audience };
}

export async function waitFor(read, expected = 'succeeded') {
  const deadline = Date.now() + 125_000;
  while (Date.now() < deadline) {
    const data = await read();
    if (data.status === expected) return data;
    assert.ok(['queued', 'running'].includes(data.status));
    await delay(150);
  }
  assert.fail('Timed out waiting for the worker');
}

async function auditReceipt(lab, endpoint, task, usage) {
  const { db, api, user_id, scope: { project_id, agent_id } } = lab;
  const { provider_id, revision_id, grant_id, model } = endpoint;
  const id = task.run_id;
  const ledger = (await api.get('/usage')).items.filter(row => row.job_id === id);
  assert.equal(ledger.length, 1);
  const [row] = ledger;
  const expected = { user_id, project_id, model, provider_id, revision_id, grant_id, status: 'success', purpose: 'chat',
    input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens };
  for (const [field, value] of Object.entries(expected)) assert.equal(row[field], value);
  assert.equal(task.charged.model_calls, 1);
  assert.equal(task.charged.input_tokens, row.input_tokens);
  assert.equal(task.charged.output_tokens, row.output_tokens);
  const grant = await db.query(`SELECT FROM execution_grants WHERE id=$1 AND revision_id=$2 AND created_by=$3
    AND mode='temporary' AND revoked_at IS NULL`, [grant_id, revision_id, user_id]);
  assert.equal(grant.rowCount, 1);
  const uses = '/memory/uses/agent_job/' + id;
  const { items } = await api.get(uses);
  const { rows } = await db.query(`SELECT item_id AS id,version,relation,reason,tokens,position FROM memory_uses
    WHERE target_kind='agent_job' AND target_id=$1 AND user_id=$2 AND project_id=$3 AND agent_id IS NOT DISTINCT FROM $4
    AND provider_revision_id=$5 ORDER BY position`, [id, user_id, project_id, agent_id, revision_id]);
  assert.deepEqual(items, rows);
  endpoint.totals.calls++;
  endpoint.totals.prompt += row.input_tokens;
  endpoint.totals.generated += row.output_tokens;
  return { uses, items, prompt: row.input_tokens, generated: row.output_tokens, ms: row.latency_ms };
}

export async function readTurn(lab, endpoint, task) {
  const { wire, outputLimit } = lab;
  const { input, output } = wire.take(endpoint);
  const { uses, items, ...usage } = await auditReceipt(lab, endpoint, task, output.usage);
  assert.equal(output.choices[0].finish_reason, 'stop');
  assert.equal(task.result.text, output.choices[0].message.content);
  assert.deepEqual(Object.keys(input).sort(), ['max_tokens', 'messages', 'model']);
  assert.equal(input.max_tokens, outputLimit);
  const roles = input.messages.map(message => message.role);
  assert.deepEqual(roles, ['system', 'user']);
  const answer = task.result.text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}/giu, '[source]');
  return { uses, items, usage, input, roles, answer };
}

export async function checkCounters({ db, wire, endpoints }) {
  assert.equal(wire.count(), 0);
  const { rows: [row] } = await db.query('SELECT count(*)::int AS calls FROM model_usage');
  assert.equal(row.calls, endpoints.reduce((n, endpoint) => n + endpoint.totals.calls, 0));
  for (const endpoint of endpoints) {
    const { prompt, generated } = endpoint.totals;
    assert.deepEqual(await endpoint.counters(), { prompt, generated });
  }
}

async function run({ disk }, options) {
  await using cleanup = new AsyncDisposableStack();
  const { files, wire, ...models } = await options.launch(resolve(process.argv[2]), cleanup);
  const endpoints = Object.values(models);
  Object.assign(process.env, {
    MODEL_ALLOWED_ORIGINS: endpoints.map(endpoint => endpoint.origin).join(','),
    BOOTSTRAP_TOKEN: randomBytes(32).toString('base64url'), PUBLIC_ORIGIN: 'http://localhost',
    WEBAUTHN_RP_ID: 'localhost', DATABASE_POOL_SIZE: '6', FERAE_AGENT_CONCURRENCY: '1',
    FERAE_PROCESSING_SLOTS: '1', FERAE_BATCH_SLOTS: '1',
  });
  const { db, migrate } = await import('../../server/db.ts');
  cleanup.defer(() => db.end());
  await migrate();
  const { rows: [versions] } = await db.query(`SELECT current_setting('server_version') AS postgres,
    (SELECT extversion FROM pg_extension WHERE extname='vector') AS vector,
    (SELECT max(name) FROM schema_migrations) AS migration`);
  report('environment', { node: process.version, ...versions, files });
  const { createApp } = await import('../../server/app.ts');
  const app = await createApp({ logger: false, agentWorker: true, executorWorker: false });
  cleanup.defer(() => app.close());
  const socket = join(process.env.TMPDIR, 'study.sock');
  // Give the Unix socket one loopback rate-limit bucket.
  app.server.on('connection', peer => Object.defineProperty(peer, 'remoteAddress', { value: '127.0.0.1' }));
  await app.listen({ path: socket });
  const account = await setup(socket, endpoints, options);
  const lab = { ...account, db, endpoints, wire, outputLimit: options.outputLimit, report };
  await options.study(lab);
  await checkCounters(lab);
  for (const endpoint of endpoints) report('totals', {
    model: endpoint.model, receipts: endpoint.totals, runtime: await endpoint.counters(),
  });
  const bytes = disk();
  assert.ok(bytes < 500_000_000);
  return bytes;
}

export async function runStudy(options) {
  try {
    if (process.argv.length !== 3 || !process.argv[2])
      throw Object.assign(new Error('Specify the verified local models directory'), { code: 'LOCAL_MODEL_DIR_REQUIRED' });
    if (availableParallelism() !== 1)
      throw Object.assign(new Error('Pin to one CPU with taskset'), { code: 'SINGLE_CPU_REQUIRED' });
    report('complete', { temporary_bytes_before_cleanup: await disposable(context => run(context, options), true) });
  } catch (error) {
    // Suppress assertion operands, request parameters and raw stack traces.
    const frames = Array.from(error.stack?.matchAll(/([a-z-]*memory-(?:model|switch|lessons)[a-z-]*\.mjs:\d+:\d+)/gu), m => m[1]);
    const http = error.message?.match(/returned \d{3} [A-Za-z0-9_]+$/u)?.[0];
    console.error('Memory model study failed', error.name, error.code, http ?? '', frames);
    process.exitCode = 1;
  }
}
