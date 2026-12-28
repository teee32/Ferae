#!/usr/bin/env node
// Linux, Node 24, PostgreSQL 17 + vector + pg_trgm, pre-verified local binaries.
// taskset -c 1 node --import tsx scripts/verify-memory-models.mjs "$MODEL_DIR"
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { disposable } from './fixtures/memory-bench-cluster.mjs';
import { startModels } from './fixtures/memory-model-llama.mjs';

const report = (event, data) => console.log(JSON.stringify({ event, ...data }));
const outputLimit = 256;

async function configure(lab, socket) {
  const { client } = await import('./fixtures/memory-upgrade-client.mjs');
  const { createRecoveryEnvelope, encryptProviderSecret, randomKey } = await import('../sdk/client/src/crypto/vault.ts');
  const admin = client(socket), member = client(socket);
  const owner = await admin.register({ name: 'Reviewer', bootstrap_token: process.env.BOOTSTRAP_TOKEN });
  const invite = await admin.post('/invitations', { role: 'member' });
  const reader = await member.register({ name: 'Reader', invitation_token: invite.token });
  const project = await admin.post('/projects', { title: 'Thermal study', visibility: 'private' });
  lab.project_id = project.id;
  await admin.post('/projects/' + project.id + '/members', { user_id: reader.user.id, role: 'editor' });
  const scope = 'workspace', key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, owner.user.id);
  const vault = await admin.post('/vaults', { name: 'On-device', scope, envelopes: [envelope] });
  for (const purpose of ['chat', 'embedding']) {
    const endpoint = lab[purpose];
    const binding = { protocol: 'openai', base_url: endpoint.origin + '/v1', model: endpoint.model, purpose };
    // The local servers require no secret. A real temporary execution grant,
    // independent of each user's memory consent, is still mandatory.
    const secret = await encryptProviderSecret(key, '', binding);
    const profile = await admin.post('/providers', { ...binding, name: purpose, vault_id: vault.id, scope, secret });
    const grant = await admin.post('/providers/' + profile.id + '/grants', { mode: 'temporary', api_key: '' });
    assert.equal(grant.revision_id, profile.revision_id);
    Object.assign(endpoint, { purpose, provider_id: profile.id, revision_id: profile.revision_id, grant_id: grant.id });
  }
  key.fill(0);
  async function actor(api, identity, name) {
    await api.put('/providers/' + lab.chat.provider_id + '/capabilities', {
      revision_id: lab.chat.revision_id, context_window: lab.chat.ctx, max_output_tokens: outputLimit,
    });
    assert.equal((await api.get('/memory/settings')).enabled, false);
    return { api, name, id: identity.user.id, async signInAgain() {
      await this.api.post('/auth/logout');
      this.api = client(socket);
      assert.equal((await this.api.login(identity.device)).user.id, this.id);
    } };
  }
  lab.a = await actor(member, reader, 'A');
  lab.b = await actor(admin, owner, 'B');
}

// Every model request must have exactly one new provider receipt under the
// correct grant, actor, project and (for chat) worker job. No IDs are printed.
function audit(lab) {
  const seen = new Set();
  for (const model of [lab.chat, lab.embedding]) model.total = { calls: 0, prompt: 0, generated: 0 };
  lab.receipt = async (actor, endpoint, job = null) => {
    const { input, output } = lab.wire.take(endpoint);
    const { items } = await actor.api.get('/usage');
    const fresh = items.filter(row => !seen.has(row.id));
    assert.equal(fresh.length, 1);
    const [row] = fresh;
    assert.equal(row.user_id, actor.id);
    assert.equal(row.project_id, lab.project_id);
    assert.equal(row.job_id, job);
    assert.equal(row.status, 'success');
    for (const k of ['model', 'purpose', 'grant_id', 'revision_id', 'provider_id']) assert.equal(row[k], endpoint[k]);
    assert.equal(row.input_tokens, output.usage.prompt_tokens);
    assert.equal(row.output_tokens, job ? output.usage.completion_tokens : null);
    seen.add(row.id);
    endpoint.total.calls++;
    endpoint.total.prompt += row.input_tokens;
    endpoint.total.generated += row.output_tokens ?? 0;
    return { input, output, prompt: row.input_tokens, generated: row.output_tokens, ms: row.latency_ms };
  };
  return async () => {
    assert.equal(lab.wire.count(), 0);
    assert.equal((await lab.db.query('SELECT count(*)::int AS n FROM model_usage')).rows[0].n, seen.size);
    for (const endpoint of [lab.chat, lab.embedding]) {
      const runtime = await endpoint.counters();
      report('totals', { model: endpoint.model, receipts: endpoint.total, runtime });
      assert.equal(runtime.generated, endpoint.total.generated);
      assert.equal(runtime.prompt, endpoint.total.prompt);
    }
  };
}

