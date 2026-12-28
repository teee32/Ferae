import assert from 'node:assert/strict';
import test from 'node:test';

test('a saved execution grant and an in-flight CSRF binding survive the cookie rename', async t => {
  // Synthetic 1.0.0 values. A round trip alone would also pass if both
  // readers and writers silently changed their authenticated context.
  const before = { NODE_ENV: process.env.NODE_ENV, MASTER_KEY: process.env.MASTER_KEY, MASTER_KEY_FILE: process.env.MASTER_KEY_FILE };
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  process.env.NODE_ENV = 'test';
  delete process.env.MASTER_KEY_FILE;
  process.env.MASTER_KEY = Buffer.alloc(32, 42).toString('base64');
  const { openExecutionKey, sealExecutionKey } = await import('../../server/credentials/store.js');
  const { csrfForToken } = await import('../../server/auth.js');
  const id = '00000000-0000-4000-8000-000000000001';
  const saved = {
    version: 1 as const,
    iv: 'ZBAheWlKiQS8pUFO',
    ciphertext: 'tAavfLSJbeh5zIdx7wj8',
    tag: 'Sx4W9NaBCacT6TRYZftwCg==',
  };
  assert.equal(openExecutionKey(saved, id), 'synthetic-grant');
  assert.throws(() => openExecutionKey(saved, '00000000-0000-4000-8000-000000000002'), { code: 'authorization_required' });
  const written = sealExecutionKey('synthetic-grant', id);
  assert.equal(written.version, saved.version);
  assert.equal(openExecutionKey(written, id), 'synthetic-grant');
  assert.equal(csrfForToken('synthetic-session'), 'ln8DAu87iAAPTjoyIC9bBJES8_b5s1owRpjg39rhF3w');
});
