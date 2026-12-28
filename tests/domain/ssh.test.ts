// Opt-in only. Bind a temporary sshd to loopback, with fresh host and client
// keys. Never use an operator's SSH config, account keys or project files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sampleBeam } from '../../domain-sdk/engineering.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';
import { requireDisposableDatabase } from '../v2/disposable-database.mjs';

// Keep this fixture independent of the V2-only plugin client.
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string) {
  const end = Date.now() + 30000;
  do {
    const value = await read();
    if (done(value)) return value;
    await delay(100);
  } while (Date.now() < end);
  throw new Error('Timed out observing ' + label);
}

// The temporary SSH host is loopback. Track the exact child even across PID reuse.
async function activeBirth(pid: number) {
  try {
    const stat = await readFile('/proc/' + pid + '/stat', 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[0] === 'Z' ? null : fields[19];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

test('a project-bound SSH executor runs the circuit sample for its owner only', {
  skip: process.env.VIBE_DOMAIN_SSH_TESTS !== '1', timeout: 180000,
}, async t => {
  requireDisposableDatabase();
  assert.equal(process.platform, 'linux');
  assert.notEqual(userInfo().uid, 0);
  assert.ok(existsSync('/usr/sbin/sshd'), 'Install openssh-server for this test');
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const dir = await mkdtemp(join(homedir(), '.vibe-test-ssh-'));
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  const prefix = process.env.FERAE_DOMAIN_NGSPICE_ROOT ?? process.env.VIBE_DOMAIN_NGSPICE_ROOT;
  const bin = prefix ? resolve(prefix, 'bin') : '/usr/bin';
  const python = dirname(execFileSync('python3', ['-I', '-c', 'import sys, venv, ensurepip; print(sys.executable)'],
    { encoding: 'utf8' }).trim());
  for (const value of [dir, bin, python, userInfo().username]) assert.match(value, /^[\w./-]+$/);
  assert.ok(existsSync(bin + '/ngspice'), 'Install ngspice or set FERAE_DOMAIN_NGSPICE_ROOT');
  const binding = { user_id: randomUUID(), project_id: randomUUID() };
  const environmentId = randomUUID();
  const listen = createServer().listen(0, '127.0.0.1');
  await once(listen, 'listening');
  const address = listen.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  listen.close();
  await once(listen, 'close');
  async function start(file: string, args: string[], marker: string) {
    const child = spawn(file, args, { stdio: 'inherit' });
    const done = once(child, 'close');
    cleanup.defer(async () => { child.kill(); await done; });
    for (let n = 0; n < 100 && !existsSync(marker) && child.exitCode === null; n++) await delay(100);
    assert.ok(existsSync(marker), 'Failed to start ' + file);
  }
  for (const name of ['host', 'client']) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', dir + '/' + name]);
  }
  const hostKey = await readFile(dir + '/host.pub', 'utf8');
  await writeFile(dir + '/known_hosts', '[127.0.0.1]:' + port + ' ' + hostKey);
  const fingerprint = execFileSync('ssh-keygen', ['-lf', dir + '/host.pub'], { encoding: 'utf8' }).split(' ')[1];
  await writeFile(dir + '/sshd.conf', [
    'LogLevel ERROR', 'ListenAddress 127.0.0.1', 'Port ' + port, 'HostKey ' + dir + '/host', 'PidFile ' + dir + '/sshd.pid',
    'AllowUsers ' + userInfo().username, 'AuthorizedKeysFile ' + dir + '/client.pub',
    'AuthenticationMethods publickey', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
    'DisableForwarding yes', 'PermitTTY no', 'PermitRootLogin no', 'SetEnv PATH=' + bin + ':' + python + ':/usr/bin:/bin',
  ].join('\n') + '\n');
  await start('/usr/sbin/sshd', ['-D', '-e', '-f', dir + '/sshd.conf'], dir + '/sshd.pid');
  await writeFile(dir + '/bindings.json', JSON.stringify({
    credentials: { test: dir + '/client' },
    hosts: { here: { access: 'ssh', host: '127.0.0.1', user: userInfo().username, port, credential: 'test',
      knownHosts: dir + '/known_hosts', fingerprint } },
    targets: { lab: { host: 'here', label: 'Test', owner: binding.user_id, modes: { workspace: { base: dir + '/lab' } } } },
  }));
  process.env.VIBE_EXECUTION_SOCKET = dir + '/broker.sock';
  await start('python3', ['execution/service.py', dir + '/bindings.json', process.env.VIBE_EXECUTION_SOCKET], process.env.VIBE_EXECUTION_SOCKET);
  // Register a second personal environment in a separate private project.
  // The server, never the CSV or client, chooses the fixed test program.
  const slowBinding = { user_id: binding.user_id, project_id: randomUUID() };
  const slowEnvironment = randomUUID();
  const slow = { tool: 'check_csv', version: '1', environment: 'lab' };
  const slowProgram = [
    'import os, time',
    'from pathlib import Path',
    'assert Path("input.csv").read_bytes() == b"x,y\\n1,2\\n"',
    'with Path(".started").open("a") as marker:',
    '    print(os.getpid(), file=marker)',
    'time.sleep(120)',
    'Path("chart.svg").write_text("<svg/>")',
  ].join('\n');
  for (const key of ['DATABASE_URL_FILE', 'DATA_DIR_FILE', 'MASTER_KEY_FILE', 'MASTER_KEY']) delete process.env[key];
  process.env.NODE_ENV = 'test';
  process.env.DATA_DIR = join(dir, 'data');
  const { app, db, workspace, owner, member, login } = await fixture(t, async () => {
    const { configuredLinuxExecutors } = await import('../../server/execution/configured.js');
    process.env.VIBE_EXECUTION_TOOLS_FILE = dir + '/tools.json';
    await writeFile(process.env.VIBE_EXECUTION_TOOLS_FILE, JSON.stringify([{
      binding, inputKinds: ['spice'], tool: 'ngspice', version: '1', environment: 'lab', environmentId, enabled: true, kind: 'log',
      program: 'ngspice', args: ['-n', '-b', '-o', 'result.log', 'divider.cir'], requireMode: 'workspace',
      inputNames: ['divider.cir'], output: 'result.log',
    }, {
      ...slow, binding: slowBinding, environmentId: slowEnvironment, enabled: true, requireMode: 'workspace',
      inputNames: ['input.csv'], inputKinds: ['csv'], output: 'chart.svg', kind: 'svg',
      program: 'python', args: ['-I', '-c', slowProgram],
    }, {
      binding, environmentId, environment: 'lab-beam', requireMode: 'workspace', enabled: true,
      tool: 'beam.solve', connection: 'ssh',
    }]));
    const { readingBeamExecutor } = await import('../../server/external/linux-beam.js');
    const { installBeam } = await import('../../server/engineering/beam.js');
    installBeam();
    assert.deepEqual(configuredLinuxExecutors().map(e => e.tool), ['ngspice', 'check_csv']);
    return { executors: configuredLinuxExecutors(undefined, readingBeamExecutor) };
  });
  const { project_id, user_id } = binding;
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'researcher','member')", [user_id, workspace]);
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'circuit','workspace')",
    [project_id, workspace, user_id]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) SELECT $1,id,'editor' FROM users WHERE workspace_id=$2 AND id<>$3 AND role='member'", [project_id, workspace, user_id]);
  const other = randomUUID();
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'other')", [other, workspace, user_id]);
  const headers = await login(user_id);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const url = '/api/v1/projects/' + project_id + '/execution/environments';
  const attach = await app.inject({ method: 'POST', url, headers, payload: { id: environmentId, target: 'lab', mode: 'workspace', directory: '' } });
  assert.equal(attach.statusCode, 200, attach.body);
  const sdk = connectReading({ api, project_id, headers });
  const peer = connectReading({ api, project_id, headers: member });
  const [tool, beam] = (await sdk.catalog()).items;
  assert.deepEqual(tool, { tool: 'ngspice', version: '1', environment: 'lab' });
  assert.deepEqual((await peer.catalog()).items, []);
  const outside = connectReading({ api, project_id: other, headers });
  assert.deepEqual((await outside.catalog()).items, []);
  const input = await sdk.save({ kind: 'spice' }, await readFile('domain-sdk/examples/circuit/sample/divider.cir'));
  const target = { kind: 'log', input_version_ids: [input.id] };
  await assert.rejects(peer.run(tool, target), { code: 'tool_unavailable' });
  const key = randomUUID();
  const run = await sdk.run(tool, target, key);
  const deadline = AbortSignal.timeout(90000);
  const stream = sdk.subscribe(run.id, '', deadline);
  const first = await stream.next();
  assert.ok(!first.done);
  await stream.return();
  const fresh = connectReading({ api, project_id, headers: await login(user_id) });
  assert.equal((await fresh.run(tool, target, key)).id, run.id);
  const events = await Array.fromAsync(fresh.subscribe(run.id, first.value.event_cursor, deadline));
  const end = events.at(-1)!;
  assert.equal(end.status, 'succeeded', end.error_code ?? end.stage);
  const output = await sdk.version(end.result!.version_id);
  assert.equal(output.run_id, run.id);
  assert.deepEqual(output.input_version_ids, [input.id]);
  await t.test('a revoked editor loses the private run and the scheduler stops its only SSH child', async sub => {
    const { execute } = await import('../../server/execution/client.js');
    const project = slowBinding.project_id;
    const created = await db.query(`INSERT INTO projects(id, workspace_id, owner_id, title, visibility)
      SELECT $1, workspace_id, id, 'Private CSV', 'private' FROM users
      WHERE workspace_id=$2 AND role='owner' RETURNING owner_id`, [project, workspace]);
    assert.equal(created.rowCount, 1);
    assert.notEqual(created.rows[0].owner_id, user_id);
    const base = '/api/v1/projects/' + project;
    const environments = base + '/execution/environments';
    const personal = environments + '/' + slowEnvironment;
    const grant = async () => {
      const reply = await app.inject({ method: 'POST', url: base + '/members', headers: owner,
        payload: { user_id, role: 'editor' } });
      assert.equal(reply.statusCode, 200, reply.body);
      assert.equal(reply.json().role, 'editor');
    };
    await grant();
    const editor = connectReading({ api, project_id: project, headers });
    const observer = connectReading({ api, project_id: project, headers: owner });
    const environment = { id: slowEnvironment, target: 'lab', mode: 'workspace', directory: '' };
    const broker = { ...environment, owner: user_id };
    const key = randomUUID();
    let terminated = false, deleted = false;
    sub.after(async () => {
      // Only a failed test may cancel through the broker. Never issue an API
      // cancel or restore access to help the scheduler pass its assertions.
      if (deleted) return;
      try {
        if (!terminated) {
          const id = (await db.query(
            'SELECT id FROM research_jobs WHERE project_id=$1 AND user_id=$2 AND idempotency_key=$3',
            [project, user_id, key])).rows[0]?.id;
          if (id) await execute({ ...broker, agent: true, task: id, op: 'cancel' });
        }
      } finally {
        await execute({ ...broker, op: 'delete', confirm: slowEnvironment });
      }
    });
    const attached = await app.inject({ method: 'POST', url: environments, headers, payload: environment });
    assert.equal(attached.statusCode, 200, attached.body);
    assert.deepEqual((await editor.catalog()).items, [slow]);
    assert.deepEqual((await observer.catalog()).items, []);
    assert.deepEqual((await sdk.catalog()).items, [tool, beam]);
    // Being project owner confers no right to inspect another user's environment.
    for (const [path, auth] of [[personal, owner], [url + '/' + slowEnvironment, headers]] as const) {
      const denied = await app.inject({ method: 'GET', url: path + '/tasks', headers: auth });
      assert.equal(denied.statusCode, 404);
      assert.equal(denied.json().error.code, 'EXECUTION_NOT_FOUND');
    }
    const csv = 'x,y\n1,2\n';
    const source = await editor.save({ kind: 'csv' }, csv);
    const request = { kind: 'svg', input_version_ids: [source.id] };
    await assert.rejects(observer.run(slow, request), { status: 409, code: 'tool_unavailable' });
    const job = await editor.run(slow, request, key);
    assert.equal((await editor.run(slow, request, key)).id, job.id);
    const task = { ...broker, agent: true, task: job.id };
    const state = async () => (await execute<{ state: string }>({ ...task, op: 'status' })).state;
    const files = join(dir, 'lab', slowEnvironment, 'runs', 'agent-' + job.id, 'files');
    const marker = join(files, '.started');
    const started = await waitFor(async () => existsSync(marker) ? readFile(marker, 'utf8') : '',
      text => text.endsWith('\n'), 'the Python start marker');
    assert.match(started, /^[1-9]\d*\n$/);
    const pid = Number(started.trim());
    const birth = await activeBirth(pid);
    assert.ok(birth);
    assert.equal(await state(), 'running');
    const waiting = await waitFor(() => observer.task(job.id),
      row => row.stage === 'waiting_external' && row.status === 'queued', 'external execution');
    assert.deepEqual(waiting.input.input_version_ids, [source.id]);
    const revoke = await app.inject({ method: 'DELETE', url: base + '/members/' + user_id, headers: owner });
    assert.equal(revoke.statusCode, 200, revoke.body);
    await assert.rejects(editor.task(job.id), { status: 404, code: 'run_not_found' });
    await assert.rejects(editor.download(source.id), { status: 404, code: 'PROJECT_NOT_FOUND' });
    await assert.rejects(editor.run(slow, request, key), { status: 404, code: 'PROJECT_NOT_FOUND' });
    const denied = await app.inject({ method: 'GET', url: personal + '/tasks', headers });
    assert.equal(denied.statusCode, 404);
    assert.equal(denied.json().error.code, 'PROJECT_NOT_FOUND');

    const failed = await waitFor(() => observer.task(job.id), row => row.status === 'failed', 'access revocation');
    assert.equal(failed.error_code, 'access_changed');
    assert.equal(failed.result, null);
    const ledger = async () => (await db.query(`SELECT j.id, j.user_id, j.status, j.error_code, j.cancel_requested,
      x.external_id, x.submit_reservations, x.dispatched_at IS NOT NULL AS dispatched,
      x.cancel_sent_at IS NOT NULL AS sent FROM research_jobs j JOIN executor_runs x ON x.job_id=j.id
      WHERE j.project_id=$1 AND j.kind='external_run' AND j.queue='external'`, [project])).rows;
    const receipt = await waitFor(ledger, rows => rows.some(row => row.sent), 'the server cancellation receipt');
    assert.deepEqual(receipt, [{ id: job.id, user_id, status: 'failed', error_code: 'access_changed',
      cancel_requested: true, external_id: job.id, submit_reservations: 1, dispatched: true, sent: true }]);
    assert.equal(await state(), 'cancelled');
    await waitFor(() => activeBirth(pid), current => current !== birth, 'the original process to exit');
    terminated = true;
    assert.equal(await readFile(marker, 'utf8'), started);
    assert.equal(existsSync(join(files, 'chart.svg')), false);
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [job.id])).rowCount, 0);
    assert.equal(Buffer.from(await observer.download(source.id)).toString(), csv);

    // Only after verifying termination, restore the editor for normal teardown.
    await grant();
    const replay = await editor.run(slow, request, key);
    assert.equal(replay.id, job.id);
    assert.equal(replay.status, 'failed');
    assert.equal(replay.error_code, 'access_changed');
    assert.deepEqual(await ledger(), receipt);
    const remove = await app.inject({ method: 'POST', url: personal + '/actions/delete', headers,
      payload: { confirm: slowEnvironment } });
    assert.equal(remove.statusCode, 200, remove.body);
    deleted = true;
    assert.deepEqual((await editor.catalog()).items, []);
    assert.deepEqual((await sdk.catalog()).items, [tool, beam]);
  });

  await t.test('a standalone client can invoke only the pinned solver through the private project binding', async () => {
    assert.equal(beam.environment, 'lab-beam');
    assert.match(beam.version, /^1-ssh-workspace-[0-9a-f]{64}$/);
    const model = await sdk.save({ kind: 'beam-model' }, new TextEncoder().encode(JSON.stringify(sampleBeam)));
    const clients = '/api/v1/projects/' + project_id + '/external-clients';
    const grant = await app.inject({ method: 'POST', url: clients, headers, payload: {
      label: 'Beam study', scopes: ['run.submit', 'run.read', 'file.read'],
      tools: [beam], version_ids: [model.id], output_kinds: ['beam-result'],
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    } });
    assert.equal(grant.statusCode, 201);
    assert.equal(grant.body.includes(environmentId), false);
    const { client, token } = grant.json();
    const runKey = randomUUID();
    async function cli(...args: string[]) {
      const { stdout } = await promisify(execFile)(process.execPath,
        ['--import', 'tsx', 'examples/linux-agent/run.ts', ...args],
        { env: {
          PATH: process.env.PATH, VIBE_ORIGIN: new URL(api).origin, VIBE_EXTERNAL_TOKEN: token,
          VIBE_ENVIRONMENT: beam.environment, VIBE_TOOL_VERSION: beam.version,
          VIBE_INPUT_VERSION: model.id, VIBE_REQUEST_KEY: runKey,
        } });
      assert.equal(stdout.includes(environmentId), false);
      return stdout.trim().split('\n').map(line => JSON.parse(line));
    }
    const [list] = await cli('list');
    assert.deepEqual(list.items, [beam]);
    const [, first] = await cli('run');
    const [, replay] = await cli('run');
    assert.equal(first.id, replay.id);
    const results = await Array.fromAsync(sdk.subscribe(first.id, '', AbortSignal.timeout(90000)));
    const last = results.at(-1)!;
    assert.equal(last.status, 'succeeded', last.error_code ?? last.stage);
    const [receipt, result] = await cli('get', first.id);
    assert.equal(receipt.id, first.id);
    assert.equal(result.version_id, last.result!.version_id);
    const published = await sdk.version(result.version_id);
    assert.equal(result.sha256, published.sha256);
    assert.deepEqual(published.input_version_ids, [model.id]);
    assert.ok(Math.abs(result.mass_kg - 2.7) < 1e-12);
    assert.ok(Math.abs(result.tip_mm - 0.0711658200289) < 1e-9);
    const revoke = await app.inject({ method: 'DELETE', url: clients + '/' + client.id, headers });
    assert.equal(revoke.statusCode, 200);
    await assert.rejects(cli('get', first.id), /get_run failed, HTTP 401/);
  });
  const remove = await app.inject({ method: 'POST', url: url + '/' + environmentId + '/actions/delete', headers,
    payload: { confirm: environmentId } });
  assert.equal(remove.statusCode, 200, remove.body);
  assert.deepEqual((await sdk.catalog()).items, []);
  await assert.rejects(sdk.run(tool, target), { code: 'tool_unavailable' });
  assert.equal((await sdk.run(tool, target, key)).id, run.id);
  assert.match(Buffer.from(await peer.download(output.id)).toString(), /3\.33333/);
});