async function run({ disk }) {
  await using cleanup = new AsyncDisposableStack();
  const models = await startModels(resolve(process.argv[2]), cleanup);
  Object.assign(process.env, {
    MODEL_ALLOWED_ORIGINS: [models.chat.origin, models.embedding.origin].join(','),
    BOOTSTRAP_TOKEN: randomBytes(32).toString('base64url'), PUBLIC_ORIGIN: 'http://localhost',
    WEBAUTHN_RP_ID: 'localhost', DATABASE_POOL_SIZE: '6', FERAE_AGENT_CONCURRENCY: '1',
    FERAE_PROCESSING_SLOTS: '1', FERAE_BATCH_SLOTS: '1',
  });
  const { db, migrate } = await import('../server/db.ts');
  cleanup.defer(() => db.end());
  await migrate();
  const { rows: [versions] } = await db.query(`SELECT current_setting('server_version') AS postgres,
    (SELECT extversion FROM pg_extension WHERE extname='vector') AS vector,
    (SELECT max(name) FROM schema_migrations) AS migration`);
  report('environment', { node: process.version, ...versions, files: models.files });
  const { createApp } = await import('../server/app.ts');
  const app = await createApp({ logger: false, agentWorker: true, executorWorker: false });
  cleanup.defer(() => app.close());
  const socket = join(process.env.TMPDIR, 'api.sock');
  // Unix peers have no IP. One synthetic loopback bucket for rate limiting.
  app.server.on('connection', peer => Object.defineProperty(peer, 'remoteAddress', { value: '127.0.0.1' }));
  await app.listen({ path: socket });
  const lab = { ...models, db, outputLimit, report };
  const finish = audit(lab);
  await configure(lab, socket);
  const { chatStudy, vectorStudy } = await import('./fixtures/memory-model-study.mjs');
  await vectorStudy(lab);
  await chatStudy(lab);
  await finish();
  const bytes = disk();
  assert.ok(bytes < 500_000_000);
  return bytes;
}

try {
  if (process.argv.length !== 3 || !process.argv[2])
    throw Object.assign(new Error('Specify the directory of verified local artifacts'), { code: 'LOCAL_MODEL_DIR_REQUIRED' });
  if (availableParallelism() !== 1)
    throw Object.assign(new Error('Pin to one CPU with taskset'), { code: 'SINGLE_CPU_REQUIRED' });
  const bytes = await disposable(run, true);
  report('complete', { temporary_bytes_before_cleanup: bytes });
} catch (error) {
  // Never emit raw assertion values, command lines, stack text or request data.
  const frames = Array.from(error.stack?.matchAll(/([a-z-]*memory-model[a-z-]*\.mjs:\d+:\d+)/gu) ?? [], match => match[1]);
  const http = error.message?.match(/returned \d{3} [A-Za-z0-9_]+$/u)?.[0];
  console.error('Memory model verification failed', error.name, error.code, http ?? '', frames);
  process.exitCode = 1;
}
