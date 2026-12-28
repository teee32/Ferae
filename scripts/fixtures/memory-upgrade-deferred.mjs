import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

async function manual(api) {
  const job = await api.send('POST', '/memory/jobs', { kind: 'organize' }, { 'idempotency-key': randomUUID() }, 202);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const current = await api.get('/memory/jobs/' + job.id);
    assert.equal(current.automatic, false);
    if (current.status === 'succeeded') return current.progress.processed;
    assert.ok(['queued', 'running'].includes(current.status));
    await delay(100);
  }
  assert.fail('No manual maintenance receipt after 30s');
}

// One project holds both the withdrawn document pin and unrelated items.
// Verify that the same batch consumes the latter without losing the former.
export async function verifyDeferred(api, admin, state, rows, restored) {
  const target = '/memory/items/' + state.linked.id;
  const changes = () => rows('SELECT item_id,version,deferred_at IS NOT NULL AS deferred FROM memory_changes');
  const held = [{ item_id: state.linked.id, version: state.linked.version, deferred: true }];
  const jobs = async () => (await api.get('/memory/jobs')).items;
  assert.equal((await api.get('/memory/settings')).background, false);
  await api.denied(target);
  await admin.denied('/memory/items/' + state.shared.id);
  assert.equal((await api.get('/memory/items/' + state.privateNote.id)).content, state.privateNote.content);
  assert.equal((await jobs()).length, restored ? 1 : 0);
  if (!restored) {
    assert.equal((await changes()).length, 4);
    assert.equal(await manual(api), 4);
    assert.deepEqual(await changes(), held);
    console.log('One unlinked source deferred, three unrelated generations consumed');
    return;
  }
  assert.deepEqual(await changes(), held);
  assert.equal(await manual(api), 1);
  assert.deepEqual(await changes(), held);
  await api.denied(target);
  await api.send('PUT', state.base + state.doc);
  assert.deepEqual(await api.get(target), state.linked);
  assert.equal(await manual(api), 1);
  assert.deepEqual(await changes(), []);
  assert.equal((await jobs()).length, 3);
  await admin.denied('/memory/items/' + state.shared.id);
  assert.deepEqual(await rows('SELECT item_id FROM memory_embeddings'), []);
  console.log('Restored deferred generation stayed private until relinking. Prior sharing and vector remained withdrawn.');
}
