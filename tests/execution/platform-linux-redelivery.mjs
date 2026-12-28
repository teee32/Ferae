// Explicit integrated-checkout test. Requires non-root Linux, Bubblewrap,
// the Linux execution service and a disposable PostgreSQL database with pgvector.
// NODE_ENV=test FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env \
//   --import tsx --test tests/execution/platform-linux-redelivery.mjs
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { until } from '../agents/platform-client.ts';
import { linuxFixture } from './platform-linux-fixture.mjs';

// Only the workers use this private Unix socket. Drop the first complete
// submission before connecting upstream. All responses, including the
// definitive missing receipt, come unmodified from execution/service.py.
async function relay(cleanup, path, broker, environment, run, onMissing) {
  const events = [], sockets = new Set();
  let firstDigest, failure;
  const fail = error => { failure ??= error; };
  function track(socket) {
    sockets.add(socket);
    socket.on('error', fail);
    socket.once('close', () => sockets.delete(socket));
    return socket;
  }
  async function forward(client, frame) {
    const request = JSON.parse(frame);
    assert.equal(request.agent, true);
    assert.equal(request.id, environment);
    if (request.op !== 'programs') assert.equal(request.task, run);
    if (request.op === 'run') {
      const digest = createHash('sha256').update(frame).digest('hex');
      if (!firstDigest) {
        firstDigest = digest;
        events.push('dropped');
        client.end();
        return;
      }
      assert.deepEqual(events, ['dropped', 'missing'], 'The broker must confirm absence before one replay');
      assert.equal(digest, firstDigest, 'Redelivery must preserve the complete pinned request');
      events.push('forwarded');
    }
    const upstream = track(createConnection(broker));
    upstream.end(frame);
    const bytes = await buffer(upstream);
    if (request.op === 'status' && events.at(-1) === 'dropped') {
      assert.deepEqual(JSON.parse(bytes), { error: 'Task not found' });
      await onMissing();
      events.push('missing');
    }
    if (request.op === 'run') {
      assert.equal(JSON.parse(bytes).state, 'running');
      events.push('accepted');
    }
    client.end(bytes);
  }
  const server = createServer(socket => {
    // One newline-terminated request per connection. Package data can
    // span many chunks, and the client waits for the reply before EOF.
    const chunks = [];
    track(socket).on('data', chunk => {
      chunks.push(chunk);
      if (chunk.includes(10)) forward(socket, Buffer.concat(chunks)).catch(error => {
        fail(error);
        socket.destroy();
      });
    });
  });
  server.listen(path);
  await once(server, 'listening');
  cleanup.defer(async () => {
    const closed = once(server, 'close');
    server.close();
    for (const socket of sockets) socket.destroy();
    await closed;
  });
  return () => {
    if (failure) throw failure;
    return events;
  };
}

