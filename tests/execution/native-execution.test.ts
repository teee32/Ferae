import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { executionEditor, executionRoot } from '../../sdk/client/src/protocol/workspace/execution-editor.js';

// Requires the Linux execution candidate in a trial merge. Creates a private,
// loopback-only SSH service with ephemeral credentials. No existing hosts used.
test('real SSH execution workspace via project HTTP routes', {
  skip: process.env.FERAE_NATIVE_SSH !== '1' || process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 240000,
}, async t => {
  requireDisposableDatabase();
  assert.ok(existsSync('execution/service.py'));
  const root = await mkdtemp(join(homedir(), 'editor-ssh-'));
  const file = (name: string) => join(root, name);
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const python = execFileSync('python3', ['-c', 'import ensurepip,sys;print(sys.executable)']).toString().trim();
  const user = randomUUID(), project = randomUUID(), workspace = randomUUID(), token = randomUUID(), environment = randomUUID();
  const username = userInfo().username;
  assert.notEqual(username, 'root');
  for (const key of ['host', 'client']) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file(key)]);
  const fingerprint = execFileSync('ssh-keygen', ['-lf', file('host.pub')]).toString().split(' ')[1];
  await writeFile(file('known'), '[127.0.0.1]:' + port + ' ' + await readFile(file('host.pub'), 'utf8'));
  await writeFile(file('sshd.conf'), [
    'ListenAddress 127.0.0.1', 'Port ' + port, 'HostKey ' + file('host'), 'PidFile ' + file('pid'),
    'AuthorizedKeysFile ' + file('client.pub'), 'AllowUsers ' + username, 'PasswordAuthentication no',
    'KbdInteractiveAuthentication no', 'UsePAM no', 'DisableForwarding yes', 'PermitTTY no',
    'SetEnv PATH=' + dirname(python) + ':/usr/bin:/bin', '',
  ].join('\n'));
  const ssh = spawn('/usr/sbin/sshd', ['-D', '-f', file('sshd.conf'), '-E', file('sshd.log')]);
  await writeFile(file('bindings.json'), JSON.stringify({
    credentials: { test: file('client') },
    hosts: { linux: { access: 'ssh', host: '127.0.0.1', port, user: username, credential: 'test', knownHosts: file('known'), fingerprint } },
    targets: { test: { owner: user, host: 'linux', label: 'Loopback', modes: { workspace: { base: file('data') } } } },
  }));
  process.env.FERAE_EXECUTION_SOCKET = file('socket');
  const service = spawn(python, ['execution/service.py', file('bindings.json'), file('socket')], { stdio: 'inherit' });
  t.after(async () => { service.kill(); ssh.kill(); if (!t.passed) t.diagnostic(await readFile(file('sshd.log'), 'utf8')); await rm(root, { recursive: true, force: true }); });
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const schema = 'editor_ssh_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { createApp } = await import('../../server/app.js');
  const { db, migrate, closeDb } = await import('../../server/db.js');
  const { config } = await import('../../server/config.js');
  const { hashToken } = await import('../../server/auth.js');
  const app = await createApp({ logger: false });
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    await app.close(); await closeDb();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end();
  });
  await migrate();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'native')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'native','owner')", [user, workspace]);
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'native')", [project, workspace, user]);
  await db.query("INSERT INTO sessions(id,token_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), hashToken(token), user]);
  const host = await app.listen({ host: '127.0.0.1', port: 0 });
  // Supply browser-relative URLs and session credentials to the actual HTTP client.
  globalThis.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('Origin', config.publicOrigin);
    headers.set('Cookie', 'ferae_session=' + token);
    return original(host + String(input), { ...init, headers });
  };
  const api = async (path: string, data?: object) => {
    const response = await fetch('/api/v1' + path, data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {});
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  };
  const environments = executionRoot(project) + '/environments';
  await api(environments, { id: environment, target: 'test', mode: 'workspace' });
  const tasks = environments + '/' + environment + '/tasks';
  const apply = await api(tasks, { id: randomUUID(), kind: 'apply', manifest: { schema: 1, mode: 'workspace', modules: [] } });
  for (let i = 0; i < 80; i++) {
    const result = await api(tasks + '/' + apply.id);
    if (result.state !== 'running') { assert.equal(result.state, 'succeeded', result.log); break; }
    await delay(500);
  }
  const initial = Buffer.from('# Agent created\r\n');
  const source = await api('/native-sources', { project_id: project, filename: 'test.md', channel: 'agent', content_base64: initial.toString('base64') });
  assert.ok((await api('/native-sources?project_id=' + project)).execution);
  const base = '/native-sources/' + source.artifact_id;
  const ticket = await api(base + '/handoffs', { channel: 'workspace', execution_id: environment, version: 1 });
  const editor = executionEditor(project, ticket.environment_id, ticket.id, 'test.md', async (path, init) => {
    const response = await fetch(path, init);
    assert.ok(response.ok, response.statusText);
    return response;
  });
  await editor.open(Uint8Array.from(initial).buffer);
  assert.equal((await editor.inspect()).sha256, ticket.base_sha256);
  // Simulate the user on the target host through the actual Vim executable.
  execFileSync('vi', ['-Nu', 'NONE', '-n', '-es', '-c', 'normal! GoSSH user saved', '-c', 'wq', '--', join(root, 'data', environment, editor.relative)]);
  const save = await editor.inspect();
  assert.notEqual(save.sha256, source.sha256);
  const saved = await api(base + '/handoffs/' + ticket.id + '/return', {
    filename: save.file.name, content_base64: Buffer.from(await save.file.arrayBuffer()).toString('base64'),
  });
  assert.equal(saved.version, 2);
  assert.equal(saved.sha256, save.sha256);
  assert.match(await (await fetch('/api/v1' + base + '/versions/2')).text(), /SSH user saved/);
  await db.query('UPDATE research_environments SET deleted_at=now() WHERE id=$1', [environment]);
  await assert.rejects(editor.inspect());
});
