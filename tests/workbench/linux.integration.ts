// Use a disposable PostgreSQL database and a private test image.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';
import { LinuxEnvironment, type LinuxManifest } from '../../server/workbench/linux.js';
import { environmentContract } from './environment-contract.js';
import { Engine } from '../../server/workbench/engine.js';
import { Store } from '../../server/workbench/store.js';
import { circuit } from '../../server/workbench/extensions/circuit.js';

test('project API + Linux broker + unprivileged workspace + ngspice', { timeout: 120000 }, async (t) => {
  requireDisposableDatabase();
  assert(existsSync('execution/service.py'), 'Run from the Ferae checkout root with execution/service.py available');
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  const schema = 'contract_' + randomBytes(8).toString('hex');
  const actor = randomUUID(),
    project = randomUUID(),
    workspace = randomUUID(),
    env = randomUUID();
  const token = randomBytes(32).toString('hex');
  const directory = resolve('work/database-tests');
  await mkdir(directory, { recursive: true });
  const dir = await mkdtemp(directory + '/aw-');
  const container = 'aw-' + env;
  t.after(async () => {
    try {
      execFileSync('docker', ['rm', '-f', container]);
    } finally {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
  await writeFile(
    dir + '/config.json',
    JSON.stringify({
      hosts: { here: { access: 'local' } },
      targets: {
        lab: {
          owner: actor,
          host: 'here',
          label: 'Test',
          modes: {
            workspace: { account: 'scientist', home: '/home/scientist', base: '/home/scientist/test' },
          },
        },
      },
    }),
  );
  execFileSync('docker', [
    'run',
    '-d',
    '--network',
    'none',
    '--name',
    container,
    '-v',
    resolve('execution') + ':/execution:ro',
    '-v',
    dir + ':/test',
    process.env.FERAE_TEST_WORKBENCH_IMAGE || 'workbench-contract:local',
  ]);
  process.env.FERAE_EXECUTION_SOCKET = dir + '/agent.sock';
  for (let i = 0; i < 100 && !existsSync(process.env.FERAE_EXECUTION_SOCKET); i++) await delay(50);
  assert(existsSync(process.env.FERAE_EXECUTION_SOCKET));
  execFileSync('docker', ['exec', container, 'chown', '--reference=/test', '/test/agent.sock']);
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query(
    'CREATE TABLE ' +
      schema +
      '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, migrate, closeDb } = await import('../../server/db.js');
  const { createApp } = await import('../../server/app.js');
  const { hashToken } = await import('../../server/auth.js');
  const { config } = await import('../../server/config.js');
  await migrate();
  const app = await createApp({ logger: false });
  t.after(async () => {
    await app.close();
    await closeDb();
  });
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
  await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'tester','admin')", [
    actor,
    workspace,
  ]);
  await db.query(
    "INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [randomUUID(), actor, hashToken(token)],
  );
  await db.query(
    "INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'test','private')",
    [project, workspace, actor],
  );
  const request = async (path: string, body?: object) => {
    const res = await app.inject({
      url: path,
      method: body ? 'POST' : 'GET',
      payload: body,
      headers: { cookie: 'ferae_session=' + token, origin: config.publicOrigin },
    });
    return new Response(new Uint8Array(res.rawPayload), { status: res.statusCode });
  };
  const root = '/api/v1/projects/' + project + '/execution/environments';
  const create = await request(root, { id: env, target: 'lab', mode: 'workspace' });
  assert(create.ok, await create.text());
  const manifest: LinuxManifest = {
    schema: 1,
    mode: 'workspace',
    modules: ['node', 'ngspice'].map((name) => ({
      name,
      install: ':',
      version: 'system',
      verify: name + ' --version',
    })),
  };
  const host = new LinuxEnvironment(project, request, { [env]: manifest });
  const apply = randomUUID();
  const result = await request(root + '/' + env + '/tasks', { id: apply, kind: 'apply', manifest });
  assert(result.ok, await result.text());
  while ((await host.status(env, apply)) === 'running') await delay(200);
  assert.equal(await host.status(env, apply), 'succeeded');
  await environmentContract(host, env);
  const { readingEnvironment } = await import('../../server/execution/reading.js');
  const native = readingEnvironment(
    { id: actor, workspace_id: workspace, name: 'tester', role: 'admin' },
    project,
    env,
  );
  await environmentContract(native, env);
  const engine = new Engine({ extensions: [circuit], host: native, environments: [env] });
  const store = new Store(':memory:');
  t.after(async () => {
    await engine.close();
    store.db.close();
  });
  store.create(actor, 'test', project);
  const space = store.open(actor, project);
  const revision = engine.edit(space, {
    name: 'circuit.json',
    base: null,
    media: 'application/json',
    content: JSON.stringify({ targetHz: 1000, capacitanceNF: 22, resistanceOhm: 15915 }),
  });
  const run = engine.submit(space, {
    session: space.session('test').id,
    goal: 'retune',
    template: 'retune',
    tools: ['retune_rc', 'simulate_rc'],
    inputs: [revision.id],
    environment: env,
  });
  while (['queued', 'running'].includes(space.task(run.id).status)) await delay(150);
  const done = space.task(run.id);
  assert.equal(done.status, 'succeeded', done.reason);
  assert.equal(done.steps[1].validation, 'passed');
  assert.match(space.read(done.pins['filter.cir']).toString(), /22n/);
  const external = done.steps[1].runs[0];
  assert((await native.collect(env, external))['sweep.txt'].length > 0);
  await db.query('DELETE FROM sessions WHERE user_id=$1', [actor]);
  await assert.rejects(host.capabilities(env));
  await db.query('UPDATE users SET active=false WHERE id=$1', [actor]);
  await assert.rejects(native.collect(env, external));
});
