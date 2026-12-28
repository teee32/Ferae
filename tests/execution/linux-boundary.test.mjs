import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LinuxEnvironment } from '../../server/execution/environment.ts';
import { HttpError } from '../../server/errors.ts';
import { db } from '../../server/db.ts';
import { cancelLinuxRun, linuxExecutor, linuxRunEnvironment } from '../../server/execution/runs.ts';
import { DispatchRefused } from '../../server/runs/dispatch-refusal.ts';
import { fixturePort, sshFixturePort } from '../support/loopback-port.mjs';

test('loopback fixtures obtain independent ports and respect an explicit override', async () => {
  await using http = createServer();
  http.listen(fixturePort(), '127.0.0.1');
  await once(http, 'listening');
  const port = await sshFixturePort();
  assert.notEqual(port, http.address().port);
  assert.ok(port > 1024 && port < 65536);
  await using daemon = createServer();
  daemon.listen(port, '127.0.0.1');
  await once(daemon, 'listening');
  assert.equal(await sshFixturePort(String(port)), port);
  assert.equal(daemon.listening, true);
  for (const value of ['0', '22', '65536', 'invalid']) {
    assert.throws(() => fixturePort(value), /unprivileged/);
    await assert.rejects(sshFixturePort(value), /unprivileged/);
  }
});

async function broker(t, respond) {
  const socket = await mkdtemp(join(tmpdir(), 'ferae-send-'));
  const previous = process.env.FERAE_EXECUTION_SOCKET;
  const server = createServer(connection => {
    connection.once('data', data => {
      connection.end(JSON.stringify(respond(JSON.parse(data))));
    });
  });
  t.after(async () => {
    if (previous === undefined) delete process.env.FERAE_EXECUTION_SOCKET;
    else process.env.FERAE_EXECUTION_SOCKET = previous;
    await new Promise(resolve => server.close(resolve));
    await rm(socket, { recursive: true, force: true });
  });
  process.env.FERAE_EXECUTION_SOCKET = join(socket, 'worker.sock');
  await new Promise((resolve, reject) => server.once('error', reject).listen(process.env.FERAE_EXECUTION_SOCKET, resolve));
}

test('Linux authorization follows environment resolution, including every output fetch', async t => {
  const requests = [];
  const file = Buffer.from('first file');
  await broker(t, ({ op, name }) => {
    requests.push(name ?? op);
    return op === 'fetch' ? {
      content: file.toString('base64'), sha256: createHash('sha256').update(file).digest('hex'),
    } : { state: 'succeeded', outputs: ['stdout', 'chart.svg'] };
  });
  const id = randomUUID(), task = randomUUID();
  const binding = { id, owner: randomUUID(), mode: 'workspace', target: 'private', directory: '' };
  const calls = [];
  let permitted = 0;
  const environment = new LinuxEnvironment(async () => {
    calls.push('resolve');
    return binding;
  }, async () => {
    calls.push('check');
    if (permitted-- <= 0) throw new HttpError(403, 'access_changed', 'revoked');
  });
  await assert.rejects(environment.submit(id, {
    id: task, program: 'python', args: [], outputs: ['chart.svg'], inputs: {},
  }), { code: 'access_changed' });
  await assert.rejects(environment.status(id, task), { code: 'access_changed' });
  assert.deepEqual(calls, ['resolve', 'check', 'resolve', 'check']);
  assert.deepEqual(requests, []);
  permitted = 1;
  calls.length = 0;
  await assert.rejects(environment.collect(id, task), { code: 'access_changed' });
  assert.deepEqual(calls, ['resolve', 'check', 'resolve', 'resolve', 'check']);
  assert.deepEqual(requests, ['status']);
  permitted = 2;
  requests.length = 0;
  await assert.rejects(environment.collect(id, task), { code: 'access_changed' });
  assert.deepEqual(requests, ['status', 'stdout']);
  const legacy = new LinuxEnvironment(async () => binding);
  assert.equal(await legacy.status(id, task), 'succeeded');
  assert.deepEqual(Buffer.from((await legacy.collect(id, task))['chart.svg']), file);
  assert.deepEqual(requests, ['status', 'stdout', 'status', 'status', 'stdout', 'chart.svg']);
});

function tool() {
  return {
    tool: 'chart', version: '1', environment: 'lab', enabled: () => true,
    binding: { user_id: randomUUID(), project_id: randomUUID() },
    environmentId: randomUUID(), requireMode: 'workspace', program: 'python',
    args: ['chart.py'], inputNames: ['x.csv'], inputKinds: ['csv'], output: 'chart.svg', kind: 'svg',
  };
}

test('Linux binding identifies the fixed command and environment independently of enablement', () => {
  const config = tool();
  const { binding } = linuxExecutor(config);
  const fingerprint = binding.configuration_hash;
  assert.ok(Object.isFrozen(binding));
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(linuxExecutor({ ...config, enabled: () => false }).binding.configuration_hash, fingerprint);
  for (const change of [{ environmentId: randomUUID() }, { requireMode: 'vm' }, { program: 'node' },
    { args: ['-c', 'pass'] }, { inputNames: ['other.csv'] }, { inputKinds: ['txt'] },
    { output: 'other.svg' }, { kind: 'txt' }]) {
    assert.notEqual(linuxExecutor({ ...config, ...change }).binding.configuration_hash, fingerprint);
  }
});

test('missing authority and disabled configuration stop before resolving a personal host', async t => {
  await broker(t, () => assert.fail('unexpected Linux request'));
  const query = t.mock.method(db, 'query', async () => assert.fail('unexpected SQL'));
  const config = tool();
  const handle = { ...config.binding, run_id: randomUUID(), external_id: null, signal: new AbortController().signal };
  const adapter = linuxExecutor(config);
  await assert.rejects(adapter.lookup(handle), { code: 'access_changed' });
  await assert.rejects(adapter.submit(handle), { code: 'access_changed' });
  await assert.rejects(linuxRunEnvironment(handle, config, async () => {}), { code: 'access_changed' });
  const disabled = linuxExecutor({ ...config, enabled: () => false });
  await assert.rejects(disabled.lookup(handle), DispatchRefused);
  await assert.rejects(disabled.submit(handle), DispatchRefused);
  assert.equal(query.mock.callCount(), 0);
});

test('cancel-only adapter sends only the durable task identity and requires a terminal receipt', async t => {
  const config = tool();
  const handle = { ...config.binding, run_id: randomUUID(), external_id: null, signal: new AbortController().signal };
  // Model a confirmed reservation. The SQL predicates are exercised by execution/check-runs.mjs.
  t.mock.method(db, 'query', async () => ({ rows: [{
    id: handle.user_id, run_id: handle.run_id, environment_id: config.environmentId,
    target: 'personal', directory: '', mode: 'workspace',
  }] }));
  const requests = [];
  const replies = [{ state: 'running' }, { error: 'Target not granted' }, { state: 'cancelled' }];
  await broker(t, request => { requests.push(request); return replies.shift(); });
  await assert.rejects(cancelLinuxRun(handle, config), { code: 'EXECUTION_UNAVAILABLE' });
  await assert.rejects(cancelLinuxRun(handle, config), { code: 'EXECUTION_REJECTED' });
  await linuxExecutor({ ...config, enabled: () => false }).cancel(handle);
  const cancel = { op: 'cancel', agent: true, task: handle.run_id, id: config.environmentId,
    target: 'personal', directory: '', mode: 'workspace', owner: handle.user_id };
  assert.deepEqual(requests, [cancel, cancel, cancel]);
});
