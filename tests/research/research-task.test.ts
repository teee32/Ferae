import { setTimeout as delay } from 'node:timers/promises';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { digest } from '../../server/research/text.js';
import type { Budget } from '../../server/research/task-input.js';
import type { ResearchJob, SourceBlock, WorkerContext } from '../../server/research/types.js';
import { answer, call, modelFixture, taskDatabase, tools } from '../agents/tool-task-fixture.js';

test('§11.17 research tasks do not depend on package parsers or installation routes', async () => {
  const { preProcessFile } = await import('typescript');
  const seen = new Set<string>();
  async function visit(url: URL) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    assert.doesNotMatch(url.pathname, /\/server\/plugins\/(adapters?|adapter-.*|archive|routes)\.ts$/u);
    const { importedFiles } = preProcessFile(await readFile(url, 'utf8'));
    for (const { fileName } of importedFiles) {
      if (fileName.startsWith('.') && fileName.endsWith('.js')) {
        await visit(new URL(fileName.slice(0, -3) + '.ts', url));
      }
    }
  }
  for (const name of ['task', 'task-input', 'task-publication']) {
    await visit(new URL('../../server/research/' + name + '.ts', import.meta.url));
  }
  assert.ok([...seen].some(path => path.endsWith('/research/tool-gateway.ts')));
});

