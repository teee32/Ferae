import assert from 'node:assert/strict';
import test from 'node:test';
import { statistics } from '../../server/platform/builtins.js';

function describe(values: (string | number)[]) {
  const bytes = Buffer.from('measurement\n' + values.join('\n'));
  return JSON.parse(statistics({ bytes })).columns[0];
}

test('CSV statistics keep small measurements when positive and negative readings cancel', () => {
  for (const column of [[1e20, 1, -1e20], [1, -1e20, 1e20], [-1e20, 1e20, 1]]) {
    assert.deepEqual(describe(column), { name: 'measurement', count: 3, min: -1e20, max: 1e20, mean: 1 / 3 });
  }
  const max = Number.MAX_VALUE;
  assert.equal(describe([max, max, 1, -max, -max]).mean, 0.2);
  assert.equal(describe(Array(5000).fill(max)).mean, max);
});

test('averaging rounds once, including halfway values and the smallest subnormals', () => {
  const u = Number.MIN_VALUE;
  assert.equal(describe([u, u]).mean, u);
  assert.equal(describe([u, 0]).mean, 0);
  assert.equal(describe([-u, -2 * u]).mean, -2 * u);
  assert.equal(describe([1, 1 + Number.EPSILON]).mean, 1);
  assert.equal(describe([1 + Number.EPSILON, 1 + 2 * Number.EPSILON]).mean, 1 + 2 * Number.EPSILON);
});

test('CSV statistics distinguish text from a numeric value outside the supported range', () => {
  assert.deepEqual(describe(['NA', '12x', '0x12']), { name: 'measurement', count: 0 });
  assert.equal(describe(['NA', '+5.5e1', '0.0e-9999', -1]).mean, 18);
  for (const value of ['1e309', '-9E9999', '1e-9999']) {
    assert.throws(() => describe([1, value, 3]), { code: 'invalid_number' });
  }
});
