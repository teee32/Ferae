import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectReading, type RunCancellation } from '../../domain-sdk/reading.js';
import { archivePlugin } from '../../domain-sdk/dev/package.js';
import type { AgentGroup, AgentGroupInput } from '../../domain-sdk/agent-types.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

test('run cancellation checks the scoped id before sending and verifies the actual job receipt', async t => {
  const project_id = randomUUID(), id = randomUUID();
  const unbound: Pick<RunCancellation, 'document_id' | 'revision_id' | 'provider_id' | 'embedding_provider_id' | 'result'> =
    { document_id: null, revision_id: null, provider_id: null, embedding_provider_id: null, result: null };
  const cancelled = { id, project_id, kind: 'external_run', status: 'cancelled', ...unbound };
  let reply = cancelled;
  let run = { id, project_id };
  let sent = 0;
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/v1/runs/' + id) return res.end(JSON.stringify(run));
    if (req.method === 'POST' && req.url === '/api/v1/jobs/' + id + '/cancel') {
      sent++;
      return res.end(JSON.stringify(reply));
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const sdk = connectReading({ project_id, api: 'http://127.0.0.1:' + address.port + '/api/v1' });
  assert.deepEqual(await sdk.cancel(id.toUpperCase()), cancelled);
  for (const change of [{ id: randomUUID() }, { project_id: randomUUID() }, { kind: 'workflow' }]) {
    reply = { ...cancelled, ...change };
    await assert.rejects(sdk.cancel(id), { code: 'run_receipt_mismatch' });
  }
  assert.equal(sent, 4);
  run = { ...run, id: randomUUID() };
  await assert.rejects(sdk.cancel(id), { code: 'run_receipt_mismatch' });
  assert.equal(sent, 4);
});

test('an artifact head must be sealed and match both the requested artifact and the active project', async t => {
  const project_id = randomUUID(), artifact_id = randomUUID();
  const version = { project_id, artifact_id, id: randomUUID(), sealed_at: new Date().toISOString() };
  let body: unknown = version;
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/v1/artifacts/' + artifact_id) return res.writeHead(404).end();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const sdk = connectReading({ project_id, api: 'http://127.0.0.1:' + address.port + '/api/v1' });
  assert.deepEqual(await sdk.head(artifact_id), version);
  for (const change of [{ artifact_id: randomUUID() }, { sealed_at: null }]) {
    body = { ...version, ...change };
    await assert.rejects(sdk.head(artifact_id), { code: 'version_mismatch' });
  }
  body = { ...version, project_id: randomUUID() };
  await assert.rejects(sdk.head(artifact_id), { status: 404 });
});

test('packing scripts requires opt-in, verifies the manifest and excludes local secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'platform-pack-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp('tests/fixtures/plugin-skill-report', dir, { recursive: true });
  await writeFile(join(dir, 'scripts/.env'), 'ignored');
  await assert.rejects(archivePlugin(dir));
  const packed = await archivePlugin(dir, true);
  assert.deepEqual([...packed.files.keys()].sort(), ['LICENSE.txt', 'plugin.json', 'scripts/generate_report.py']);
  assert.equal(packed.model.execution?.tools[0].runtime, 'python');
  assert.deepEqual(packed.zip, (await archivePlugin(dir, true)).zip);
  assert.deepEqual(packed.model.unsupported, []);
  await writeFile(join(dir, 'scripts/other.py'), 'pass');
  assert.deepEqual((await archivePlugin(dir, true)).model.unsupported, [
    { kind: 'scripts', path: 'scripts/other.py', reason: 'requires_runner' },
  ]);
  await symlink('../LICENSE.txt', join(dir, 'scripts/linked.py'));
  await assert.rejects(archivePlugin(dir, true), /regular file/);
});

