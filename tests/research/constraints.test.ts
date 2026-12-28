import assert from 'node:assert/strict';
import test from 'node:test';
import { jsonEvidence } from '../../server/constraints/evidence.js';
import {
  applies,
  compare,
  evaluate,
  MeasuredProduct,
  ruleSchema,
  type Action,
  type Evidence,
  type Rule,
} from '../../server/constraints/rules.js';

test('ambiguous JSON cannot prove a measurement, even when a number rounds to the limit', () => {
  const read = (text: string) => jsonEvidence(Buffer.from(text));
  assert.deepEqual(read('{"m":30.00E-1,"b":[{"m":0.1},{"m":1e-8}]}'), { m: 3, b: [{ m: 0.1 }, { m: 1e-8 }] });
  for (const token of ['3000.00000000000001', '3e9999', '1e-999', '9007199254740993', '0.100000000000000001']) {
    assert.equal(read('{"m":' + token + '}'), undefined, token);
  }
  assert.equal(read('{"m":3001,"\\u006d":3000}'), undefined);
  assert.equal(read('['.repeat(129) + ']'.repeat(129)), undefined);
  assert.equal(read('/* comment */ 3'), undefined);
  assert.equal(jsonEvidence(Buffer.from([34, 0xff, 34])), undefined);
});

const action: Action = {
  automated: true,
  publishing: true,
  input_version_ids: [],
  kind: 'engineering',
  environment: 'local',
  tool: 'calculate',
  artifact_id: null,
};
const evidence: Evidence = {
  input: () => ({ material: '6061', force: { value: 10, unit: 'N' } }),
  previous: { model: { fixed: [1, 2] } },
  output: { model: { fixed: [2, 1] } },
  verified: () => ({ mass: { value: 3001, unit: 'g' }, text: '在 3 kg 限制内' }),
};
test('an array length cannot stand in for a required or protected JSON field', () => {
  const revision = { ...action, artifact_id: 'id' };
  const shape = { section: [10, 20] };
  const facts = { ...evidence, input: () => shape, previous: { section: { length: 2 } }, output: shape };
  const field = 'section.length';
  const required = { type: 'required', field, from: { source: 'input', index: 0 } } as const;
  const protect = { type: 'protect', field } as const;
  assert.equal(evaluate(required, revision, facts), 'unverified');
  assert.equal(evaluate(protect, revision, facts), 'unverified');
  assert.equal(evaluate(required, revision, { ...facts, input: () => facts.previous }), 'pass');
  const same = { ...facts, previous: { section: [10, 20] } };
  assert.equal(evaluate({ type: 'protect', field: 'section' }, revision, same), 'pass');
});
test('decimal unit boundaries never round a violation down or treat a load mass as a force', () => {
  const max = { value: 3, unit: 'kg' } as const;
  assert.equal(compare({ value: 3000, unit: 'g' }, max), 0);
  assert.equal(compare({ value: 3001, unit: 'g' }, max), 1);
  assert.equal(compare({ value: 3000.0000000000005, unit: 'g' }, max), 1);
  assert.equal(compare({ value: 3e-3, unit: 'm' }, { value: 3, unit: 'mm' }), 0);
  assert.equal(compare({ value: 4, unit: 'kN' }, { value: 3999, unit: 'N' }), 1);
  assert.equal(compare({ value: 49000, unit: 'mg' }, { value: 0.049, unit: 'kg' }), 0);
  assert.equal(compare({ value: 5, unit: 'N' }, { value: 5, unit: 'kg' }), undefined);
  assert.equal(compare({ value: -0.03, unit: 'm' }, { value: -29, unit: 'mm' }), -1);
});
test('a validator can compare decimal products without either rounding past a threshold or hiding an overrun', () => {
  const max = { type: 'quantity', comparison: 'max', limit: { value: 6750, unit: 'g' },
    field: 'mass', from: { source: 'result', validator: 'trusted' } } as const;
  const beam = new MeasuredProduct('kg', [500, 100, 50, 2700, 1e-9]);
  const facts = (mass: MeasuredProduct) => ({ ...evidence, verified: () => ({ mass }) });
  assert.equal(beam.value, 6.75);
  assert.equal(evaluate(max, action, facts(beam)), 'pass');
  assert.equal(evaluate({ ...max, comparison: 'equal' }, action, facts(beam)), 'pass');
  assert.equal(evaluate({ ...max, limit: { value: 6749, unit: 'g' } }, action, facts(beam)), 'violation');
  const over = new MeasuredProduct('kg', [1.0000000000000002, 0.9999999999999999]);
  assert.equal(over.value, 1);
  assert.equal(evaluate({ ...max, limit: { value: 1, unit: 'kg' } }, action, facts(over)), 'violation');
});

test('stored mixed-case UUIDs match the same artifact and input across clients', () => {
  const id = '19b2ac98-402b-4391-aea8-1ea536eb1f43';
  const update = { ...action, artifact_id: id, input_version_ids: [id] };
  assert.equal(applies({ actor: 'any', artifact_id: id.toUpperCase() }, update), true);
  assert.equal(applies({ actor: 'any', artifact_id: id.toUpperCase() }, action), false);
  assert.equal(evaluate({ type: 'input_version', version_id: id.toUpperCase() }, update, evidence), 'pass');
});
test('scope, protection and proof do not depend on prompts or retrieval', () => {
  const check = (rule: Rule['check']) => evaluate(rule, action, evidence);
  const from = { source: 'input', index: 0 } as const;
  assert.equal(check({ type: 'enum', from, field: 'material', values: ['6061'] }), 'pass');
  assert.equal(check({ type: 'enum', from, field: 'material', values: ['steel'] }), 'violation');
  assert.equal(check({ type: 'required', from, field: 'constructor' }), 'unverified');
  assert.equal(check({ type: 'required', from, field: 'mass' }), 'unverified');
  assert.equal(check({ type: 'forbid', operation: 'execute' }), 'violation');
  assert.equal(check({ type: 'environment', values: ['vps'] }), 'violation');
  assert.equal(check({ type: 'input_version', version_id: 'another' }), 'violation');
  const limit = {
    type: 'quantity',
    from: { source: 'result', validator: 'weigh-v1' },
    field: 'mass',
    comparison: 'max',
    limit: { value: 3, unit: 'kg' },
  } as const;
  assert.equal(check(limit), 'violation');
  assert.equal(check({ ...limit, comparison: 'min' }), 'pass');
  assert.equal(evaluate(limit, action, { ...evidence, verified: () => undefined }), 'unverified');
  assert.equal(evaluate(limit, { ...action, publishing: false }, evidence), 'deferred');
  assert.equal(
    evaluate({ type: 'protect', field: 'model.fixed' }, { ...action, artifact_id: 'id' }, evidence),
    'violation',
  );
  assert.equal(applies({ actor: 'human' }, action), false);
  assert.equal(applies({ actor: 'automation', tool: 'other' }, action), false);
  assert.equal(applies({ actor: 'any', kind: 'engineering' }, action), true);
  assert.equal(ruleSchema.safeParse({ scope: {}, check: { ...limit, comparison: undefined } }).success, false);
  assert.equal(
    ruleSchema.safeParse({ scope: {}, check: { ...limit, from: { source: 'result' } } }).success,
    false,
  );
});
