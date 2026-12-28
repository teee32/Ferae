import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { circuit, measure, parseSweep } from '../../server/workbench/extensions/circuit.js';
import { LocalEnvironment } from '../../server/workbench/environment.js';
import { Engine } from '../../server/workbench/engine.js';
import { Store } from '../../server/workbench/store.js';

test('half-power interpolation rejects malformed, incomplete and non-crossing sweeps', () => {
  const halfPower = -10 * Math.log10(2);
  const interpolated = measure([
    [10, halfPower + 1, 0],
    [1000, halfPower - 1, -90],
  ]);
  assert(Math.abs(interpolated - 100) < 1e-10);
  assert.throws(
    () =>
      measure([
        [1, -1, 0],
        [2, -2, 0],
      ]),
    { code: 'no_crossing' },
  );
  assert.throws(
    () =>
      measure([
        [1, -1, 0],
        [1, -4, 0],
      ]),
    { code: 'invalid_sweep' },
  );
  assert.throws(
    () =>
      measure([
        [1, -1, 0],
        [2, -4, NaN],
      ]),
    { code: 'invalid_sweep' },
  );
  const lines = Array.from({ length: 401 }, (_, i) => [10 ** (i / 100 + 1), -i / 30, -i / 300].join(' '));
  const parse = (rows: string[]) => parseSweep(Buffer.from(rows.join('\n')), 1000);
  assert.throws(() => parse(lines.slice(0, 200)), { code: 'incomplete_sweep' });
  for (const bad of ['99 -2 0', '1000 -2', '1000 nan -1', '1000 -2 0 0']) {
    assert.throws(() => parse(lines.with(200, bad)), { code: 'invalid_sweep' });
  }
  assert.equal(parse(lines).length, 401);
});

test('saved capacitance drives the next simulation, the old netlist stays downloadable', async (t) => {
  const host = new LocalEnvironment();
  const store = new Store(':memory:');
  const engine = new Engine({ host, environments: ['local'], extensions: [circuit] });
  t.after(async () => {
    await engine.close();
    store.db.close();
  });
  const space = store.open('tester', store.create('tester', 'circuit').id);
  const session = space.session('calculation').id;
  const catalog = await engine.catalog();
  async function run(template: string, inputs: string[] = [], parent: string | null = null) {
    const tools = engine.templates.get(template)!.tools;
    const task = engine.submit(
      space,
      { template, session, inputs, tools, goal: '设计一阶 1 kHz 低通，电容 10 nF' },
      parent,
    );
    const signal = AbortSignal.timeout(30000);
    while (['queued', 'running'].includes(space.task(task.id).status)) await delay(10, undefined, { signal });
    return space.task(task.id);
  }
  const design = await run('design');
  const name = 'circuit.json';
  const v1 = design.pins[name];
  const original = JSON.parse(space.read(v1).toString());
  assert.equal(original.capacitanceNF, 10);
  const v2 = engine.edit(space, {
    name,
    media: 'application/json',
    base: v1,
    content: JSON.stringify({ ...original, capacitanceNF: 22 }),
  });
  const missed = await run('simulate', [v2.id], design.id);
  if (!catalog.templates.some((x) => x.name === 'simulate')) {
    assert.equal(missed.reason, 'program_unavailable');
    assert.equal(missed.steps.length, 0);
    assert.equal(space.heads()[name], v2.id);
    t.diagnostic('ngspice missing, verified discovery and failure only');
    return;
  }
  assert.equal(missed.status, 'succeeded', missed.reason);
  assert.equal(missed.steps[0].validation, 'failed');
  const oldNetlist = space.read(missed.pins['filter.cir']);
  const stats = JSON.parse(space.read(missed.pins['verification.json']).toString());
  assert(Math.abs(stats.measuredHz - (1000 * 10) / 22) < 0.1);
  const rerun = await run('retune', [v2.id], missed.id);
  assert.equal(rerun.status, 'succeeded', rerun.reason);
  const v3 = rerun.pins[name];
  assert.deepEqual(
    rerun.steps.map((step) => step.inputs),
    [[v2.id], [v3]],
  );
  assert.equal(rerun.steps[1].validation, 'passed');
  const data = JSON.parse(space.read(rerun.pins['verification.json']).toString());
  assert.equal(data.samples, 401);
  assert(Math.abs(data.measuredHz - 1000) < 0.1);
  assert.equal(space.revision(rerun.pins['filter.cir']).parent, missed.pins['filter.cir']);
  assert.deepEqual(space.read(missed.pins['filter.cir']), oldNetlist);
  assert(
    space
      .read(rerun.pins['bode.svg'])
      .toString()
      .includes('fc = ' + Number(data.measuredHz.toPrecision(6)) + ' Hz'),
  );
  assert.match(space.read(rerun.pins['filter.cir']).toString(), /22n/);
  t.diagnostic(
    'ngspice ' + stats.measuredHz + ' Hz -> ' + data.measuredHz + ' Hz, ' + data.samples + ' samples',
  );
});
