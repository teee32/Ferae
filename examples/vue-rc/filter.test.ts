import assert from 'node:assert/strict';
import test from 'node:test';
import { designText, fromFields, readDesign, response } from './filter.js';

const example = { targetHz: 1000, capacitanceNF: 10, resistanceOhm: 15915.5 };

test('the ideal pole is a half-power, minus 45 degree point and the export uses logarithmic spacing', () => {
  const model = { ...example, resistanceOhm: 1e9 / (2 * Math.PI * 1000 * 10) };
  const { rows, csv, cutoff } = response(model);
  assert.ok(Math.abs(cutoff - 1000) < 1e-9);
  assert.equal(rows.length, 401);
  assert.equal(rows[0][0], 10);
  assert.equal(rows.at(-1)![0], 100_000);
  assert.equal(rows[200][0], 1000);
  assert.ok(Math.abs(rows[200][1] + 10 * Math.log10(2)) < 1e-10);
  assert.ok(Math.abs(rows[200][2] + 45) < 1e-10);
  for (let i = 1; i < rows.length; i++) {
    assert.ok(Math.abs(rows[i][0] / rows[i - 1][0] - 10 ** 0.01) < 1e-10);
    assert.ok(rows[i][1] < rows[i - 1][1] && rows[i][2] < rows[i - 1][2]);
  }
  const [header, ...records] = csv.trimEnd().split('\n');
  assert.equal(header, 'Hz,gain_dB,phase_deg');
  assert.deepEqual(records.map(row => row.split(',').map(Number)), rows);
});

test('only canonical circuit JSON and finite component values round trip', () => {
  const form = { targetHz: '1e3', capacitanceNF: '10', resistanceOhm: '15915.5' };
  assert.deepEqual(fromFields(form), example);
  assert.deepEqual(readDesign(designText(example)), example);
  for (const text of ['{}', 'null', '[]', JSON.stringify(example),
    designText(example).replace('{', '{"targetHz":10,'),
    designText({ ...example, targetHz: 0 }),
    designText({ ...example, capacitanceNF: Infinity })]) assert.throws(() => readDesign(text));
  for (const value of ['-1', '1e999', '0x20', '0', '1,2', 'NaN', '1e-12', '', '10 Ω'])
    assert.throws(() => fromFields({ ...form, resistanceOhm: value }), /resistanceOhm/);
});
