import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acceptsLocalRequest, isLocalShutdown, localReadyMessage, validateLocalOrigin } from '../../server/local-mode.js';

test('a local launcher receives one readiness dialect and can stop either release', () => {
  const current = { type: 'ferae:ready' };
  const previous = { type: 'vibe:ready' };
  assert.deepEqual(localReadyMessage({ FERAE_LOCAL_MODE: '1' }), current);
  assert.deepEqual(localReadyMessage({ VIBE_LOCAL_MODE: '1' }), previous);
  assert.deepEqual(localReadyMessage({ VIBE_LOCAL_MODE_FILE: 'local-mode' }), previous);
  assert.deepEqual(localReadyMessage({ VIBE_LOCAL_MODE: '1', FERAE_LOCAL_MODE_FILE: 'local-mode' }), current);
  assert.deepEqual(localReadyMessage({ VIBE_LOCAL_MODE_FILE: 'local-mode', FERAE_LOCAL_MODE: '1' }), current);
  assert.ok(isLocalShutdown({ type: 'ferae:shutdown' }));
  assert.ok(isLocalShutdown({ type: 'vibe:shutdown' }));
  for (const event of [current, previous, null, {}, 'shutdown']) assert.equal(isLocalShutdown(event), false);
});

test('local mode requires a canonical localhost origin bound only to loopback', () => {
  assert.doesNotThrow(() => validateLocalOrigin('http://localhost:39271', '127.0.0.1'));
  for (const [origin, host] of [
    ['http://localhost:39271', '0.0.0.0'], ['http://example.org:39271', '127.0.0.1'],
    ['http://127.0.0.1:39271', '127.0.0.1'], ['http://localhost', '127.0.0.1'],
    ['http://localhost:39271/path', '127.0.0.1'],
  ]) assert.throws(() => validateLocalOrigin(origin!, host!));
});

test('local request validation rejects DNS rebinding hosts and cross-origin requests', () => {
  const origin = 'http://localhost:39271';
  assert.equal(acceptsLocalRequest(origin, 'localhost:39271', undefined), true);
  assert.equal(acceptsLocalRequest(origin, 'LOCALHOST:39271', origin), true);
  for (const host of [undefined, 'localhost:39272', 'evil.example:39271', '127.0.0.1:39271']) {
    assert.equal(acceptsLocalRequest(origin, host, undefined), false);
  }
  for (const remote of ['null', 'https://evil.example', 'http://localhost:39272']) {
    assert.equal(acceptsLocalRequest(origin, 'localhost:39271', remote), false);
  }
});
