// Explicit opt-in. Verified upstream archive, unmodified CPU inference, real
// Ferae project, execution grant and PostgreSQL. No external model endpoint.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.ts';
import { createRecoveryEnvelope, encryptProviderSecret, randomKey } from '../../sdk/client/src/crypto/vault.ts';
import { fixture } from '../domain/database.ts';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { plannerModel } from '../agents/platform-acceptance-local-runtime.mjs';
import { client } from '../agents/platform-client.ts';
import { upstream } from '../plugins/platform-marketplace-catalog.mjs';

function previewCli(origin, project_id, session, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--import', 'tsx', 'domain-sdk/agent-cli.ts', 'preview-skill'], {
      env: { PATH: process.env.PATH, FERAE_PROJECT_ID: project_id, FERAE_SESSION: session.cookie.slice('ferae_session='.length),
        FERAE_ORIGIN: origin, FERAE_PUBLIC_ORIGIN: session.origin },
    }, (error, out, err) => {
      if (error || err) return reject(new Error('CLI preview failed'));
      try { resolve(JSON.parse(out)); } catch { reject(new Error('Invalid preview')); }
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(input));
  });
}

test('a member approves the original Anthropic skill in another session and Qwen answers from that exact text', async t => {
  for (const name of ['DATABASE_URL', 'DATA_DIR', 'MASTER_KEY', 'BOOTSTRAP_TOKEN', 'MODEL_ALLOWED_ORIGINS']) {
    assert.ok(!process.env[name + '_FILE'], 'Use a clean test environment');
  }
  requireDisposableDatabase();
  const database = new URL(process.env.DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(database.hostname) && !database.search && !database.hash);
  process.env.MASTER_KEY = randomBytes(32).toString('base64');
  const model = await plannerModel(t);
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  const { app, db, owner, member, login } = await fixture(t, { agentWorker: true });
  const origin = await app.listen({ host: '127.0.0.1', port: Number(process.env.FERAE_TEST_READING_PORT || 0) });
  const api = origin + '/api/v1';
  const admin = client(app, owner);
  const { request } = client(app, member);
  const { user } = await request('GET', 'auth/me');
  const { id: project_id } = await request('POST', 'projects', { title: 'Reference check', visibility: 'private' }, 201);
  const { agents } = connectReading({ api, project_id, headers: member });
  const reference = upstream.find(row => row.id === 'brand');
  const pkg = await admin.request('POST', 'plugin-catalog/brand/preview', { sha256: reference.sha256 }, 201);
  assert.equal(pkg.source.sha256, reference.sha256);
  assert.equal(pkg.compatibility.level, 'direct');
  const path = 'plugins/' + (await admin.request('POST', 'plugins', { package_id: pkg.id }, 201)).id;
  const active = await admin.enable(path, { version: 1, skills: ['brand-guidelines'] });
  const [option] = (await agents.options()).skills;
  assert.equal(option.name, 'brand-guidelines');
  assert.equal(option.package_id, pkg.id);
  const preview = await agents.previewSkill(option);
  assert.match(preview.text, /Anthropic Brand Styling/);
  const referenceColor = /Orange: .(#[a-f0-9]{6})/i.exec(preview.text)?.[1];
  assert.match(referenceColor, /^#[a-f0-9]{6}$/i);
  assert.deepEqual(await previewCli(origin, project_id, member, option), preview);
  const key = randomKey();
  const { envelope } = await createRecoveryEnvelope(key, user.id);
  const vault = await request('POST', 'vaults', { name: 'Local', scope: 'personal', envelopes: [envelope] }, 201);
  const binding = { protocol: 'openai', base_url: model.origin + '/v1', model: model.model, purpose: 'chat' };
  const secret = await encryptProviderSecret(key, model.token, binding);
  const provider = await request('POST', 'providers',
    { vault_id: vault.id, name: model.model, scope: 'personal', ...binding, secret }, 201);
  const grant = await request('POST', 'providers/' + provider.id + '/grants', { mode: 'temporary', api_key: model.token }, 201);
  const goal = 'Read the selected style guide. What is the hexadecimal value of Orange, the primary accent color? Return just that one color code including the leading #.';
  const body = { goal, tasks: [{ goal, key: 'reference', kind: 'model', provider_id: provider.id,
    skill: preview.selection, approval: true, output_kind: 'txt',
    budget: { model_calls: 1, tool_calls: 1, input_tokens: 8192, output_tokens: 40, wall_seconds: 120 } }] };
  const idempotency = randomUUID();
  const pending = await agents.start(body, idempotency);
  assert.equal(pending.status, 'waiting_approval');
  const fresh = connectReading({ api, project_id, headers: await login(user.id) });
  const confirmed = await fresh.agents.show(pending.id);
  assert.deepEqual(await fresh.agents.previewSkill(confirmed.tasks[0].skill), preview);
  assert.equal(model.calls.length, 0);
  await fresh.agents.act(pending.id, { revision: confirmed.revision, action: 'approve', task_key: 'reference' });
  const events = [];
  for await (const event of agents.watch(pending.id, pending.event_cursor, AbortSignal.timeout(130_000))) {
    events.push(event);
  }
  const done = await agents.show(pending.id);
  assert.ok(events.some(e => e.kind === 'dispatched' && e.task_key === 'reference'));
  assert.equal(events.at(-1)?.cursor, done.event_cursor);
  const [task] = done.tasks;
  assert.equal(done.status, 'succeeded', task.error_code || task.status);
  const { items } = await fresh.agents.steps(done.id, task.run_id);
  assert.deepEqual(items.map(row => row.tool), ['model', 'skill.load']);
  assert.equal(items[1].output.sha256, preview.selection.sha256);
  assert.equal(items[1].output.bytes, Buffer.byteLength(preview.text));
  assert.equal((await agents.start(body, idempotency)).id, done.id);
  assert.equal(model.calls.length, 1);
  const wire = JSON.parse(Buffer.concat(model.calls[0].request));
  const bytes = Buffer.concat(model.calls[0].response);
  const raw = JSON.parse(bytes);
  assert.equal(wire.tools, undefined);
  assert.equal(JSON.parse(wire.messages[1].content).skill, preview.text);
  assert.equal(raw.choices[0].message.content.trim(), task.result.text.trim());
  const { prompt, generated } = await model.counters();
  assert.equal(prompt, task.usage.input_tokens);
  assert.equal(generated, task.usage.output_tokens);
  assert.equal(task.usage.tool_calls, 1);
  assert.equal(task.usage.model_calls, 1);
  const usage = await db.query('SELECT * FROM model_usage WHERE job_id=$1 AND grant_id=$2', [task.run_id, grant.id]);
  assert.equal(usage.rowCount, 1);
  assert.equal(usage.rows[0].input_tokens, prompt);
  assert.equal(usage.rows[0].output_tokens, generated);
  assert.ok(!JSON.stringify([done, items, preview, wire]).includes(model.token));
  await admin.request('POST', path + '/disable', { version: active.version });
  await assert.rejects(agents.start(body), { code: 'plugin_not_enabled' });
  const output = Buffer.from(await fresh.download(task.result.version_id)).toString();
  assert.equal(output, task.result.text);
  t.diagnostic(JSON.stringify({ model: model.model, source: reference.commit, package_digest: pkg.digest,
    text: preview.selection.sha256, events: events.length, prompt, generated, latency_ms: usage.rows[0].latency_ms,
    receipt: createHash('sha256').update(bytes).digest('hex'), colors: output.match(/#[a-f0-9]{6}/ig) }));
  // Compare to the reviewed package. Neither the expected code nor the
  // adjacent colors enter the question, an output grammar or the server.
  assert.deepEqual(output.toLowerCase().match(/#[a-f0-9]{6}/g), [referenceColor.toLowerCase()]);
});
