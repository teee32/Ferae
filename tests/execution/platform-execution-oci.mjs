// Explicit live acceptance against a disposable rootless container. No Docker
// client, socket or credential is mounted into the execution environment.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { executePlugin, probePluginEnvironment } from '../../server/platform/execution/index.js';
import { digest } from '../../server/research/text.js';

const project = 'ferae-execution-oci';
const expected = process.env.FERAE_PLUGIN_OCI_EXPECT ?? 'isolated';
const endpoint = process.env.FERAE_PLUGIN_OCI_SOCKET ?? '/var/run/docker.sock';
const tag = process.env.FERAE_PLUGIN_OCI_IMAGE ?? project + ':test';
const source = resolve(process.env.FERAE_PLUGIN_LINUX_SOURCE || '.');
const brokerEnv = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: process.env.HOME,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
};
function docker(...args) {
  return execFileSync('docker', ['--host=unix://' + endpoint, ...args], { encoding: 'utf8', env: brokerEnv }).trim();
}

async function attach(t, cleanup) {
  const { LinuxEnvironment } = await import(pathToFileURL(join(source, 'server/execution/environment.ts')));
  const { execute } = await import(pathToFileURL(join(source, 'server/execution/client.ts')));
  assert.match(endpoint, /^\/[\w./-]+$/u);
  assert.notEqual(process.getuid(), 0);
  const security = JSON.parse(docker('info', '--format', '{{json .SecurityOptions}}'));
  assert.ok(security.includes('name=rootless'));
  assert.ok(security.some(value => value.startsWith('name=seccomp,profile=builtin')));
  const image = docker('image', 'inspect', '--format', '{{.Id}}', tag);
  assert.match(image, /^sha256:[0-9a-f]{64}$/u);
  const base = resolve('work/platform-oci');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(base, 'run-'));
  cleanup.defer(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, 'broker.sock');
  assert.ok(Buffer.byteLength(socket) < 104);
  const original = process.env.FERAE_EXECUTION_SOCKET;
  cleanup.defer(() => {
    if (original === undefined) delete process.env.FERAE_EXECUTION_SOCKET;
    else process.env.FERAE_EXECUTION_SOCKET = original;
  });
  process.env.FERAE_EXECUTION_SOCKET = socket;
  const binding = { id: randomUUID(), owner: randomUUID(), target: 'selected', mode: 'container', directory: '' };
  const name = 'vibe-' + binding.id;
  const engine = join(dir, 'engine');
  // The existing broker drops all capabilities and sets no-new-privileges.
  // This dedicated engine binding adds restrictions, with no host bind mounts.
  await writeFile(engine, [
    '#!/bin/sh', 'set -eu', 'if [ "$1" = create ]; then', '  shift',
    '  set -- create --network none --read-only --label com.ferae.project=' + project +
      ' --label com.ferae.run=' + binding.id +
      ' --tmpfs /tmp:rw,nosuid,nodev,noexec,size=33554432,mode=1777 "$@"',
    'fi', 'exec docker --host=unix://' + endpoint + ' "$@"', '',
  ].join('\n'), { mode: 0o700 });
  const config = join(dir, 'bindings.json');
  await writeFile(config, JSON.stringify({
    hosts: { machine: { access: 'local' } },
    targets: { selected: { owner: binding.owner, host: 'machine', label: project, modes: { container: { engine, image } } } },
  }), { mode: 0o600 });
  const child = spawn('/usr/bin/python3', ['-B', join(source, 'execution/service.py'), config, socket],
    { stdio: ['ignore', 'ignore', 'inherit'], env: brokerEnv });
  const done = once(child, 'close');
  cleanup.defer(async () => { child.kill(); await done; });
  for (let i = 0; i < 60 && !existsSync(socket) && child.exitCode === null; ++i) await delay(100);
  assert.ok(existsSync(socket), 'Could not start Linux execution service');
  const containers = () => docker('ps', '-aq', '--filter', 'label=com.ferae.run=' + binding.id);
  const volumes = () => docker('volume', 'ls', '-q', '--filter', 'name=^' + name + '$');
  assert.equal(containers(), '');
  assert.equal(volumes(), '');
  let attached = false;
  cleanup.defer(async () => {
    try {
      if (attached) await execute({ ...binding, op: 'delete', confirm: binding.id });
    } finally {
      if (containers()) {
        docker('stop', name);
        docker('rm', name);
      }
      if (volumes() === name) docker('volume', 'rm', name);
      assert.equal(containers(), '');
      assert.equal(volumes(), '');
    }
  });
  await execute({ ...binding, op: 'attach' });
  attached = true;
  assert.ok(containers());
  const inspect = field => JSON.parse(docker('inspect', '--format', '{{json .' + field + '}}', name));
  const cgroup = docker('info', '--format', '{{.CgroupDriver}}');
  t.diagnostic(JSON.stringify({ image, cgroup, memory: inspect('HostConfig.Memory'),
    nanoCpus: inspect('HostConfig.NanoCpus'), pids: inspect('HostConfig.PidsLimit') }));
  if (cgroup === 'none') t.diagnostic('No container-wide cgroup limits for CPU, memory or PIDs');
  assert.equal(inspect('Image'), image);
  assert.equal(inspect('HostConfig.NetworkMode'), 'none');
  assert.equal(inspect('HostConfig.Privileged'), false);
  assert.equal(inspect('HostConfig.ReadonlyRootfs'), true);
  assert.deepEqual(inspect('HostConfig.CapDrop'), ['ALL']);
  assert.deepEqual(inspect('HostConfig.SecurityOpt'), ['no-new-privileges']);
  assert.deepEqual(inspect('Mounts').map(m => [m.Type, m.Name, m.Destination]), [['volume', name, '/project']]);
  const adapter = new LinuxEnvironment(async id => {
    assert.equal(id, binding.id);
    return binding;
  });
  return { kind: 'linux', adapter, id: binding.id, run_id: randomUUID(), requireMode: 'container' };
}

