import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { isBeamModel, sampleBeam } from '../../domain-sdk/engineering.ts';
import { beamExecutor, parseBeamModel } from '../../server/engineering/beam.ts';
import { parseCsv, plot } from '../../server/research/workflows/csv.ts';

test('the Beam SDK and the server compare decimal aspect ratios without rounding or tolerance', () => {
  for (const [length_mm, height_mm, valid] of [
    [271.7, 27.17, true],
    [271.69999999999993, 27.17, false],
    [271.70000000000005, 27.17, true],
    [10, 1.0000000000000002, false],
    [10, 1, true],
    [20_000, 2000, true],
    [20_000, 2000.0000000000002, false],
    [20_000, Number.MAX_VALUE, false],
  ]) {
    const model = { ...sampleBeam, length_mm, height_mm };
    const input = Buffer.from(JSON.stringify(model));
    assert.equal(isBeamModel(model), valid, input.toString());
    if (valid) assert.deepEqual(parseBeamModel(input), model);
    else assert.throws(() => parseBeamModel(input), { code: 'invalid_output' });
  }
  for (const extra of [{ ...sampleBeam, units: 'm' }, { ...sampleBeam, payload: { ...sampleBeam.payload, force: 5 } }]) {
    assert.equal(isBeamModel(extra), false);
    assert.throws(() => parseBeamModel(Buffer.from(JSON.stringify(extra))), { code: 'invalid_output' });
  }
});

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('numeric ticks include the final coordinate without truncating a decimal or exponent', () => {
  const series = {
    kind: 'table', columns: ['x_mm', 'deflection_mm'],
    rows: Array.from({ length: 17 }, (_, i) => [String(360 / 1000 / 16 * i * 1000), String(i * i)]),
  };
  const legacy = plot(series, 'line', 2000, 'legacy').svg;
  assert.equal(digest(legacy), 'c4ddd319d5051c26e7b494e47464d73307aa3ad3f56126b1d409c2dcf63dab21');
  assert.match(legacy, />202\.49</);
  const labels = table => [...plot(table, 'line', 2000).svg.matchAll(/y="296">([^<]+)</g)].map(match => match[1]);
  assert.deepEqual(labels(series), ['0', '90', '180', '270', '360']);
  assert.deepEqual(labels({ ...series, rows: [['1.23e-13', '2'], ['202.49999999999997', '3'], ['12000.5', '4']] }),
    ['1.23e-13', '202.5', '12000.5']);
  const identifiers = { ...series, rows: [['00001', '1'], ['00002', '4']] };
  assert.deepEqual(labels(identifiers), ['00001', '00002']);
  assert.deepEqual(labels({ ...series, rows: [['123456789', '1'], ['1234567890234567', '2'],
    ['1.23e-400', '3'], ['2.45e+350', '4']] }), ['123456789', '123456789…', '1.23e-400', '2.45e+350']);
});

test('the beam report replays exact historical charts and rejects altered or unbound copies', async () => {
  const project = randomUUID();
  const executor = beamExecutor();
  function version(kind, body, inputs = [], run = randomUUID()) {
    const bytes = Buffer.from(body);
    return { id: randomUUID(), project_id: project, kind, input_version_ids: inputs.map(v => v.id), run_id: run,
      sha256: digest(bytes), byte_size: bytes.length, bytes };
  }
  async function produce(kind, ...inputs) {
    const lookup = id => inputs.find(v => v.id === id);
    const response = await executor.submit({
      input: { kind, input_version_ids: inputs.map(v => v.id) }, signal: new AbortController().signal,
      describe: async id => lookup(id), async *read(id) { yield lookup(id).bytes; },
    });
    assert.equal(response.status, 'succeeded');
    return version(kind, Buffer.concat(await Array.fromAsync(response.bytes)), inputs);
  }
  const model = version('beam-model', JSON.stringify({ ...sampleBeam, length_mm: 271.7, height_mm: 27.17 }));
  const result = await produce('beam-result', model);
  const csv = await produce('csv', model, result);
  const series = parseCsv(csv.bytes);
  const current = plot(series, 'line', 2000).svg;
  const legacy = plot(series, 'line', 2000, 'legacy').svg;
  const report = image => produce('markdown', model, result, csv, image);
  assert.match(current, />271\.7</);
  assert.doesNotMatch((await report(version('svg', current, [csv]))).bytes.toString(), /历史挠度图/);
  assert.match((await report(version('svg', legacy, [csv]))).bytes.toString(), /历史挠度图/);
  for (const invalid of [version('svg', legacy + ' ', [csv]), version('svg', legacy, [csv], null),
    version('svg', current.replace('271.7', '271.6'), [csv]), version('svg', current, [result])]) {
    await assert.rejects(report(invalid), { code: 'invalid_output' });
  }
});
