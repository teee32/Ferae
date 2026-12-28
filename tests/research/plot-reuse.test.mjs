import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connectReading } from '../../domain-sdk/reading.ts';
import { ChartResults, configuredResults } from '../../server/handoff/results.ts';
import { digest } from '../../server/research/text.ts';
import { fixture } from '../domain/database.ts';

test('chart cache verifies copies, expires, evicts and does not keep failures', async t => {
  const old = process.env.FERAE_LOCAL_RESULT_CACHE_MB;
  t.after(() => {
    if (old === undefined) delete process.env.FERAE_LOCAL_RESULT_CACHE_MB;
    else process.env.FERAE_LOCAL_RESULT_CACHE_MB = old;
  });
  process.env.FERAE_LOCAL_RESULT_CACHE_MB = '0';
  assert.equal(configuredResults(), undefined);
  for (const setting of ['-1','65','Infinity','0.5']) {
    process.env.FERAE_LOCAL_RESULT_CACHE_MB = setting;
    assert.throws(configuredResults, RangeError);
  }
  const cache = new ChartResults(5);
  const signal = new AbortController().signal;
  const get = (id = 'key') => cache.get(id, signal, async () => Buffer.from('plot'));
  await assert.rejects(cache.get('key', signal, async () => { throw Error('retry'); }), /retry/);
  assert.equal(cache.stats().pending, 0);
  assert.equal((await get()).reused, false);
  (await get()).bytes.fill(0);
  assert.equal((await get()).bytes.toString(), 'plot');
  // Inject an internal memory fault. The data is not exposed via a public endpoint.
  cache.entries.get('key').bytes[0] ^= 1;
  assert.deepEqual(await get(), { bytes: Buffer.from('plot'), reused: false });
  assert.equal(cache.stats().invalid, 1);
  await get('next');
  assert.equal(cache.stats().bytes, 4);
  assert.equal((await get()).reused, false);
  await cache.get('big', signal, async () => Buffer.alloc(6));
  assert.equal(cache.stats().entries, 1);
  cache.clear();
  assert.equal(cache.stats().bytes, 0);
  const short = new ChartResults(5, 1);
  await short.get('ttl', signal, async () => Buffer.from('plot'));
  await delay(10);
  assert.equal((await short.get('ttl', signal, async () => Buffer.from('plot'))).reused, false);
});

test('concurrent renders coalesce, with independent abort and invalidation while computing', async () => {
  const cache = new ChartResults(512);
  const signal = new AbortController().signal;
  const renders = [];
  const render = async () => { renders.push(1); return Buffer.from('plot'); };
  const get = (s = signal) => cache.get('key', s, render);
  const group = await Promise.all(Array.from({length: 10}, () => get()));
  assert.equal(group.filter(item => !item.reused).length, 1);
  assert.equal(renders.length, 1);
  assert.equal(cache.stats().joins, 9);
  cache.clear();
  const gate = Promise.withResolvers();
  const stopped = new AbortController();
  const a = cache.get('key', signal, () => gate.promise);
  const b = get(stopped.signal);
  stopped.abort();
  await assert.rejects(b, { name: 'AbortError' });
  cache.clear();
  gate.resolve(Buffer.from('valid'));
  assert.equal((await a).bytes.toString(), 'valid');
  assert.equal(cache.stats().entries, 0);
  const owner = new AbortController();
  const [first, second] = [get(owner.signal), get()];
  owner.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal((await second).bytes.toString(), 'plot');
  assert.equal(cache.stats().pending, 0);
});

