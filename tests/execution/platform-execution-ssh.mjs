// Explicit live acceptance. Requires non-root Linux and an integrated Linux
// execution service checkout. Uses a loopback-only broker and disposable keys.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { executePlugin, probePluginEnvironment } from '../../server/platform/execution/index.js';
import { digest } from '../../server/research/text.js';

test('SSH reconnects over pinned loopback, preserves the run ID and rejects revoked target and runtime grants', {
  timeout: 90_000,
}, async t => {
  const source = resolve(process.env.FERAE_PLUGIN_LINUX_SOURCE || '.');
  const { LinuxEnvironment } = await import(pathToFileURL(join(source, 'server/execution/environment.ts')));
  const { execute } = await import(pathToFileURL(join(source, 'server/execution/client.ts')));
  const { username, uid } = userInfo();
  assert.notEqual(uid, 0);
  assert.match(username, /^[\w.-]+$/u);
  const port = Number(process.env.FERAE_PLUGIN_SSH_PORT ?? 38341);
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const base = resolve('work/platform-ssh');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(base, 'run-'));
  assert.match(dir, /^[\w./-]+$/u);
  const socket = join(dir, 'broker.sock');
  assert.ok(Buffer.byteLength(socket) < 104);
  const cleanup = new AsyncDisposableStack();
  t.after(async () => cleanup.disposeAsync());
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  const original = process.env.FERAE_EXECUTION_SOCKET;
  cleanup.defer(() => {
    if (original === undefined) delete process.env.FERAE_EXECUTION_SOCKET;
    else process.env.FERAE_EXECUTION_SOCKET = original;
  });
  process.env.FERAE_EXECUTION_SOCKET = socket;
  const binding = { id: randomUUID(), owner: randomUUID(), target: 'selected', mode: 'workspace', directory: '' };
  for (const key of ['host', 'client']) {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, key)]);
  }
  const hostKey = await readFile(join(dir, 'host.pub'), 'utf8');
  const fingerprint = execFileSync('ssh-keygen', ['-lf', join(dir, 'host.pub')], { encoding: 'utf8' }).split(' ')[1];
  const hostRecord = '[127.0.0.1]:' + port + ' ';
  const knownHosts = join(dir, 'known_hosts');
  await writeFile(knownHosts, hostRecord + hostKey);
  await writeFile(join(dir, 'sshd.conf'), [
    'LogLevel ERROR', 'ListenAddress 127.0.0.1', 'Port ' + port, 'HostKey ' + dir + '/host',
    'PidFile ' + dir + '/sshd.pid', 'AllowUsers ' + username, 'AuthorizedKeysFile ' + dir + '/client.pub',
    'AuthenticationMethods publickey', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no',
    'DisableForwarding yes', 'PermitUserRC no', 'PermitTTY no', 'PermitRootLogin no', 'SetEnv PATH=/usr/bin:/bin',
  ].join('\n') + '\n');
  const workspace = join(dir, 'files');
  const configuration = {
    credentials: { test: join(dir, 'client') },
    hosts: { loop: { access: 'ssh', host: '127.0.0.1', user: username, port, credential: 'test',
      knownHosts, fingerprint } },
    targets: { selected: { host: 'loop', label: 'test', owner: binding.owner, modes: { workspace: { base: workspace } } } },
  };
  await writeFile(join(dir, 'bindings.json'), JSON.stringify(configuration));
  async function start(file, args, marker) {
    const child = spawn(file, args, { stdio: ['ignore', 'ignore', 'inherit'], env: { PATH: '/usr/bin:/bin' } });
    const done = once(child, 'close');
    const stop = async () => { child.kill(); await done; };
    cleanup.defer(stop);
    for (let i = 0; i < 60 && !existsSync(marker) && child.exitCode === null; ++i) await delay(100);
    assert.ok(existsSync(marker), 'Could not start ' + file);
    return stop;
  }
  const serve = () => start('/usr/sbin/sshd', ['-D', '-e', '-f', join(dir, 'sshd.conf')], join(dir, 'sshd.pid'));
  const stop = await serve();
  await start('/usr/bin/python3', ['-B', join(source, 'execution/service.py'), join(dir, 'bindings.json'), socket], socket);
  await execute({ ...binding, op: 'attach' });
  const adapter = new LinuxEnvironment(async id => {
    assert.equal(id, binding.id);
    return binding;
  });
  const run_id = randomUUID();
  const environment = { kind: 'linux', id: binding.id, run_id, adapter, requireMode: 'workspace' };
  assert.equal((await adapter.capabilities(binding.id)).connection, 'ssh');
  assert.equal((await probePluginEnvironment(environment)).available, true);
  const files = new Map();
  for (const path of ['LICENSE.txt', 'plugin.json', 'scripts/generate_report.py']) {
    files.set(path, await readFile(new URL('../fixtures/plugin-skill-report/' + path, import.meta.url)));
  }
  const packageDigest = digest(JSON.stringify([...files].map(([path, data]) => ({
    path, size: data.length, sha256: digest(data),
  }))));
  const request = {
    packageDigest, files, environment, tool: 'generate_report', authorize: async () => {}, signal: t.signal,
    inputs: { 'history.json': Buffer.from('{"history":[{"description":"loopback-only","iteration":1}]}') },
  };
  // Both execution service denials are explicit even though the local binding still exists.
  // Replace only this test process's broker connection, never its run ID.
  const revoked = { statusCode: 403, code: 'access_changed' };
  async function deniedBroker(name, targets) {
    const file = join(dir, name + '.json'), address = join(dir, name + '.sock');
    await writeFile(file, JSON.stringify({ ...configuration, targets }));
    await start('/usr/bin/python3', ['-B', join(source, 'execution/service.py'), file, address], address);
    return async operation => {
      process.env.FERAE_EXECUTION_SOCKET = address;
      try { return await operation(); }
      finally { process.env.FERAE_EXECUTION_SOCKET = socket; }
    };
  }
  const targetDenied = await deniedBroker('target', {});
  const modeDenied = await deniedBroker('mode', { selected: { ...configuration.targets.selected, modes: {} } });
  await assert.rejects(targetDenied(() => adapter.capabilities(binding.id)), revoked);
  await assert.rejects(modeDenied(() => adapter.capabilities(binding.id)), revoked);
  await assert.rejects(targetDenied(() => executePlugin(request)), revoked);
  // A different public key in known_hosts must fail before any file transfer.
  await writeFile(knownHosts, hostRecord + await readFile(join(dir, 'client.pub'), 'utf8'));
  try {
    await assert.rejects(executePlugin(request), { code: 'plugin_runner_unavailable' });
  } finally { await writeFile(knownHosts, hostRecord + hostKey); }
  assert.equal(existsSync(join(workspace, binding.id, 'runs', 'agent-' + run_id)), false);
  await assert.rejects(executePlugin({ ...request, environment: { ...environment, requireMode: 'vm' } }),
    { code: 'plugin_runner_unavailable' });
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async (id, spec) => {
    await submit(id, spec);
    await stop(); // no SSH service while the job is running
  };
  await assert.rejects(executePlugin(request), { code: 'plugin_execution_unknown' });
  const pid = join(workspace, binding.id, 'runs', 'agent-' + run_id, 'process.json');
  const originalPid = await readFile(pid, 'utf8');
  adapter.submit = submit;
  // The same outage means two different things. A new task has not reached
  // submission, while this receipt belongs to an existing external process.
  const pending = randomUUID();
  await assert.rejects(executePlugin({ ...request, environment: { ...environment, run_id: pending } }),
    { code: 'plugin_runner_unavailable' });
  assert.equal(existsSync(join(workspace, binding.id, 'runs', 'agent-' + pending)), false);
  const recover = () => executePlugin({ ...request, environment: { ...environment, collectOnly: true } });
  await assert.rejects(recover(), { code: 'plugin_execution_unknown' });
  const disconnect = await serve();
  const result = await executePlugin(request);
  assert.equal(result.exit_code, 0);
  assert.match(result.outputs['report.html'].toString(), /loopback-only/);
  let resubmissions = 0;
  adapter.submit = async () => { resubmissions++; assert.fail('receipt recovery cannot resubmit'); };
  await assert.rejects(modeDenied(recover), revoked);
  // Also lose the connection or the grant after capability discovery but
  // before requesting output bytes. Neither path can return a partial result.
  const collect = adapter.collect.bind(adapter);
  adapter.collect = async (...args) => {
    await disconnect();
    return collect(...args);
  };
  await assert.rejects(recover(), { code: 'plugin_execution_unknown' });
  await serve();
  adapter.collect = (...args) => targetDenied(() => collect(...args));
  await assert.rejects(recover(), revoked);
  adapter.collect = collect;
  assert.deepEqual((await recover()).outputs, result.outputs);
  assert.equal(resubmissions, 0);
  adapter.submit = submit;
  assert.equal(await readFile(pid, 'utf8'), originalPid);
  await assert.rejects(executePlugin({ ...request, inputs: { 'history.json': Buffer.from('changed') } }),
    { code: 'run_conflict' });
  await execute({ ...binding, op: 'delete', confirm: binding.id });
});
