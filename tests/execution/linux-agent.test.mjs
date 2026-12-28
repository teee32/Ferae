import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sampleBeam } from '../../domain-sdk/engineering.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';
import { personalHost } from './linux-agent-host.mjs';

const root = process.env.FERAE_TEST_LINUX_AGENT_ROOT;
const skip = process.env.FERAE_INTEGRATION_TESTS !== '1' || !root;

async function external(origin, token) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const sdk = new Client({ name: 'beam-mcp', version: '1' }, {
    capabilities: {}, logger: {}, inputRequired: { autoFulfill: false },
  });
  await sdk.connect(new StreamableHTTPClientTransport(new URL('/api/v1/external/mcp', origin), {
    requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error' },
  }));
  return {
    close: () => sdk.close(),
    async call(name, args = {}, error) {
      const result = await sdk.callTool({ name, arguments: args });
      const value = JSON.parse(result.content[0].text);
      assert.equal(Boolean(result.isError), Boolean(error), value.code);
      if (error) assert.equal(value.code, error);
      return value;
    },
  };
}

test('authorized non-root Linux environments through the real private broker, SSH and MCP', { skip }, async t => {
  const executors = [];
  // Start the worker one claim at a time so the test controls exactly where
  // the SSH channel fails and when a client loses its permission.
  const { db, app, project, owner, editor, api, save } = await capabilityProject(t, { executors });
  const { processRun, startExecutors } = await import('../../server/runs/executor.ts');
  const { readRun } = await import('../../server/runs/store.ts');
  const { linuxBeamExecutor } = await import('../../server/external/linux-beam.ts');
  const { installBeam } = await import('../../server/engineering/beam.ts');
  const { digest } = await import('../../server/research/text.ts');
  installBeam();
  const port = Number(process.env.FERAE_TEST_LINUX_HTTP_PORT || 47241);
  assert.ok(Number.isInteger(port) && port > 1024 && port < 65536);
  const origin = await app.listen({ host: '127.0.0.1', port });
  const base = '/projects/' + project;
  const rules = base + '/constraints', clients = base + '/external-clients';
  const rule = await api(editor, rules, { title: '梁的质量上限', reason: '实验边界',
    rule: { scope: { kind: 'beam-result' }, check: { type: 'quantity', field: 'mass',
      from: { source: 'result', validator: 'beam-v1' }, comparison: 'max', limit: { value: 3000, unit: 'g' } } } });
  await api(owner, rules + '/' + rule.constraint_id + '/review', {
    revision: rule.revision, action: 'approve', reason: '按解析解核对',
  });
  const original = await save(owner, 'beam-model', sampleBeam);
  const oversized = await save(owner, 'beam-model', { ...sampleBeam, width_mm: 46 });
  const unlisted = await save(owner, 'beam-model', sampleBeam);
  const binding = { user_id: owner.id, project_id: project };
  const read = id => readRun(owner, id);
  const count = async id => Number((await db.query('SELECT count(*) FROM work_versions WHERE run_id=$1', [id])).rows[0].count);
  const revoke = id => api(owner, clients + '/' + id, undefined, 200, {}, 'DELETE');

  for (const connection of ['local', 'ssh']) await t.test(connection + ' workspace', async t => {
    const environmentId = randomUUID();
    const fixture = await personalHost(root, connection, owner.id, environmentId);
    t.after(fixture.close);
    const { host } = fixture;
    let enabled = true;
    const options = { binding, host, environmentId, connection, runtime: 'workspace', enabled: () => enabled };
    const executor = linuxBeamExecutor(options);
    executors.push(executor);
    t.after(() => { assert.equal(executors.pop(), executor); });
    await fixture.connect(executor.version);
    const { tool, version, environment } = executor;
    const target = { tool, version, environment };
    const request = (input = original.id) => ({
      ...target, kind: 'beam-result', input_version_ids: [input], idempotency_key: randomUUID(),
    });
    const grant = () => api(owner, clients, { label: '梁分析', scopes: ['run.submit', 'run.read', 'run.cancel', 'file.read'],
      tools: [target], output_kinds: ['beam-result'], version_ids: [original.id, oversized.id],
      expires_at: new Date(Date.now() + 3600000).toISOString() }, 201);
    const identity = await grant();
    const mcp = await external(origin, identity.token);
    t.after(mcp.close);
    const { call } = mcp;
    const pending = async id => {
      const deadline = Date.now() + 30000;
      let job;
      do {
        await delay(250);
        // Recreate the adapter with no in-memory run state to exercise recovery.
        await processRun(linuxBeamExecutor(options));
        job = await read(id);
      } while (Date.now() < deadline && !['succeeded', 'failed', 'cancelled'].includes(job.status));
      return job;
    };
    const waitForCancellation = async id => {
      const stop = startExecutors([executor]);
      try {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          if ((await db.query('SELECT cancel_sent_at FROM executor_runs WHERE job_id=$1', [id])).rows[0].cancel_sent_at) return;
          await delay(200);
        }
        assert.fail('worker cancellation was not acknowledged');
      } finally { await stop(); }
    };
    const verifyRevoked = async (t, id, client) => {
      assert.equal(await processRun(executor), true);
      assert.equal((await read(id)).stage, 'waiting_external');
      await revoke(client.id);
      assert.equal((await pending(id)).error_code, 'access_changed');
      const cancel = t.mock.method(host, 'cancel');
      await waitForCancellation(id);
      assert.ok(cancel.mock.calls.some(c => c.arguments[0] === environment && c.arguments[1] === id));
      assert.equal((await read(id)).error_code, 'access_changed');
      assert.equal(await count(id), 0);
    };

    await t.test('binding and immutable version allowlist precede any program', async () => {
      assert.deepEqual((await call('list_tools')).items, [target]);
      assert.ok(!(await api(editor, '/run-tools?project_id=' + project)).items.some(t => t.environment === environment));
      await call('submit_run', request(unlisted.id), 'external_denied');
      await call('submit_run', { ...request(), environment: randomUUID() }, 'external_denied');
      await call('submit_run', { ...request(), tool: 'python' }, 'external_denied');
      await call('submit_run', { ...request(), kind: 'markdown' }, 'external_denied');
      await assert.rejects(executor.lookup({ ...binding, run_id: randomUUID(), external_id: null,
        signal: new AbortController().signal, user_id: editor.id }), { code: 'access_changed' });
    });

    await t.test('read the pinned model, reconcile by run ID, check recovered bytes and prove one execution', async t => {
      const submit = host.submit.bind(host);
      let sent;
      t.mock.method(host, 'submit', async (id, action) => {
        assert.equal(sent, undefined, 'never submit a second copy after a lost receipt');
        sent = action;
        await submit(id, action);
      });
      const operation = request();
      const [first, replay] = await Promise.all([call('submit_run', operation), call('submit_run', operation)]);
      assert.equal(first.id, replay.id);
      const id = first.id;
      const dir = fixture.runDir(id);
      if (connection === 'ssh') {
        await fixture.loseReceipt(() => processRun(executor));
        assert.equal((await read(id)).status, 'unknown');
        assert.ok(existsSync(dir + '/process.json'));
        await save(owner, 'beam-model', { ...sampleBeam, width_mm: 44 }, {
          artifact_id: original.artifact_id, expected_version_id: original.id,
        });
      } else {
        assert.equal(await processRun(executor), true);
      }
      const finished = await pending(id);
      assert.equal(finished.status, 'succeeded', finished.error_code ?? finished.stage);
      assert.equal(finished.submit_reservations, 1);
      assert.equal((await stat(dir)).uid, process.getuid());
      const result = await call('get_run', { run_id: id });
      const receipt = await call('read_version', { version_id: result.result.version_id });
      const bytes = Buffer.from(receipt.data_base64, 'base64');
      assert.equal(receipt.sha256, digest(bytes));
      const metrics = JSON.parse(bytes);
      assert.ok(Math.abs(metrics.mass_kg - 2.7) < 1e-12);
      assert.ok(Math.abs(metrics.tip_mm - 0.0711658200289) < 1e-9);
      assert.equal(metrics.samples_mm.length, 17);
      assert.equal(await count(id), 1);
      const processId = await readFile(dir + '/process.json', 'utf8');
      await submit(environment, sent);
      assert.equal(await readFile(dir + '/process.json', 'utf8'), processId);
      await assert.rejects(submit(environment, { ...sent, inputs: { ...sent.inputs, 'model.json': Buffer.from('{}') } }),
        { code: 'run_conflict' });
      const tombstone = randomUUID();
      await host.cancel(environment, tombstone);
      await submit(environment, { ...sent, id: tombstone });
      assert.equal(await host.status(environment, tombstone), 'cancelled');
      assert.equal(existsSync(fixture.runDir(tombstone) + '/process.json'), false);
    });

    if (connection === 'local') {
      await t.test('stop a running, test-only process on the actual non-root worker', async () => {
        const id = randomUUID();
        await host.submit(environment, { id, program: 'python', args: ['-I', '-S', '-c', 'import time; time.sleep(60)'],
          inputs: {}, outputs: [] });
        assert.equal(await host.status(environment, id), 'running');
        await host.cancel(environment, id);
        assert.equal(await host.status(environment, id), 'cancelled');
      });
      await t.test('a valid but overweight result fails the current domain policy', async () => {
        const { id } = await call('submit_run', request(oversized.id));
        const failed = await pending(id);
        assert.equal(failed.status, 'failed');
        assert.equal(failed.error_code, 'constraint_violation');
        assert.equal(await count(id), 0);
      });
      await t.test('model substitution during collection cannot be certified as the pinned calculation', async t => {
        const collect = host.collect.bind(host);
        // Semantically identical data and a valid solver response would pass
        // the independent physical check. The actual byte pin must also match.
        const reformatted = Buffer.from(JSON.stringify(sampleBeam, null, 2));
        assert.notEqual(digest(reformatted), original.sha256);
        t.mock.method(host, 'collect', async (...args) => ({ ...await collect(...args), 'model.json': reformatted }));
        const { id } = await call('submit_run', request());
        const failed = await pending(id);
        assert.equal(failed.error_code, 'invalid_output');
        assert.equal(await count(id), 0);
      });
      await t.test('standalone API client uses bounded approval and loses access between dispatch and publication', async t => {
        const client = await api(owner, clients, { label: '独立客户端', version_ids: [original.id],
          scopes: ['run.submit', 'run.read', 'run.cancel', 'file.read', 'approval.request'],
          tools: [target], output_kinds: ['beam-result'], expires_at: new Date(Date.now() + 3600000).toISOString() }, 201);
        const dir = await mkdtemp('work/beam-cli-');
        t.after(() => rm(dir, { recursive: true, force: true }));
        await writeFile(dir + '/credential', client.token, { mode: 0o600 });
        const env = {
          TMPDIR: process.env.TMPDIR, FERAE_ORIGIN: origin, FERAE_EXTERNAL_TOKEN_FILE: dir + '/credential',
          FERAE_ENVIRONMENT: environment, FERAE_TOOL_VERSION: version, FERAE_INPUT_VERSION: original.id,
          FERAE_REQUEST_KEY: randomUUID(),
        };
        const cli = async (...args) => {
          const { stdout, stderr } = await promisify(execFile)(process.execPath,
            ['--import', 'tsx', 'examples/linux-agent/run.ts', ...args], { env });
          assert.ok(!stdout.includes(client.token) && !stderr.includes(client.token));
          return stdout.trim().split('\n').map(line => JSON.parse(line));
        };
        const [catalog] = await cli('list');
        assert.deepEqual(catalog.items, [target]);
        assert.equal(catalog.client_requires_approval, true);
        const [proposal] = await cli('request');
        assert.equal(proposal.status, 'pending');
        await api(owner, base + '/run-approvals/' + proposal.id + '/review', {
          action: 'approve', reason: '限定三次', max_runs: 3, expires_at: new Date(Date.now() + 3600000).toISOString(),
        });
        env.FERAE_APPROVAL_ID = proposal.id;
        const [receipt, job] = await cli('run');
        assert.equal(receipt.idempotency_key, env.FERAE_REQUEST_KEY);
        assert.equal((await pending(job.id)).status, 'succeeded');
        const [snapshot, metrics] = await cli('get', job.id);
        assert.equal(snapshot.result.version_id, metrics.version_id);
        assert.ok(Math.abs(metrics.mass_kg - 2.7) < 1e-12);
        env.FERAE_REQUEST_KEY = randomUUID();
        const [, unused] = await cli('run');
        assert.equal((await cli('cancel', unused.id))[0].status, 'cancelled');
        assert.equal(existsSync(fixture.runDir(unused.id)), false);
        env.FERAE_REQUEST_KEY = randomUUID();
        const [, submitted] = await cli('run');
        await verifyRevoked(t, submitted.id, client.client);
      });
    } else {
      await t.test('revocation after dispatch reaches the bound SSH host without reusing client access', async t => {
        const client = await grant();
        const session = await external(origin, client.token);
        t.after(session.close);
        const { id } = await session.call('submit_run', request());
        await verifyRevoked(t, id, client.client);
      });
    }

    await t.test('cancellation while collecting a successful result prevents late publication', async t => {
      const collect = host.collect.bind(host);
      const { id } = await call('submit_run', request());
      t.mock.method(host, 'collect', async (...args) => {
        const files = await collect(...args);
        assert.equal((await call('cancel_run', { run_id: id })).status, 'cancelled');
        return files;
      });
      assert.equal((await pending(id)).status, 'cancelled');
      assert.equal(await count(id), 0);
      await waitForCancellation(id);
    });

    await t.test('disabled environment and revoked agent both prevent sending the model', async t => {
      const queued = await call('submit_run', request());
      enabled = false;
      assert.equal(await processRun(executor), true);
      assert.equal((await read(queued.id)).error_code, 'tool_unavailable');
      assert.equal(existsSync(fixture.runDir(queued.id)), false);
      enabled = true;
      const caps = host.capabilities.bind(host);
      t.mock.method(host, 'capabilities', async name => {
        const checked = await caps(name);
        await revoke(identity.client.id);
        return checked;
      });
      const { id } = await call('submit_run', request());
      assert.equal(await processRun(executor), true);
      assert.equal((await read(id)).error_code, 'access_changed');
      assert.equal(existsSync(fixture.runDir(id)), false);
      assert.equal(await count(id), 0);
      const response = await fetch(origin + '/api/v1/external/call', {
        method: 'POST', headers: { authorization: 'Bearer ' + identity.token, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'get_run', arguments: { run_id: id } }),
      });
      assert.equal(response.status, 401);
    });
  });
});
