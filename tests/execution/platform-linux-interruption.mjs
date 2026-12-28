// Explicit integrated-checkout test. Requires non-root Linux, Bubblewrap,
// the Linux execution service and a disposable PostgreSQL database with pgvector.
// NODE_ENV=test FERAE_INTEGRATION_TESTS=1 node --env-file=work/database-tests/.env \
//   --import tsx --test tests/execution/platform-linux-interruption.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { until } from '../agents/platform-client.ts';
import { linuxFixture } from './platform-linux-fixture.mjs';

// No transport substitutes or hooks. A live sandbox prints a per-invocation
// value before interruption, then embeds that same value in the file.
test('a second Ferae process collects the sole Linux receipt after SIGKILL and natural lease expiry', {
  timeout: 120_000,
}, async t => {
  const linux = await linuxFixture(t, { title: 'Worker handoff', label: 'Handoff', delaySeconds: 5 });
  const { db, sdk, plugin, environment, original, base } = linux;
  const graph = { goal: 'Crash recovery', tasks: [{ key: 'external', goal: 'Run once', kind: 'tool',
    ...plugin, tool: 'run', environment, input_version_ids: [base.id] }] };
  const key = randomUUID();
  const first = await linux.startWorker();
  const group = await sdk.agents.start(graph, key);
  const run = group.tasks[0].run_id;
  const { runs, directory, read } = linux.runFiles(run);
  const state = async () => (await db.query(`SELECT j.status,j.attempts,j.lease_owner,j.lease_until,
    j.lease_until>clock_timestamp() AS active,t.submissions,t.phase,
    (SELECT count(*)::int FROM work_versions WHERE run_id=j.id) AS versions,
    (SELECT count(*)::int FROM plugin_execution_receipts WHERE job_id=j.id) AS receipts
    FROM research_jobs j JOIN agent_tasks t ON t.job_id=j.id WHERE j.id=$1`, [run])).rows[0];

  // A live process, a committed dispatch and an output marker must all
  // precede SIGKILL. The Linux supervisor has not finished the plugin yet.
  const nonce = await until(async () => {
    assert.equal(first.child.exitCode, null);
    const out = join(directory, 'files/stream.out');
    return existsSync(out) ? (await read('files/stream.out')).trim() : '';
  }, value => /^[0-9a-f]{32}$/u.test(value), 30_000);
  const record = await read('process.json');
  assert.equal(JSON.parse(record).state, 'running');
  const running = await state();
  assert.equal(running.active, true);
  assert.equal(running.submissions, 1);
  assert.equal(existsSync(join(directory, 'exit.json')), false);
  assert.equal(first.child.kill('SIGKILL'), true);
  assert.deepEqual(await first.exited, [null, 'SIGKILL']);
  const abandoned = await state();
  assert.equal(abandoned.lease_owner, running.lease_owner);
  assert.equal(abandoned.active, true);
  assert.equal(abandoned.phase, 'running');
  t.diagnostic('Killed the Ferae worker while the real sandbox was running');

  // Let the supervisor finish with no Ferae worker alive. A new client edits the same
  // source, then the successor must collect the old pinned input's result.
  const next = await linux.reconnect();
  const updated = await next.commit(base, 'newer revision');
  await until(async () => existsSync(join(directory, 'exit.json')), Boolean, 30_000);
  assert.equal(JSON.parse(await read('exit.json')), 0);
  assert.equal(JSON.parse(await read('files/receipt.json')).exit_code, 0);
  const result = await read('files/o0');
  assert.deepEqual(JSON.parse(result), { nonce, seed: original });
  const waiting = await state();
  assert.equal(waiting.versions, 0);
  assert.equal(waiting.receipts, 0);
  assert.equal(waiting.active, true);
  assert.equal(waiting.attempts, 1);
  const cursor = (await next.agents.show(group.id)).event_cursor;

  // No lease writes, fake time or worker hooks. The successor waits for the
  // original lease and queries the original run ID over the real broker.
  const second = await linux.startWorker();
  assert.notEqual(second.child.pid, first.child.pid);
  const finished = await until(async () => {
    assert.equal(second.child.exitCode, null);
    return state();
  }, row => ['succeeded', 'failed', 'cancelled'].includes(row.phase), 60_000);
  assert.equal(finished.phase, 'succeeded');
  assert.equal(finished.attempts, 2);
  assert.equal(finished.submissions, 1);
  assert.equal(finished.versions, 1);
  assert.equal(finished.receipts, 1);
  const attempts = (await db.query(`SELECT status,lease_owner,finished_at >= $2 AS after_expiry
    FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt`, [run, abandoned.lease_until])).rows;
  assert.deepEqual(attempts.map(a => a.status), ['lease_expired', 'succeeded']);
  assert.equal(attempts[0].lease_owner, abandoned.lease_owner);
  assert.notEqual(attempts[1].lease_owner, abandoned.lease_owner);
  assert.ok(attempts.every(a => a.after_expiry));
  assert.equal(await read('process.json'), record);
  assert.deepEqual(await readdir(runs), ['agent-' + run]);
  assert.equal(existsSync(join(directory, 'cancelled')), false);
  const final = await next.agents.start(graph, key);
  assert.equal(final.id, group.id);
  assert.equal(final.status, 'succeeded');
  assert.equal(final.charged.tool_calls, 1);
  assert.equal(final.tasks[0].run_id, run);
  assert.equal(final.tasks[0].attempts, 1);
  const version = final.tasks[0].result.version_id;
  const ledger = await next.agents.execution(group.id, run);
  assert.deepEqual(ledger.outputs, [{ name: 'report.json', version_id: version }]);
  assert.equal(ledger.items.length, 1);
  assert.equal(ledger.items[0].report.inputs[0].version_id, base.id);
  assert.equal(ledger.items[0].report.inputs[0].sha256, base.sha256);
  assert.equal(ledger.items[0].report.stdout.trim(), nonce);
  assert.deepEqual((await next.agents.steps(group.id, run)).items.map(s => s.status), ['succeeded']);
  assert.deepEqual((await next.version(version)).input_version_ids, [base.id]);
  assert.equal(Buffer.from(await next.download(version)).toString(), result);
  assert.equal(Buffer.from(await next.download(updated.id)).toString(), 'newer revision');
  const history = await next.agents.history(group.id);
  const events = history.items.filter(e => e.task_key === 'external');
  for (const kind of ['dispatched', 'reconciling', 'succeeded']) assert.equal(events.filter(e => e.kind === kind).length, 1);
  const resumed = [];
  for await (const e of next.agents.watch(group.id, cursor, AbortSignal.timeout(15_000))) resumed.push(e);
  assert.deepEqual(resumed, history.items.filter(e => BigInt(e.cursor) > BigInt(cursor)));
  assert.deepEqual(await second.shutdown(), [0, null]);
  t.diagnostic('Two Ferae leases, one Linux process, one dispatch, one receipt and one immutable output');
});
