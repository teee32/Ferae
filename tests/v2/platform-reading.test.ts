import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { connectReading } from '../../domain-sdk/reading.js';
import type { AgentGroup, AgentGroupInput, TaskSpec } from '../../server/platform/orchestration/types.js';
import { fixture } from '../domain/database.js';
import { client, until } from './platform-client.js';

// These are protocol fixtures, not LLMs. Exercise the real provider clients,
// encrypted grant store, usage ledger, parser, executor, queue, and versions.
test('Reading coordinates authorized models, evidence, charting and review across sessions', {
  skip: process.env.VIBE_INTEGRATION_TESTS !== '1',
}, async t => {
  const calls: { start: number; end: number; path: string; model: string; body: string }[] = [];
  const barrier = Promise.withResolvers<void>();
  const model = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const wire = JSON.parse(body);
    const { messages = wire.input, model } = wire;
    const call = { start: performance.now(), end: 0, path: req.url!, model, body };
    calls.push(call);
    const anthropic = req.url === '/v1/messages';
    const input = messages.at(-1).content;
    const prompt = JSON.parse(typeof input === 'string' ? input : input[0].text);
    if (prompt.goal.startsWith('Parallel')) {
      if (calls.filter(c => c.body.includes('Parallel')).length === 2) barrier.resolve();
      await Promise.race([barrier.promise, delay(3000, undefined, { ref: false })]);
      await delay(80);
    }
    if (prompt.goal === 'Revoke') await delay(750);
    let text = prompt.agents ? JSON.stringify(prompt.agents) : 'Fixture reply for ' + prompt.goal;
    if (prompt.goal.startsWith('Choose roles ')) {
      const roles = prompt.goal.endsWith('unknown') ? ['unknown'] : ['report'];
      text = JSON.stringify({ roles, ...(prompt.goal.endsWith('extra') && { goal: 'Changed by the model' }) });
    }
    if (prompt.goal.startsWith('Schema ')) {
      const proposal = { key: 'report', goal: 'Prepare private summary', depends_on: [], share_from: [] };
      text = JSON.stringify({ tasks: [proposal] });
      if (prompt.goal === 'Schema extra') text = JSON.stringify({ tasks: [proposal], tools: ['unapproved'] });
      if (prompt.goal === 'Schema missing') text = JSON.stringify({ tasks: [{ key: 'report', goal: 'Missing fields' }] });
      if (prompt.goal === 'Schema unknown') text = JSON.stringify({ tasks: [{ ...proposal, key: 'not_permitted' }] });
      if (prompt.goal === 'Schema unsupported') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported format' } }));
        call.end = performance.now();
        return;
      }
    }
    if (prompt.goal === 'Opaque reply') text = 'Authorization: Bearer synthetic-for-this-test';
    if (prompt.goal === 'Plan with escaped value' || prompt.goal === 'File with escaped value') {
      const value = prompt.agents ? [{ key: 'writer', goal: keyText }] : { detail: keyText };
      text = JSON.stringify(value).replace('local-', '\\u006cocal-');
      assert.ok(!text.includes(keyText));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/v1/responses') {
      res.end(JSON.stringify({ id: 'response_test', model, object: 'response', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }],
        usage: { input_tokens: 70, output_tokens: 26, total_tokens: 96 } }));
      call.end = performance.now();
      return;
    }
    res.end(JSON.stringify(anthropic
      ? { id: 'msg_test', type: 'message', role: 'assistant', model, content: [{ type: 'text', text }],
        stop_reason: 'end_turn', usage: { input_tokens: 62, output_tokens: 14 } }
      : { id: 'test', model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 88, completion_tokens: 30 } }));
    call.end = performance.now();
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const origin = 'http://127.0.0.1:' + (model.address() as AddressInfo).port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  const dir = await mkdtemp(join(tmpdir(), 'vibe-platform-reading-'));
  t.after(async () => { model.close(); model.closeAllConnections(); await rm(dir, { recursive: true, force: true }); });
  const { owner, member, app, workspace, db, login } = await fixture(t, async () =>
    ({ executors: (await import('../../server/handoff/domains.js')).projectExecutors(), agentWorker: true }));
  const { request } = client(app, owner);
  const uid = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='owner'", [workspace])).rows[0].id;
  const { id: project } = await request('POST', 'projects', { title: 'Review', visibility: 'private' }, 201);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const sdk = connectReading({ api, project_id: project, headers: owner });
  const projectPath = 'projects/' + project;
  const keyText = 'local-fixture-' + randomUUID();
  const { sealExecutionKey } = await import('../../server/credentials/store.js');
  async function profile(protocol: 'openai' | 'anthropic' | 'openai-responses' | 'ollama') {
    const vault = randomUUID(), id = randomUUID(), revision = randomUUID(), grant = randomUUID();
    await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'fixture','personal')", [vault, workspace, uid]);
    await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,$5,'personal')",
      [id, workspace, uid, vault, protocol]);
    await db.query("INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret) VALUES($1,$2,$3,$4,$5,'chat','{}')",
      [revision, id, protocol, origin + '/v1', 'fixture-' + protocol]);
    await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [id, revision]);
    await db.query("INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key) VALUES($1,$2,$3,$4,'full',$5)",
      [grant, id, revision, uid, JSON.stringify(sealExecutionKey(keyText, grant))]);
    return { id, revision, grant };
  }
  const openai = await profile('openai'), anthropic = await profile('anthropic');
  const options = await request('GET', projectPath + '/agent-options');
  assert.equal(options.models.length, 2);
  assert.ok(!JSON.stringify(options).includes(keyText));
  const groups = projectPath + '/agent-groups';
  const start = (body: AgentGroupInput, key = randomUUID()): Promise<AgentGroup> =>
    request('POST', groups, body, 202, { 'idempotency-key': key });
  const get = (id: string): Promise<AgentGroup> => request('GET', 'agent-groups/' + id);
  const wait = (id: string) => until(() => get(id), g => g.status !== 'running');
  await t.test('only host-owned tools inherit an omitted Reading binding', async () => {
    const { effectiveSpec } = await import('../../server/platform/orchestration/store.js');
    const { readingHost } = await import('../../server/platform/reading.js');
    const host = readingHost([]);
    const local: TaskSpec = { key: 'a', goal: 'Edit', kind: 'tool', tool: 'writing.revise' };
    assert.deepEqual(effectiveSpec(host, local), { ...local, version: '1', environment: 'local' });
    assert.equal(effectiveSpec(undefined, local), local);
    assert.equal(effectiveSpec(host, { ...local, version: '2' }).version, '2');
    assert.equal(effectiveSpec(host, { ...local, environment: 'elsewhere' }).environment, 'elsewhere');
    const other: TaskSpec[] = [
      { ...local, installation_id: randomUUID() },
      { ...local, mcp: { action: 'list' } },
      { key: 'm', goal: 'Model', kind: 'model', provider_id: openai.id },
      { key: 's', goal: 'Collect', kind: 'summary' },
    ];
    for (const spec of other) assert.equal(effectiveSpec(host, spec), spec);
  });

  await t.test('only a Linux service pin can expose a receipt channel in the Reading host', async () => {
    const { readingHost } = await import('../../server/platform/reading.js');
    const host = readingHost([]);
    const spec: TaskSpec = { key: 'p', goal: 'Execute', kind: 'tool', tool: 'plugin',
      installation_id: randomUUID(), environment: randomUUID(), version: 'a'.repeat(64) };
    const pin = { external: true, idempotent: true, installation_digest: spec.version! };
    assert.equal(host.canLookup?.(spec, pin), true);
    assert.equal(host.canLookup?.(spec, { ...pin, installation_digest: 'b'.repeat(64) }), false);
    assert.equal(host.canLookup?.({ ...spec, environment: 'bubblewrap' }, { ...pin, external: false }), false);
    assert.equal(host.canLookup?.({ ...spec, environment: 'bubblewrap' }, pin), false);
    assert.equal(host.canLookup?.({ key: 'model', kind: 'model', goal: 'Model', provider_id: openai.id },
      { external: true, idempotent: false }), false);
  });

  await t.test('parallel OpenAI and Anthropic requests overlap and receive only their own files', async () => {
    const allowed = await sdk.save({ kind: 'txt' }, 'A-only immediate context');
    const never = await sdk.save({ kind: 'txt' }, 'UNSELECTED');
    const graph: AgentGroupInput = { goal: 'Private group title', max_concurrency: 2, tasks: [
      { key: 'A', goal: 'Parallel A', kind: 'model', provider_id: openai.id, input_version_ids: [allowed.id] },
      { key: 'B', goal: 'Parallel B', kind: 'model', provider_id: anthropic.id, context: 'B-only instruction' },
      { key: 'C', goal: 'Check A', kind: 'summary', provider_id: openai.id, depends_on: ['A', 'B'], share_from: ['A'] },
    ] };
    const key = randomUUID();
    const first = await start(graph, key);
    assert.equal((await start(graph, key)).id, first.id);
    const done = await wait(first.id);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.tasks.map(t => [t.key,t.status,t.error_code])));
    assert.equal(calls.length, 3);
    const a = calls.find(c => c.body.includes('Parallel A') && !c.body.includes('Check A'))!;
    const b = calls.find(c => c.body.includes('Parallel B'))!;
    const c = calls.find(c => c.body.includes('Check A'))!;
    assert.equal(a.path, '/v1/chat/completions');
    assert.equal(b.path, '/v1/messages');
    const overlap = Math.min(a.end,b.end) - Math.max(a.start,b.start);
    t.diagnostic('Concurrent protocol request overlap ' + overlap.toFixed(1) + 'ms');
    assert.ok(overlap > 0);
    assert.ok(c.start > Math.max(a.end,b.end));
    assert.match(a.body, /A-only immediate context/);
    assert.doesNotMatch(a.body, /B-only instruction/);
    assert.doesNotMatch(b.body, /A-only/);
    assert.match(c.body, /Fixture reply for Parallel A/);
    assert.doesNotMatch(c.body, /Parallel B|A-only|B-only/);
    for (const call of calls) {
      assert.doesNotMatch(call.body, /UNSELECTED|Private group title/);
      assert.ok(!call.body.includes(keyText) && !call.body.includes(never.id));
    }
    assert.equal(done.tasks[1].usage.input_tokens, 62);
    assert.equal(done.charged.output_tokens, 74);
    assert.equal(done.tasks[1].provider_revision_id, anthropic.revision);
    assert.equal((await db.query('SELECT job_id FROM model_usage WHERE project_id=$1', [project])).rowCount, 3);
    await client(app, member).request('GET', 'agent-groups/' + done.id, undefined, 404);
    const step = (await request('GET', 'agent-runs/' + done.tasks[1].run_id + '/steps')).items[0];
    assert.equal(step.usage.output_tokens, 14);
    assert.ok(!JSON.stringify([done, step]).includes(keyText));
  });

  await t.test('the coordinator selects authorized profiles, a real index, CSV, chart and a fixed report', async () => {
    const document = randomUUID(), revision = randomUUID();
    const text = '# Observation\n\nThe quartz spectrum was measured on Tuesday.';
    const storage = join(dir, 'research.md');
    await writeFile(storage, text);
    await db.query("INSERT INTO documents(id,workspace_id,owner_id,title,format) VALUES($1,$2,$3,'Observation','markdown')", [document,workspace,uid]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size,parse_status)
      VALUES($1,$2,$3,'research.md','text/markdown',$4,$5,'queued')`, [revision, document, createHash('sha256').update(text).digest('hex'), storage, Buffer.byteLength(text)]);
    await db.query('UPDATE documents SET current_revision_id=$2 WHERE id=$1', [document, revision]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2)', [project, document]);
    const { enqueueParse } = await import('../../server/research/enqueue.js');
    const { claimJob, checkpoint, heartbeat, finishJob } = await import('../../server/research/jobs.js');
    const { runParse } = await import('../../server/research/indexer.js');
    const parseId = await enqueueParse(document, revision, uid);
    const job = (await claimJob())!;
    assert.equal(job.id, parseId);
    const result = await runParse(job, { signal: new AbortController().signal, checkpoint: p => checkpoint(job,p),
      async assertActive() { await heartbeat(job); } });
    await finishJob(job, 'succeeded', result);
    const file = await sdk.save({ kind: 'csv' }, 'time,value\n1,4\n2,5\n3,9\n');
    const agents: TaskSpec[] = [
      { key: 'A', kind: 'tool', tool: 'library.search', goal: 'quartz', document_ids: [document] },
      { key: 'B', kind: 'tool', tool: 'csv.stats', goal: 'Compute values', input_version_ids: [file.id] },
      { key: 'C', kind: 'tool', tool: 'plot_csv', goal: 'Chart', depends_on: ['B'], input_version_ids: [file.id] },
      { key: 'D', kind: 'tool', tool: 'research.report', goal: 'Report', depends_on: ['A','B','C'], share_from: ['A','B','C'], approval: true },
      { key: 'Verify', kind: 'summary', goal: 'Summarize', depends_on: ['D'], share_from: ['D'] },
    ];
    const started = await start({ mode: 'dynamic', goal: 'Analyze quartz', max_concurrency: 2, agents,
      tasks: [{ key: 'Coordinator', kind: 'plan', goal: 'Choose the research team', provider_id: openai.id }] });
    const pending = await wait(started.id);
    assert.equal(pending.status, 'waiting_approval', JSON.stringify(pending.tasks.map(t => [t.key,t.status,t.error_code])));
    assert.equal(pending.tasks.length, 6);
    const [,a,b,c,d] = pending.tasks;
    assert.match(a.result!.text!, /quartz spectrum/);
    assert.equal(JSON.parse(a.result!.text!)[0].revision_id, revision);
    const sourceStep = (await request('GET', 'agent-runs/' + a.run_id + '/steps')).items[0];
    assert.equal(sourceStep.evidence, 'source');
    assert.equal(sourceStep.pins.sources[0].revision_id, revision);
    assert.ok(sourceStep.pins.sources[0].fingerprint);
    assert.equal(JSON.parse(b.result!.text!).columns[1].mean, 6);
    assert.ok(Date.parse(c.started_at!) >= Date.parse(b.finished_at!));
    assert.match(Buffer.from(await sdk.download(c.result!.version_id!)).toString(), /<svg/);
    assert.equal(d.status, 'waiting_approval');
    assert.ok(!calls.at(-1)!.body.includes(document) && !calls.at(-1)!.body.includes(file.id));
    const plannerRequest = JSON.parse(calls.at(-1)!.body);
    assert.equal(plannerRequest.response_format, undefined);
    assert.equal(plannerRequest.messages[0].content, [
      'Select only the listed agent profiles to accomplish the goal. Respond with a JSON array only.',
      'Each item has key, goal, depends_on (array of keys) and share_from (subset of already permitted upstream results).',
      'Keep required dependencies, do not add tools, paths or access. Include all referenced prerequisites.',
    ].join(' '));
    const another = client(app, await login(uid));
    const path = 'agent-groups/' + started.id;
    const view = await another.request('GET', path);
    const amended = await another.request('POST', path + '/actions',
      { action: 'amend', task_key: 'D', revision: view.revision, goal: 'Revised report' });
    await another.request('POST', path + '/actions', { action: 'approve', task_key: 'D', revision: amended.revision });
    const done = await wait(started.id);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.tasks.map(t => [t.key,t.status,t.error_code])));
    const draft = done.tasks[4].result!;
    assert.match(draft.text!, /Revised report/);
    assert.match(draft.text!, new RegExp(c.result!.version_id!));
    assert.match(done.tasks.at(-1)!.result!.text!, /quartz spectrum/);
    const report = await sdk.version(draft.version_id!);
    assert.deepEqual(report.input_version_ids, [b.result!.version_id, c.result!.version_id]);
    const edited = await sdk.commit(report, draft.text! + '\n\nApproved.');
    assert.equal(edited.parent_id, report.id);
    assert.equal(Buffer.from(await sdk.download(report.id)).toString(), draft.text);
    assert.equal((await another.request('GET', groups)).items[0].id, started.id);
    await db.query('DELETE FROM project_documents WHERE document_id=$1', [document]);
    await request('GET', path, undefined, 403);
    assert.ok(!(await another.request('GET', groups)).items.some((row: AgentGroup) => row.id === started.id));
    for (const suffix of ['/history', '/events'])
      await another.request('GET', path + suffix, undefined, 404);
    for (const suffix of ['/steps', '/execution'])
      await another.request('GET', 'agent-runs/' + a.run_id + suffix, undefined, 403);
  });

  await t.test('the worker publishes the actual mean and refuses a partial report on overflow', async () => {
    const sample = async (line: string) => {
      const csv = await sdk.save({ kind: 'csv' }, 'reading\n1e20\n' + line + '\n-1e20\n');
      const group = await start({ goal: 'Study readings', tasks: [
        { key: 'stats', kind: 'tool', tool: 'csv.stats', goal: 'Measure', input_version_ids: [csv.id] },
        { key: 'report', kind: 'tool', tool: 'research.report', goal: 'Report', depends_on: ['stats'], share_from: ['stats'] },
      ] });
      return { csv, tasks: (await wait(group.id)).tasks };
    };
    const { csv, tasks: [stats, report] } = await sample('1');
    assert.equal(stats.status, 'succeeded');
    const version = await sdk.version(stats.result!.version_id!);
    assert.deepEqual(version.input_version_ids, [csv.id]);
    const body = Buffer.from(await sdk.download(version.id)).toString();
    assert.equal(JSON.parse(body).columns[0].mean, 1 / 3);
    assert.equal(report.status, 'succeeded');
    assert.ok(report.result!.text!.includes(String(1 / 3)));

    const { tasks: [failed, blocked] } = await sample('1e500');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error_code, 'invalid_number');
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.attempts, 0);
    const rows = await db.query('SELECT version_id FROM agent_outputs WHERE job_id = ANY($1)', [[failed.run_id, blocked.run_id]]);
    assert.equal(rows.rowCount, 0);
  });

  await t.test('two real tasks propose edits while a local editor moves the head', async () => {
    const source = 'Introduction\n\nDo not edit\n\nResults\n\nEnd\n';
    const base = await sdk.save({ kind: 'markdown' }, source);
    await request('PUT', 'artifacts/' + base.artifact_id + '/agent-protection',
      { head_id: base.id, revision: 0, ranges: [{ start: 3, end: 3 }] });
    const edit = (key: string, context: string): TaskSpec => ({ key, context, kind: 'tool', tool: 'writing.revise',
      goal: 'Revise chapter', input_version_ids: [base.id], edit_version_id: base.id });
    const group = await start({ goal: 'Review', max_concurrency: 2, tasks: [
      edit('A', source.replace('Do not edit', 'Remove').replace('Results', 'A results')),
      edit('B', source.replace('Results', 'B results').replace('End', 'B ending')),
    ] });
    const file = join(dir, 'chapter.md');
    await writeFile(file, new Uint8Array(await sdk.download(base.id)));
    const command = spawnSync('sed', ['-i','1i Author.',file]);
    assert.equal(command.status, 0);
    const native = await sdk.commit(base, await readFile(file, 'utf8'));
    const done = await wait(group.id);
    assert.equal(done.status, 'succeeded', JSON.stringify(done.tasks.map(t => [t.key,t.status,t.error_code])));
    const [a,b] = done.tasks.map(task => 'agent-proposals/' + task.result!.proposal_id);
    const first = await request('GET', a);
    assert.equal(first.head_id, native.id);
    assert.equal(first.groups[0].reason, 'protected');
    await request('POST', a + '/accept', { head_id: native.id, groups: [first.groups[0].id] }, 409);
    const accepted = await request('POST', a + '/accept', { head_id: native.id, groups: [first.groups[1].id] });
    const second = await request('GET', b);
    assert.equal(second.groups[0].reason, 'conflict');
    const merged = await request('POST', b + '/accept', { head_id: accepted.version.id, groups: [second.groups[1].id] });
    assert.equal(Buffer.from(await sdk.download(merged.version.id)).toString(),
      'Author.\n' + source.replace('Results','A results').replace('End','B ending'));
    assert.equal(Buffer.from(await sdk.download(base.id)).toString(), source);
  });

  await t.test('a reflected credential cannot cross JSON decoding into a delegated goal, checkpoint or project file', async () => {
    for (const goal of ['Plan with escaped value', 'File with escaped value', 'Opaque reply']) {
      const planner = goal.startsWith('Plan');
      const spec: TaskSpec = { key: 'first', kind: planner ? 'plan' : 'model', goal, provider_id: openai.id };
      const input: AgentGroupInput = planner ? { mode: 'dynamic', goal, tasks: [spec],
        agents: [{ key: 'writer', kind: 'model', goal: 'Draft', provider_id: anthropic.id }] }
        : { goal, tasks: [{ ...spec, output_kind: goal.startsWith('File') ? 'json' : 'markdown' }] };
      const count = calls.length;
      const group = await wait((await start(input)).id);
      assert.equal(group.tasks.length, 1);
      assert.equal(calls.length, count + 1);
      const entry = group.tasks[0];
      assert.equal(entry.status, 'failed');
      assert.equal(entry.error_code, 'invalid_agent_output');
      assert.equal(entry.usage.input_tokens, 88);
      assert.equal(entry.usage.output_tokens, 30);
      assert.equal(entry.result, null);
      const steps = await request('GET', 'agent-runs/' + entry.run_id + '/steps');
      for (const marker of [keyText, 'synthetic-for-this-test', '\\u006cocal-'])
        assert.ok(!JSON.stringify([group, steps]).includes(marker));
      assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [entry.run_id])).rowCount, 0);
    }
  });

  await t.test('explicit planner schemas constrain shape on four provider protocols without granting roles', async () => {
    const plan = (provider_id: string, goal: string): AgentGroupInput => ({
      mode: 'dynamic', goal, tasks: [{ kind: 'plan', provider_id, goal, key: 'leader', plan_format: 'json_schema' }],
      agents: [{ key: 'report', kind: 'tool', goal: 'Research report', tool: 'research.report', approval: true }],
    });
    assert.ok(!calls.some(c => /"response_format"|"output_config"/.test(c.body)));
    for (const provider of [openai, anthropic, await profile('openai-responses'), await profile('ollama')]) {
      const before = calls.length;
      const group = await wait((await start(plan(provider.id, 'Schema accepted'))).id);
      assert.equal(group.status, 'waiting_approval', JSON.stringify(group.tasks.map(t => [t.key,t.status,t.error_code])));
      assert.deepEqual(group.tasks.map(t => t.key), ['leader', 'report']);
      assert.equal(group.tasks[0].plan_format, 'json_schema');
      assert.equal(calls.length, before + 1);
      const call = calls[before];
      const body = JSON.parse(call.body);
      const format = call.path === '/v1/messages' ? body.output_config.format : call.path === '/v1/responses'
        ? body.text.format : body.response_format;
      assert.equal(format.type, 'json_schema');
      const schema = (format.json_schema ?? format).schema;
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required, ['tasks']);
      const item = schema.properties.tasks.items;
      assert.equal(item.additionalProperties, false);
      assert.deepEqual(item.required, ['key', 'goal', 'depends_on', 'share_from']);
      assert.deepEqual(item.properties.key, { type: 'string' });
      assert.ok(!JSON.stringify(schema).includes('report'));
      await sdk.agents.act(group.id, { action: 'cancel', revision: group.revision });
    }
    for (const [variant, code] of [['missing', 'invalid_agent_plan'], ['extra', 'invalid_agent_plan'],
      ['unknown', 'delegation_forbidden'], ['unsupported', 'model_request_rejected']]) {
      const before = calls.length;
      const group = await wait((await start(plan(openai.id, 'Schema ' + variant))).id);
      assert.equal(group.tasks.length, 1);
      assert.equal(group.tasks[0].error_code, code);
      assert.equal(calls.length, before + 1);
    }
    await assert.rejects(sdk.agents.start({ goal: 'No planner', tasks: [{
      kind: 'model', key: 'reader', goal: 'Read', provider_id: openai.id, plan_format: 'json_schema',
    }] }), { code: 'unexpected_plan_format' });
  });

  await t.test('selecting one terminal role requires review of its dependencies before independent approvals', async () => {
    const file = await sdk.save({ kind: 'csv' }, 'time,value\n1,4\n2,8\n');
    const plan = (goal: string, review_plan = true): AgentGroupInput => ({
      mode: 'dynamic', goal, tasks: [{ key: 'lead', kind: 'plan', provider_id: openai.id, goal, plan_format: 'select_roles', review_plan }],
      agents: [
        { key: 'stats', kind: 'tool', tool: 'csv.stats', goal: 'Compute', input_version_ids: [file.id] },
        { key: 'plot', kind: 'tool', tool: 'plot_csv', goal: 'Draw', input_version_ids: [file.id] },
        { key: 'report', kind: 'tool', tool: 'research.report', goal: 'Report', approval: true,
          depends_on: ['stats'], share_from: ['stats'] },
      ],
    });
    const first = calls.length;
    await assert.rejects(sdk.agents.start(plan('Choose roles without review', false)), { code: 'role_review_required' });
    assert.equal(calls.length, first);
    const input = plan('Choose roles for the report');
    const key = randomUUID();
    const paused = await wait((await start(input, key)).id);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.review_pending, true);
    assert.equal(paused.charged.tool_calls, 0);
    assert.equal(calls.length, first + 1);
    const wire = calls[first].body;
    assert.ok(!wire.includes(file.id));
    const format = JSON.parse(wire).response_format.json_schema;
    assert.equal(format.name, 'agent_roles');
    assert.equal(format.strict, true);
    assert.equal(format.schema.additionalProperties, false);
    assert.deepEqual(format.schema.required, ['roles']);
    assert.deepEqual(format.schema.properties.roles.items, { type: 'string' });
    assert.deepEqual(paused.tasks.map(task => task.key), ['lead', 'stats', 'report']);
    const [leader, stats, report] = paused.tasks;
    assert.equal(leader.result?.text, JSON.stringify({ roles: ['report'] }));
    assert.deepEqual(leader.result?.role_selection, { selected: ['report'], prerequisites: ['stats'], omitted: ['plot'] });
    assert.equal(stats.attempts, 0);
    assert.equal(report.attempts, 0);
    assert.equal(report.goal, 'Report');
    assert.deepEqual(report.share_from, ['stats']);
    assert.deepEqual(report.depends_on, ['lead', 'stats']);
    assert.equal((await start(input, key)).id, paused.id);
    await sdk.agents.act(paused.id, { action: 'resume', revision: paused.revision });
    const approval = await wait(paused.id);
    assert.equal(approval.status, 'waiting_approval');
    assert.equal(approval.tasks[1].status, 'succeeded');
    assert.equal(approval.tasks[2].attempts, 0);
    await sdk.agents.act(paused.id, { action: 'approve', task_key: 'report', revision: approval.revision });
    const done = await wait(paused.id);
    assert.equal(done.status, 'succeeded');
    const version = await sdk.version(done.tasks[2].result!.version_id!);
    assert.deepEqual(done.tasks[0].result?.role_selection, leader.result?.role_selection);
    assert.deepEqual(version.input_version_ids, [done.tasks[1].result!.version_id]);
    assert.equal(calls.length, first + 1);
    for (const [variant, code] of [['unknown', 'delegation_forbidden'], ['extra', 'invalid_agent_plan']]) {
      const rejected = await wait((await start(plan('Choose roles ' + variant))).id);
      assert.equal(rejected.tasks.length, 1);
      assert.equal(rejected.tasks[0].error_code, code);
      assert.equal(rejected.charged.tool_calls, 0);
      assert.equal(rejected.charged.model_calls, 1);
    }
  });

  await t.test('grant loss fences a response and keeps credentials out of the queue', async () => {
    const group = await start({ goal: 'Revoke', tasks: [{ key: 'R', kind: 'model', goal: 'Revoke',
      output_kind: 'markdown', provider_id: anthropic.id }] });
    await until(async () => calls, list => list.some(call => call.body.includes('Revoke')));
    await db.query('UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1', [anthropic.grant]);
    const done = await wait(group.id);
    assert.equal(done.tasks[0].status, 'failed');
    assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1', [done.tasks[0].run_id])).rowCount, 0);
    assert.equal((await db.query(`SELECT j.id FROM research_jobs j JOIN agent_tasks t ON j.id=t.job_id
      WHERE concat(j.payload::text,t.pin::text,t.spec::text) LIKE $1`, ['%' + keyText + '%'])).rowCount, 0);
  });
});
