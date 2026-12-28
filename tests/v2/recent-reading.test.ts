import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError } from '../../sdk/client/src/api.ts';
import { RecentReadingResource } from '../../sdk/client/src/protocol/pages/recent-reading.ts';

function item(document_id = 'document-a', progress: number | null = 0.7) {
  return { document_id, title: `Title ${document_id}`, format: 'epub', progress, last_read_at: '2026-11-15T10:00:00Z' };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('focus, visibility and timer refreshes share a pending request; backwards progress stays backwards', async () => {
  const pending = deferred<unknown>();
  let calls = 0;
  const resource = new RecentReadingResource('alice', async () => ++calls === 1 ? pending.promise : { items: [item('document-a', 0.2)] });
  const first = resource.reload();
  assert.equal(resource.reload(), first);
  assert.equal(resource.reload(), first);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(resource.snapshot().loading, true);
  pending.resolve({ items: [item()] });
  await first;
  assert.equal(resource.snapshot().items?.[0]?.progress, 0.7);
  await resource.reload();
  assert.equal(resource.snapshot().items?.[0]?.progress, 0.2);
  assert.equal(resource.snapshot().loading, false);
});

test('a cancelled late response cannot replace a newer request or publish after unmount', async () => {
  const old = deferred<unknown>();
  const fresh = deferred<unknown>();
  let calls = 0;
  const signals: AbortSignal[] = [];
  const resource = new RecentReadingResource('alice', async signal => { signals.push(signal); return ++calls === 1 ? old.promise : fresh.promise; });
  const first = resource.reload();
  await Promise.resolve();
  resource.cancel();
  assert.equal(signals[0]?.aborted, true);
  const second = resource.reload();
  await Promise.resolve();
  old.resolve({ items: [item('old')] });
  await first;
  assert.equal(resource.snapshot().items, null);
  assert.equal(resource.reload(), second, 'old completion must not clear the new in-flight request');
  fresh.resolve({ items: [item('new')] });
  await second;
  assert.equal(resource.snapshot().items?.[0]?.document_id, 'new');

  const last = deferred<unknown>();
  const unmounted = new RecentReadingResource('alice', async () => last.promise);
  const loading = unmounted.reload();
  await Promise.resolve();
  unmounted.cancel();
  last.resolve({ items: [item('after-unmount')] });
  await loading;
  assert.equal(unmounted.snapshot().items, null);
});

test('unavailable and revoked history are errors rather than an empty or stale reading list', async () => {
  let outcome: unknown = new ApiError(404, 'not_found', 'No route');
  const resource = new RecentReadingResource('alice', async () => { if (outcome instanceof Error) throw outcome; return outcome; });
  await resource.reload();
  assert.equal(resource.snapshot().error, '继续阅读暂不可用，请稍后重试。');
  assert.equal(resource.snapshot().items, null);
  outcome = { items: [item('conflict', null), item('first-page', 0)] };
  await resource.reload();
  assert.equal(resource.snapshot().error, null);
  assert.deepEqual(resource.snapshot().items?.map(value => value.progress), [null, 0]);
  outcome = new ApiError(403, 'forbidden', '没有访问权限');
  await resource.reload();
  assert.equal(resource.snapshot().items, null);
  assert.equal(resource.snapshot().error, '没有访问权限');
  outcome = { items: [] };
  await resource.reload();
  assert.deepEqual(resource.snapshot().items, []);
  assert.equal(resource.snapshot().error, null);
});

test('separate account lifetimes do not reuse history and the adapter exposes no locator', async () => {
  const alice = new RecentReadingResource('alice', async () => ({ items: [{ ...item('alice-private'), locator: { quote: 'private source' } }] }));
  const bob = new RecentReadingResource('bob', async () => ({ items: [] }));
  await alice.reload();
  assert.equal(bob.snapshot().items, null);
  await bob.reload();
  assert.deepEqual(bob.snapshot().items, []);
  assert.equal(alice.snapshot().items?.[0]?.document_id, 'alice-private');
  assert.equal('locator' in alice.snapshot().items![0]!, false);
});

test('malformed progress cannot appear as a fabricated readable position', async () => {
  for (const bad of [{ ...item(), progress: 1.1 }, { ...item(), progress: '0.5' }, { ...item(), last_read_at: 'invalid' }, { title: 'incomplete' }]) {
    const resource = new RecentReadingResource('alice', async () => ({ items: [bad] }));
    await resource.reload();
    assert.equal(resource.snapshot().items, null);
    assert.equal(resource.snapshot().error, '阅读记录格式不正确，请重试。');
  }
});
