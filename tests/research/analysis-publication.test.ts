import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ResearchJob, WorkerContext } from '../../server/research/types.js';
import { capabilityProject } from '../contracts/capability-project.mjs';
import { startResearchModelFixture } from './research-model-fixture.js';

test('analysis publication uses live leases, input and grants', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000,
}, async t => {
  const { editor, owner, workspace, api } = await capabilityProject(t, { agentWorker: false, executorWorker: false });
  const { db } = await import('../../server/db.js');
  const { runAnalysis } = await import('../../server/research/analysis.js');
  const { saveBlocks } = await import('../../server/research/indexer.js');
  const { assertSourceJobActive, checkpoint, claimJob, finishJob, releaseInterruptedJob } = await import('../../server/research/jobs.js');
  const { temporaryKeys } = await import('../../server/credentials/store.js');
  const model = await startResearchModelFixture();
  const previous = { MODEL_ALLOWED_ORIGINS: process.env.MODEL_ALLOWED_ORIGINS, INDEX_ENRICHMENT_ENABLED: process.env.INDEX_ENRICHMENT_ENABLED };
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await model.close();
  });
  const vault = randomUUID(), provider = randomUUID(), version = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'fixture','personal')", [vault, workspace, editor.id]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'fixture','personal')", [provider, workspace, editor.id, vault]);
  await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,'openai',$3,'fixture','chat','{}')", [version, provider, model.origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, version]);

  function context(job: ResearchJob): WorkerContext {
    return {
      signal: new AbortController().signal,
      checkpoint: progress => checkpoint(job, progress),
      assertActive: async client => { await assertSourceJobActive(job, client); },
    };
  }
  async function seed(t: TestContext, kind = 'summary') {
    const document = randomUUID(), revision = randomUUID(), project = randomUUID(), id = randomUUID(), grant = randomUUID();
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'fixture','private')", [project, workspace, owner.id]);
    await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor.id]);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'fixture','markdown')", [document, workspace, owner.id]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
      VALUES($1,$2,'fixture','fixture.md','text/markdown','not-read.md',32)`, [revision, document]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, document]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
    async function parse(...texts: string[]) {
      const parser = (await db.query<ResearchJob>(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,kind,status,lease_owner,lease_until)
        VALUES($1,$2,$3,$4,$5,'parse','running',$6,clock_timestamp()+interval '60 seconds') RETURNING *`,
      [randomUUID(), owner.id, workspace, document, revision, randomUUID()])).rows[0]!;
      const blocks = texts.map(text => ({ text, heading: '', locator: { type: 'markdown' as const, quote: text } }));
      const result = await saveBlocks(parser, blocks, [], context(parser));
      await finishJob(parser, 'succeeded', result);
      return result.fingerprint;
    }
    const fingerprint = await parse('Initial evidence');
    await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,document_id,revision_id,project_id,kind,provider_id,provider_revision_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [id, editor.id, workspace, document, revision, project, kind, provider, version]);
    await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,expires_at,job_id)
      VALUES($1,$2,$3,$4,'temporary',clock_timestamp()+interval '5 minutes',$5)`, [grant, provider, version, editor.id, id]);
    temporaryKeys.set(grant, { key: 'local-test-only', expires: Date.now() + 300000 });
    t.after(async () => {
      temporaryKeys.delete(grant);
      await db.query('DELETE FROM research_jobs WHERE id=$1', [id]);
    });
    const job = await claimJob('batch');
    assert.equal(job?.id, id);
    const artifacts = async () => (await db.query('SELECT * FROM analysis_artifacts WHERE job_id=$1 ORDER BY kind', [id])).rows;
    const path = '/documents/' + document + '/analyses?revision_id=' + revision;
    return { job: job!, grant, project, document, revision, fingerprint, parse, artifacts, path };
  }

  // Begin the competing transaction only after the last worker check. Confirm
  // an actual row lock wait before releasing it or waiting out a short lease.
  async function blocked(job: ResearchJob, sql: string, args: string[], expire = false) {
    const blocker = await db.connect();
    try {
      const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const active = context(job);
      const reached = Promise.withResolvers<void>();
      let checked = false;
      const pending = runAnalysis(job, {
        ...active,
        async checkpoint(progress) {
          await active.checkpoint(progress);
          checked = true;
        },
        async assertActive() {
          await active.assertActive();
          if (!checked) return;
          checked = false;
          if (expire) await db.query("UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second' WHERE id=$1", [job.id]);
          await blocker.query('BEGIN');
          assert.equal((await blocker.query(sql, args)).rowCount, 1);
          reached.resolve();
        },
      }, 'summary').then(value => ({ value }), (error: unknown) => ({ error }));
      const early = await Promise.race([pending, reached.promise]);
      if (early && 'error' in early) throw early.error;
      let waiting = false;
      for (let i = 0; i < 150; i++) {
        await blocker.query('SELECT pg_stat_clear_snapshot()');
        waiting = Boolean((await blocker.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))', [pid])).rowCount);
        if (waiting) break;
        await delay(10);
      }
      if (waiting && expire) await blocker.query('SELECT pg_sleep(greatest(0,extract(epoch FROM lease_until-clock_timestamp())+0.05)) FROM research_jobs WHERE id=$1', [job.id]);
      await blocker.query('COMMIT');
      const outcome = await pending;
      assert.ok(waiting, 'publisher must wait for the contested row');
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  }

  await t.test('waiting for the job row cannot revive an expired lease', async t => {
    const { job, artifacts } = await seed(t);
    await assert.rejects(blocked(job, 'SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [job.id], true), { code: 'job_cancelled' });
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('cancellation committed after the last checkpoint wins the job lock', async t => {
    const { job, artifacts } = await seed(t);
    await assert.rejects(blocked(job, 'UPDATE research_jobs SET cancel_requested=true WHERE id=$1', [job.id]), { code: 'job_cancelled' });
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('a wait inside the upsert rolls back the whole replacement on expiry', async t => {
    const { job, artifacts, parse } = await seed(t);
    await runAnalysis(job, context(job), 'summary');
    const before = await artifacts();
    await parse('Updated evidence');
    await assert.rejects(blocked(job, 'SELECT id FROM analysis_artifacts WHERE job_id=$1 FOR UPDATE', [job.id], true), { code: 'job_cancelled' });
    assert.deepEqual(await artifacts(), before);
  });

  await t.test('an editor downgraded during publication receives only a private artifact', async t => {
    const { job, project, artifacts, path } = await seed(t);
    const result = await blocked(job, "UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, editor.id]);
    await finishJob(job, 'succeeded', result);
    const [artifact] = await artifacts();
    assert.equal(artifact.visibility, 'private');
    assert.deepEqual((await api(owner, path)).items, []);
    assert.equal((await api(editor, path)).items[0].id, artifact.id);
  });

  await t.test('another editable link cannot replace a revoked job scope', async t => {
    const { job, project, document, artifacts } = await seed(t);
    const other = randomUUID();
    await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'other')", [other, workspace, editor.id]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [other, document]);
    await assert.rejects(blocked(job, 'DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, editor.id]), { code: 'job_scope_changed' });
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('a reparse committing just before publication invalidates the evidence', async t => {
    const { job, revision, artifacts } = await seed(t);
    await assert.rejects(blocked(job, "UPDATE document_indexes SET fingerprint='reparsed' WHERE revision_id=$1", [revision]), { code: 'source_index_changed' });
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('losing the exact grant aborts an in-flight analysis before the provider responds', async t => {
    const { job, grant, artifacts } = await seed(t);
    const active = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    model.state.beforeChatResponse = async response => {
      response.once('close', () => closed.resolve());
      active.resolve();
      await release.promise;
    };
    const deadline = delay(8000, false, { ref: false });
    const pending = runAnalysis(job, context(job), 'summary').then(() => null, (error: unknown) => error);
    try {
      assert.equal(await Promise.race([active.promise.then(() => true), deadline]), true, 'model request started');
      await db.query('UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1', [grant]);
      assert.equal(await Promise.race([closed.promise.then(() => true), deadline]), true, 'model request aborted');
      assert.match(String((await pending as { code: string })?.code), /^authorization_required$/);
      assert.equal((await db.query('SELECT 1 FROM analysis_fragments WHERE job_id=$1', [job.id])).rowCount, 0);
      assert.deepEqual(await artifacts(), []);
    } finally {
      release.resolve();
      model.state.beforeChatResponse = undefined;
      await pending;
    }
  });

  await t.test('a reply that loses its grant cannot be reused from the fragment cache', async t => {
    const { job, grant, artifacts } = await seed(t);
    const active = context(job);
    const calls = model.state.chatCalls;
    let revoked = false;
    await assert.rejects(runAnalysis(job, {
      ...active,
      async assertActive() {
        await active.assertActive();
        if (revoked || model.state.chatCalls === calls) return;
        await db.query('UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1', [grant]);
        revoked = true;
      },
    }, 'summary'), { code: 'authorization_required' });
    assert.equal(revoked, true);
    assert.equal(model.state.chatCalls, calls + 1);
    assert.equal((await db.query('SELECT 1 FROM analysis_fragments WHERE job_id=$1', [job.id])).rowCount, 0);
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('a revoked job-bound model grant prevents publication', async t => {
    const { job, grant, artifacts } = await seed(t);
    await assert.rejects(blocked(job, 'UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1', [grant]), { code: 'authorization_required' });
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('a temporary grant also needs a live in-memory key', async t => {
    const { job, grant, artifacts } = await seed(t);
    const active = context(job);
    await assert.rejects(runAnalysis(job, {
      ...active,
      async checkpoint(progress) {
        await active.checkpoint(progress);
        temporaryKeys.delete(grant);
      },
    }, 'summary'), { code: 'authorization_required' });
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('a legacy job missing its model revision still waits for configuration', async t => {
    const { job, artifacts } = await seed(t);
    const calls = model.state.chatCalls;
    await db.query('UPDATE research_jobs SET provider_revision_id=NULL WHERE id=$1', [job.id]);
    const legacy = { ...job, provider_revision_id: null };
    await assert.rejects(runAnalysis(legacy, context(legacy), 'summary'), { code: 'provider_configuration_required' });
    assert.equal(model.state.chatCalls, calls);
    assert.deepEqual(await artifacts(), []);
  });

  await t.test('a retry after reparse replaces provenance and still permits all three stages', async t => {
    const { job, fingerprint, parse, artifacts, revision, path } = await seed(t, 'vibe');
    await runAnalysis(job, context(job), 'summary');
    const [before] = await artifacts();
    assert.equal(before.source_fingerprint, fingerprint);
    await releaseInterruptedJob(job);
    const changed = await parse('Reparsed evidence');
    assert.notEqual(changed, fingerprint);
    const retry = await claimJob('batch');
    assert.ok(retry);
    assert.equal(retry.id, job.id);
    assert.notEqual(retry.lease_owner, job.lease_owner);
    await assert.rejects(runAnalysis(job, context(job), 'summary'), { code: 'job_cancelled' });
    for (const kind of ['summary', 'thought_tree', 'concepts'] as const) await runAnalysis(retry, context(retry), kind);
    const rows = await artifacts();
    assert.deepEqual(rows.map(row => row.kind), ['concepts', 'summary', 'thought_tree']);
    assert.equal(rows[1].id, before.id);
    const { id, document_id, revision_id, text, locator } = (await db.query('SELECT * FROM source_blocks WHERE revision_id=$1', [revision])).rows[0];
    for (const row of rows) {
      assert.equal(row.source_fingerprint, changed);
      assert.equal(row.provider_revision_id, version);
      assert.equal(row.visibility, 'document');
      assert.deepEqual(row.result.evidence, [{ source_block_id: id, document_id, revision_id, quote: text, locator }]);
    }
    assert.equal((await db.query('SELECT status FROM research_jobs WHERE id=$1', [job.id])).rows[0].status, 'running');
    await finishJob(retry, 'succeeded', {});
    assert.equal((await api(owner, path)).items.length, 3);
  });

  await t.test('invented citations reach neither the fragment cache nor readers', async t => {
    const { job, artifacts } = await seed(t);
    model.state.invalidCitations = true;
    try {
      await assert.rejects(runAnalysis(job, context(job), 'summary'), { code: 'model_invalid_citation' });
    } finally { model.state.invalidCitations = false; }
    assert.deepEqual(await artifacts(), []);
    assert.equal((await db.query('SELECT 1 FROM analysis_fragments WHERE job_id=$1', [job.id])).rowCount, 0);
  });

  await t.test('a cached translation cannot cite the next batch even within the same revision', async t => {
    const { job, revision, artifacts, parse } = await seed(t, 'translation');
    await parse('First passage', 'Second passage');
    await runAnalysis(job, context(job), 'translation');
    const before = await artifacts();
    const [first, second] = before[0].result.evidence;
    // Both IDs exist in the revision, so checking only the combined result
    // would accept this fragment even though its prompt saw just one block.
    const changed = await db.query(`UPDATE analysis_fragments
      SET result=jsonb_set(result,'{source_block_ids}',jsonb_build_array($3::text))
      WHERE job_id=$1 AND result->'source_block_ids' ? $2::text`, [job.id, first.source_block_id, second.source_block_id]);
    assert.equal(changed.rowCount, 1);
    const calls = model.state.chatCalls;
    await assert.rejects(runAnalysis(job, context(job), 'translation'), { code: 'model_invalid_citation' });
    assert.equal(model.state.chatCalls, calls);
    assert.equal(first.revision_id, revision);
    assert.deepEqual(await artifacts(), before);
  });
});
