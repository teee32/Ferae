import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeStalls } from '../../scripts/profile-loop-samples.mjs';
import { profileLocalLoad } from '../../scripts/profile-local-load.mjs';
import pg from 'pg';

test('stall samples use half-open windows and separate leaf from nearest application frame', () => {
  const nodes = [
    { id: 1, callFrame: { url: 'file:///private/u/dist-server/research/text.js?hidden=1', functionName:'segment' }, children:[2,3] },
    { id: 2, callFrame: { url: 'file:///private/u/node_modules/micromark/lib/index.js', functionName:'private' } },
    { id: 3, callFrame: { url: 'node:crypto', functionName:'private' } },
    { id: 4, callFrame: { url: '', functionName:'(garbage collector)' } },
  ];
  const profile = { startTime:500, endTime:100000, samples:[1,2,3,2,4,1], timeDeltas:[500,5000,3500,-500,22000,30000], nodes };
  const result = summarizeStalls(profile, 1000, [
    { t:5, interval_ms:25 }, { t:30, interval_ms:30 }, { t:80, interval_ms:10 },
  ]);
  assert.deepEqual(result.windows, [
    { t:5, interval_ms:25, n:3, max_gap_ms:21.5, leaf:{ 'package/micromark':2, node:1 }, owner:{ 'application/research/text#segment':3 } },
    { t:30, interval_ms:30, n:1, max_gap_ms:30, leaf:{ gc:1 }, owner:{ gc:1 } },
    { t:80, interval_ms:10, n:0, max_gap_ms:10, leaf:{}, owner:{} },
  ]);
  assert.doesNotMatch(JSON.stringify(result), /private|hidden/u);
});

test('diagnostics distinguish research claims from shared locks and unrelated queues', async () => {
  const db = { connect() {} };
  const server = { emit() {} };
  const query = pg.Client.prototype.query;
  const finished = [];
  let done;
  try {
    pg.Client.prototype.query = () => Promise.resolve();
    done = profileLocalLoad(server, db, performance.now());
    const client = new pg.Client();
    for (const sql of ['SELECT * FROM research_jobs r FOR UPDATE OF r SKIP LOCKED',
      'SELECT * FROM research_jobs r FOR SHARE OF d,r,i SKIP LOCKED',
      'SELECT * FROM upload_sessions FOR UPDATE SKIP LOCKED']) {
      finished.push(client.query(sql));
    }
    await Promise.all(finished);
    const report = done();
    done = undefined;
    assert.deepEqual(report.operations.map(r => r.op), ['claim', 'reconcile', 'other-skip-locked']);
    assert.doesNotMatch(JSON.stringify(report), /SELECT/);
  } finally {
    done?.();
    pg.Client.prototype.query = query;
  }
});
