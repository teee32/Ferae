import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { memoryLab } from './memory-fixture.mjs';

test('a manual batch can review restored scopes without automatic retries during revocation', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 120_000,
}, async t => {
  const { a, b, alice, db, item, project, enable, model } = await memoryLab(t);
  const { claimMemoryJob, runMemoryJob } = await import('../../server/memory/worker.ts');
  const project_id = await project(b);
  const members = 'projects/' + project_id + '/members';
  const admit = () => b('POST', members, { user_id: alice.id, role: 'viewer' });
  await admit();
  await enable(a, { background: true });
  const options = { project_id, category: 'method' };
  const left = await item(a, 'Check pressure unit conversions before plotting', options);
  const right = await item(a, 'Check pressure unit conversions before plotting.', options);
  const path = 'memory/items/' + left.id;
  const job = async automatic => {
    const id = !automatic && (await a('POST', 'memory/jobs', { kind: 'organize' }, 202,
      { 'idempotency-key': randomUUID() })).id;
    const claim = await claimMemoryJob();
    assert.equal(claim.automatic, automatic);
    if (id) assert.equal(claim.id, id);
    await runMemoryJob(claim);
    const done = await a('GET', 'memory/jobs/' + claim.id);
    assert.equal(done.status, 'succeeded');
    return done.progress;
  };
  const ready = () => db.query("UPDATE memory_items SET updated_at=clock_timestamp()-interval '10 seconds' WHERE user_id=$1",
    [alice.id]);
  await ready();
  await b('DELETE', members + '/' + alice.id);
  assert.equal((await job(true)).linked, 0);
  await a('GET', path + '/reflect', undefined, 404);
  assert.equal((await db.query('SELECT FROM memory_links')).rowCount, 0);
  assert.equal(await claimMemoryJob(), undefined);
  assert.equal((await job(false)).linked, 0);
  assert.equal(await claimMemoryJob(), undefined);
  await admit();
  assert.deepEqual((await a('GET', path + '/reflect')).linked, []);
  assert.equal(await claimMemoryJob(), undefined);
  assert.equal((await job(false)).linked, 1);
  const reflected = await a('GET', path + '/reflect');
  assert.deepEqual(reflected.linked, [{ id: right.id, version: right.version, relation: 'similar' }]);
  assert.equal((await job(false)).processed, 0);
  // The user can also edit a restored item or erase it directly. A new
  // generation wakes the normal queue, while an erasure removes it entirely.
  await ready();
  await b('DELETE', members + '/' + alice.id);
  assert.equal((await job(true)).linked, 0);
  assert.equal(await claimMemoryJob(), undefined);
  await admit();
  const edited = await a('PATCH', path, {expected_version: left.version, importance: 4});
  const held = async () => (await db.query(`SELECT item_id,version,deferred_at IS NOT NULL AS deferred
    FROM memory_changes WHERE user_id=$1 ORDER BY deferred`, [alice.id])).rows;
  assert.deepEqual(await held(), [
    { item_id: left.id, version: edited.version, deferred: false },
    { item_id: right.id, version: right.version, deferred: true },
  ]);
  await a('DELETE', 'memory/items/' + right.id, {expected_version: right.version});
  assert.deepEqual(await held(), [{ item_id: left.id, version: edited.version, deferred: false }]);
  await db.query("UPDATE memory_changes SET updated_at=clock_timestamp()-interval '10 seconds' WHERE item_id=$1", [left.id]);
  assert.equal((await job(true)).processed, 1);
  assert.deepEqual(await held(), []);
  assert.equal(await claimMemoryJob(), undefined);
  const denied = await item(a, 'Less heat is required in summer', options);
  await ready();
  await b('DELETE', members + '/' + alice.id);
  await job(true);
  assert.equal((await held()).length, 2);
  assert.ok((await held()).every(row => row.deferred));
  await a('GET', 'memory/items/' + denied.id, undefined, 404);
  const ownership = await a('GET', 'memory/ownership');
  const handle = ownership.items.find(row => row.id === denied.id);
  assert.deepEqual(handle, { id: denied.id, version: denied.version });
  await a('DELETE', 'memory/items/' + handle.id, { expected_version: handle.version });
  assert.deepEqual(await held(), [{item_id: left.id, version: edited.version, deferred: true}]);
  assert.equal(await claimMemoryJob(), undefined);
  await admit();
  assert.equal((await job(false)).processed, 1);
  await a('GET', 'memory/items/' + denied.id, undefined, 404);
  assert.deepEqual(await held(), []);
  assert.equal(model.state.chatCalls + model.state.embeddingCalls, 0);
});