test('domain check reports only reviewed package metadata and cannot activate host code', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'platform-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp('domain-sdk/examples/isolated-statistics', dir, { recursive: true });
  const program = join(dir, 'scripts/csv_summary.py');
  const sentinel = 'raise RuntimeError("this entry must never run")';
  await writeFile(program, sentinel);
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [
    '--import', 'tsx', 'domain-sdk/cli.ts', 'check', dir, ...args,
  ], { env: { PATH: process.env.PATH, NODE_ENV: 'test', TMPDIR: tmpdir() } });
  const { stdout } = await cli('--programs');
  const result = JSON.parse(stdout);
  const packed = await archivePlugin(dir, true);
  assert.equal(result.archive_sha256, createHash('sha256').update(packed.zip).digest('hex'));
  assert.equal(result.programs[0].sha256, createHash('sha256').update(sentinel).digest('hex'));
  assert.equal(result.programs[0].runtime, 'python');
  assert.equal(result.frontend.sha256, createHash('sha256').update(packed.files.get('ui/main.js')!).digest('hex'));
  assert.equal(result.executed, false);
  assert.deepEqual(result.unsupported, []);
  assert.ok(!stdout.includes(sentinel));
  await assert.rejects(cli('--programs', '--tools', program), /without --tools/);
});

