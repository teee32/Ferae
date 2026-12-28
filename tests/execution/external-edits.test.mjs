import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setup } from './external-fixture.mjs';

test(
  'a scoped client can suggest a text edit, only a fresh interactive review can advance the head',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { alice, bob, grant, base, project, api, connect, revoke, db } = await setup(t);
    const initial = { material: '6061-T6', description: 'Initial design', section: { length: 2 } };
    const original = await alice.save({ kind: 'json', project_id: project }, Buffer.from(JSON.stringify(initial)));
    const other = await alice.save({ kind: 'json', project_id: project }, Buffer.from(JSON.stringify(initial)));
    const options = { scopes: ['file.read', 'file.propose'], version_ids: [original.id] };
    await assert.rejects(grant(alice, { ...options, scopes: ['file.propose'] }), { status: 400 });
    const first = await grant(alice, options);
    const second = await grant(alice, options);
    const invoke = api(first.token);
    const draft = (before_text, after_text) => ({
      version_id: original.id,
      before_text,
      after_text,
      rationale: 'Please review',
      idempotency_key: randomUUID(),
    });
    const changes = base + '/external-edits';
    const decision = (p, action = 'accept') => ({ action, operation_hash: p.operation_hash });
    const review = (p, user = alice, body = decision(p)) => user.post(changes + '/' + p.id + '/review', body);
    const propose = (data, token = first.token) => api(token)('propose_edit', data);
    await assert.rejects(propose({ ...draft('6061-T6', 'S235'), version_id: other.id }), { status: 403 });
    await assert.rejects(propose(draft('not present', 'new')), { code: 'invalid_edit' });
    await assert.rejects(propose(draft('"', ' ')), { code: 'invalid_edit' });
    await assert.rejects(
      invoke('publish_file', {
        kind: 'json',
        input_version_ids: [original.id],
        data_base64: 'e30=',
        idempotency_key: randomUUID(),
      }),
      { status: 403 },
    );
    const blocked = await propose(draft('6061-T6', 'S235'));
    const change = draft('Initial design', 'Second design');
    const { sdk } = await connect(first.token);
    const response = await sdk.callTool({ name: 'propose_edit', arguments: change });
    assert.ok(!response.isError, response.content[0].text);
    const accepted = JSON.parse(response.content[0].text);
    assert.equal((await propose(change)).id, accepted.id);
    await assert.rejects(propose({ ...change, after_text: 'other' }), { code: 'edit_changed' });
    await assert.rejects(api(second.token)('get_edit', { proposal_id: accepted.id }), { status: 403 });
    await assert.rejects(review(accepted, bob), { status: 403 });
    await assert.rejects(review(accepted, alice, decision(blocked)), { code: 'edit_changed' });
    assert.deepEqual((await bob.get(changes)).items, []);
    assert.equal((await alice.get(changes)).items.length, 2);
    const head = async () =>
      (await db.query('SELECT head_id FROM work_artifacts WHERE id=$1', [original.artifact_id])).rows[0].head_id;
    assert.equal(await head(), original.id);
    // The accepted text is still an automated edit even without a run_id.
    // A rule added after the suggestion must fence publication. It remains
    // active while the unprotected description is edited below.
    const boundaries = '/artifacts/' + original.artifact_id + '/edit-boundaries';
    await alice.post(boundaries, { version_id: original.id, kind: 'field', object_id: '/material' });
    await assert.rejects(review(blocked), { status: 409, code: 'edit_blocked' });
    assert.equal(await head(), original.id);
    assert.equal((await invoke('get_edit', { proposal_id: blocked.id })).status, 'pending');
    assert.equal((await db.query('SELECT 1 FROM work_versions WHERE artifact_id=$1', [original.artifact_id])).rowCount, 1);
    // This rule is activated *after* the proposal. Human confirmation cannot
    // relabel an automated edit and evade the protected field.
    const rule = await alice.post(base + '/constraints', {
      title: 'Lock material',
      reason: 'test',
      rule: {
        scope: { artifact_id: original.artifact_id, actor: 'automation' },
        check: { type: 'protect', field: 'material' },
      },
    });
    await alice.post(base + '/constraints/' + rule.constraint_id + '/review', {
      revision: rule.revision,
      action: 'approve',
      reason: 'review',
    });
    await assert.rejects(review(blocked), { code: 'constraint_violation' });
    assert.equal(await head(), original.id);
    assert.equal((await review(blocked, alice, decision(blocked, 'reject'))).status, 'rejected');
    // Only an explicitly stored field can preserve an approved dimension.
    const reshaped = await propose(draft('{"length":2}', '[10,20]'));
    const dimension = await alice.post(base + '/constraints', {
      title: 'Keep section length',
      reason: 'Specified dimension',
      rule: {
        scope: { artifact_id: original.artifact_id },
        check: { type: 'protect', field: 'section.length' },
      },
    });
    await alice.post(base + '/constraints/' + dimension.constraint_id + '/review', {
      revision: dimension.revision, action: 'approve', reason: 'Reviewed dimension',
    });
    await assert.rejects(review(reshaped), { code: 'constraint_unverified' });
    assert.equal(await head(), original.id);
    const revoked = await propose(draft('Initial design', 'Revoked'), second.token);
    await revoke(second.client.id);
    await assert.rejects(review(revoked), { status: 403 });
    const duplicate = await propose(draft('Initial design', 'Competing design'));
    const race = await Promise.allSettled([review(accepted), review(duplicate)]);
    assert.equal(race.filter((v) => v.status === 'fulfilled').length, 1);
    assert.equal(race.find((v) => v.status === 'rejected').reason.code, 'version_conflict');
    const result = race.find((v) => v.status === 'fulfilled').value;
    assert.equal(result.status, 'accepted');
    assert.equal(
      (await invoke('get_edit', { proposal_id: result.id })).result_version_id,
      result.result_version_id,
    );
    assert.equal(await head(), result.result_version_id);
    const read = async (version_id) =>
      JSON.parse(Buffer.from((await invoke('read_version', { version_id })).data_base64, 'base64').toString());
    assert.deepEqual(await read(original.id), initial);
    assert.equal((await read(result.result_version_id)).material, initial.material);
    assert.ok(['Second design', 'Competing design'].includes((await read(result.result_version_id)).description));
    const list = (await alice.get(changes)).items;
    assert.equal(list.filter((p) => p.status === 'accepted').length, 1);
    assert.ok(list.every((p) => !p.current_head));
    assert.equal(
      (await db.query('SELECT count(*)::int AS n FROM work_versions WHERE artifact_id=$1', [original.artifact_id]))
        .rows[0].n,
      2,
    );
    assert.equal(
      (
        await db.query(
          "SELECT count(*)::int AS n FROM external_audit WHERE client_id=$1 AND operation='review_edit' AND status='accepted'",
          [first.client.id],
        )
      ).rows[0].n,
      1,
    );
  },
);
