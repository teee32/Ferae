// Disposable, loopback-only test. No system configuration, existing keys,
// login agent, installed daemon or shared environment is used.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const serviceEnv = dir => ({ HOME: dir, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' });

async function waitFor(file, child, ready = async () => true) {
  const deadline = Date.now() + 15000;
  for (;;) {
    if (child.exitCode !== null || child.signalCode || Date.now() > deadline)
      throw new Error('Loopback fixture failed to reach ' + file);
    if (existsSync(file) && await ready()) return;
    await delay(25);
  }
}

async function stop(child, group = false) {
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  const done = once(child, 'exit');
  // Only our detached test broker and the SSH client it spawned.
  if (group) process.kill(-child.pid, 'SIGTERM');
  else child.kill('SIGTERM');
  await done;
}

async function loopback(dir, worker, id, fingerprint, config) {
  const username = userInfo().username;
  const port = Number(process.env.FERAE_TEST_SSH_PORT || 47240);
  assert.ok(Number.isInteger(port) && port > 1024 && port < 65536);
  assert.match(username, /^[a-zA-Z_][a-zA-Z0-9_.-]*$/);
  const gate = resolve('tests/execution/linux-agent-gate.py');
  // All ForceCommand arguments are host-side, literal paths and generated IDs.
  for (const literal of [dir, worker, gate, id, fingerprint]) assert.match(literal, /^[\w./-]+$/);
  for (const key of ['host', 'client']) {
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', dir + '/' + key], { env: serviceEnv(dir) });
  }
  const hostKey = await readFile(dir + '/host.pub', 'utf8');
  const auth = await readFile(dir + '/client.pub', 'utf8');
  await writeFile(dir + '/known_hosts', '[127.0.0.1]:' + port + ' ' + hostKey, { mode: 0o600 });
  await writeFile(dir + '/authorized_keys', 'from="127.0.0.1",restrict ' + auth, { mode: 0o600 });
  const { stdout } = await exec('ssh-keygen', ['-E', 'sha256', '-lf', dir + '/host.pub']);
  config.hosts.research = {
    access: 'ssh', host: '127.0.0.1', port, user: username, credential: 'test',
    knownHosts: dir + '/known_hosts', fingerprint: stdout.split(' ')[1],
  };
  config.credentials = { test: dir + '/client' };
  const file = dir + '/sshd_config';
  await writeFile(file, [
    'Port ' + port, 'ListenAddress 127.0.0.1', 'AddressFamily inet', 'LogLevel ERROR',
    'HostKey ' + dir + '/host', 'PidFile ' + dir + '/sshd.pid', 'AuthorizedKeysFile ' + dir + '/authorized_keys',
    'AllowUsers ' + username, 'PubkeyAuthentication yes', 'AuthenticationMethods publickey',
    'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin no', 'UsePAM no',
    'PermitTTY no', 'DisableForwarding yes', 'PermitUserRC no', 'X11Forwarding no', 'StrictModes yes',
    'ForceCommand /usr/bin/python3 -I ' + [gate, dir, worker, id, fingerprint].join(' '), '',
  ].join('\n'), { mode: 0o600 });
  const child = spawn('/usr/sbin/sshd', ['-D', '-e', '-f', file], { env: serviceEnv(dir), stdio: ['ignore', 'ignore', 'inherit'] });
  try {
    await once(child, 'spawn');
    await waitFor(dir + '/sshd.pid', child);
    return child;
  } catch (error) {
    await stop(child);
    throw error;
  }
}

/** Use the delivered Linux service as-is, without importing any of its routes,
 * database migrations or credential-bearing configuration into Reading. */
export async function personalHost(root, connection, owner, id, interpreter = '/usr/bin/python3') {
  assert.notEqual(process.getuid(), 0);
  const service = resolve(root, 'execution/service.py');
  const worker = resolve(root, 'execution/worker.py');
  const module = file => import(pathToFileURL(resolve(root, 'server/execution', file)).href);
  const { LinuxEnvironment } = await module('environment.ts');
  const { execute } = await module('client.ts');
  const binding = { owner, id, target: 'beam', mode: 'workspace', directory: '' };
  const workspace = { account: 'self' };
  const config = { hosts: { research: { access: 'local' } },
    targets: { beam: { host: 'research', label: 'private test', owner, modes: { workspace } } } };
  await mkdir('work', { recursive: true });
  const dir = await mkdtemp(resolve('work', 'ssh-agent-'));
  workspace.base = dir + '/project';
  const file = dir + '/bindings.json', socket = dir + '/worker.sock';
  const prior = process.env.FERAE_EXECUTION_SOCKET;
  let broker, daemon;
  const host = new LinuxEnvironment(async env => {
    assert.equal(env, id, 'Only the assigned environment is available');
    return binding;
  });
  async function start() {
    broker = spawn(interpreter, ['-B', service, file, socket], {
      detached: true, env: serviceEnv(dir), stdio: ['ignore', 'ignore', 'inherit'],
    });
    await once(broker, 'spawn');
    // A Unix socket exists after bind(), before listen() accepts requests.
    // Probe a read-only operation within the same startup deadline. Never
    // retry submissions here, including the intentional loss of a receipt.
    await waitFor(socket, broker, async () => {
      try {
        const { targets } = await execute({ owner, op: 'catalog' });
        assert.deepEqual(targets.map(target => target.ref), [binding.target]);
        return true;
      } catch (error) {
        if (error.code === 'EXECUTION_UNAVAILABLE') return false;
        throw error;
      }
    });
  }
  async function close() {
    await stop(broker, true);
    await stop(daemon);
    if (prior === undefined) delete process.env.FERAE_EXECUTION_SOCKET;
    else process.env.FERAE_EXECUTION_SOCKET = prior;
    await rm(dir, { recursive: true, force: true });
  }
  return {
    host, close,
    async connect(version) {
      if (connection === 'ssh') daemon = await loopback(dir, worker, id, version.split('-').at(-1), config);
      await writeFile(file, JSON.stringify(config), { mode: 0o600 });
      process.env.FERAE_EXECUTION_SOCKET = socket;
      await start();
      await execute({ ...binding, op: 'attach' });
      assert.equal((await host.capabilities(id)).connection, connection);
    },
    async loseReceipt(submit) {
      await writeFile(dir + '/hold', '');
      const pending = submit();
      try {
        await waitFor(dir + '/accepted', broker);
        await stop(broker, true);
        await unlink(socket);
      } finally {
        await unlink(dir + '/hold');
      }
      await pending;
      await start();
    },
    runDir(run) { return workspace.base + '/' + id + '/runs/agent-' + run; },
  };
}