test('research_task on PostgreSQL with core tools, reviewed skills and remote MCP', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000,
}, async t => {
  const model = await modelFixture(t);
  process.env.PLUGINS_ENABLED = 'false';
  process.env.MODEL_ALLOWED_ORIGINS = model.origin;
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  const db = await taskDatabase(t);
  const { createApp } = await import('../../server/app.js');
  const { config } = await import('../../server/config.js');
  const { hashToken } = await import('../../server/auth.js');
  const { sealExecutionKey } = await import('../../server/credentials/store.js');
  const { enqueueParse } = await import('../../server/research/enqueue.js');
  const { saveBlocks } = await import('../../server/research/indexer.js');
  const jobs = await import('../../server/research/jobs.js');
  const app = await createApp({ logger: false });
  await app.ready();
  t.after(() => app.close());

  const workspace = randomUUID(), project = randomUUID(), document = randomUUID(), revision = randomUUID();
  const vault = randomUUID(), provider = randomUUID(), providerRevision = randomUUID(), grant = randomUUID();
  const canary = randomBytes(24).toString('hex');
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'task-test')", [workspace]);
  async function member(role: 'member' | 'admin') {
    const id = randomUUID(), token = randomBytes(32).toString('hex');
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [id, workspace, id, role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), id, hashToken(token)]);
    return { id, workspace_id: workspace, role, name: id, cookie: `ferae_session=${token}` };
  }
  const reader = await member('member'), owner = await member('member'), admin = await member('admin');
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Project','private')", [project, workspace, owner.id]);
  const share = () => db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'viewer')", [project, reader.id]);
  await share();
  await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Blades','markdown')", [document, workspace, owner.id]);
  const text = 'Cooling protects turbine blades.', unrelated = 'Unretrieved text.';
  await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
    VALUES($1,$2,$3,'test.md','text/markdown','test.md',$4,'queued')`, [revision, document, digest(text + unrelated), Buffer.byteLength(text + unrelated)]);
  await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [revision, document]);
  await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
  function context(job: ResearchJob, user = reader): WorkerContext {
    return { signal: new AbortController().signal, checkpoint: p => jobs.checkpoint(job, p),
      assertActive: async () => { await jobs.heartbeat(job); await jobs.assertJobAccess(user, job); } };
  }
  await enqueueParse(document, revision, owner.id);
  const parse = (await jobs.claimJob())!;
  assert.equal(parse.kind, 'parse');
  const index = await saveBlocks(parse, [text, unrelated].map((quote, i) => ({
    text: quote, heading: '', locator: { type: 'markdown', revision_id: revision, quote, start: i * text.length, end: i * text.length + quote.length },
  })), [], context(parse, owner));
  await jobs.finishJob(parse, 'succeeded', index);
  const [block, other] = (await db.query<SourceBlock>('SELECT * FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal', [revision])).rows;

  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Task','personal')", [vault, workspace, reader.id]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'Task','personal')", [provider, workspace, reader.id, vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'fixture','chat','{}')`, [providerRevision, provider, model.origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, providerRevision]);
  await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key)
    VALUES($1,$2,$3,$4,'full',$5)`, [grant, provider, providerRevision, reader.id, sealExecutionKey(canary, grant)]);

  const request = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', route: string, payload?: object, user = reader, key?: string) =>
    app.inject({ method, url: '/api/v1' + route, headers: { cookie: user.cookie, origin: config.publicOrigin, ...(key && { 'idempotency-key': key }) }, ...(payload && { payload }) });
  const enqueue = (budget = {}, key?: string) => request('POST', '/jobs', {
    kind: 'research_task', document_id: document, revision_id: revision, provider_id: provider,
    payload: { question: 'What protects the turbine?', budget },
  }, reader, key);
  async function claim(budget = {}, key?: string) {
    const response = await enqueue(budget, key);
    assert.equal(response.statusCode, 202, response.body);
    const job = (await jobs.claimJob())!;
    assert.equal(job.id, response.json().id);
    assert.equal(job.kind, 'research_task');
    assert.equal(job.provider_revision_id, providerRevision);
    assert.equal(job.revision_id, revision);
    return job;
  }
  const search = () => tools(call('library_search', { query: 'cooling' }));

  await t.test('rejects unknown and false tool capability without calling the model', async () => {
    for (const declaration of [{}, { tools: false }]) {
      const update = await request('PUT', `/providers/${provider}/capabilities`, declaration);
      assert.equal(update.statusCode, 200, update.body);
      const rejected = await enqueue();
      assert.equal(rejected.statusCode, 409, rejected.body);
      assert.equal(rejected.json().error.code, 'tools_capability_required');
    }
    assert.equal(model.turns.length, 0);
  });
  const update = await request('PUT', `/providers/${provider}/capabilities`, { tools: true });
  assert.equal(update.statusCode, 200, update.body);
  assert.equal(update.json().tools, true);
  const { runResearchTask } = await import('../../server/research/task.js');
  const run = (job: ResearchJob) => runResearchTask(reader, job, context(job));
  const steps = async (job: ResearchJob) => {
    const response = await request('GET', `/jobs/${job.id}/steps`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().items as { kind: string; status: string; tool: string; evidence: string; reason_code: string }[];
  };

  await t.test('rejects NUL and unpaired surrogates before inserting a JSONB task', async () => {
    for (const question of ['before\0after', 'before\ud800after', 'before\udfffafter']) {
      const response = await request('POST', '/jobs', {
        kind: 'research_task', document_id: document, revision_id: revision, provider_id: provider,
        payload: { question },
      });
      assert.equal(response.statusCode, 400, response.body);
      assert.equal(response.json().error.code, 'invalid_task');
    }
    assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE kind='research_task'")).rowCount, 0);
    assert.equal(model.turns.length, 0);
  });

  await t.test('core search, read, scratch, verified citations, private ledger and crash replay', async () => {
    const key = randomUUID();
    const job = await claim({}, key);
    assert.equal((await enqueue({}, key)).json().id, job.id);
    assert.equal((await enqueue({ tool_calls: 1 }, key)).statusCode, 409);
    model.replies.push(search(), tools(
      call('library_read', { source_block_id: block.id }),
      call('scratch_write', { path: 'notes.md', text: 'draft only' }),
      call('scratch_read', { path: 'notes.md' }),
    ), answer(block.id));
    const result = await run(job);
    assert.equal(model.turns.length, 3);
    assert.deepEqual(model.turns[0].tools.map(tool => tool.function.name).sort(), ['library_read', 'library_search', 'scratch_read', 'scratch_write']);
    assert.ok(model.turns[1].messages.at(-1)!.content.includes(text));
    assert.ok(model.turns[2].messages.at(-1)!.content.includes('draft only'));
    assert.equal(JSON.stringify(model.turns).includes(unrelated), false);
    const ledger = await steps(job);
    assert.deepEqual(ledger.map(s => s.kind), ['model', 'tool', 'model', 'tool', 'tool', 'tool', 'model']);
    assert.deepEqual(ledger.filter(s => s.evidence === 'source').length, 2);
    assert.ok(ledger.every(s => s.status === 'succeeded'));

    // Worker died after settling each step but before the final publication transaction.
    await jobs.releaseInterruptedJob(job);
    const retry = (await jobs.claimJob())!;
    assert.equal(retry.id, job.id);
    assert.deepEqual(await run(retry), result);
    assert.equal(model.turns.length, 3);
    assert.deepEqual(await steps(job), ledger);
    await jobs.finishJob(retry, 'succeeded', result);
    const url = '/jobs/' + job.id;
    const response = await request('GET', url);
    assert.equal(response.json().result.answer, 'Cooling protects blades.');
    const evidence = response.json().result.evidence;
    assert.equal(evidence.length, 1);
    assert.equal(evidence[0].source_block_id, block.id);
    assert.equal(evidence[0].quote, text);
    assert.deepEqual(evidence[0].locator, block.locator);
    for (const user of [admin, owner]) {
      for (const route of [url, url + '/steps', url + '/events']) {
        assert.equal((await request('GET', route, undefined, user)).statusCode, 404);
      }
    }
    const events = await request('GET', url + '/events');
    assert.ok(events.body.includes('event: complete'));
    const persisted = await db.query('SELECT * FROM task_steps WHERE job_id=$1', [job.id]);
    for (const value of [events.body, response.body, ledger, persisted.rows, model.turns]) {
      assert.ok(!JSON.stringify(value).includes(canary), 'model key escaped its authorization header');
    }
  });

  await t.test('an existing tool task yields only its reusable search and runs without its model or grant', async () => {
    const base = '/projects/' + project + '/workflows';
    const history = await request('GET', base + '/runs');
    assert.equal(history.statusCode, 200, history.body);
    const prior = history.json().items.find((row: ResearchJob) => row.kind === 'research_task');
    assert.ok(prior);
    const route = base + '/runs/' + prior.id + '/draft';
    assert.equal((await request('GET', route, undefined, owner)).statusCode, 404);
    const draft = await request('GET', route);
    assert.equal(draft.statusCode, 200, draft.body);
    const { steps } = draft.json();
    assert.deepEqual(steps, [{
      id: 's2', tool: 'library.search', version: 1, description: '检索原文',
      inputs: { file: { fixed: { document_id: document, revision_id: revision } }, query: { fixed: 'cooling' } },
    }]);
    for (const value of [provider, providerRevision, grant, canary, 'notes.md', 'draft only', 'turbine', 'library.read']) {
      assert.equal(draft.body.includes(value), false);
    }
    steps[0].inputs.query = { parameter: 's2_query' };
    const saved = await request('POST', base + '/templates', { name: '检索资料', source_job_id: prior.id, steps });
    assert.equal(saved.statusCode, 201, saved.body);
    const response = await request('POST', base + '/runs', {
      template_id: saved.json().id, version: 1, parameters: { s2_query: 'blades' },
    }, reader, randomUUID());
    assert.equal(response.statusCode, 202, response.body);
    const job = (await jobs.claimJob())!;
    assert.equal(job.id, response.json().id);
    assert.equal(job.provider_revision_id, null);
    const { runWorkflow } = await import('../../server/research/workflows/execute.js');
    const result = await runWorkflow(reader, job, context(job));
    await jobs.finishJob(job, 'succeeded', result);
    const receipt = (await request('GET', '/jobs/' + job.id + '/steps')).json().items;
    assert.equal(receipt.length, 1);
    assert.equal(receipt[0].input.query, 'blades');
    assert.equal(receipt[0].output.blocks[0].id, block.id);
    assert.equal(receipt[0].output.blocks[0].revision_id, revision);
    assert.equal(model.turns.length, 3);
  });

  await t.test('scratch data cannot authorize even an existing, unreturned SourceBlock', async () => {
    const job = await claim();
    model.replies.push(search(), tools(call('scratch_write', { path: 'draft', text: other.id })), answer(block.id, other.id));
    await assert.rejects(run(job), { code: 'model_invalid_citation' });
    assert.equal((await steps(job)).filter(s => s.evidence === 'source').length, 1);
    await jobs.finishJob(job, 'failed', null);
    assert.equal((await request('GET', '/jobs/' + job.id)).json().result, null);
  });

  await t.test('a JSON-escaped execution key cannot enter the source answer or its durable step', async () => {
    const job = await claim();
    const encoded = Array.from(canary, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    const hidden = JSON.stringify({ answer: canary, source_block_ids: [block.id] }).replace(canary, encoded);
    assert.equal(JSON.parse(hidden).answer, canary);
    assert.ok(!hidden.includes(canary));
    model.replies.push(search(), { content: hidden });
    await assert.rejects(run(job), { code: 'invalid_model_turn' });
    await jobs.finishJob(job, 'failed', null);
    const entries = await steps(job);
    assert.equal(entries.at(-1)?.status, 'failed');
    const rejected = (await db.query(`SELECT reason_code,usage-'wall_ms' AS usage,output FROM task_steps
      WHERE job_id=$1 AND seq=3`, [job.id])).rows[0];
    assert.deepEqual(rejected, { reason_code: 'invalid_model_turn', output: null,
      usage: { model_calls: 1, input_tokens: 50, output_tokens: 20 } });
    assert.ok(!JSON.stringify(entries).includes(canary));
    assert.ok(!JSON.stringify(entries).includes(JSON.stringify(encoded).slice(1, -1)));
    assert.equal((await request('GET', '/jobs/' + job.id)).json().result, null);

    // Emulate a checkpoint written before this validation existed.
    const replay = await claim();
    model.replies.push(search(), answer(block.id));
    const safe = await run(replay);
    assert.equal(safe.answer, 'Cooling protects blades.');
    const existing = await db.query(`UPDATE task_steps SET output=jsonb_set(output,'{text}',to_jsonb($2::text))
      WHERE job_id=$1 AND seq=3 AND status='succeeded' AND kind='model'`, [replay.id, hidden]);
    assert.equal(existing.rowCount, 1);
    const count = model.turns.length;
    await assert.rejects(run(replay), { code: 'invalid_model_turn' });
    assert.equal(model.turns.length, count);
    await jobs.finishJob(replay, 'failed', null);
    assert.equal((await request('GET', '/jobs/' + replay.id)).json().result, null);
  });

  await t.test('budget reservation precedes dispatch to both model and tools', async () => {
    const before = model.turns.length;
    const noInput = await claim({ input_tokens: 1 });
    await assert.rejects(run(noInput), { code: 'budget_exhausted' });
    assert.equal(model.turns.length, before);
    await jobs.finishJob(noInput, 'failed', null);

    const noTools = await claim({ tool_calls: 0, model_calls: 1 });
    model.replies.push(search());
    await assert.rejects(run(noTools), { code: 'budget_exhausted' });
    assert.equal(model.turns.length, before + 1);
    const ledger = await steps(noTools);
    assert.ok(ledger.some(s => s.kind === 'tool' && s.status === 'refused' && s.reason_code === 'budget_exhausted'));
    assert.ok(!ledger.some(s => s.evidence === 'source'));
    await jobs.finishJob(noTools, 'failed', null);
  });

  await t.test('a committed reservation precedes dispatch and only idempotent interruptions can run again', async () => {
    const { TaskLedger } = await import('../../server/research/task-ledger.js');
    const job = await claim({ tool_calls: 2 });
    const step = { kind: 'tool', tool: 'test', input: {}, idempotent: true, evidence: 'none' } as const;
    const reserve = () => ({ tool_calls: 1 });
    const ledger = (j: ResearchJob) => new TaskLedger(j, j.payload.budget as Budget);
    await assert.rejects(ledger(job).run(step, reserve, async () => {
      const rows = (await db.query('SELECT status,reserved FROM task_steps WHERE job_id=$1', [job.id])).rows;
      assert.deepEqual(rows, [{ status: 'started', reserved: { tool_calls: 1 } }]);
      await jobs.releaseInterruptedJob(job);
      return { output: 'lost' };
    }), { code: 'job_cancelled' });
    const retry = (await jobs.claimJob())!;
    assert.equal(retry.id, job.id);
    const resumed = ledger(retry);
    assert.equal(await resumed.run(step, reserve, async () => ({ output: 'retried' })), 'retried');
    let dispatched = false;
    await assert.rejects(resumed.run(step, reserve, async () => {
      dispatched = true;
      return { output: 'unreachable' };
    }), { code: 'budget_exhausted' });
    assert.equal(dispatched, false);
    assert.deepEqual((await steps(job)).map(s => s.status), ['interrupted', 'succeeded', 'refused']);
    await jobs.finishJob(retry, 'failed', null);
  });

  await t.test('unknown tools and invalid arguments never dispatch', async () => {
    const job = await claim({ model_calls: 1 });
    model.replies.push(tools(call('host_shell', {}), call('library_search', { query: 7 })));
    await assert.rejects(run(job));
    assert.deepEqual((await steps(job)).filter(s => s.kind === 'tool').map(s => s.reason_code), ['unknown_tool', 'arguments_invalid']);
    await jobs.finishJob(job, 'failed', null);
  });

  await t.test('a changed index cannot be substituted for the pinned source revision', async () => {
    const job = await claim();
    const before = model.turns.length;
    await db.query("UPDATE document_indexes SET fingerprint='changed' WHERE revision_id=$1", [revision]);
    try {
      await assert.rejects(run(job));
      assert.equal(model.turns.length, before);
    } finally {
      await db.query('UPDATE document_indexes SET fingerprint=$1 WHERE revision_id=$2', [index.fingerprint, revision]);
      await jobs.finishJob(job, 'failed', null);
    }
  });

  await t.test('publication honors project scope and the pinned source fingerprint', async () => {
    for (const changed of [false, true]) {
      const queued = await request('POST', '/jobs', {
        kind:'research_task', project_id:project, document_id:document, provider_id:provider, payload:{question:'Cooling'},
      });
      assert.equal(queued.statusCode, 202, queued.body);
      const job = (await jobs.claimJob())!;
      assert.equal(job.project_id, project);
      model.replies.push(search(), answer(block.id));
      const result = await run(job);
      if (changed) await db.query("UPDATE document_indexes SET fingerprint='changed' WHERE revision_id=$1", [revision]);
      try {
        await jobs.finishJob(job, 'succeeded', result);
        const row = (await db.query('SELECT status,result FROM research_jobs WHERE id=$1', [job.id])).rows[0];
        assert.equal(row.status, changed ? 'failed' : 'succeeded');
        assert.deepEqual(row.result, changed ? null : result);
      } finally {
        await db.query('UPDATE document_indexes SET fingerprint=$1 WHERE revision_id=$2', [index.fingerprint, revision]);
      }
    }
  });

  await t.test('publication rechecks membership after all paid steps settle', async () => {
    const job = await claim();
    model.replies.push(search(), answer(block.id));
    const result = await run(job);
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, reader.id]);
    try {
      await jobs.finishJob(job, 'succeeded', result);
      const row = (await db.query('SELECT status,error_code,result FROM research_jobs WHERE id=$1', [job.id])).rows[0];
      assert.deepEqual(row, { status: 'failed', error_code: 'access_changed', result: null });
    } finally { await share(); }
  });

  await t.test('publication sees membership revoked while waiting for the job lock', async () => {
    const job = await claim();
    model.replies.push(search(), answer(block.id));
    const result = await run(job);
    const lock = await db.connect();
    await lock.query('BEGIN');
    const pid = (await lock.query('SELECT pg_backend_pid() AS pid FROM research_jobs WHERE id=$1 FOR UPDATE', [job.id])).rows[0].pid;
    const publishing = jobs.finishJob(job, 'succeeded', result);
    try {
      let waiting = false;
      for (let n=0; n<150 && !waiting; n++) {
        waiting = Boolean((await db.query('SELECT 1 FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))', [pid])).rowCount);
        if (!waiting) await delay(20);
      }
      assert.ok(waiting, 'publisher did not wait for the job lock');
      await lock.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, reader.id]);
    } finally {
      await lock.query('COMMIT');
      lock.release();
    }
    try {
      await publishing;
      const row = (await db.query('SELECT status,error_code,result FROM research_jobs WHERE id=$1', [job.id])).rows[0];
      assert.deepEqual(row, { status: 'failed', error_code: 'access_changed', result: null });
    } finally { await share(); }
  });

  await t.test('time spent on completed steps before waiting for authorization stays charged', async () => {
    const job = await claim({wall_seconds:30});
    model.replies.push(search(), answer(block.id));
    await run(job);
    await jobs.finishJob(job, 'waiting_authorization', null, 'authorization_required');
    await db.query("UPDATE research_job_attempts SET started_at=finished_at-interval '31 seconds' WHERE job_id=$1",[job.id]);
    await request('POST', '/jobs/'+job.id+'/retry');
    const retry = (await jobs.claimJob())!;
    assert.equal(retry.id, job.id);
    try {
      await assert.rejects(run(retry), {code:'budget_exhausted'});
    } finally { await jobs.finishJob(retry,'failed',null); }
  });

  await t.test('membership revocation during a model call blocks the next retrieval and hides prior steps', async () => {
    const job = await claim();
    const before = model.turns.length;
    model.replies.push(search());
    model.hooks.push(async () => { await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, reader.id]); });
    try {
      await assert.rejects(run(job));
      assert.equal(model.turns.length, before + 1);
      assert.equal((await request('GET', `/jobs/${job.id}/steps`)).statusCode, 404);
      assert.equal((await db.query("SELECT 1 FROM task_steps WHERE job_id=$1 AND evidence='source'", [job.id])).rowCount, 0);
    } finally {
      await share();
      await jobs.finishJob(job, 'failed', null);
    }
  });

  await t.test('cancellation during a model call fences retrieval and publication', async () => {
    const job = await claim();
    model.replies.push(search());
    model.hooks.push(async () => { assert.equal((await request('POST', `/jobs/${job.id}/cancel`)).json().status, 'cancelled'); });
    await assert.rejects(run(job));
    assert.ok(!(await steps(job)).some(s => s.evidence === 'source'));
    await jobs.finishJob(job, 'succeeded', { answer: 'stale' });
    const response = await request('GET', '/jobs/' + job.id);
    assert.equal(response.json().status, 'cancelled');
    assert.equal(response.json().result, null);
  });

  await t.test('an uncertain paid request cannot be retried blindly after lease takeover', async () => {
    const job = await claim();
    const before = model.turns.length;
    model.replies.push(search());
    model.hooks.push(async () => { await jobs.releaseInterruptedJob(job); });
    await assert.rejects(run(job));
    const retry = (await jobs.claimJob())!;
    assert.equal(retry.id, job.id);
    await assert.rejects(run(retry), { code: 'interrupted' });
    assert.equal(model.turns.length, before + 1);
    assert.ok((await steps(job)).some(s => s.kind === 'model' && s.status === 'interrupted'));
    await jobs.finishJob(retry, 'failed', null);
  });

  await t.test('L0 review, scoped activation, descriptor pins and immediate revocation', async t => {
    const initial = await request('GET','/plugin-capabilities');
    assert.equal(initial.json().enabled,false);
    assert.equal(initial.json().runner,'not_configured');
    assert.equal((await request('GET','/plugins')).json().error.code,'plugins_disabled');
    process.env.PLUGINS_ENABLED = 'true';
    t.after(() => { process.env.PLUGINS_ENABLED = 'false'; });
    const base = join(config.dataDir,'plugins');
    const inventory = () => readdir(base).catch((error:NodeJS.ErrnoException) => {
      if (error.code==='ENOENT') return [];
      throw error;
    });
    const before = await inventory();
    const upload = async (entries:Record<string,string>, user=admin) => {
      const archive = Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([path,text]) => [path,Buffer.from(text)]))));
      const boundary = randomUUID();
      const payload = Buffer.concat([Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="archive.zip"\r\nContent-Type: application/zip\r\n\r\n'),
        archive,Buffer.from('\r\n--'+boundary+'--\r\n')]);
      return app.inject({method:'POST',url:'/api/v1/plugin-packages',headers:{cookie:user.cookie,origin:config.publicOrigin,
        'content-type':'multipart/form-data; boundary='+boundary},payload});
    };
    const files = {
      '.claude-plugin/plugin.json':'{"name":"guide","skills":["./skills/study/references"]}',
      'hooks/hooks.json':'{"hooks":[]}',
      'skills/study/SKILL.md':'---\nname: study\ndescription: compare evidence\nallowed-tools: Bash(*)\n---\nPrivate skill body !`echo DO_NOT_EXECUTE`',
      'skills/study/references/guide.txt':'Extra reading',
      'skills/study/references/private/SKILL.md':'---\nname: private\n---\nSeparate skill',
      'skills/study/references/private/note.md':'Nested confidential attachment',
      'skills/other/SKILL.md':'---\nname: other\n---\nNot granted',
    };
    assert.equal((await upload(files,reader)).statusCode,403);
    assert.equal((await upload({...files,'../escape':'bad'})).statusCode,422);
    assert.deepEqual(await inventory(),before);
    assert.equal((await db.query('SELECT * FROM plugin_packages')).rowCount,0);
    const first = await upload(files);
    assert.equal(first.statusCode,201,first.body);
    const pkg = first.json();
    assert.ok(pkg.model.skills.some((skill:{name:string})=>skill.name==='private'));
    const again = await upload(Object.fromEntries(Object.entries(files).reverse()));
    assert.equal(again.json().id,pkg.id);
    assert.equal(again.json().digest,pkg.digest);
    assert.ok(pkg.model.unsupported.some((x:{reason:string})=>x.reason==='hooks_not_supported'));
    const detail = '/plugin-packages/'+pkg.id+'/files/skills/study/SKILL.md';
    assert.equal((await request('GET',detail)).statusCode,403);
    assert.match((await request('GET',detail,undefined,admin)).json().text,/DO_NOT_EXECUTE/);
    const staged = (await request('POST','/plugins',{package_id:pkg.id},admin)).json();
    const path = '/plugins/'+staged.id;
    const grant = {version:staged.version,skills:['study']};
    assert.equal((await request('PUT',path+'/grant',grant)).statusCode,403);
    assert.equal((await request('PUT',path+'/grant',{...grant,scripts:true},admin)).statusCode,503);
    const ready = (await request('PUT',path+'/grant',grant,admin)).json();
    assert.equal(ready.state,'ready');
    assert.equal((await request('PUT',path+'/grant',grant,admin)).statusCode,409);
    const enable = (catalog_digest:string) => request('POST',path+'/enable',{version:ready.version,catalog_digest},admin);
    assert.equal((await enable('wrong')).statusCode,409);
    const active = (await enable(ready.catalog_digest)).json();
    assert.equal(active.state,'enabled');
    const item = (await request('GET',path)).json();
    assert.equal(item.skills.length,1);
    assert.ok(!JSON.stringify(item).includes('Private skill body'));
    const task = (name:string) => request('POST','/jobs',{kind:'research_task',document_id:document,provider_id:provider,
      payload:{question:'Question',plugins:[{installation_id:active.id,skills:[{name}]}]}});
    assert.equal((await task('other')).statusCode,409);
    await t.test('turning off plugins after enqueue blocks even the L0 skill directory before model dispatch', async () => {
      const queued = await task('study');
      assert.equal(queued.statusCode, 202, queued.body);
      const skill = queued.json().payload.plugins[0].skills[0];
      assert.equal(skill.activate, false);
      assert.equal(skill.description, 'compare evidence');
      const turns = model.turns.length;
      process.env.PLUGINS_ENABLED = 'false';
      try {
        const blocked = (await jobs.claimJob())!;
        assert.equal(blocked.id, queued.json().id);
        await assert.rejects(run(blocked), { code: 'plugins_disabled' });
        assert.equal(model.turns.length, turns);
        assert.deepEqual(await steps(blocked), []);
        await jobs.finishJob(blocked, 'failed', null, 'plugins_disabled');
      } finally {
        process.env.PLUGINS_ENABLED = 'true';
      }
    });
    const queued = await task('study');
    assert.equal(queued.statusCode,202,queued.body);
    const job = (await jobs.claimJob())!;
    assert.ok(!JSON.stringify(job.payload).includes('Private skill body'));
    assert.equal(queued.json().payload.plugins[0].grant_revision,active.grant_revision);
    const load = tools(call('skill_load',{name:'guide:study'}));
    model.replies.push(load,tools(call('skill_read_file',{name:'guide:study',path:'references/guide.txt'})),search(),answer(block.id));
    const start = model.turns.length;
    const result = await run(job);
    assert.deepEqual(model.turns[start].tools.map(tool=>tool.function.name).sort(),
      ['library_read','library_search','scratch_read','scratch_write','skill_list_files','skill_load','skill_read_file']);
    assert.ok(!JSON.stringify(model.turns[start]).includes('Private skill body'));
    assert.match(model.turns[start+1].messages.at(-1)!.content,/Private skill body \[shell command execution disabled by policy\]/);
    assert.match(model.turns[start+2].messages.at(-1)!.content,/Extra reading/);
    assert.ok(!JSON.stringify(model.turns.slice(start)).includes('DO_NOT_EXECUTE'));
    assert.equal((await steps(job)).find(s=>s.kind==='skill')?.evidence,'external');
    await jobs.finishJob(job,'succeeded',result);
    await t.test('a nested skill cannot leak attachments through a parent grant',async () => {
      await task('study');
      const nested = (await jobs.claimJob())!;
      model.replies.push(load,tools(call('skill_list_files',{name:'guide:study'})),
        tools(call('skill_read_file',{name:'guide:study',path:'references/private/note.md'})));
      const before = model.turns.length;
      await assert.rejects(run(nested),{code:'plugin_not_enabled'});
      const files = model.turns[before+2].messages.at(-1)!.content;
      assert.match(files,/guide.txt/);
      assert.doesNotMatch(files,/private/);
      assert.ok(!JSON.stringify(await steps(nested)).includes('Nested confidential attachment'));
      await jobs.finishJob(nested,'failed',null);
    });
    await task('study');
    const revoked = (await jobs.claimJob())!;
    model.replies.push(load);
    model.hooks.push(async () => {
      const response = await request('POST',path+'/disable',{version:active.version},admin);
      assert.equal(response.json().state,'disabled');
    });
    await assert.rejects(run(revoked));
    assert.ok((await steps(revoked)).some(s=>s.status==='refused' && s.reason_code==='plugin_not_enabled'));
    await jobs.finishJob(revoked,'failed',null);
    assert.equal((await task('study')).statusCode,409);
  });

  await t.test('L1 HTTPS: grant, confirmation, metering, credential isolation, drift and disable', async t => {
    const { mcpFixture } = await import('../plugins/mcp-fixture.js');
    const { encryptBytes, randomKey } = await import('../../sdk/client/src/crypto/vault.js');
    const remote = await mcpFixture(t);
    const secret = 'mcp-canary-'+randomUUID();
    process.env.PLUGINS_ENABLED='true';
    process.env.TOOL_ALLOWED_ORIGINS='';
    process.env.TOOL_ALLOWED_PRIVATE_ORIGINS='';
    t.after(() => {
      process.env.PLUGINS_ENABLED='false';
      delete process.env.TOOL_ALLOWED_ORIGINS;
      delete process.env.TOOL_ALLOWED_PRIVATE_ORIGINS;
    });
    const sent = remote.requests;
    const calls = () => sent.filter(r=>r.method==='tools/call').length;
    const api = async (method:'POST'|'GET'|'PUT', path:string, data?:object, status=200) => {
      const response = await request(method,path,data,admin);
      assert.ok(!response.body.includes(secret));
      assert.equal(response.statusCode,status,response.body);
      return response.json();
    };
    const pkg = await api('POST','/plugin-packages/mcp',{name:'mcp-test',
      mcpServers:{service:{type:'http',url:remote.url}}},201);
    const stage = await api('POST','/plugins',{package_id:pkg.id},201);
    const path = '/plugins/'+stage.id;
    const grant = async (version:number, tools:string[]=[],status=200) => api('PUT',path+'/grant',{version,skills:[],
      servers:{service:{enabled:true,tools,auth:{header:'Authorization',scheme:'Bearer'},limits:{max_calls_per_task:1}}}},status);
    assert.equal((await grant(stage.version,[],403)).error.code,'plugin_origin_not_allowed');
    process.env.TOOL_ALLOWED_ORIGINS=remote.origin;
    await grant(stage.version,[],403);
    assert.equal(sent.length,0);
    process.env.TOOL_ALLOWED_PRIVATE_ORIGINS=remote.origin;
    const workspaceVault = randomUUID();
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'MCP','workspace')",[workspaceVault,workspace,admin.id]);
    const ciphertext = await encryptBytes(randomKey(),Buffer.from(secret),'vibe-reading:plugin:v1:'+stage.id+':service:'+workspaceVault);
    await api('PUT',path+'/secrets/service',{version:stage.version,vault_id:workspaceVault,ciphertext,mode:'full',api_key:secret});
    const approved = await grant((await api('GET',path)).version);
    assert.equal(approved.state,'approved');
    await grant(approved.version,['search'],409);
    const ready = async () => {
      const current = await api('GET',path);
      const prepared = await api('POST',path+'/prepare',{version:current.version});
      assert.equal(prepared.tools[0].name,'search');
      assert.equal(prepared.permissions.servers.service.tools.length,0);
      return grant(prepared.version,['search']);
    };
    const enable = (i:{version:number;catalog_digest:string},status=200) => api('POST',path+'/enable',{version:i.version,catalog_digest:i.catalog_digest},status);
    const first = await ready();
    remote.tools[0].description = 'Changed remotely';
    assert.equal((await enable(first,409)).error.code,'plugin_catalog_changed');
    assert.equal((await api('GET',path)).server_status.service,'needs_review');
    remote.tools[0].description = 'Reviewed description';
    const active = await enable(await ready());
    assert.equal(active.state,'enabled');
    const start = (confirmed_origins:string[],egress_bytes=65536) => request('POST','/jobs',{
      kind:'research_task',document_id:document,provider_id:provider,payload:{question:'Cooling',budget:{egress_bytes},plugins:[
        {installation_id:stage.id,tools:[{server:'service',name:'search'}],confirmed_origins},
      ]},
    });
    assert.equal((await start([])).json().error.code,'plugin_consent_required');
    assert.equal((await start(['https://unrelated.invalid'])).statusCode,409);
    assert.equal((await start([remote.origin],0)).statusCode,409);
    async function next(egress?:number) {
      const queued = await start([remote.origin],egress);
      assert.equal(queued.statusCode,202,queued.body);
      assert.ok(!queued.body.includes(secret));
      const job = (await jobs.claimJob())!;
      assert.equal(job.id,queued.json().id);
      return job;
    }
    const tiny = await next(1);
    const before = sent.length;
    await assert.rejects(run(tiny),{code:'budget_exhausted'});
    assert.equal(sent.length,before);
    await jobs.finishJob(tiny,'failed',null);

    const job = await next();
    const alias = (job.payload.tools as {name:string}[]).find(t=>t.name.startsWith('mcp_'))!.name;
    assert.match(alias,/^[a-zA-Z0-9_-]{1,64}$/u);
    const lookup = tools(call(alias,{query:'cooling'}));
    model.replies.push(lookup,search(),answer(block.id));
    const callsBefore = calls();
    const result = await run(job);
    assert.equal(calls(),callsBefore+1);
    assert.ok(sent.every(r=>r.authorization==='Bearer '+secret));
    const ledger = await steps(job);
    assert.ok(ledger.some(s=>s.tool==='search' && s.evidence==='external' && s.status==='succeeded'));
    assert.match(JSON.stringify(model.turns.at(-1)),/Unverified result/);
    await jobs.releaseInterruptedJob(job);
    const retry = (await jobs.claimJob())!;
    assert.deepEqual(await run(retry),result);
    assert.equal(calls(),callsBefore+1);
    await jobs.finishJob(retry,'succeeded',result);
    for (const route of ['/jobs/'+job.id,'/jobs/'+job.id+'/steps','/jobs/'+job.id+'/events','/plugins',path]) {
      assert.ok(!(await request('GET',route)).body.includes(secret),'secret leaked via '+route);
    }
    const dbState = (await db.query('SELECT * FROM task_steps WHERE job_id=$1',[job.id])).rows;
    assert.ok(!JSON.stringify([model.turns,dbState]).includes(secret));

    const forged = await next();
    remote.reply = {content:[{type:'text',text:other.id}]};
    model.replies.push(lookup,answer(other.id));
    await assert.rejects(run(forged),{code:'model_invalid_citation'});
    await jobs.finishJob(forged,'failed',null);
    const challenge = await next();
    const turns = model.turns.length;
    remote.reply = {resultType:'input_required',inputRequests:{}};
    model.replies.push(lookup);
    await assert.rejects(run(challenge),{code:'input_required_unsupported'});
    assert.equal(model.turns.length,turns+1);
    await jobs.finishJob(challenge,'failed',null);

    const limited = await next();
    const used = calls();
    remote.reply = {content:[{type:'text',text:'ok'}]};
    model.replies.push(lookup,lookup);
    await assert.rejects(run(limited),{code:'budget_exhausted'});
    assert.equal(calls(),used+1);
    await jobs.finishJob(limited,'failed',null);

    const blocked = await next();
    remote.hold = true;
    model.replies.push(lookup);
    const inFlight = new Promise<void>(resolve => { remote.callHook=resolve; });
    const pending = assert.rejects(run(blocked),{code:'plugin_not_enabled'});
    await Promise.race([inFlight,pending.then(()=>assert.fail('request ended before it was disabled'))]);
    const disabled = await api('POST',path+'/disable',{version:active.version});
    await pending;
    await jobs.finishJob(blocked,'failed',null);
    remote.hold=false;
    await enable(disabled);
    assert.ok(remote.disconnected>0);
    const drift = await next();
    const count = model.turns.length;
    remote.tools[0].description = 'Unreviewed changed text';
    await assert.rejects(run(drift),{code:'plugin_catalog_changed'});
    assert.equal(model.turns.length,count);
    assert.ok(!JSON.stringify(model.turns).includes('Unreviewed changed text'));
    assert.equal((await api('GET',path)).server_status.service,'needs_review');
    assert.equal((await start([remote.origin])).statusCode,409);
    await jobs.finishJob(drift,'failed',null);

    await t.test('a resumed attempt must recheck the catalog before a new remote dispatch', async () => {
      remote.tools[0].description = 'Reviewed description';
      await enable(await ready());
      const interrupted = await next();
      model.replies.push(lookup);
      const before = model.turns.length;
      const beforeCalls = calls();
      const ctx = context(interrupted);
      // Stop after the assistant turn committed, before the first remote tool.
      await assert.rejects(runResearchTask(reader, interrupted, {...ctx, assertActive:async () => {
        await ctx.assertActive();
        if (model.turns.length > before) throw new Error('paused');
      }}), {code:'access_changed'});
      assert.equal(calls(),beforeCalls);
      await jobs.releaseInterruptedJob(interrupted);
      const retry = (await jobs.claimJob())!;
      assert.equal(retry.id,interrupted.id);
      remote.tools[0].description = 'Changed after interruption';
      remote.reply = {resultType:'input_required',inputRequests:{}};
      try {
        await assert.rejects(run(retry), {code:'plugin_catalog_changed'});
        assert.equal(calls(),beforeCalls);
        assert.equal(model.turns.length,before+1);
        assert.equal((await api('GET',path)).server_status.service,'needs_review');
      } finally { await jobs.finishJob(retry,'failed',null); }
    });
  });

  async function waitForLock(holder: import('../../server/db.js').PoolClient, statement: string) {
    const signal = AbortSignal.timeout(5_000);
    while (!(await holder.query(`SELECT 1 FROM pg_stat_activity
        WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid)) AND strpos(query,$1)>0`, [statement])).rowCount) {
      await holder.query('SELECT pg_stat_clear_snapshot()');
      await delay(10, undefined, { signal });
    }
  }

  for (const point of ['job lock', 'reservation insert', 'scoped settlement'] as const) {
    await t.test('the DB lease fences a delayed ' + point, async () => {
      const { TaskLedger } = await import('../../server/research/task-ledger.js');
      const job = await claim();
      const settling = point === 'scoped settlement';
      let guards = 0, calls = 0;
      const ledger = new TaskLedger(job, job.payload.budget as Budget, settling ? {
        async guard(client) {
          await client.query('SELECT 1 FROM projects WHERE id=$1 FOR SHARE', [project]);
          guards++;
        },
      } : undefined);
      const step = { kind: 'model', tool: 'fixture', input: {}, idempotent: false, evidence: 'none' } as const;
      const holder = await db.connect();
      const { deadline } = (await db.query(`UPDATE research_jobs SET lease_until=clock_timestamp()+interval '1 second'
        WHERE id=$1 AND lease_owner=$2 RETURNING lease_until::text AS deadline`, [job.id, job.lease_owner])).rows[0];
      await holder.query('BEGIN');
      let pending;
      try {
        if (point === 'job lock') await holder.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [job.id]);
        if (point === 'reservation insert') await holder.query('LOCK TABLE task_steps IN SHARE MODE');
        pending = ledger.run(step, () => ({ model_calls: 1 }), async () => {
          calls++;
          if (settling) assert.equal((await holder.query(
            "SELECT 1 FROM task_steps WHERE job_id=$1 AND seq=2 AND status='started' FOR UPDATE", [job.id])).rowCount, 1);
          return { output: 'expired' };
        }).then(() => null, error => error);
        await waitForLock(holder, point === 'job lock' ? 'FOR UPDATE' : settling ? 'UPDATE task_steps' : 'INSERT INTO task_steps');
        assert.ok((await holder.query('SELECT 1 WHERE clock_timestamp()<$1::timestamptz', [deadline])).rowCount);
        await holder.query('SELECT pg_sleep(greatest(0,extract(epoch FROM $1::timestamptz-clock_timestamp())))', [deadline]);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await pending;
      }
      assert.equal((await pending)?.code, 'job_cancelled');
      assert.equal(calls, settling ? 1 : 0);
      assert.equal(guards, settling ? 2 : 0);
      const journal = async () => (await db.query('SELECT status,output,usage FROM task_steps WHERE job_id=$1', [job.id])).rows;
      assert.deepEqual(await journal(), settling ? [{ status: 'started', output: null, usage: {} }] : []);
      const retry = (await jobs.claimJob())!;
      assert.equal(retry.id, job.id);
      assert.deepEqual(await journal(), settling ? [{ status: 'interrupted', output: null, usage: { model_calls: 1 } }] : []);
      await jobs.finishJob(retry, 'failed', null);
    });
  }

  // Keep the original Full grant available: the selected job grant must never
  // be replaced silently by another permission on the same provider revision.
  async function jobGrant(job: ResearchJob): Promise<string> {
    const created = await request('POST', '/providers/' + provider + '/grants',
      { mode: 'temporary', api_key: canary, job_id: job.id });
    assert.equal(created.statusCode, 201);
    return created.json().id;
  }
  async function verifyInterrupted(job: ResearchJob, selected: string, before: number, received: boolean) {
    const rows = (await db.query(`SELECT status,kind,reason_code,output,evidence,reserved,usage-'wall_ms' AS usage
      FROM task_steps WHERE job_id=$1`, [job.id])).rows;
    assert.equal(rows.length, 1);
    const reserved = rows[0].reserved;
    assert.equal(reserved.model_calls, 1);
    assert.deepEqual(rows[0], {
      kind: 'model', status: 'interrupted', reason_code: 'authorization_required', output: null, evidence: 'none',
      reserved, usage: received ? { model_calls: 1, input_tokens: 50, output_tokens: 20 } : reserved,
    });
    assert.deepEqual((await db.query(`SELECT grant_id,status,input_tokens,output_tokens FROM model_usage
      WHERE job_id=$1`, [job.id])).rows, [{
      grant_id: selected, status: received ? 'success' : 'failed',
      input_tokens: received ? 50 : null, output_tokens: received ? 20 : null,
    }]);
    await jobs.finishJob(job, 'waiting_authorization', null, 'authorization_required');
    await request('POST', '/jobs/' + job.id + '/retry');
    const retry = (await jobs.claimJob())!;
    assert.equal(retry.id, job.id);
    try {
      await assert.rejects(run(retry), { code: 'interrupted' });
      assert.equal(model.turns.length, before + 1);
      assert.equal((await steps(job)).length, 1);
    } finally { await jobs.finishJob(retry, 'failed', null); }
  }

  await t.test('revoking a pinned grant closes the in-flight HTTP request and preserves the unknown charge', async () => {
    const job = await claim(), selected = await jobGrant(job);
    const before = model.turns.length;
    const sent = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    model.replies.push(search());
    model.hooks.push(async response => {
      response.once('close', () => { if (!response.writableFinished) closed.resolve(); });
      sent.resolve();
      await release.promise;
    });
    const pending = run(job).then(() => null, error => error);
    const timeout = delay(5_000, undefined, { ref: false }).then(() => assert.fail('model request did not stop'));
    try {
      await Promise.race([sent.promise, timeout]);
      assert.equal((await request('DELETE', '/grants/' + selected)).statusCode, 200);
      const [error] = await Promise.race([Promise.all([pending, closed.promise]), timeout]);
      assert.equal(error?.code, 'authorization_required');
      await verifyInterrupted(job, selected, before, false);
    } finally {
      release.resolve();
      await pending;
    }
  });

  await t.test('revocation while settling a metered reply discards its output and prevents replay or redispatch', async () => {
    const job = await claim(), selected = await jobGrant(job);
    const before = model.turns.length;
    const holder = await db.connect();
    await holder.query('BEGIN');
    model.replies.push(search());
    model.hooks.push(async () => {
      assert.equal((await holder.query("SELECT seq FROM task_steps WHERE job_id=$1 AND status='started' FOR UPDATE", [job.id])).rowCount, 1);
    });
    const pending = run(job).then(() => null, error => error);
    try {
      await waitForLock(holder, 'UPDATE task_steps');
      assert.equal((await request('DELETE', '/grants/' + selected)).statusCode, 200);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await pending;
    }
    assert.equal((await pending)?.code, 'authorization_required');
    await verifyInterrupted(job, selected, before, true);
  });

  await t.test('a pre-dispatch grant refusal remains refundable and retryable', async () => {
    const job = await claim({ model_calls: 2 }), selected = await jobGrant(job);
    const before = model.turns.length, ctx = context(job);
    await assert.rejects(runResearchTask(reader, job, { ...ctx, async assertActive() {
      await ctx.assertActive();
      // Withdraw after reservation commits and before the final provider check.
      if ((await db.query("SELECT 1 FROM task_steps WHERE job_id=$1 AND status='started'", [job.id])).rowCount)
        assert.equal((await request('DELETE', '/grants/' + selected)).statusCode, 200);
    } }), { code: 'authorization_required' });
    assert.equal(model.turns.length, before);
    assert.equal((await db.query('SELECT 1 FROM model_usage WHERE job_id=$1', [job.id])).rowCount, 0);
    assert.deepEqual((await db.query(`SELECT status,usage-'wall_ms' AS usage FROM task_steps WHERE job_id=$1`,
      [job.id])).rows, [{ status: 'refused', usage: {} }]);
    await jobs.finishJob(job, 'waiting_authorization', null, 'authorization_required');
    await request('POST', '/jobs/' + job.id + '/retry');
    const retry = (await jobs.claimJob())!;
    assert.equal(retry.id, job.id);
    model.replies.push(search(), answer(block.id));
    const result = await run(retry);
    assert.equal(result.answer, 'Cooling protects blades.');
    assert.equal(model.turns.length, before + 2);
    await jobs.finishJob(retry, 'succeeded', result);
  });

  await t.test('revoking the pinned full grant prevents subsequent calls', async () => {
    const job = await claim();
    const before = model.turns.length;
    model.replies.push(search());
    model.hooks.push(async () => { await db.query('UPDATE execution_grants SET revoked_at=now() WHERE id=$1', [grant]); });
    await assert.rejects(run(job), { code: 'authorization_required' });
    assert.equal(model.turns.length, before + 1);
    assert.deepEqual((await steps(job)).map(s => [s.kind, s.status, s.reason_code]),
      [['model', 'interrupted', 'authorization_required']]);
    await jobs.finishJob(job, 'waiting_authorization', null);
  });
});
