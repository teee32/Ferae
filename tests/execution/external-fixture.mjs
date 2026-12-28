import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import pg from 'pg';
import { client, sha } from '../../scripts/work-client.mjs';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

const future = () => new Date(Date.now() + 3_600_000).toISOString();
export const binding = { tool: 'plot_csv', version: '1', environment: 'local' };

export async function setup(t, extraExecutors = async () => []) {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  await mkdir('work', { recursive: true });
  const root = await mkdtemp(resolve('work', 'external-'));
  const url = new URL(process.env.DATABASE_URL);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'external_test_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query('CREATE TABLE ' + schema + '.schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  process.env.DATA_DIR = root;

  const { db, migrate } = await import('../../server/db.ts');
  const { createApp } = await import('../../server/app.ts');
  const { projectExecutors } = await import('../../server/handoff/domains.ts');
  const { config } = await import('../../server/config.ts');
  const { hashToken } = await import('../../server/auth.ts');
  const clients = [];
  let app;
  t.after(async () => {
    await Promise.allSettled(clients.map(sdk => sdk.close()));
    await app?.close();
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });
  await migrate();
  await migrate();
  const workspace = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'workspace')", [workspace]);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const lateReceipt = () => {
    const bytes = Buffer.from('late publication');
    return { status: 'succeeded', content: { byte_size: bytes.length, sha256: sha(bytes) },
      bytes: (async function* () { yield bytes; })() };
  };
  const delayed = {
    ...binding, tool: 'delayed', enabled: () => true, idempotent: false,
    async lookup() { return { status: 'unknown' }; },
    async cancel() {},
    async submit(request) {
      started.resolve(request.run_id);
      await release.promise;
      return lateReceipt();
    },
  };
  const staged = { ready: Promise.withResolvers(), release: Promise.withResolvers(), sent: false };
  const staging = {
    ...delayed, tool: 'stage',
    async submit(request) {
      await Array.fromAsync(request.read(request.input.input_version_ids[0]));
      staged.ready.resolve(request.run_id);
      await staged.release.promise;
      await request.authorize();
      staged.sent = true;
      return { status: 'running' };
    },
  };
  const cancelling = { ready: Promise.withResolvers(), release: Promise.withResolvers() };
  const cancellable = {
    ...delayed, tool: 'cancellable',
    async submit(request) {
      cancelling.ready.resolve(request.run_id);
      await cancelling.release.promise;
      return lateReceipt();
    },
  };
  app = await createApp({ logger: false, executors: [
    ...projectExecutors(), delayed, staging, cancellable, ...await extraExecutors(),
  ] });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  async function login(role) {
    const id = randomUUID(), cookie = randomUUID();
    await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'tester',$3)", [id, workspace, role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [randomUUID(), id, hashToken(cookie)]);
    return { ...client(origin, cookie, config.publicOrigin), id, cookie };
  }
  const alice = await login('member'), bob = await login('member'), adminUser = await login('admin');
  const { id: project } = await alice.post('/projects', { title: 'project A', visibility: 'private' });
  const { id: other } = await alice.post('/projects', { title: 'B', visibility: 'private' });
  const addBob = () => db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, bob.id]);
  await addBob();
  const base = '/projects/' + project;
  const grants = base + '/external-clients';
  const grant = (user, options) => user.post(grants, { label: 'test agent', expires_at: future(), ...options });
  const revoke = async id => (await alice.request(grants + '/' + id, { method: 'DELETE' })).json();
  const api = token => async (name, args = {}, headers = {}) => {
    const response = await fetch(origin + '/api/v1/external/call', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...headers },
      body: JSON.stringify({ name, arguments: args }),
    });
    const body = await response.json();
    if (!response.ok) throw Object.assign(new Error(body.error.code), { code: body.error.code, status: response.status });
    return body.result;
  };
  const connect = async (token, mode = 'auto', stdio = false) => {
    const traffic = [];
    const receipts = [];
    const transport = stdio ? new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'server/external/stdio.ts'],
      env: { FERAE_ORIGIN: origin, FERAE_EXTERNAL_TOKEN: token },
    }) : new StreamableHTTPClientTransport(new URL('/api/v1/external/mcp', origin), {
      requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error' },
      fetch: async (url, init) => {
        if (init.body) traffic.push(JSON.parse(init.body));
        const response = await fetch(url, init);
        if (response.status === 202) receipts.push({
          type: response.headers.get('content-type'), bytes: (await response.clone().arrayBuffer()).byteLength,
        });
        return response;
      },
    });
    const sdk = new Client({ name: 'integration-client', version: '1' }, {
      capabilities: {}, versionNegotiation: { mode }, logger: {}, inputRequired: { autoFulfill: false },
    });
    clients.push(sdk);
    await sdk.connect(transport);
    return { sdk, traffic, receipts };
  };
  async function terminal(id) {
    const items = await Array.fromAsync(alice.watch(id, '', AbortSignal.timeout(15000)));
    return items.at(-1);
  }
  return { alice, bob, addBob, adminUser, project, other, grant, revoke, grants, base, api, connect,
    terminal, started, release, db, origin, publicOrigin: config.publicOrigin, staged, cancelling };
}

export async function exerciseExamples(t, { alice, project, origin, publicOrigin, api }) {
  const csv = await alice.save({ project_id: project, kind: 'csv' }, Buffer.from('sample,value\nold,12\nb,14'));
  const example = async (file, env, ...args) => {
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'tsx', 'examples/external-agents/' + file + '.ts', ...args], {
        env: { FERAE_ORIGIN: origin, FERAE_PROJECT_ID: project, FERAE_INPUT_VERSION: csv.id, ...env },
      });
    assert.equal(stdout.includes(alice.cookie), false);
    return stdout.trim().split('\n').map(row => JSON.parse(row));
  };
  const owner = { FERAE_PUBLIC_ORIGIN: publicOrigin, FERAE_SESSION: alice.cookie };
  const [issued] = await example('authorize', owner);
  t.after(() => rm(issued.token_file, { force: true }));
  const token = await readFile(issued.token_file, 'utf8');
  assert.equal((await stat(issued.token_file)).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(issued).includes(token), false);
  const result = await example('chart', { FERAE_EXTERNAL_TOKEN_FILE: issued.token_file });
  assert.equal(JSON.stringify(result).includes(token), false);
  const { path, digest } = result.at(-1);
  t.after(() => rm(path, { force: true }));
  const svg = await readFile(path);
  assert.equal(sha(svg), digest);
  assert.match(svg.toString(), /old · 12/);
  await example('authorize', owner, 'revoke', issued.client_id);
  const shared = { ...owner, FERAE_PROJECT: project, FERAE_PROJECT_ID: undefined };
  const [second] = await example('authorize', shared);
  t.after(() => rm(second.token_file, { force: true }));
  await example('authorize', shared, 'revoke', second.client_id);
  await assert.rejects(api(token)('project_info'), { status: 401 });
}