test('Ferae redelivers a lost Linux submission only after the broker confirms the run is missing', {
  timeout: 90_000,
}, async t => {
  const linux = await linuxFixture(t, { title: 'Linux redelivery', label: 'Redelivery' });
  const { db, sdk, plugin, environment, original, base, cleanup, root, socket } = linux;
  const graph = { goal: 'Recover a lost submission', budget: { tool_calls: 1 }, tasks: [
    { key: 'external', goal: 'Run once', kind: 'tool', approval: true,
      ...plugin, tool: 'run', environment, input_version_ids: [base.id] },
  ] };
  const key = randomUUID();
  const group = await sdk.agents.start(graph, key);
  const run = group.tasks[0].run_id;
  const { runs, read } = linux.runFiles(run);
  const proxy = join(root, 'relay.sock');
  const state = async () => (await db.query(`SELECT t.phase,t.submissions,
    (SELECT count(*)::int FROM work_versions WHERE run_id=t.job_id) AS versions,
    (SELECT count(*)::int FROM plugin_execution_receipts WHERE job_id=t.job_id) AS receipts,
    (SELECT count(*)::int FROM agent_outputs WHERE job_id=t.job_id) AS outputs
    FROM agent_tasks t WHERE t.job_id=$1`, [run])).rows[0];
  const trace = await relay(cleanup, proxy, socket, environment, run, async () => {
    // Even the second dispatch intent must wait for the missing reply.
    assert.deepEqual(await state(), { phase: 'running', submissions: 1, versions: 0, receipts: 0, outputs: 0 });
    assert.deepEqual(await readdir(runs), []);
  });

  // Run exactly one production dispatch so the automatic polling loop
  // cannot race the observation of the unresolved, still-reserved step.
  await sdk.agents.act(group.id, { action: 'approve', task_key: 'external', revision: group.revision });
  const { readingHost } = await import('../../server/platform/reading.ts');
  const { processAgentTask } = await import('../../server/platform/orchestration/worker.ts');
  process.env.FERAE_EXECUTION_SOCKET = proxy;
  try { assert.equal(await processAgentTask(readingHost([]), t.signal), true); }
  finally { process.env.FERAE_EXECUTION_SOCKET = socket; }
  assert.deepEqual(trace(), ['dropped']);
  assert.deepEqual(await readdir(runs), []);
  assert.deepEqual(await state(), { phase: 'unknown', submissions: 1, versions: 0, receipts: 0, outputs: 0 });
  const next = await linux.reconnect();
  const pending = await next.agents.show(group.id);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.tasks[0].error_code, 'outcome_unknown');
  assert.equal(pending.tasks[0].reconciliation.mode, 'lookup_or_replay');
  const [step] = (await next.agents.steps(group.id, run)).items;
  assert.equal(step.status, 'started');
  assert.match(step.input_digest, /^[0-9a-f]{64}$/u);
  assert.equal(step.reserved.tool_calls, 1);

  // The edit must not change the retried bytes. Retry only schedules a
  // lookup. The independent worker must obtain the real reply before send.
  const updated = await next.commit(base, 'newer revision');
  const retry = { action: 'retry', task_key: 'external', revision: pending.revision };
  const queued = await next.agents.act(group.id, retry);
  assert.equal(queued.tasks[0].run_id, run);
  assert.equal(queued.tasks[0].status, 'unknown');
  assert.deepEqual(trace(), ['dropped']);
  const worker = await linux.startWorker(proxy);
  const finished = await until(async () => {
    trace();
    assert.equal(worker.child.exitCode, null);
    return state();
  }, row => ['succeeded', 'failed', 'cancelled'].includes(row.phase), 30_000);
  assert.deepEqual(finished, { phase: 'succeeded', submissions: 2, versions: 1, receipts: 1, outputs: 1 });
  assert.deepEqual(await worker.shutdown(), [0, null]);
  assert.deepEqual(trace(), ['dropped', 'missing', 'forwarded', 'accepted']);
  const attempts = (await db.query(`SELECT status FROM research_job_attempts
    WHERE job_id=$1 ORDER BY attempt`, [run])).rows;
  assert.deepEqual(attempts.map(a => a.status), ['unknown', 'succeeded']);

  // Correlate the sandbox's per-invocation value with both the private
  // execution receipt and the single immutable version served by Ferae.
  assert.deepEqual(await readdir(runs), ['agent-' + run]);
  assert.ok(JSON.parse(await read('process.json')).pid > 1);
  assert.equal(JSON.parse(await read('exit.json')), 0);
  assert.equal(JSON.parse(await read('files/receipt.json')).exit_code, 0);
  const nonce = (await read('files/stream.out')).trim();
  assert.match(nonce, /^[0-9a-f]{32}$/u);
  const result = await read('files/o0');
  assert.deepEqual(JSON.parse(result), { nonce, seed: original });
  const final = await next.agents.start(graph, key);
  assert.equal(final.id, group.id);
  assert.equal(final.status, 'succeeded');
  assert.equal(final.charged.tool_calls, 1);
  assert.equal(final.tasks[0].run_id, run);
  assert.equal(final.tasks[0].attempts, 2);
  const version = final.tasks[0].result.version_id;
  const ledger = await next.agents.execution(group.id, run);
  assert.deepEqual(ledger.outputs, [{ name: 'report.json', version_id: version }]);
  assert.deepEqual(ledger.items.map(item => item.attempt), [2]);
  const report = ledger.items[0].report;
  assert.equal(report.inputs[0].version_id, base.id);
  assert.equal(report.inputs[0].sha256, base.sha256);
  assert.equal(report.stdout.trim(), nonce);
  const steps = (await next.agents.steps(group.id, run)).items;
  assert.deepEqual(steps.map(s => [s.input_digest, s.status]), [[step.input_digest, 'succeeded']]);
  assert.deepEqual((await next.version(version)).input_version_ids, [base.id]);
  assert.equal(Buffer.from(await next.download(version)).toString(), result);
  assert.equal(Buffer.from(await next.download(updated.id)).toString(), 'newer revision');
  const history = await next.agents.history(group.id);
  const kinds = ['dispatched', 'unknown', 'retry', 'reconciling', 'dispatched', 'succeeded'];
  assert.deepEqual(history.items.filter(e => e.task_key === 'external' && kinds.includes(e.kind)).map(e => e.kind), kinds);
  t.diagnostic('Two dispatches under one run ID, one Linux launch, one charge, one receipt and one output');
});