test('plot reuse through the project API preserves provenance, current permissions and guarded publication', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 30000,
}, async t => {
  const cache = new ChartResults(8 * 1024 ** 2);
  let gate;
  const { app, db, owner, member, workspace, login } = await fixture(t, async () => {
    const { projectExecutors } = await import('../../server/handoff/domains.ts');
    const [original, notes] = projectExecutors({ cache });
    const variant = chart => projectExecutors({ chart, cache })[0];
    assert.throws(() => variant({ limit: 5001 }), RangeError);
    return { executors: [
      { ...original, async submit(request) {
        const report = await original.submit(request);
        if (gate) { gate.entered.resolve(report); await gate.resume.promise; }
        return report;
      } },
      notes, variant({ style: 'bar' }), variant({ limit: 1 }), variant({ revision: 2 }),
    ] };
  });
  const api = (await app.listen({host:'127.0.0.1',port:0})) + '/api/v1';
  async function project() {
    const reply = await app.inject({ method:'POST', url:'/api/v1/projects',headers:owner,
      payload:{ title: randomUUID(), visibility:'private' } });
    assert.equal(reply.statusCode, 201);
    return reply.json().id;
  }
  const id = await project();
  const actor = (await db.query("SELECT id FROM users WHERE role='member' AND workspace_id=$1",[workspace])).rows[0].id;
  const members = '/api/v1/projects/' + id + '/members';
  assert.equal((await app.inject({method:'POST',url:members,headers:owner,payload:{user_id:actor,role:'editor'}})).statusCode,200);
  const client = (headers,project_id=id) => connectReading({api,project_id,headers});
  const analyst = client(member);
  const lead = client(owner);
  const other = client(owner,await project());
  const text = 'item,count\nA,15\nB,25';
  const csv = await analyst.save({kind:'csv'},text);
  const binding = { tool:'plot_csv',environment:'local',version:'1' };
  const submit = (who, input=csv, version='1', base, key) => who.run({ ...binding, version },
    { kind:'svg', base, input_version_ids:[input.id] },key);
  const terminal = async (who,run,cursor='') => {
    const last = (await Array.fromAsync(who.subscribe(run.id,cursor,AbortSignal.timeout(10000)))).at(-1);
    assert.ok(last);
    return last;
  };
  const result = async (who,run,calls) => {
    const last = await terminal(who,run);
    assert.equal(last.status,'succeeded',last.error_code);
    assert.equal(last.tool_calls,calls);
    const row = await who.version(last.result.version_id);
    assert.deepEqual(row.input_version_ids,run.input.input_version_ids);
    assert.equal(row.run_id,run.id);
    const data = Buffer.from(await who.download(row.id));
    assert.equal(digest(data),row.sha256);
    return { row, text:data.toString() };
  };
  const key = randomUUID();
  const run1 = await submit(analyst,csv,'1',undefined,key);
  const first = await result(analyst,run1,1);
  assert.match(first.text,/B · 25/);
  const replay = await submit(analyst,csv,'1',undefined,key);
  assert.equal(replay.id,run1.id);
  assert.equal(replay.result.version_id,first.row.id);
  const second = await result(client(await login(actor)),await submit(analyst),0);
  assert.notEqual(second.row.id,first.row.id);
  assert.equal(second.row.sha256,first.row.sha256);
  assert.equal((await result(lead,await submit(lead),1)).text,first.text);
  const elsewhere = await other.save({kind:'csv'},text);
  assert.equal((await result(other,await submit(other,elsewhere),1)).text,first.text);
  await assert.rejects(submit(other,csv));
  const same = await analyst.commit(csv,text);
  assert.notEqual(same.id,csv.id);
  assert.equal((await result(analyst,await submit(analyst,same),1)).text,first.text);
  const note = await analyst.save({kind:'draft'},'annotation');
  const derived = await analyst.save({kind:'csv',input_version_ids:[note.id]},text);
  await result(analyst,await submit(analyst,derived),1);
  const bar = await result(analyst,await submit(analyst,csv,'1-bar-2000'),1);
  assert.doesNotMatch(bar.text,/<polyline/);
  assert.doesNotMatch((await result(analyst,await submit(analyst,csv,'1-line-1'),1)).text,/B · 25/);
  assert.equal((await result(analyst,await submit(analyst,csv,'2-line-2000'),1)).text,first.text);

  // Fault in the source, even with a matching result already in memory.
  const before = cache.stats().hits;
  await db.query("UPDATE work_chunks SET content=set_byte(content,0,65) WHERE version_id=$1",[csv.id]);
  try {
    assert.equal((await terminal(analyst,await submit(analyst))).error_code,'invalid_output');
    assert.equal(cache.stats().hits,before);
  } finally {
    await db.query('UPDATE work_chunks SET content=$2 WHERE version_id=$1',[csv.id,Buffer.from(text)]);
  }
  const changed = await analyst.commit(same,'item,count\nA,2\nB,3');
  const path = '/api/v1/artifacts/' + first.row.artifact_id;
  const blocked = await app.inject({method:'POST',url:path+'/edit-boundaries',headers:owner,
    payload:{version_id:first.row.id,kind:'file',object_id:'file'}});
  assert.equal(blocked.statusCode,200);
  for (let n=0;n<2;n++) {
    const r = await submit(analyst,changed,'1',first.row);
    assert.equal((await terminal(analyst,r)).error_code,'edit_blocked');
    assert.equal((await app.inject({url:path,headers:owner})).json().id,first.row.id);
  }
  assert.equal(cache.stats().hits,before+1);
  async function duringHit(change) {
    gate = { entered:Promise.withResolvers(),resume:Promise.withResolvers() };
    try {
      const run = await submit(analyst);
      assert.equal((await gate.entered.promise).tool_calls,0);
      await change(run);
      return run;
    } finally {
      gate.resume.resolve();
      gate = undefined;
    }
  }
  const cancelled = await duringHit(run => analyst.cancel(run.id));
  assert.equal((await terminal(analyst,cancelled)).status,'cancelled');
  const disconnected = await duringHit(async run => {
    const s = analyst.subscribe(run.id,'',AbortSignal.timeout(5000));
    const event = await s.next();
    assert.equal(event.value.id,run.id);
    await s.return();
  });
  const fresh = client(await login(actor));
  const resumed = await terminal(fresh,disconnected,disconnected.event_cursor);
  assert.equal(resumed.status,'succeeded');
  assert.equal(resumed.tool_calls,0);
  const disabled = process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
  process.env.FERAE_DISABLED_DOMAIN_PACKAGES = 'csv-charts';
  try {
    await assert.rejects(submit(fresh),{code:'tool_unavailable'});
    assert.equal(digest(Buffer.from(await fresh.download(first.row.id))),first.row.sha256);
  } finally {
    if (disabled === undefined) delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
    else process.env.FERAE_DISABLED_DOMAIN_PACKAGES = disabled;
  }
  // Subscribe both principals before the local worker reports completion.
  // A wakeup must read a new authorized snapshot for each open session.
  let memberEvents, ownerEvents;
  const revoked = await duringHit(async run => {
    memberEvents = fresh.subscribe(run.id,'',AbortSignal.timeout(5000));
    ownerEvents = lead.subscribe(run.id,'',AbortSignal.timeout(5000));
    for (const sub of [memberEvents, ownerEvents]) {
      const { value } = await sub.next();
      assert.equal(value.id,run.id);
      assert.equal(value.result?.version_id,undefined);
    }
    assert.equal((await app.inject({method:'DELETE',url:members+'/'+actor,headers:owner})).statusCode,200);
  });
  const [, seen] = await Promise.all([
    assert.rejects(Array.fromAsync(memberEvents), { code:'access_changed' }),
    Array.fromAsync(ownerEvents),
  ]);
  assert.equal(seen.at(-1).status,'failed');
  assert.ok(seen.every(event => event.id===revoked.id && !event.result?.version_id));
  assert.equal((await terminal(lead,revoked)).status,'failed');
  await assert.rejects(submit(fresh));
  await assert.rejects(fresh.download(first.row.id));
  await assert.rejects(fresh.task(revoked.id));
  assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=ANY($1::uuid[])',[[cancelled.id,revoked.id]])).rowCount,0);
  cache.clear();
  assert.equal(digest(Buffer.from(await lead.download(first.row.id))),first.row.sha256);
  await result(lead,await submit(lead),1);
});
