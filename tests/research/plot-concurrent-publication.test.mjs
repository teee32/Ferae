// Exercise the real local executor, queue, cache, authenticated SSE and publication.
// The app's normal dispatcher is serial. Drive a second production processRun in
// the same process to deterministically reach a shared in-flight computation.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connectReading } from '../../domain-sdk/reading.ts';
import { ChartResults } from '../../server/handoff/results.ts';
import { digest } from '../../server/research/text.ts';
import { fixture } from '../domain/database.ts';

class PausedCharts extends ChartResults {
  pause() {
    this.clear();
    this.gate = { signals:[], keys:[], release:Promise.withResolvers(), first:Promise.withResolvers(),
      second:Promise.withResolvers(), failures:0 };
    return this.gate;
  }
  get(key, signal, render) {
    const gate = this.gate;
    if (!gate) return super.get(key, signal, render);
    gate.keys.push(key);
    gate.signals.push(signal);
    const result = super.get(key, signal, async () => {
      await gate.release.promise;
      if (gate.failures) {
        gate.failures--;
        throw new Error('Injected one transient renderer failure');
      }
      return render();
    });
    if (gate.signals.length === 1) gate.first.resolve();
    if (gate.signals.length === 2) gate.second.resolve();
    return result;
  }
}

test('concurrent chart publication, replay and authenticated run events', {
  skip:process.env.FERAE_INTEGRATION_TESTS !== '1', timeout:30000,
}, async t => {
  const cache = new PausedCharts(8 * 1024 ** 2);
  let executor;
  const { app, db, owner, member, workspace, login } = await fixture(t, async () => {
    const { projectExecutors } = await import('../../server/handoff/domains.ts');
    [executor] = projectExecutors({ cache });
    return { executors:[executor] };
  });
  const { processRun } = await import('../../server/runs/executor.ts');
  const api = await app.listen({ host:'127.0.0.1', port:0 }) + '/api/v1';
  const actor = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  async function call(method, path, payload, headers = owner, status = 200) {
    const response = await app.inject({ method, url:'/api/v1' + path, headers, payload });
    assert.equal(response.statusCode, status, path);
    return response.json();
  }
  const project = async () => (await call('POST','/projects',{ title:randomUUID(),visibility:'private' },owner,201)).id;
  const id = await project();
  const membership = '/projects/' + id + '/members';
  await call('POST', membership, { user_id:actor, role:'editor' });
  const client = (headers, project_id = id) => connectReading({ api, project_id, headers });
  const a = client(member), b = client(await login(actor)), lead = client(owner);
  const text = 'city,cost\nBerlin,2\nTokyo,11\n';
  const csv = await a.save({kind:'csv'},text);
  const binding = { tool:'plot_csv', version:'1', environment:'local' };
  const run = (who, input = csv, key) => who.run(binding,{ kind:'svg', input_version_ids:[input.id] },key);
  const subscription = (who, job, cursor = '') => who.subscribe(job.id,cursor,AbortSignal.timeout(5000));
  async function awaitState(who, job, condition) {
    const start = performance.now();
    while (true) {
      const state = await who.task(job.id);
      if (condition(state)) return state;
      assert.ok(performance.now() - start < 6500, 'Unexpected state ' + state.status);
      await delay(40);
    }
  }
  async function versions(job) {
    return (await db.query('SELECT id,sealed_at IS NOT NULL AS sealed FROM work_versions WHERE run_id=$1',[job.id])).rows;
  }
  async function verify(who, job, calls) {
    const state = await awaitState(who,job,row => ['succeeded','failed','cancelled'].includes(row.status));
    assert.equal(state.status,'succeeded',state.error_code);
    if (calls !== undefined) assert.equal(state.tool_calls,calls);
    const version = await who.version(state.result.version_id);
    assert.equal(version.run_id,job.id);
    assert.deepEqual(version.input_version_ids,job.input.input_version_ids);
    assert.deepEqual(await versions(job), [{ id:version.id, sealed:true }]);
    const bytes = Buffer.from(await who.download(version.id));
    assert.equal(digest(bytes),version.sha256);
    assert.match(bytes.toString(), /Tokyo · 11/);
    return version;
  }
  async function together(left, right, action, input = csv) {
    const gate = cache.pause();
    let worker;
    try {
      const primary = await run(left);
      await gate.first.promise;
      const peer = await run(right,input);
      assert.notEqual(primary.id,peer.id);
      worker = processRun(executor);
      await Promise.race([gate.second.promise,worker.then(() => assert.fail('Second dispatch did not enter the cache'))]);
      await action({ primary, peer, gate });
    } finally {
      cache.gate = undefined;
      gate.release.resolve();
      if (worker) assert.equal(await worker,true);
    }
  }

  const history = await verify(a,await run(a),1);
  await t.test('one render produces distinct authorized publications and independent replay keys', async () => {
    const before = cache.stats();
    await together(a,b,async ({ primary, peer, gate }) => {
      assert.equal(gate.keys[0],gate.keys[1]);
      assert.equal(cache.stats().pending,1);
      gate.release.resolve();
      const first = await verify(a,primary,1), second = await verify(b,peer,0);
      assert.notEqual(first.id,second.id);
      assert.equal(first.sha256,second.sha256);
    });
    assert.equal(cache.stats().computes,before.computes + 1);
    assert.equal(cache.stats().joins,before.joins + 1);
    const key = randomUUID();
    const [one,two] = await Promise.all([run(a,csv,key),run(b,csv,key)]);
    assert.equal(one.id,two.id);
    const stored = await verify(b,one,0);
    assert.equal((await run(a,csv,key)).result.version_id,stored.id);
  });

  for (const index of [0,1]) await t.test('cancelling only the ' + (index ? 'joining run' : 'initial renderer'), async () => {
    await together(a,b,async ({ primary, peer, gate }) => {
      assert.equal(gate.keys[0],gate.keys[1]);
      const stopped = [primary,peer][index];
      const kept = [peer,primary][index];
      const aborted = once(gate.signals[index],'abort',{ signal:AbortSignal.timeout(3000) });
      await b.cancel(stopped.id);
      await aborted;
      assert.equal(gate.signals[1-index].aborted,false);
      gate.release.resolve();
      await verify(a,kept,1);
      assert.equal((await a.task(stopped.id)).status,'cancelled');
      assert.deepEqual(await versions(stopped),[]);
      assert.equal(cache.stats().pending,0);
    });
  });

  await t.test('session logout during coalescing closes only that SSE observer', async () => {
    const headers = await login(actor);
    const temporary = client(headers);
    await together(temporary,b,async ({ primary, peer, gate }) => {
      assert.equal(gate.keys[0],gate.keys[1]);
      const denied = subscription(temporary,primary);
      const live = subscription(b,primary);
      for (const stream of [denied,live]) {
        const { value } = await stream.next();
        assert.equal(value.id,primary.id);
        assert.equal(value.stage,'executing');
      }
      assert.equal((await call('POST','/auth/logout',undefined,headers)).logged_out,true);
      gate.release.resolve();
      const [,events] = await Promise.all([
        assert.rejects(Array.fromAsync(denied),{code:'access_changed'}),Array.fromAsync(live),
      ]);
      assert.equal(events.at(-1).status,'succeeded');
      assert.ok(events.every(event => event.id === primary.id));
      const saved = await verify(b,primary,1);
      await verify(b,peer,0);
      const replay = await Array.fromAsync(subscription(a,primary,events.at(-1).event_cursor));
      assert.equal(replay.length,1);
      assert.equal(replay[0].result.version_id,saved.id);
      await assert.rejects(temporary.download(saved.id));
    });
  });

  await t.test('one transient shared failure retries from durable attempts and preserves history', async () => {
    await together(a,b,async ({ primary, peer, gate }) => {
      gate.failures = 1;
      gate.release.resolve();
      for (const job of [primary,peer]) {
        await awaitState(b,job,state => state.status === 'unknown');
        assert.deepEqual(await versions(job),[]);
      }
      assert.equal(cache.stats().entries,0);
      assert.equal(cache.stats().pending,0);
      const first = await verify(a,primary), second = await verify(b,peer);
      assert.notEqual(first.id,second.id);
      assert.equal(first.sha256,history.sha256);
      for (const job of [primary,peer]) {
        assert.equal((await a.task(job.id)).submit_reservations,2);
        const attempts = await db.query('SELECT status FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt',[job.id]);
        assert.deepEqual(attempts.rows.map(x => x.status),['queued','succeeded']);
      }
      assert.equal(digest(Buffer.from(await b.download(history.id))),history.sha256);
    });
  });

  await t.test('lease replacement fences the old attempt even with shared deterministic bytes', async () => {
    const gate = cache.pause();
    try {
      const job = await run(a);
      await gate.first.promise;
      const expired = await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND status='running'",[job.id]);
      assert.equal(expired.rowCount,1);
      // The app's own heartbeat must finish the expired dispatch. Its dispatcher
      // reclaims the job while the abandoned render is still held behind the gate.
      await gate.second.promise;
      assert.equal(gate.signals[0].aborted,true);
      assert.equal(gate.signals[1].aborted,false);
      assert.equal(gate.keys[0],gate.keys[1]);
      gate.release.resolve();
      await verify(a,job,1);
      const attempts = await db.query('SELECT status,lease_owner FROM research_job_attempts WHERE job_id=$1 ORDER BY attempt',[job.id]);
      assert.deepEqual(attempts.rows.map(x => x.status),['lease_expired','succeeded']);
      assert.notEqual(attempts.rows[0].lease_owner,attempts.rows[1].lease_owner);
    } finally {
      cache.gate = undefined;
      gate.release.resolve();
    }
  });

  await t.test('model default and client changes do not alter pinned inputs or invoke a model', async () => {
    const { selectProviderRevision } = await import('../../server/credentials/runtime.ts');
    const vault = randomUUID();
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Charts','personal')",[vault,workspace,actor]);
    cache.clear();
    for (const i of [0,1]) {
      const profile = randomUUID(), revision = randomUUID();
      await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,$5,'personal')",
        [profile,workspace,actor,vault,'Profile '+i]);
      await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai','https://example.invalid/v1',$3,'chat','{}')",
        [revision,profile,'fixture-'+i]);
      await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1',[profile,revision]);
      const headers = await login(actor);
      await call('PUT','/provider-defaults',{scope:'personal',purpose:'chat',provider_id:profile},headers);
      const selected = await selectProviderRevision(actor,{project_id:id});
      assert.equal(selected.revision_id,revision);
      const current = client(headers);
      const version = await verify(current,await run(current),1-i);
      assert.equal(version.sha256,history.sha256);
    }
    assert.equal((await db.query('SELECT 1 FROM model_usage WHERE user_id=$1',[actor])).rowCount,0);
  });

  await t.test('private project boundaries and concurrent membership loss', async () => {
    const other = client(owner,await project());
    const copy = await other.save({ kind:'csv' },text);
    await together(lead,other,async ({ primary, peer, gate }) => {
      assert.notEqual(gate.keys[0],gate.keys[1]);
      assert.equal(cache.stats().pending,2);
      gate.release.resolve();
      await verify(lead,primary,1);
      await verify(other,peer,1);
      await assert.rejects(a.version(copy.id));
      await assert.rejects(a.task(peer.id));
    },copy);
    await together(a,lead,async ({ primary, peer, gate }) => {
      assert.notEqual(gate.keys[0],gate.keys[1]);
      assert.equal(cache.stats().pending,2);
      const denied = subscription(a,primary);
      const permitted = subscription(lead,primary);
      for (const stream of [denied,permitted]) assert.equal((await stream.next()).value.stage,'executing');
      await call('DELETE',membership + '/' + actor);
      gate.release.resolve();
      const [,events] = await Promise.all([
        assert.rejects(Array.fromAsync(denied),{code:'access_changed'}),Array.fromAsync(permitted),
      ]);
      assert.equal(events.at(-1).status,'failed');
      assert.ok(events.every(event => event.id === primary.id && !event.result?.version_id));
      await verify(lead,peer,1);
      assert.deepEqual(await versions(primary),[]);
      await assert.rejects(run(b));
      await assert.rejects(b.download(history.id));
      assert.equal(digest(Buffer.from(await lead.download(history.id))),history.sha256);
    });
  });
});