async function preflight(t, { id, adapter }) {
  const capabilities = await adapter.capabilities(id);
  assert.equal(capabilities.runtime, 'container');
  assert.equal(capabilities.connection, 'local');
  assert.ok(capabilities.programs.includes('python'));
  assert.ok(capabilities.programs.includes('node'));
  const run = randomUUID();
  // Fixed operator diagnostic only. No package code, user payload or secrets.
  const code = [
    'import ctypes, json, os, pathlib, subprocess, sys',
    'ctypes.CDLL("libseccomp.so.2")',
    'status = dict(row.split(":",1) for row in pathlib.Path("/proc/self/status").read_text().splitlines())',
    'assert not os.path.exists("/var/run/docker.sock")',
    'assert os.listdir("/sys/class/net") == ["lo"]',
    'assert int(status["CapEff"], 16) == 0 and int(status["NoNewPrivs"]) == 1 and int(status["Seccomp"]) == 2',
    'assert os.getuid() != 0',
    'print(json.dumps({"uid":os.getuid(), "python":sys.version.split()[0],',
    ' "bwrap":subprocess.check_output(["/usr/bin/bwrap","--version"], text=True).strip()}))',
  ].join('\n');
  await adapter.submit(id, { id: run, program: 'python', args: ['-I', '-S', '-c', code], inputs: {}, outputs: [] });
  while (await adapter.status(id, run) === 'running') await delay(100, undefined, { signal: t.signal });
  const result = JSON.parse(Buffer.from((await adapter.collect(id, run)).stdout).toString());
  t.diagnostic(JSON.stringify(result));
  assert.ok(result.uid > 0);
  assert.match(result.bwrap, /^bubblewrap [\d.]+$/u);
}

async function plugin(t, environment) {
  const probe = await probePluginEnvironment(environment);
  const files = new Map();
  for (const path of ['LICENSE.txt', 'plugin.json', 'scripts/generate_report.py']) {
    files.set(path, await readFile(new URL('../fixtures/plugin-skill-report/' + path, import.meta.url)));
  }
  const packageDigest = digest(JSON.stringify([...files].map(([path, data]) => ({
    path, size: data.length, sha256: digest(data),
  }))));
  const request = {
    packageDigest, files, environment, tool: 'generate_report', authorize: async () => {}, signal: t.signal,
    inputs: { 'history.json': Buffer.from('{"history":[{"description":"rootless-oci","iteration":1}]}') },
  };
  if (expected === 'isolated') {
    assert.equal(probe.available, true, probe.reason ?? 'unknown isolation failure');
    const result = await executePlugin(request);
    assert.equal(result.exit_code, 0);
    assert.match(result.outputs['report.html'].toString(), /rootless-oci/u);
    return;
  }
  assert.equal(probe.available, false);
  assert.deepEqual(probe.programs, []);
  assert.match(probe.reason, /命名空间/u);
  t.diagnostic(probe.reason);
  await assert.rejects(executePlugin(request), { code: 'plugin_runner_unavailable', statusCode: 503, message: probe.reason });
  const receipt = await environment.adapter.collect(environment.id, environment.run_id);
  assert.deepEqual(JSON.parse(Buffer.from(receipt['receipt.json']).toString()),
    { error: 'sandbox_unavailable', reason: 'namespace' });
  for (const name of ['stdout', 'stream.out', 'stream.err', 'o0']) assert.equal(receipt[name].byteLength, 0);
}

test('Linux execution service with a dedicated rootless Docker engine', { timeout: 90_000 }, async t => {
  assert.ok(['isolated', 'blocked'].includes(expected));
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const environment = await attach(t, cleanup);
  let verified = false;
  await t.test('non-root operator preflight with no network, host binds, capabilities or writable root', async child => {
    await preflight(child, environment);
    verified = true;
  });
  if (!verified) return;
  const name = expected === 'isolated' ? 'actual plugin generates HTML under nested isolation'
    : 'namespace denial blocks plugin execution without artifacts or fallback';
  await t.test(name, child => plugin(child, environment));
});
