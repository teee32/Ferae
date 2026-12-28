import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('restoring membership or account status never revives a previous execution approval', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { api, db, project, owner, editor, save } = await capabilityProject(t);
  const { submitRun } = await import('../../server/runs/store.ts');
  const { projectExecutors } = await import('../../server/handoff/domains.ts');
  const { createClient } = await import('../../server/external/clients.ts');
  const { requestApproval } = await import('../../server/constraints/approvals.ts');
  const tools = projectExecutors();
  const file = await save(owner, 'csv', 'x,y\n1,2\n2,4\n');
  const binding = { tool: 'plot_csv', version: '1', environment: 'local' };
  const operation = { ...binding, input_version_ids: [file.id], kind: 'svg' };
  const base = '/projects/' + project + '/run-approvals';
  const expires_at = new Date(Date.now() + 3600000).toISOString();
  const decision = { action: 'approve', max_runs: 2, expires_at, reason: 'Two chart attempts' };
  const approve = async id => {
    const row = await api(owner, base + '/' + id + '/review', decision);
    assert.equal(row.status, 'approved');
    return row.id;
  };
  const issue = async (user = editor) => approve((await api(user, base, operation)).id);
  async function revoked(id, used = 0) {
    const record = (await api(owner, base)).items.find(row => row.id === id);
    assert.equal(record.status, 'revoked');
    assert.equal(record.used_runs, used);
    assert.equal(record.events.filter(event => event.action === 'policy_revoke').length, 1);
  }
  const submit = id => submitRun(editor, { project_id: project, ...operation, approval_id: id }, randomUUID(), tools);
  const denied = { code: 'approval_required' };

  await t.test('removal withdraws pending and partially consumed approvals for this member only', async () => {
    const unaffected = await issue(owner);
    const pending = (await api(editor, base, operation)).id;
    const id = await issue();
    assert.equal((await submit(id)).status, 'queued');
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, editor.id]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor.id]);
    await revoked(pending);
    await revoked(id, 1);
    await assert.rejects(submit(id), denied);
    const record = (await api(owner, base)).items.find(row => row.id === unaffected);
    assert.equal(record.status, 'approved');
  });

  const changes = [
    ['membership downgrade', role => db.query('UPDATE project_members SET role=$1 WHERE project_id=$2 AND user_id=$3',
      [role, project, editor.id]), 'viewer', 'editor'],
    ['account deactivation', active => db.query('UPDATE users SET active=$1 WHERE id=$2', [active, editor.id]), false, true],
  ];
  for (const [name, update, changed, original] of changes) {
    await t.test(name + ' invalidates an old grant', async () => {
      const id = await issue();
      await update(changed);
      await update(original);
      await revoked(id);
      await assert.rejects(submit(id), denied);
    });
  }

  await t.test('archival blocks both new requests and decisions while preserving the review trail', async () => {
    const approved = await issue();
    const pending = (await api(editor, base, operation)).id;
    await db.query("UPDATE projects SET status='archived' WHERE id=$1", [project]);
    await revoked(approved);
    await revoked(pending);
    assert.equal((await api(editor, base, operation, 403)).error.code, denied.code);
    assert.equal((await api(owner, base + '/' + pending + '/review', decision, 403)).error.code, denied.code);
    await db.query("UPDATE projects SET status='active' WHERE id=$1", [project]);
    await assert.rejects(submit(approved), denied);
  });

  await t.test('loss of the approving manager’s privileges invalidates an unspent delegation', async () => {
    const id = await issue();
    await db.query("UPDATE users SET role='viewer' WHERE id=$1", [owner.id]);
    await db.query("UPDATE users SET role='member' WHERE id=$1", [owner.id]);
    await revoked(id);
    await assert.rejects(submit(id), denied);
  });

  await t.test('explicit client revocation preserves separate session approvals and writes one audit event', async () => {
    const unaffected = await issue();
    const { client } = await createClient(editor, project, {
      label: 'Chart runner', scopes: ['run.submit', 'approval.request'], tools: [binding],
      version_ids: [file.id], output_kinds: ['svg'], expires_at,
    }, tools);
    const approval = await requestApproval(editor, project, operation, client.id);
    await approve(approval.id);
    await api(owner, '/projects/' + project + '/external-clients/' + client.id, undefined, 200, {}, 'DELETE');
    await revoked(approval.id);
    assert.equal((await submit(unaffected)).status, 'queued');
  });

  await t.test('a current approval stays discoverable and revocable behind 201 later requests', async () => {
    const id = await issue();
    // The manager has 201 private pending requests. Equal timestamps exercise
    // the final ID tie breaker at a page boundary.
    await db.query(`INSERT INTO run_approvals(id, project_id, user_id, operation, checks, status, created_at)
      SELECT gen_random_uuid(), project_id, $2, operation, checks, 'pending', statement_timestamp()
      FROM run_approvals CROSS JOIN generate_series(1,201) WHERE id=$1`, [id, owner.id]);
    const first = await api(owner, base);
    assert.equal(first.items.length, 200);
    assert.equal(first.has_more, true);
    assert.ok(!first.items.some(item => item.id === id));
    const second = await api(owner, base + '?offset=200');
    const all = [...first.items, ...second.items];
    assert.equal(new Set(all.map(item => item.id)).size, first.total);
    assert.equal(second.has_more, false);
    assert.ok(all.some(item => item.id === id));
    const page = await api(owner, base + '?status=pending&limit=2');
    assert.ok(page.total >= 201);
    assert.equal(page.items.length, 2);
    assert.equal(page.has_more, true);
    assert.ok(page.items.every(item => item.status === 'pending'));
    const hidden = await api(editor, base + '?id=' + page.items[0].id);
    assert.deepEqual(hidden, { items: [], total: 0, has_more: false });
    const exhausted = await api(editor, base + '?status=approved&offset=1000');
    assert.deepEqual(exhausted.items, []);
    assert.ok(exhausted.total > 0 && exhausted.total < 201);
    for (const actor of [owner, editor]) {
      const exact = await api(actor, base + '?id=' + id + '&status=approved');
      assert.equal(exact.items.length, 1);
      assert.equal(exact.items[0].id, id);
      assert.equal(exact.total, 1);
      assert.equal(exact.has_more, false);
      assert.equal(exact.items[0].events.at(-1).action, 'approve');
    }
    for (const query of ['limit=0', 'limit=201', 'offset=-1', 'status=any', 'id=bad']) {
      await api(owner, base + '?' + query, undefined, 400);
    }
    await api(owner, base + '/' + id + '/review', { action: 'revoke', reason: 'Withdraw the older operation' });
    assert.equal((await api(editor, base + '?status=revoked&id=' + id)).items[0].events.at(-1).action, 'revoke');
    await assert.rejects(submit(id), denied);
  });
});
