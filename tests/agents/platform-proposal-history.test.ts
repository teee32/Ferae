import assert from 'node:assert/strict';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from '../domain/database.js';
import { client } from './platform-client.js';

test('a cancelled group keeps its completed proposal and records a single immutable partial acceptance', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, owner, member, login } = await fixture(t, { agentWorker: false });
  const { readingHost } = await import('../../server/platform/reading.js');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.js');
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const admin = client(app, owner);
  const editor = client(app, member);
  const { user } = await editor.request('GET', 'auth/me');
  const { id: project_id } = await admin.request('POST', 'projects', { title: 'Revision history', visibility: 'private' }, 201);
  const grant = (role: 'editor' | 'viewer') =>
    admin.request('POST', 'projects/' + project_id + '/members', { user_id: user.id, role });
  await grant('editor');
  const sdk = connectReading({ api, project_id, headers: member });
  const { agents } = sdk;
  const base = await sdk.save({ kind: 'markdown' }, '# Draft\n\nBody\n\nEnd\n');
  const group = await agents.start({ goal: 'Revise, then publish', tasks: [
    { key: 'draft', kind: 'tool', tool: 'writing.revise', goal: 'Suggest edits', input_version_ids: [base.id],
      edit_version_id: base.id, context: '# Candidate\n\nNew body\n\nNew ending\n' },
    { key: 'report', kind: 'tool', tool: 'research.report', goal: 'Publish', approval: true,
      depends_on: ['draft'], input_version_ids: [base.id] },
  ] });
  assert.equal(await processAgentTask(readingHost([])), true);
  const waiting = await agents.show(group.id);
  assert.equal(waiting.status, 'waiting_approval');
  const cancelled = await agents.act(group.id, { action: 'cancel', revision: waiting.revision });
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.tasks.map(t => t.status), ['succeeded', 'cancelled']);
  const id = cancelled.tasks[0].result?.proposal_id;
  assert.ok(id);
  const path = 'agent-proposals/' + id;
  const manual = await sdk.commit(base, '# Manual title\n\nBody\n\nEnd\n');
  const pending = await agents.review(group.id, id);
  assert.equal(pending.applied_id, null);
  assert.equal(pending.accepted_group_ids, undefined);
  assert.deepEqual(pending.groups.map(g => g.reason), ['conflict', null, null]);
  const selection = { head_id: manual.id, groups: [pending.groups[1].id] };
  const merged = await agents.accept(group.id, id, selection);
  assert.equal(Buffer.from(await sdk.download(merged.id)).toString(), '# Manual title\n\nNew body\n\nEnd\n');

  const next = connectReading({ api, project_id, headers: await login(user.id) });
  const receipt = await next.agents.review(group.id, id);
  assert.deepEqual(receipt, { ...pending, head_id: merged.id, applied_id: merged.id, accepted_group_ids: selection.groups,
    groups: pending.groups.map(g => ({ ...g, reason: null })) });
  // A later manual save exceeds the live diff limit. History must still open.
  const later = await next.commit(merged, 'Rewritten\n'.repeat(2200));
  assert.deepEqual(await next.agents.review(group.id, id), { ...receipt, head_id: later.id });
  assert.equal((await next.agents.accept(group.id, id, selection)).id, merged.id);
  await editor.request('POST', path + '/accept', { head_id: later.id, groups: [pending.groups[2].id] }, 409);
  assert.equal((await agents.protection(later.id)).head_id, later.id);
  await admin.request('GET', path, undefined, 404);
  await grant('viewer');
  await editor.request('GET', path, undefined, 403);
  await editor.request('POST', path + '/accept', selection, 403);
});
