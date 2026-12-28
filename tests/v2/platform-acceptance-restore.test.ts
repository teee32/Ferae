import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { archive } from '../../domain-sdk/dev/package.js';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroup } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';

const runFile = promisify(execFile);

test('restored Reading agent graph keeps approval, protection, plugin identity, version pins and project revocation', {
  skip: process.env.VIBE_INTEGRATION_TESTS !== '1' || process.env.VIBE_PG_RESTORE_TESTS !== '1',
}, async t => {
  // The fixture requires an explicitly disposable database. No automatic
  // worker runs during the snapshot and only the random fixture schema moves.
  const { app, db, owner, member, workspace, login } = await fixture(t, { agentWorker: false });
  const { name: schema } = (await db.query<{ name: string }>('SELECT current_schema() AS name')).rows[0];
  const url = new URL(process.env.DATABASE_URL!);
  assert.match(schema, /^domain_[a-f0-9]{32}$/);
  assert.equal(url.searchParams.get('options'), '-csearch_path=' + schema + ',public');
  const dir = await mkdtemp(join(tmpdir(), 'agent-acceptance-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'graph.dump');
  const env = { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: url.pathname.slice(1) };
  const { migrate } = await import('../../server/db.js');
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const operator = client(app, owner);
  const { request } = operator;
  const { id: project } = await request('POST', 'projects', { title: 'Isolated restore', visibility: 'private' }, 201);
  const files = connectReading({ project_id: project, api, headers: owner });
  const original = 'Keep this text\n\nBefore review\n';
  const base = await files.save({ kind: 'markdown' }, original);
  const policy = 'artifacts/' + base.artifact_id + '/agent-protection';
  const locked = await request('PUT', policy, { revision: 0, head_id: base.id, ranges: [{ start: 1, end: 1 }] });
  const { pkg, path, staged } = await operator.stage((await archive('domain-sdk/examples/isolated-writing')).zip);
  const sha256 = pkg.files.find((f: { path: string }) => f.path === pkg.model.domain.frontend).sha256;
  await operator.enable(path, { version: staged.version, skills: [], domain: true, frontend: { tools: [], sha256 } });
  const entry = 'projects/' + project + '/' + path + '/frontend';
  const pin = await request('GET', entry + '/status');
  const collaborator = client(app, member);
  const users = (await db.query<{ id: string; role: string }>('SELECT id,role FROM users WHERE workspace_id=$1', [workspace])).rows;
  const editor = users.find(row => row.role === 'member')!.id;
  await request('POST', 'projects/' + project + '/members', { user_id: editor, role: 'editor' });
  const metadata = 'artifact-versions/' + base.id;
  assert.equal((await collaborator.request('GET', metadata)).sha256, base.sha256);
  await request('DELETE', 'projects/' + project + '/members/' + editor);

  const route = 'projects/' + project + '/agent-groups';
  const key = { 'idempotency-key': randomUUID() };
  const spec = {
    goal: 'Resume after restore',
    tasks: [
      { kind: 'tool', tool: 'writing.revise', key: 'author', goal: 'Prepare a candidate',
        context: original.replace('Before review', 'Reviewed'), input_version_ids: [base.id], edit_version_id: base.id },
      { kind: 'tool', tool: 'research.report', key: 'report', goal: 'Publish a pinned index',
        depends_on: ['author'], input_version_ids: [base.id], approval: true },
    ],
  };
  const group: AgentGroup = await request('POST', route, spec, 202, key);
  const groupPath = 'agent-groups/' + group.id;
  assert.equal(await processAgentTask(readingHost([])), true);
  const snapshot: AgentGroup = await request('GET', groupPath);
  assert.equal(snapshot.status, 'waiting_approval');
  assert.ok(snapshot.tasks[0].result?.proposal_id);
  const proposal = 'agent-proposals/' + snapshot.tasks[0].result.proposal_id;
  const before = await request('GET', proposal);
  const ledger = async () => (await db.query('SELECT name,applied_at FROM schema_migrations ORDER BY name')).rows;
  const migrations = await ledger();
  await runFile('pg_dump', ['--format=custom', '--no-owner', '--schema', schema, '-f', file], { env });

  // Prove the snapshot gets restored by making deliberate post-snapshot changes.
  const cancelled = await request('POST', groupPath + '/actions', { action: 'cancel', revision: snapshot.revision });
  assert.equal(cancelled.status, 'cancelled');
  const afterDump = await files.commit(base, 'A manual change after the snapshot\n');
  assert.notEqual(afterDump.id, base.id);
  await runFile('pg_restore', ['--single-transaction', '--clean', '--if-exists', '--no-owner', '--dbname', env.PGDATABASE, file], { env });
  await migrate();
  await migrate();
  assert.deepEqual(await ledger(), migrations);
  const fresh = client(app, await login(users.find(row => row.role === 'owner')!.id));
  assert.deepEqual(await fresh.request('GET', groupPath), snapshot);
  assert.deepEqual(await fresh.request('POST', route, spec, 202, key), snapshot);
  assert.deepEqual(await fresh.request('GET', entry + '/status'), pin);
  assert.equal((await fresh.request('GET', entry)).sha256, sha256);
  assert.deepEqual(await fresh.request('GET', policy), locked);
  assert.deepEqual(await fresh.request('GET', proposal), before);
  await fresh.request('GET', 'artifact-versions/' + afterDump.id, undefined, 404);
  await collaborator.request('GET', metadata, undefined, 404);
  assert.equal(await processAgentTask(readingHost([])), false);
  const accept = { head_id: base.id, groups: [before.groups[0].id] };
  const { version } = await fresh.request('POST', proposal + '/accept', accept);
  assert.equal((await fresh.request('POST', proposal + '/accept', accept)).version.id, version.id);
  assert.equal(Buffer.from(await files.download(version.id)).toString(), original.replace('Before review', 'Reviewed'));
  await fresh.request('POST', groupPath + '/actions', { revision: snapshot.revision, action: 'approve', task_key: 'report' });
  assert.equal(await processAgentTask(readingHost([])), true);
  assert.equal(await processAgentTask(readingHost([])), false);
  const completed: AgentGroup = await fresh.request('GET', groupPath);
  assert.equal(completed.status, 'succeeded');
  const report = await files.version(completed.tasks[1].result!.version_id!);
  assert.deepEqual(report.input_version_ids, [base.id]);
  assert.equal(Buffer.from(await files.download(base.id)).toString(), original);
  assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [completed.tasks[1].run_id])).rowCount, 1);
});
