import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { archive } from '../../domain-sdk/dev/package.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { moveProtection, reviewChanges } from '../../server/platform/changes.js';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';

test('manual replacements beyond either diff bound cannot silently remove protected ranges', () => {
  const policy = [{ start: 1, end: 1 }];
  const before = 'Protected\n';
  const large = 'Added\n'.repeat(2049) + before;
  assert.throws(() => reviewChanges(before, large, before, policy), { code: 'diff_limit' });
  assert.equal(moveProtection(policy, before, large), null);
  const separate = before + Array.from({ length: 257 }, (_, i) => 'edit ' + i + '\nkeep ' + i + '\n').join('');
  const edited = separate.replaceAll('edit', 'replace');
  assert.throws(() => reviewChanges(separate, edited, separate, policy), { code: 'diff_limit' });
  assert.equal(moveProtection(policy, separate, edited), null);
});

test('a manager can re-anchor after a large manual edit while delegated writes remain fenced', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, owner, member, db } = await fixture(t);
  const { request, stage, enable } = client(app, owner);
  const { id: project } = await request('POST', 'projects', { title: 'Re-anchor', visibility: 'private' }, 201);
  const memberId = (await client(app, member).request('GET', 'auth/me')).user.id;
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, memberId]);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id: project, headers: owner });
  const { pkg, staged, path } = await stage((await archive('domain-sdk/examples/isolated-writing')).zip);
  const sha256 = pkg.files.find((f: { path: string }) => f.path === 'ui/main.js').sha256;
  await enable(path, { version: staged.version, skills: [], domain: true, frontend: { sha256, tools: [] } });
  const entry = 'projects/' + project + '/' + path + '/frontend';
  const pin = await request('GET', entry + '/status');
  const initial = await sdk.save({ kind: 'markdown' }, 'Locked\nDraft\n');
  const policy = 'artifacts/' + initial.artifact_id + '/agent-protection';
  const old = { head_id: initial.id, revision: 0, ranges: [{ start: 1, end: 1 }] };
  assert.equal((await request('PUT', policy, old)).revision, 1);
  const content = 'Added\n'.repeat(2049) + 'Locked\nDraft\n';
  const manual = await sdk.commit(initial, content);
  const write = (text: string, status: number) => request('POST', entry + '/invoke', {
    ...pin, request: { op: 'save', kind: 'markdown', text, base_id: manual.id, input_version_ids: [] },
  }, status, { 'idempotency-key': randomUUID() });
  const edited = content.replace('Draft', 'Revised');
  assert.deepEqual(await request('GET', policy), {
    head_id: manual.id, revision: 1, ranges: [], needs_confirmation: true,
  });
  assert.equal((await write(edited, 409)).error.code, 'edit_blocked');
  const current = { head_id: manual.id, revision: 1, ranges: [{ start: 2050, end: 2050 }] };
  await request('PUT', policy, current, 403, member);
  await request('PUT', policy, { ...old, revision: 1 }, 409);
  assert.equal((await request('PUT', policy, current)).revision, 2);
  await request('PUT', policy, current, 409);
  assert.equal((await write(content.replace('Locked', 'Other'), 409)).error.code, 'edit_blocked');
  const result = (await write(edited, 200)).version;
  assert.equal(result.parent_id, manual.id);
  assert.equal(Buffer.from(await sdk.download(result.id)).toString(), edited);
  assert.equal(Buffer.from(await sdk.download(manual.id)).toString(), content);
  assert.deepEqual((await request('GET', policy)).ranges, current.ranges);
});
