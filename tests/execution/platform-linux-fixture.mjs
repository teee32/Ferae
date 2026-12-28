// Real Linux workspace and Ferae worker processes for the integrated checkout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.ts';
import { fixture } from '../domain/database.ts';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { client, until } from '../agents/platform-client.ts';

const servicePath = fileURLToPath(new URL('../../execution/service.py', import.meta.url));
const workerPath = fileURLToPath(new URL('./platform-linux-interruption-worker.mjs', import.meta.url));

// A unique value links the sandbox's stdout, private receipt and published file.
async function install(admin, name, delaySeconds) {
  const script = `import json, os, secrets${delaySeconds ? ', time' : ''}
from pathlib import Path
assert os.geteuid() != 0
seed = Path("/input/seed.md").read_text()
nonce = secrets.token_hex(16)
print(nonce, flush=True)${delaySeconds ? '\ntime.sleep(' + delaySeconds + ')' : ''}
Path("/output/report.json").write_text(json.dumps({"nonce": nonce, "seed": seed}))
`;
  const pkg = await admin.stage(zipSync({
    'plugin.json': Buffer.from(JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'real-' + name, version: '1.0.0',
      extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools: [
        { name: 'run', runtime: 'python', entry: 'scripts/run.py', inputs: ['seed.md'],
          outputs: ['report.json'], timeout_ms: 30_000 },
      ] } },
    })), 'scripts/run.py': Buffer.from(script),
  }));
  const active = await admin.enable(pkg.path, { version: pkg.staged.version, skills: [],
    execution: { environments: ['workspace'], tools: ['run'] } });
  return { installation_id: active.id, version: pkg.pkg.digest };
}

async function spawnWorker(cleanup, root, socket, signal) {
  const child = spawn(process.execPath, ['--import', 'tsx', workerPath], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], signal,
    env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, DATA_DIR: root, TMPDIR: root,
      NODE_ENV: 'test', FERAE_INTEGRATION_TESTS: '1', PLUGINS_ENABLED: 'true',
      FERAE_PLUGIN_REMOTE_MODES: 'workspace', FERAE_EXECUTION_SOCKET: socket },
  });
  // A parent-initiated IPC disconnect may emit only 'exit' on Node 24.
  // The worker has no piped streams to drain.
  const exited = once(child, 'exit');
  const shutdown = async () => {
    if (child.connected) child.disconnect();
    return exited;
  };
  cleanup.defer(shutdown);
  const [ready] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(ready, 'ready', 'Ferae worker did not start');
  return { child, exited, shutdown };
}

export async function linuxFixture(t, { title, label, delaySeconds = 0 }) {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE, 'Use the explicit disposable DATABASE_URL');
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.notEqual(process.getuid(), 0);
  assert.ok(existsSync(servicePath), 'Use the integrated Linux execution checkout');
  const cleanup = new AsyncDisposableStack();
  // Test hooks run in insertion order. Dispose this stack before fixture()
  // closes the app and pool. Workers and any test relay register last, so
  // they stop before we detach the workspace and terminate the service.
  t.after(() => cleanup.disposeAsync());
  const name = label.toLowerCase();
  const root = await mkdtemp('/tmp/ferae-' + name + '-');
  cleanup.defer(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, 'broker.sock'), workspace = join(root, 'projects'), config = join(root, 'bindings.json');
  process.env.DATA_DIR = root;
  delete process.env.DATA_DIR_FILE;
  process.env.FERAE_PLUGIN_REMOTE_MODES = 'workspace';
  process.env.FERAE_EXECUTION_SOCKET = socket;
  delete process.env.FERAE_PLUGIN_SANDBOX;
  delete process.env.FERAE_EXECUTION_TOOLS_FILE;
  const { app, db, member, owner, login } = await fixture(t);
  const admin = client(app, owner), editor = client(app, member);
  const actor = (await editor.request('GET', 'auth/me')).user.id;
  const { id: project_id } = await admin.request('POST', 'projects', { title, visibility: 'private' }, 201);
  await admin.request('POST', 'projects/' + project_id + '/members', { user_id: actor, role: 'editor' });
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id, headers: member });
  await writeFile(config, JSON.stringify({
    hosts: { local: { access: 'local' } },
    targets: { dedicated: { host: 'local', label, owner: actor,
      modes: { workspace: { account: 'self', base: workspace } } } },
  }), { mode: 0o600 });
  // The execution service's self-account probe requires venv and ensurepip in the operator's
  // Python. The sandbox supervisor still enforces its system interpreter.
  const service = spawn('python3', ['-B', servicePath, config, socket], {
    cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
  });
  const closed = once(service, 'close');
  cleanup.defer(async () => { service.kill(); await closed; });
  await until(async () => existsSync(socket), Boolean);
  const path = 'projects/' + project_id + '/execution/environments', environment = randomUUID();
  await editor.request('POST', path, { id: environment, target: 'dedicated', mode: 'workspace', directory: '' });
  cleanup.defer(() => editor.request('POST', path + '/' + environment + '/actions/delete', { confirm: environment }));
  const plugin = await install(admin, name, delaySeconds);
  const original = 'pinned-' + randomUUID();
  const base = await sdk.save({ kind: 'markdown' }, original);
  return {
    cleanup, root, socket, db, sdk, plugin, environment, original, base,
    reconnect: async () => connectReading({ api, project_id, headers: await login(actor) }),
    startWorker: (endpoint = socket) => spawnWorker(cleanup, root, endpoint, t.signal),
    runFiles(run) {
      const runs = join(workspace, environment, 'runs'), directory = join(runs, 'agent-' + run);
      return { runs, directory, read: name => readFile(join(directory, name), 'utf8') };
    },
  };
}
