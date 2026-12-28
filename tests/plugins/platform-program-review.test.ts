import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.js';
import type { TaskSpec } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

test('approved scripts with builtin names use their own grants and return reviewable Markdown only', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1' || process.env.FERAE_PLUGIN_REQUIRE_SANDBOX !== '1',
}, async t => {
  process.env.FERAE_PLUGIN_SANDBOX = 'bubblewrap';
  const { app, owner, db } = await fixture(t);
  const { request, stage, enable } = client(app, owner);
  const { transaction } = await import('../../server/db.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const { readingHost } = await import('../../server/platform/reading.js');
  const host = readingHost([]);
  const { id: project_id } = await request('POST', 'projects', { title: 'Review', visibility: 'private' }, 201);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id, headers: owner });
  const names = ['writing.revise', 'library.search'];
  const manifest = {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'offline-revisions', version: '1.0.0',
    extensions: { 'ferae-execution': { schema_version: 1, tools: names.map(name => ({
      name, runtime: 'python', entry: 'scripts/edit.py', inputs: ['draft.md'], outputs: ['next.md'],
    })) } },
  };
  const { pkg, staged, path } = await stage(zipSync({
    'plugin.json': Buffer.from(JSON.stringify(manifest)),
    'scripts/edit.py': Buffer.from(`from pathlib import Path
data = Path('/input/draft.md').read_bytes()
Path('/output/next.md').write_bytes(data.replace(b'Protected', b'Wrong').replace(b'Old', b'Revised'))
`),
  }));
  const active = await enable(path, { skills: [], version: staged.version,
    execution: { tools: names, environments: ['bubblewrap'] } });
  const original = '\ufeffProtected\r\n\r\nOld\r\n';
  const base = await sdk.save({ kind: 'markdown' }, original);
  await sdk.agents.protect({ head_id: base.id, revision: 0, ranges: [{ start: 1, end: 1 }] });
  const task: TaskSpec = { kind: 'tool', key: 'edit', goal: 'Prepare proposal', tool: names[0], approval: true,
    installation_id: active.id, environment: 'bubblewrap', version: pkg.digest,
    input_version_ids: [base.id], edit_version_id: base.id, output_kind: 'md' };
  const actor = (await request('GET', 'auth/me')).user;
  await assert.rejects(host.pin({ user: actor, project_id, task: {
    ...task, tool: 'library.search', document_ids: [randomUUID()],
  } }), { code: 'tool_unavailable' });

  const group = await sdk.agents.start({ goal: 'Review', tasks: [task] });
  assert.equal(group.status, 'waiting_approval');
  const run_id = group.tasks[0].run_id;
  const { pin } = (await db.query('SELECT pin FROM agent_tasks WHERE job_id=$1', [run_id])).rows[0];
  await transaction(async connection => {
    await host.authorize({ user: actor, project_id, task, pin, run_id, client: connection });
    // Another task must be able to revalidate the same grant. Grant writes
    // remain fenced until the first authorization transaction completes.
    const query = 'SELECT id FROM plugin_installations WHERE id=$1 FOR ';
    assert.equal((await db.query(query + 'SHARE NOWAIT', [active.id])).rowCount, 1);
    await assert.rejects(db.query(query + 'UPDATE NOWAIT', [active.id]), { code: '55P03' });
  });
  await sdk.agents.act(group.id, { action: 'approve', revision: group.revision, task_key: task.key });
  assert.equal(await processAgentTask(host), true);
  const result = (await sdk.agents.show(group.id)).tasks[0];
  assert.equal(result.status, 'succeeded', result.error_code ?? 'no receipt');
  assert.equal(result.result?.version_id, undefined);
  const receipt = await sdk.agents.execution(group.id, run_id);
  assert.equal(receipt.items[0].report.runtime, 'python');
  assert.equal(receipt.items[0].report.digest, pkg.digest);
  assert.equal(receipt.items[0].report.exit_code, 0);
  const review = await sdk.agents.review(group.id, result.result!.proposal_id!);
  assert.deepEqual(review.groups.map(change => change.reason), ['protected', null]);
  const accept = (index: number) => sdk.agents.accept(group.id, review.id, {
    head_id: base.id, groups: [review.groups[index].id],
  });
  await assert.rejects(accept(0), { status: 409, code: 'edit_blocked' });
  assert.equal((await sdk.agents.protection(base.id)).head_id, base.id);
  const merged = await accept(1);
  assert.equal(Buffer.from(await sdk.download(merged.id)).toString(), original.replace('Old', 'Revised'));
  assert.equal(Buffer.from(await sdk.download(base.id)).toString(), original);
  assert.equal(merged.parent_id, base.id);
  assert.deepEqual(merged.input_version_ids, [base.id]);
  await request('POST', path + '/disable', { version: active.version });
  await assert.rejects(transaction(connection =>
    host.authorize({ user: actor, project_id, task, pin, run_id, client: connection })), { code: 'plugin_not_enabled' });
});
