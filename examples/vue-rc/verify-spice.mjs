import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { circuit } from '../../server/workbench/extensions/circuit.ts';
import { LocalEnvironment } from '../../server/workbench/environment.ts';
import { Engine } from '../../server/workbench/engine.ts';
import { Store } from '../../server/workbench/store.ts';
import { designText, readDesign, response } from './filter.ts';

// Deliberately explicit. Absence of ngspice fails this comparison.
test('exchange circuit.json with Workbench and compare all analytical samples against two ngspice runs', async t => {
  const store = new Store(':memory:');
  const engine = new Engine({ host: new LocalEnvironment(), environments: ['local'], extensions: [circuit] });
  t.after(async () => { await engine.close(); store.db.close(); });
  const space = store.open('tester', store.create('tester', 'circuit').id);
  const session = space.session('transfer').id;
  const catalog = await engine.catalog();
  assert.ok(catalog.templates.some(spec => spec.name === 'simulate'), 'Put ngspice on PATH');
  async function run(template, inputs = [], parent = null) {
    const { tools } = engine.templates.get(template);
    const task = engine.submit(space, { template, session, inputs, tools, goal: '设计一阶 1 kHz 低通，电容 10 nF' }, parent);
    const signal = AbortSignal.timeout(30_000);
    while (['queued', 'running'].includes(space.task(task.id).status)) await delay(10, undefined, { signal });
    const finished = space.task(task.id);
    assert.equal(finished.status, 'succeeded', finished.reason);
    return finished;
  }
  const first = await run('design');
  const originalId = first.pins['circuit.json'];
  const original = space.read(originalId).toString();
  const parsed = readDesign(original);
  assert.equal(parsed.targetHz, 1000);
  assert.equal(parsed.capacitanceNF, 10);
  const modified = { ...parsed, capacitanceNF: 22 };
  const changes = engine.edit(space, {
    name: 'circuit.json', base: originalId, media: 'application/json', content: designText(modified),
  });
  assert.deepEqual(readDesign(space.read(changes.id).toString()), modified);
  for (const [id, design, validation] of [[originalId, parsed, 'passed'], [changes.id, modified, 'failed']]) {
    const simulation = await run('simulate', [id], first.id);
    assert.equal(simulation.steps[0].validation, validation);
    const { rows, cutoff } = response(design);
    const measured = JSON.parse(space.read(simulation.pins['verification.json']).toString());
    assert.equal(measured.samples, 401);
    assert.ok(Math.abs(measured.measuredHz - cutoff) < 0.1);
    const [header, ...records] = space.read(simulation.pins['sweep.csv']).toString().trimEnd().split('\n');
    assert.equal(header, 'Hz,gain_dB,phase_deg');
    assert.equal(records.length, rows.length);
    const deltas = [0, 0, 0];
    for (const [i, line] of records.entries()) {
      const values = line.split(',').map(Number);
      assert.equal(values.length, 3);
      for (const [j, n] of values.entries()) {
        const error = Math.abs(n - rows[i][j]);
        deltas[j] = Math.max(deltas[j], j === 0 ? error / n : error);
      }
    }
    assert.ok(deltas[0] < 1e-7 && deltas[1] < 1e-5 && deltas[2] < 1e-5, JSON.stringify(deltas));
    t.diagnostic(JSON.stringify({ samples: rows.length, cutoff, measuredHz: measured.measuredHz,
      maxRelativeHz: deltas[0], maxAbsoluteDB: deltas[1], maxAbsoluteDegrees: deltas[2] }));
  }
  assert.equal(space.read(originalId).toString(), original);
});
