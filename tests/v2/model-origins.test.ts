import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModelOrigins } from '../../server/model-origins.js';

test('model origins retain distinct local ports and reject credentials and non-origin URLs', () => {
  assert.deepEqual(normalizeModelOrigins([' http://localhost:3425/ ', 'http://localhost:11434', 'http://localhost:3425']), ['http://localhost:3425', 'http://localhost:11434']);
  for (const url of ['https://example.org/v1', 'https://secret@example.org', 'file:///etc/passwd', 'https://example.org?key=secret', 'https://example.org#x', 'http://169.254.169.254']) {
    assert.throws(() => normalizeModelOrigins([url]));
  }
  assert.deepEqual(normalizeModelOrigins([]), []);
  assert.throws(() => normalizeModelOrigins(Array(101).fill('http://localhost:3425')));
});
