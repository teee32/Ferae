import test from 'node:test';
import assert from 'node:assert/strict';
import { statementSnapshot, statementWindow } from '../../scripts/profile-import-statements.mjs';

function row(id,query,calls,overrides={}) {
  const counters = ('plans total_plan_time total_exec_time rows shared_blks_hit shared_blks_read shared_blks_dirtied ' +
    'shared_blks_written local_blks_hit local_blks_read local_blks_dirtied local_blks_written temp_blks_read ' +
    'temp_blks_written wal_records wal_fpi wal_bytes').split(' ');
  return { ...Object.fromEntries(counters.map(k=>[k,'0'])), queryid:String(id), query, calls:String(calls),
    sampled_at:'2026-01-30T10:00:00Z', reset:'2026-01-30T09:00:00Z', dealloc:'0', planning:'on', ...overrides };
}
const snapshot = (...rows) => statementSnapshot({ async query(sql) {
  assert.match(sql, /WHERE s\.toplevel AND s\.dbid=/);
  assert.match(sql, /s\.userid=.*current_user/);
  return { rows };
}});

test('SQL diagnostics separate temporary staging, publication and renewals without reporting user data', async () => {
  const stage='INSERT INTO processing_source_blocks(id) SELECT $1';
  const first=await snapshot(row(101,stage,20,{total_exec_time:61.25}),row(102,'SELECT $1',2));
  const last=await snapshot(
    row(101,stage,21,{total_exec_time:64.5}),
    row(102,'SELECT $1',2),
    row(103,stage,1,{total_exec_time:1}),
    row(104,'INSERT INTO source_blocks SELECT * FROM processing_source_blocks',1,{wal_bytes:'411'}),
    row(105,'UPDATE research_jobs SET lease_until=$1',12),
    row(106,'WITH old AS (UPDATE research_jobs j SET status=$1) UPDATE research_job_attempts SET status=$2',7),
    row(107,"SELECT lease_until<$1 AS due FROM research_jobs WHERE id='private_id'",14),
    row(108,'SELECT j.lease_until<$1 AS due FROM research_jobs j JOIN users u ON u.id=j.user_id',4),
    row(109,'SELECT count(*) FROM pg_stat_activity',10),
    row(110,'SELECT pg_advisory_xact_lock($1,$2), EXISTS(SELECT 1) AS deep',8));
  const result=statementWindow(first,last);
  const g=result.groups;
  assert.equal(g.stage.calls,2);
  assert.equal(g.stage.total_exec_time,4.25);
  assert.equal(g['publish-blocks'].wal_bytes,411);
  assert.equal(g['lease-write'].calls,12);
  assert.equal(g['finish-attempt'].calls,7);
  assert.equal(g['lease-read'].calls,14);
  assert.equal(g['source-access'].calls,4);
  assert.equal(g.observation.calls,10);
  assert.equal(g['claim-budget-lock'].calls,8);
  assert.equal(g.read,undefined);
  for (const data of [first,last,result,...last.entries.values()]) {
    assert.doesNotMatch(JSON.stringify(data),/private_id|queryid|research_jobs|SELECT|INSERT|UPDATE/i);
  }
});

test('partial or reset database statement samples are never reported as clean windows', async () => {
  const entry=row(1,'SELECT 1',4);
  const first=await snapshot(entry);
  for (const invalid of [{dealloc:'1'},{calls:'bad'},{plans:null},{planning:'off'},{query:null}]) {
    await assert.rejects(snapshot({...entry,...invalid}));
  }
  await assert.rejects(snapshot(entry,entry));
  await assert.rejects(snapshot());
  for (const different of [{reset:'other'},{calls:'3'},{query:'COMMIT'},{queryid:'2'}]) {
    const last=await snapshot({...entry,...different});
    assert.throws(()=>statementWindow(first,last));
  }
});