test('Ferae CLIs discard reflected session values in success and error responses', async t => {
  const session = randomUUID();
  const server = createServer((req, res) => {
    const cookie = req.headers.cookie;
    if (cookie !== 'ferae_session=' + session) return res.writeHead(401).end();
    res.setHeader('content-type', 'application/json');
    if (req.headers.origin?.endsWith('.invalid')) {
      res.writeHead(403).end(JSON.stringify({ error: { code: session, message: cookie } }));
    } else {
      res.end(JSON.stringify({ additional_data: cookie }));
    }
  });
  t.after(() => { server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  for (const [name, command] of [['agent', 'options'], ['plugin', 'capabilities']]) {
    for (const rejected of [false, true]) {
      const env = { PATH: process.env.PATH, FERAE_SESSION: session, FERAE_ORIGIN: origin,
        FERAE_PROJECT_ID: randomUUID(), FERAE_PUBLIC_ORIGIN: rejected ? 'https://example.invalid' : origin };
      const result = await new Promise<{ failed: boolean; stdout: string; stderr: string }>(resolve => {
        execFile(process.execPath, ['--import', 'tsx', 'domain-sdk/' + name + '-cli.ts', command], { env },
          (error, stdout, stderr) => resolve({ failed: !!error, stdout, stderr }));
      });
      assert.ok(result.failed && result.stdout === '' && !result.stderr.includes(session));
      assert.match(result.stderr, rejected ? /HTTP 403/ : /command failed/);
    }
  }
});

test('Ferae SDK and CLI share a scoped group and resume a private event stream over HTTP', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, owner, member, db } = await fixture(t, { agentWorker: true });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const { request } = client(app, owner);
  const create = async () => (await request('POST', 'projects', { title: 'SDK', visibility: 'private' }, 201)).id;
  const project_id = await create(), other = await create();
  const api = origin + '/api/v1';
  const sdk = connectReading({ api, project_id, headers: owner });
  const outside = connectReading({ api, project_id: other, headers: owner });
  const foreign = connectReading({ api, project_id, headers: member });
  const token = owner.cookie.split('=')[1];
  const key = randomUUID();
  const env = {
    PATH: process.env.PATH, FERAE_SESSION: token, FERAE_PROJECT_ID: project_id.toUpperCase(), FERAE_REQUEST_KEY: key,
    FERAE_ORIGIN: origin, FERAE_PUBLIC_ORIGIN: owner.origin,
  };
  async function cli(args: string[], data?: object) {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, ['--import', 'tsx', 'domain-sdk/agent-cli.ts', ...args],
        { env }, (error, stdout, stderr) => {
          if (error) return reject(new Error(stderr));
          if ((stdout + stderr).includes(token)) return reject(new Error('session disclosure'));
          resolve(stdout);
        });
      child.stdin!.end(data ? JSON.stringify(data) : undefined);
    });
  }
  const { agents } = sdk;
  assert.ok((await agents.options()).tools.some(t => t.tool === 'writing.revise'));
  const base = await sdk.save({ kind: 'markdown' }, 'fixed\n\noriginal\n');
  const policy = await agents.protect({ head_id: base.id.toUpperCase(), revision: 0, ranges: [{ start: 1, end: 1 }] });
  assert.deepEqual(await agents.protection(base.id), policy);
  assert.deepEqual(await agents.protection(base.id.toUpperCase()), policy);
  const input: AgentGroupInput = { goal: 'Compose a draft', tasks: [{
    key: 'edit', kind: 'tool', goal: 'Propose', input_version_ids: [base.id], edit_version_id: base.id,
    tool: 'writing.revise', context: 'fixed\n\nsuggestion\n', approval: true,
  }] };
  const first: AgentGroup = JSON.parse(await cli(['start'], input));
  assert.equal(first.status, 'waiting_approval');
  for (const alternative of [{ version: '2' }, { environment: 'other' }]) {
    await assert.rejects(agents.start({ ...input, tasks: [{ ...input.tasks[0], ...alternative }] }, randomUUID()),
      { code: 'tool_unavailable' });
  }
  // The request omitted the binding. An approver must still know what
  // will run, and a replay of the original request must find this group.
  const effective = { version: '1', environment: 'local' };
  const binding = ({ version, environment }: { version?: string; environment?: string }) => ({ version, environment });
  assert.deepEqual(binding(first.tasks[0]), effective);
  const runId = first.tasks[0].run_id;
  const stored = async () => (await db.query('SELECT spec FROM agent_tasks WHERE job_id=$1', [runId])).rows[0].spec;
  assert.deepEqual(binding(await stored()), effective);
  assert.equal(first.project_id, project_id);
  assert.equal((await agents.list()).items.length, 1);
  assert.equal(JSON.parse(await cli(['start'], input)).id, first.id);
  assert.equal((await agents.start(input, key)).id, first.id);
  assert.equal((await agents.list()).items[0].id, first.id);
  await assert.rejects(outside.agents.act(first.id, { revision: first.revision, action: 'cancel' }), { status: 404 });
  await assert.rejects(foreign.agents.show(first.id), { status: 404 });
  // Simulate a task accepted before explicit bindings were persisted.
  await db.query("UPDATE agent_tasks SET spec=spec-'version'-'environment' WHERE job_id=$1", [runId]);
  assert.deepEqual(binding((await agents.show(first.id)).tasks[0]), effective);
  assert.deepEqual(binding((await agents.start(input, key)).tasks[0]), effective);
  assert.ok(!('environment' in await stored()));
  const before = await agents.history(first.id);
  const cursor = before.items.at(-1)!.cursor;
  await agents.act(first.id, { revision: first.revision, action: 'approve', task_key: 'edit' });
  const events = [];
  for await (const event of agents.watch(first.id, cursor, AbortSignal.timeout(15_000))) {
    assert.ok(BigInt(event.cursor) > BigInt(cursor));
    events.push(event);
  }
  assert.deepEqual(events, (await agents.history(first.id, cursor)).items);
  assert.deepEqual((await cli(['watch', first.id, cursor])).trim().split('\n').map(line => JSON.parse(line)), events);
  const done = await agents.show(first.id);
  assert.equal(done.status, 'succeeded');
  const run = done.tasks[0];
  assert.deepEqual(binding(run), effective);
  const step = (await db.query('SELECT pins FROM task_steps WHERE job_id=$1 AND seq=1', [runId])).rows[0];
  assert.deepEqual(binding(step.pins), effective);
  assert.ok(!('version' in await stored()));
  assert.ok((await agents.steps(done.id, run.run_id)).items.length);
  assert.deepEqual((await agents.execution(done.id, run.run_id)).items, []);
  await assert.rejects(agents.steps(done.id, randomUUID()), { status: 404 });
  const proposal = await agents.review(done.id, run.result!.proposal_id!);
  assert.deepEqual(await agents.review(done.id.toUpperCase(), proposal.id.toUpperCase()), proposal);
  assert.deepEqual(await agents.steps(done.id, run.run_id.toUpperCase()), await agents.steps(done.id, run.run_id));
  assert.deepEqual(await agents.execution(done.id, run.run_id.toUpperCase()), await agents.execution(done.id, run.run_id));
  const selection = { head_id: proposal.head_id.toUpperCase(), groups: [proposal.groups[0].id] };
  await assert.rejects(outside.agents.accept(done.id, proposal.id, selection), { status: 404 });
  const accepted = await agents.accept(done.id, proposal.id, selection);
  assert.equal(Buffer.from(await sdk.download(accepted.id)).toString(), input.tasks[0].context);
  assert.equal((await agents.accept(done.id, proposal.id, selection)).id, accepted.id);
});
