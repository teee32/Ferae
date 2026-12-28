import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { memoryLab } from './memory-fixture.mjs';

test('a dispatched index cannot use a second active grant when its pinned grant is withdrawn', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 120_000,
}, async t => {
  const { a, db, item, provider, enable, model } = await memoryLab(t);
  const { claimMemoryJob, runMemoryJob } = await import('../../server/memory/worker.ts');
  const em = await provider();
  await enable(a, { provider_revision_ids: [em.id] });
  const { id, version } = await item(a, 'Compare calibrated measurements', { category: 'method' });
  const request = grant_id => a('POST', 'memory/jobs', {
    kind: 'index', grant_id, provider_revision_id: em.id, items: [{ id, version }],
  }, 202, { 'idempotency-key': randomUUID() });
  const run = async receipt => {
    const job = await claimMemoryJob();
    assert.equal(job.id, receipt.id);
    await runMemoryJob(job);
    return a('GET', 'memory/jobs/' + receipt.id);
  };
  const original = await request(em.grant_id);
  const other = await a('POST', 'providers/' + em.provider_id + '/grants', {
    mode: 'temporary', api_key: 'fixture-' + randomUUID(),
  }, 201);
  assert.equal(other.revision_id, em.id);
  assert.notEqual(other.id, em.grant_id);
  model.state.beforeEmbeddingResponse = async () => {
    model.state.beforeEmbeddingResponse = undefined;
    const dispatched = await db.query(`SELECT FROM memory_jobs WHERE id=$1 AND grant_id=$2 AND status='running'
      AND dispatched_at IS NOT NULL`, [original.id, em.grant_id]);
    assert.equal(dispatched.rowCount, 1);
    await a('DELETE', 'grants/' + em.grant_id);
  };
  const result = await run(original);
  assert.equal(result.status, 'failed');
  assert.equal(result.error_code, 'authorization_required');
  assert.equal(model.state.embeddingCalls, 1);
  assert.equal(result.progress.indexed, 0);
  assert.equal((await db.query('SELECT FROM memory_embeddings WHERE item_id=$1', [id])).rowCount, 0);
  assert.equal(await claimMemoryJob(), undefined);

  const lastAttempt = async () => {
    const receipt = await request(other.id);
    for (const attempt of [1, 2]) {
      const held = await claimMemoryJob();
      assert.equal(held.id, receipt.id);
      assert.equal(held.attempts, attempt);
      if (attempt === 1) {
        const expired = await db.query(`UPDATE memory_jobs SET lease_until=clock_timestamp()-interval '1 second'
          WHERE id=$1 AND dispatched_at IS NULL`, [held.id]);
        assert.equal(expired.rowCount, 1);
      } else {
        await runMemoryJob(held, AbortSignal.abort());
        const queued = await db.query(`UPDATE memory_jobs SET available_at=clock_timestamp()
          WHERE id=$1 AND status='queued' AND dispatched_at IS NULL AND lease_owner IS NULL`, [held.id]);
        assert.equal(queued.rowCount, 1);
      }
    }
    const claim = await claimMemoryJob();
    assert.equal(claim.id, receipt.id);
    assert.equal(claim.attempts, 3);
    return claim;
  };
  const failed = async (claim, code) => {
    const receipt = await a('GET', 'memory/jobs/' + claim.id);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.attempts, claim.attempts);
    assert.equal(receipt.error_code, code);
    assert.equal(receipt.progress.indexed, 0);
    assert.equal(await claimMemoryJob(), undefined);
    assert.equal((await db.query('SELECT FROM memory_embeddings WHERE item_id=$1', [id])).rowCount, 0);
  };

  await t.test('stopping before dispatch on the last attempt cannot schedule a fourth claim', async () => {
    const claim = await lastAttempt();
    await runMemoryJob(claim, AbortSignal.abort());
    assert.equal(model.state.embeddingCalls, 1);
    await failed(claim, 'memory_retry_limit');
  });

  await t.test('the final attempt still reports unknown delivery when shutdown follows dispatch', async () => {
    const claim = await lastAttempt();
    const stop = new AbortController();
    model.state.beforeEmbeddingResponse = async () => {
      model.state.beforeEmbeddingResponse = undefined;
      stop.abort();
    };
    await runMemoryJob(claim, stop.signal);
    assert.equal(model.state.embeddingCalls, 2);
    await failed(claim, 'memory_delivery_unknown');
  });

  await t.test('an indeterminate provider error cannot trigger another dispatch', async () => {
    const job = await request(other.id);
    const claim = await claimMemoryJob();
    assert.equal(claim.id, job.id);
    model.state.failEmbeddingsAfter = model.state.embeddingCalls;
    try { await runMemoryJob(claim); }
    finally { model.state.failEmbeddingsAfter = Infinity; }
    assert.equal(model.state.embeddingCalls, 3);
    await failed(claim, 'memory_delivery_unknown');
  });

  const approved = await run(await request(other.id));
  assert.equal(approved.status, 'succeeded');
  assert.equal(approved.progress.indexed, 1);
  assert.equal(model.state.embeddingCalls, 4);
  assert.equal((await db.query('SELECT FROM memory_embeddings WHERE item_id=$1', [id])).rowCount, 1);
});
