import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('execution input rejects private keys, path traversal, duplicate modules and weaker runtimes', async () => {
  const { taskSpec } = await import('../../server/execution/input.js');
  const manifest = { schema: 1, mode: 'workspace', modules: [] };
  const request = { kind: 'submit', command: 'true', manifest };
  assert.deepEqual(taskSpec({ ...request, host: 'ignored' }, 'workspace'), { ...request, files: {} });
  const item = { name: 'tool', version: '1', install: ':', verify: ':' };
  for (const patch of [
    { command: '-----BEGIN OPENSSH PRIVATE KEY-----' }, { files: { '../secret': 'test' } },
    { files: { input: '-----BEGIN RSA PRIVATE KEY-----' } }, { requireMode: 'vm' },
    { kind: 'apply', requireMode: 'vm' },
    { manifest: { ...manifest, modules: [item, item] } },
    { manifest: { ...manifest, host: 'machine' } },
    { manifest: { ...manifest, modules: [{ ...item, credential: 'secret' }] } },
  ]) assert.throws(() => taskSpec({ ...request, ...patch }, 'workspace'));
});

test('real executor + PostgreSQL: owner fences, reconnect, cancellation and immutable publication',
  { skip: !process.env.FERAE_TEST_EXECUTION_IMAGE || process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: process.env.FERAE_TEST_LINUX_FEM === '1' ? 1800000 : 360000 }, async t => {
    requireDisposableDatabase();
    const original = process.env.DATABASE_URL!;
    const admin = new pg.Client({ connectionString: original });
    await admin.connect();
    const schema = 'execution_' + randomUUID().replaceAll('-', '');
    const directory = resolve('work/database-tests');
    await mkdir(directory, { recursive: true });
    const temp = await mkdtemp(directory + '/execution-');
    const socket = temp + '/service.sock';
    const alice = randomUUID(), bob = randomUUID(), project = randomUUID(), workspace = randomUUID();
    const token = randomBytes(32).toString('hex'), other = randomBytes(32).toString('hex');
    const file = temp + '/bindings.json';
    await writeFile(file, JSON.stringify({ hosts: { local: { access: 'local' } }, targets: {
      test: { label: 'Test', host: 'local', owner: alice, modes: { container: { image: process.env.FERAE_TEST_EXECUTION_IMAGE } } },
    } }));
    const service = spawn('python3', ['execution/service.py', file, socket], { stdio: 'inherit' });
    const url = new URL(original);
    url.searchParams.set('options', '-csearch_path=' + schema + ',public');
    process.env.DATABASE_URL = url.href;
    process.env.FERAE_EXECUTION_SOCKET = socket;
    const { db, migrate, closeDb } = await import('../../server/db.js');
    const { createApp } = await import('../../server/app.js');
    const { hashToken } = await import('../../server/auth.js');
    const { config } = await import('../../server/config.js');
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    try {
      await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await admin.query('CREATE SCHEMA ' + schema);
      await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
      await migrate();
      app = await createApp({ logger: false });
      await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
      for (const [person, cookie] of [[alice,token], [bob,other]]) {
        await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'tester','admin')", [person,workspace]);
        await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), person, hashToken(cookie)]);
      }
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'experiment','workspace')", [project,workspace,alice]);
      assert.ok(existsSync(socket));
      const root = '/api/v1/projects/' + project + '/execution';
      async function api(path: string, data?: object, who = token, status = 200) {
        const response = await app!.inject({ url: root + path, method: data ? 'POST' : 'GET', payload: data,
          headers: { cookie: 'ferae_session=' + who, origin: config.publicOrigin } });
        assert.equal(response.statusCode, status, response.body.slice(0, 200));
        return response;
      }
      assert.equal((await api('/catalog', undefined, other)).json().targets.length, 0);
      const catalog = (await api('/catalog')).json();
      assert.equal(catalog.recipes.find((r: { id: string }) => r.id === 'plot').example.command, 'MPLBACKEND=Agg python plot.py');
      const id = randomUUID();
      const input = { id, target: 'test', mode: 'container' };
      await api('/environments', input, other, 409);
      await api('/environments', input);
      const path = '/environments/' + id;
      const tasks = path + '/tasks';
      await api(tasks, undefined, other, 404);
      const manifest = { mode: 'container', modules: [], schema: 1 };
      async function run(kind: string, command = '') {
        const id = randomUUID();
        const request = { id, kind, manifest, command };
        await api(tasks, request);
        await api(tasks, request);
        const path = tasks + '/' + id;
        if (command === 'sleep 90') {
          assert.equal((await api(path + '/cancel', {})).json().state, 'cancelled');
          return;
        }
        for (let n = 0; n < 100; n++) {
          const status = (await api(path)).json();
          if (status.state !== 'running') {
            assert.equal(status.state, 'succeeded', status.log);
            return id;
          }
          await wait(500);
        }
        assert.fail('Task did not finish');
      }
      await run('apply');
      await run('submit', 'sleep 90');
      const task = await run('submit', 'echo data >> output.txt');
      await api(tasks, { id: task, kind: 'submit', manifest, command: 'false' }, token, 409);
      const artifact = tasks + '/' + task + '/artifacts/output.txt';
      await api(artifact, undefined, other, 404);
      await api(path + '/actions/release', {});
      const cache = (await api(path + '/actions/attach', {})).headers['cache-control'];
      assert.equal(cache, 'private, no-store');
      assert.equal((await api(artifact)).body, 'data\n');
      await api(artifact + '/publish', {});
      await api(path + '/actions/delete', {}, token, 400);
      await api(path + '/actions/delete', { confirm: id });
      const deleted = await db.query('SELECT spec FROM environment_tasks WHERE environment_id=$1', [id]);
      assert.equal(deleted.rowCount, 3);
      for (const task of deleted.rows) assert.deepEqual(task.spec, {});
      await api(tasks, undefined, token, 404);
      const published = '/published/' + task + '/output.txt';
      assert.equal((await api(published, undefined, other)).body, 'data\n');
      await db.query("UPDATE projects SET visibility='private' WHERE id=$1", [project]);
      await api(published, undefined, other, 404);
      if (process.env.FERAE_TEST_LINUX_FEM === '1') {
        const origin = await app.listen({ host: '127.0.0.1', port: 0 });
        const jar = temp + '/cookies';
        const evidence = await mkdtemp(directory + '/fem-');
        const expires = Math.floor(Date.now() / 1000) + 3600;
        await writeFile(jar, '# Netscape HTTP Cookie File\n127.0.0.1\tFALSE\t/\tFALSE\t' +
          expires + '\tferae_session\t' + token + '\n', { mode: 0o600 });
        t.diagnostic('Finite element evidence in ' + evidence);
        await promisify(execFile)('python3', ['execution/accept_project.py', origin, jar, project,
          'test', 'container', evidence, '--release', '--publish'], { timeout: 1500000 });
        const report = JSON.parse(await readFile(evidence + '/report.json', 'utf8'));
        assert.equal(report.installed, true);
        assert.equal(report.recovered, true);
        const publication = JSON.parse(await readFile(evidence + '/publication.json', 'utf8'));
        await api('/environments/' + report.environment + '/actions/delete', { confirm: report.environment });
        const copy = await api('/published/' + publication.task_id + '/result.json');
        assert.equal(copy.json().numerical_mm, 0.5);
      }
    } finally {
      service.kill();
      await app?.close();
      await closeDb();
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
      await rm(temp, { recursive: true, force: true });
    }
  });
