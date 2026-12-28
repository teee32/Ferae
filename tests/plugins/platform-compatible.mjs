// Cross-module acceptance for the public editor client and two project agents.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { archive } from '../../domain-sdk/dev/package.ts';
import { connectReading } from '../../domain-sdk/reading.ts';
import { client as projectFiles } from '../../scripts/work-client.mjs';
import { fixture } from '../domain/database.ts';
import { client, until } from '../agents/platform-client.ts';

test('a Vim return competes with two Ferae agents under the project object policy', async t => {
  const { checkoutProject, returnProject } = await import('../../scripts/native-artifacts.ts');
  const { app, owner, db } = await fixture(t, { agentWorker: true });
  const { request, stage, enable } = client(app, owner);
  const dir = await mkdtemp(join(tmpdir(), 'ferae-protected-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = await app.listen({ port: 0, host: '127.0.0.1' });
  const project = (await request('POST', 'projects', { title: 'Vim', visibility: 'private' }, 201)).id;
  const sdk = connectReading({ api: origin + '/api/v1', project_id: project, headers: owner });
  const files = projectFiles(origin, owner.cookie.split('=')[1], owner.origin);
  const original = '# Chapter\n\nQuoted passage\n\nResult\n\nFinal words\n';
  const base = await sdk.save({ kind: 'markdown' }, original);
  const root = 'artifacts/' + base.artifact_id;
  const objects = (await request('GET', root + '/edit-context')).objects;
  const { kind, object_id } = objects.find(o => o.kind === 'paragraph' && original.slice(o.start, o.end) === 'Quoted passage');
  await request('POST', root + '/edit-boundaries', { version_id: base.id, kind, object_id });
  const copy = await checkoutProject(files, base.id);
  const file = join(dir, copy.receipt.filename);
  await writeFile(file, copy.source);
  const edit = (key, context) => ({ key, kind: 'tool', tool: 'writing.revise', goal: 'Propose ' + key,
    context, edit_version_id: base.id, input_version_ids: [base.id] });
  const { id } = await sdk.agents.start({ goal: 'Independent edits', max_concurrency: 2, tasks: [
    edit('A', original.replace('Quoted passage', 'Forbidden').replace('Result', 'Result A')),
    edit('B', original.replace('Result', 'Result B').replace('Final words', 'New closing')),
  ] });
  await promisify(execFile)('vi', ['-Nu', 'NONE', '-n', '-i', 'NONE', '-es', '-c', '1s/Chapter/Edited in Vim/', '-c', 'wq', '--', file],
    { env: { PATH: process.env.PATH, HOME: dir } });
  const saved = await returnProject(files, copy.receipt, await readFile(file));
  assert.equal(saved.outcome, 'published');
  const edited = original.replace('Chapter', 'Edited in Vim');
  const load = async id => Buffer.from(await sdk.download(id)).toString();
  assert.equal(await load(saved.head.id), edited);
  const done = await until(() => sdk.agents.show(id), group => group.status !== 'running');
  assert.equal(done.status, 'succeeded');
  const [a, b] = done.tasks.map(task => task.result.proposal_id);
  const first = await sdk.agents.review(id, a);
  assert.deepEqual(first.groups.map(g => g.reason), ['protected', null]);
  await assert.rejects(sdk.agents.accept(id, a, { head_id: saved.head.id, groups: [first.groups[0].id] }),
    { code: 'edit_blocked' });
  const accepted = await sdk.agents.accept(id, a, { head_id: saved.head.id, groups: [first.groups[1].id] });
  const next = await sdk.agents.review(id, b);
  assert.deepEqual(next.groups.map(g => g.reason), ['conflict', null]);
  const merged = await sdk.agents.accept(id, b, { head_id: accepted.id, groups: [next.groups[1].id] });
  const text = edited.replace('Result', 'Result A').replace('Final words', 'New closing');
  assert.equal(await load(merged.id), text);
  assert.equal(await load(base.id), original);
  assert.equal((await returnProject(files, copy.receipt, Buffer.from(edited + 'stale'))).outcome, 'conflict');

  // UI saves are delegated writes with no executor run ID. Exercise the final
  // seal gate independently of the proposal and its line-diff presentation.
  const { pkg, staged, path } = await stage((await archive('domain-sdk/examples/isolated-writing')).zip);
  const sha256 = pkg.files.find(f => f.path === pkg.model.domain.frontend).sha256;
  const installed = await enable(path, { version: staged.version, skills: [], domain: true, frontend: { sha256, tools: [] } });
  const replace = (content, status) => request('POST', 'projects/' + project + '/' + path + '/frontend/invoke', {
    id: staged.id, package_id: pkg.id, sha256, grant_revision: installed.grant_revision,
    request: { op: 'save', kind: 'markdown', text: content, base_id: merged.id, input_version_ids: [] },
  }, status, { 'idempotency-key': randomUUID() });
  assert.equal((await replace(text.replace('Quoted passage', 'Not allowed'), 409)).error.code, 'edit_blocked');
  assert.equal((await request('GET', root)).id, merged.id);
  const published = await replace(text + '\nExtra paragraph\n', 200);
  assert.equal(await load(published.version.id), text + '\nExtra paragraph\n');
  assert.equal((await db.query('SELECT count(*) FROM work_versions WHERE artifact_id=$1 AND sealed_at IS NOT NULL',
    [base.artifact_id])).rows[0].count, '5');
});
