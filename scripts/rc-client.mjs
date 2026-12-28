#!/usr/bin/env node
// An HTTP-only circuit frontend. It never starts a program or accepts commands.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { client, cliSession, cliSetting, sha } from './work-client.mjs';

// Include the AC sweep and output in the immutable input, so that a downloaded
// netlist contains everything needed to reproduce this deterministic example.
export function circuit(c) {
  assert.ok(c === 1 || c === 2);
  return Buffer.from(
    [
      'RC',
      'V1 in 0 AC 1',
      'R1 in out 1000',
      'C1 out 0 ' + c + 'u',
      '.control',
      'ac dec 100 1 100k',
      'wrdata data vm(out)',
      'quit',
      '.endc',
      '.end',
      '',
    ].join('\n'),
  );
}

const deadline = () => AbortSignal.timeout(90000);
export async function measureRC({ writer, reader, project, binding }) {
  const { items } = await writer.get('/run-tools?project_id=' + project);
  if (
    !items.some(
      (t) => t.tool === binding.tool && t.version === binding.version && t.environment === binding.environment,
    )
  )
    throw Error('tool_unavailable');
  const target = (kind, previous) => ({
    project_id: project,
    kind,
    ...(previous ? { artifact_id: previous.artifact_id, expected_version_id: previous.id } : {}),
  });
  const reports = [];
  let previous, curve;
  for (const c of [1, 2]) {
    const net = await writer.save(target('netlist', previous), circuit(c));
    assert.equal(net.parent_id, previous?.id ?? null);
    const input = { ...binding, ...target('curve', curve), input_version_ids: [net.id] };
    const key = randomUUID();
    const run = await writer.submit(input, key);
    const subscription = writer.watch(run.id, '', deadline());
    const cursor = (await subscription.next()).value.event_cursor;
    await subscription.return();
    assert.equal((await writer.submit(input, key)).id, run.id);
    const pinned = await reader.get('/runs/' + run.id);
    assert.deepEqual(pinned.input.input_version_ids, [net.id]);
    let end;
    for await (const event of reader.watch(run.id, cursor, deadline())) end = event;
    assert.equal(end?.status, 'succeeded', end?.error_code ?? 'stream_interrupted');
    assert.equal(end.id, run.id);
    const output = await reader.version(end.result.version_id);
    assert.equal(output.parent_id, curve?.id ?? null);
    if (curve) assert.equal(output.artifact_id, curve.artifact_id);
    assert.equal(output.run_id, run.id);
    assert.deepEqual(output.input_version_ids, [net.id]);
    const bytes = Buffer.from(await (await reader.content(output.id)).arrayBuffer());
    assert.equal(bytes.length, output.byte_size);
    assert.equal(sha(bytes), output.sha256);
    const points = bytes
      .toString()
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number));
    assert.equal(points.length, 501);
    assert.ok(points.every((row) => row.length === 2 && row.every(Number.isFinite)));
    const measured = points.reduce((x, y) =>
      Math.abs(x[1] - Math.SQRT1_2) < Math.abs(y[1] - Math.SQRT1_2) ? x : y,
    )[0];
    const expected = 1 / (2 * Math.PI * 1000 * c * 1e-6);
    assert.ok(Math.abs(measured / expected - 1) < 0.012);
    reports.push({
      run_id: run.id,
      netlist_version_id: net.id,
      curve_version_id: output.id,
      c,
      measured,
      expected,
      points: points.length,
      sha256: output.sha256,
      bytes: output.byte_size,
      queue_ms: end.queue_ms,
      execution_ms: end.execution_ms,
      publication_ms: end.publication_ms,
    });
    previous = net;
    curve = output;
  }
  assert.notEqual(reports[0].run_id, reports[1].run_id);
  assert.equal(
    sha(Buffer.from(await (await reader.content(reports[0].curve_version_id)).arrayBuffer())),
    reports[0].sha256,
  );
  return reports;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = cliSetting('ORIGIN'), token = cliSession(), other = cliSession('RESUME_SESSION');
  const external = cliSetting('PUBLIC_ORIGIN');
  const [project, version, environment] = process.argv.slice(2);
  if (!origin || !token || new URL(origin).origin !== origin || !project || !version || !environment)
    throw Error('Set FERAE_ORIGIN and FERAE_SESSION_FILE, then run node scripts/rc-client.mjs PROJECT VERSION ENVIRONMENT');
  const reports = await measureRC({
    writer: client(origin, token, external),
    reader: client(origin, other ?? token, external),
    project,
    binding: { tool: 'ngspice', version, environment },
  });
  for (const row of reports) console.log(JSON.stringify(row));
}
