import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.ts';
import { agentBackground, graph, layers } from '../../server/research/workflows/visual/definition.ts';
import { inputSummary } from '../../sdk/client/src/protocol/workflows/visual/review.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('a research node needs one file and accepts only one explicit search as background in either order', () => {
  const nodes = [
    { kind: 'file' }, { kind: 'agent' }, { kind: 'knowledge', limit: 4 }, { kind: 'knowledge', limit: 1 },
    { kind: 'knowledge', limit: 5 }, { kind: 'input' }, { kind: 'file' }, { kind: 'approval', mode: 'manual' },
    { kind: 'condition', cmp: 'gte' }, { kind: 'knowledge', limit: 20 },
  ].map((op, i) => ({ id: 'n' + (i + 1), x: i, y: 0, op }));
  const diagram = (...links) => graph.parse({ concurrency: 1, nodes,
    edges: links.map(([source, target, when]) => ({ source: 'n' + source, target: 'n' + target, when })),
  });
  const gated = [[10, 9], [9, 2, 'yes']];
  const valid = (...links) => {
    const plan = diagram(...links, ...gated);
    assert.equal(layers(plan).flat().length, nodes.length);
    return agentBackground(plan, 'n2');
  };
  assert.equal(valid([1, 8], [8, 2]), undefined);
  for (const links of [[[1, 2], [3, 2]], [[3, 2], [1, 2]]]) {
    assert.deepEqual(valid([1, 8], ...links), { source: 'n3', limit: 4 });
  }
  assert.deepEqual(valid([1, 8], [8, 2], [3, 2]), { source: 'n3', limit: 4 });
  for (const inputs of [[3], [1, 7], [1, 3, 4], [1, 5], [1, 6], [6, 3], [1, 8]]) {
    const links = inputs.map(i => [i, 2]);
    assert.throws(() => layers(diagram([3, 8], ...links, ...gated)), { code: 'invalid_diagram' });
  }
  const job = { payload: { bindings: [{ node: 'n3', kind: 'knowledge', q: 'cooling', scope: 'design' }] } };
  assert.equal(inputSummary(job, { source: 'n3', output: { references: [] } }),
    'n3 · 检索「cooling」 · 范围「design」 · 命中 0 条');
});

// The real research task, tool gateway and citation checks run against an
// isolated, deterministic HTTP model. No external model or key is required.
test('the visual research node uses a pinned file, model revision, grant and verified library evidence', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  let turns = 0, blockId, beforeFinalReply;
  const prompts = [];
  const fixture = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const body = JSON.parse(Buffer.concat(bytes).toString());
    prompts.push(JSON.stringify(body.messages));
    const first = !body.messages.some(m => m.role === 'tool');
    const message = first ? { content: null, tool_calls: [{
      id: randomUUID(), type: 'function', function: { name: 'library_search', arguments: '{"query":"cooling"}' },
    }] } : { content: JSON.stringify({ answer: 'Cooling protects blades.', source_block_ids: [blockId] }) };
    turns++;
    if (!first) await beforeFinalReply?.();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      model: 'fixture', id: randomUUID(), object: 'chat.completion', created: 1,
      choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: first ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
    }));
  });
  await new Promise(resolve => fixture.listen(Number(process.env.VISUAL_TEST_MODEL_PORT ?? 0), '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const origin = 'http://127.0.0.1:' + fixture.address().port;
  process.env.MODEL_ALLOWED_ORIGINS = origin;
  process.env.INDEX_ENRICHMENT_ENABLED = 'false';
  const { db, owner, editor, workspace, project, api, save } = await capabilityProject(t);
  const { sealExecutionKey } = await import('../../server/credentials/store.ts');
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const vault = randomUUID(), provider = randomUUID(), providerRevision = randomUUID();
  const key = randomUUID();
  await db.query("INSERT INTO vaults(id,workspace_id,owner_id,name,scope) VALUES($1,$2,$3,'Test','personal')",
    [vault, workspace, editor.id]);
  await db.query("INSERT INTO provider_profiles(id,workspace_id,owner_id,vault_id,name,scope) VALUES($1,$2,$3,$4,'Test','personal')",
    [provider, workspace, editor.id, vault]);
  await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
    VALUES($1,$2,'openai',$3,'fixture','chat','{}')`, [providerRevision, provider, origin + '/v1']);
  await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, providerRevision]);
  async function allowModel() {
    const id = randomUUID();
    await db.query(`INSERT INTO execution_grants(id,provider_id,revision_id,created_by,mode,encrypted_key)
      VALUES($1,$2,$3,$4,'full',$5)`, [id, provider, providerRevision, editor.id, sealExecutionKey(key, id)]);
    return id;
  }
  const grant = await allowModel();
  await api(editor, '/providers/' + provider + '/capabilities', { tools: true }, 200, {}, 'PUT');
  const stop = await startResearchWorker();
  async function wait(id, status, who = editor) {
    for (let i = 0; i < 200; i++) {
      const run = await api(who, '/jobs/' + id);
      if (run.status === status || run.progress.stage === status) return run;
      assert.ok(!['failed', 'cancelled', 'succeeded'].includes(run.status), JSON.stringify([run.error_code, run.error]));
      await delay(100);
    }
    assert.fail('Timed out waiting for ' + status);
  }
  try {
    const data = new FormData();
    data.append('project_id', project);
    data.append('file', new Blob(['Cooling protects turbine blades.'], { type: 'text/markdown' }), 'study.md');
    const request = new Response(data);
    const doc = await api(owner, '/documents', Buffer.from(await request.arrayBuffer()), 201, {
      'content-type': request.headers.get('content-type'),
    });
    await wait(doc.job_id, 'succeeded', owner);
    blockId = (await db.query('SELECT id FROM source_blocks WHERE revision_id=$1 ORDER BY ordinal',
      [doc.revision_id])).rows[0].id;
    const path = '/projects/' + project + '/visual-workflows';
    const template = await api(editor, path, { name: '研究复核', visual: {
      concurrency: 1, nodes: [
        { id: 'n1', x: 0, y: 0, op: { kind: 'file' } },
        { id: 'n2', x: 210, y: 0, op: { kind: 'agent' } },
        { id: 'n3', x: 420, y: 0, op: { kind: 'report' } },
      ], edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }],
    } }, 201);
    const body = { template_id: template.id, version: 1, bindings: [
      { node: 'n1', kind: 'file', document_id: doc.id, revision_id: doc.revision_id },
      { node: 'n2', kind: 'agent', provider_id: provider, question: 'What protects the turbine?', model_calls: 3 },
    ] };
    const run = await api(editor, path + '/runs', body, 202, { 'idempotency-key': randomUUID() });
    const pending = await wait(run.id, 'waiting_approval');
    assert.equal(turns, 0);
    assert.ok(!JSON.stringify(pending).includes(key));
    assert.equal(pending.payload.providers.n2, providerRevision);
    await api(editor, '/jobs/' + run.id + '/visual-workflow', {
      action: 'approve', node: 'n2', operation_hash: pending.progress.operation_hash,
    });
    await wait(run.id, 'succeeded');
    const steps = (await api(editor, '/jobs/' + run.id + '/steps')).items;
    const child = await api(editor, '/jobs/' + steps[1].output.child_id);
    assert.equal(child.kind, 'research_task');
    assert.equal(child.parent_workflow_id, run.id);
    assert.equal(child.revision_id, doc.revision_id);
    assert.equal(Object.hasOwn(child.payload, 'knowledge'), false);
    assert.equal(child.provider_revision_id, providerRevision);
    assert.equal(turns, 2);
    assert.ok(JSON.stringify(child.result).includes(blockId));
    assert.ok(!JSON.stringify(steps).includes(key));
    assert.equal((await api(editor, path)).runs[0].id, run.id);

    await t.test('report-only recovery keeps the reviewed model revision after a profile change', async () => {
      const replacement = randomUUID();
      await db.query(`INSERT INTO provider_revisions(id,provider_id,protocol,base_url,model,purpose,secret)
        VALUES($1,$2,'openai',$3,'replacement','chat','{}')`, [replacement, provider, origin + '/v1']);
      await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, replacement]);
      const restart = node => api(editor, path + '/runs', {
        ...body, restart: { job_id: run.id, node },
      }, 202, { 'idempotency-key': randomUUID() });
      const report = await restart('n3');
      const done = await wait(report.id, 'succeeded');
      assert.equal(done.payload.providers.n2, providerRevision);
      const records = (await api(editor, '/jobs/' + report.id + '/steps')).items;
      assert.equal(records[1].pins.reused_from, run.id);
      assert.equal(records[1].output.child_id, child.id);
      assert.ok(records[2].output.report.includes(child.id));
      const rerun = await restart('n2');
      const review = await wait(rerun.id, 'waiting_approval');
      assert.equal(review.payload.providers.n2, replacement);
      await api(editor, '/jobs/' + rerun.id + '/cancel', {});
      assert.equal(turns, 2);
    });

    await t.test('only approved direct knowledge pins reach the model, never gate matches or draft entries', async t => {
      await db.query('UPDATE provider_profiles SET current_revision_id=$2 WHERE id=$1', [provider, providerRevision]);
      const { workflows } = connectReading({ project_id: project });
      const knowledge = '/projects/' + project + '/knowledge';
      const sources = [{ kind: 'block', document_id: doc.id, revision_id: doc.revision_id, source_block_id: blockId }];
      async function record(scope, content, approved = true) {
        const proposal = await api(editor, knowledge, { title: 'Cooling context', sources, content, scope });
        if (!approved) return proposal;
        return api(owner, knowledge + '/' + proposal.entry_id + '/review', { action: 'approve', expected_version: 1 });
      }
      const { entry_id, version, content_hash } = await record('design', 'SelectedBackground');
      await record('design', 'UnconfirmedDraft', false);
      const gateEntry = await record('controls', 'PrivateGateMatch');
      const nodes = [
        { id: 'n1', x: 0, y: 0, op: { kind: 'file' } },
        { id: 'n2', x: 420, y: 0, op: { kind: 'agent' } },
        { id: 'n3', x: 0, y: 100, op: { kind: 'knowledge', limit: 4 } },
        { id: 'n4', x: 0, y: 200, op: { kind: 'knowledge', limit: 20 } },
        { id: 'n5', x: 210, y: 200, op: { kind: 'condition', cmp: 'gte' } },
      ];
      const edges = [
        { source: 'n4', target: 'n5' }, { source: 'n5', target: 'n2', when: 'yes' },
        { source: 'n3', target: 'n2' }, { source: 'n1', target: 'n2' },
      ];
      const badNodes = nodes.map(n => n.id === 'n3' ? { ...n, op: { kind: 'knowledge', limit: 5 } } : n);
      await api(editor, path, { name: '过量知识', visual: { concurrency: 1, nodes: badNodes, edges } }, 400);
      const selection = { method: 'hybrid', pins: [{ entry_id, version, content_hash }] };
      for (const [order, q, hit, chosen] of [[edges, 'cooling', true], [edges.toReversed(), 'cooling', true],
        [edges, 'unmatchedkeyword', false], [edges, 'unmatchedkeyword', true, selection]]) {
        const template = await api(editor, path, { name: '限定知识范围', visual: { concurrency: 1, nodes, edges: order } }, 201);
        const before = turns;
        const task = await api(editor, path + '/runs', { template_id: template.id, version: 1, bindings: [
          ...body.bindings,
          { node: 'n3', kind: 'knowledge', q, scope: 'design', ...(chosen && { selection: chosen }) },
          { node: 'n4', kind: 'knowledge', q: 'cooling', scope: 'controls' },
          { node: 'n5', kind: 'condition', threshold: 1 },
        ] }, 202, { 'idempotency-key': randomUUID() });
        const jobPath = '/jobs/' + task.id;
        const snapshot = await wait(task.id, 'waiting_approval');
        const { progress } = snapshot;
        const pins = hit ? [{ entry_id, version, content_hash }] : [];
        assert.equal(turns, before);
        const input = progress.preview.inputs.find(i => i.source === 'n3');
        assert.deepEqual(input.output.references, pins);
        if (chosen) assert.match(inputSummary(snapshot, input), /混合检索.*手动固定 1 条/);
        assert.equal(progress.preview.conditions[0].observed, 'yes');
        const review = workflows.pendingApproval(snapshot);
        assert.equal(review.preview.inputs.find(i => i.file).file.revision_id, doc.revision_id);
        assert.deepEqual(review.preview.inputs.find(i => i.source === 'n3').knowledge, pins);
        await api(editor, jobPath + '/visual-workflow', {
          action: 'approve', node: review.node, operation_hash: review.operation_hash,
        });
        await wait(task.id, 'succeeded');
        const logs = (await api(editor, jobPath + '/steps')).items;
        const result = await api(editor, '/jobs/' + logs.find(s => s.pins.node === 'n2').output.child_id);
        assert.equal(result.revision_id, doc.revision_id);
        assert.deepEqual(result.payload.knowledge, hit ? pins : undefined);
        assert.deepEqual(result.result.evidence.map(e => e.source_block_id), [blockId]);
        assert.doesNotMatch(JSON.stringify([progress, logs, result.payload]), /SelectedBackground|PrivateGateMatch|UnconfirmedDraft/);
        assert.equal(turns, before + 2);
        assert.equal(prompts[before].includes('SelectedBackground'), hit);
        assert.doesNotMatch(prompts.slice(before).join(''), /PrivateGateMatch|UnconfirmedDraft/);
      }

      async function revokeDuringWrite(lock, activeGrant) {
        const template = await api(editor, path, { name: '条件依据', visual: { concurrency: 1, nodes, edges } }, 201);
        const task = await api(editor, path + '/runs', { template_id: template.id, version: 1, bindings: [
          ...body.bindings,
          { node: 'n3', kind: 'knowledge', q: 'unmatchedkeyword', scope: 'design' },
          { node: 'n4', kind: 'knowledge', q: 'cooling', scope: 'controls' },
          { node: 'n5', kind: 'condition', threshold: 1 },
        ] }, 202, { 'idempotency-key': randomUUID() });
        const { progress } = await wait(task.id, 'waiting_approval');
        const gate = await db.connect();
        const { promise, resolve, reject } = Promise.withResolvers();
        try {
          await gate.query('BEGIN');
          beforeFinalReply = async () => {
            try {
              // No direct background, but the upstream condition used this
              // entry. Block the real writer only after the last model call.
              const row = lock === 'attempt'
                ? await gate.query(`SELECT 1 FROM research_job_attempts a JOIN research_jobs j ON j.id=a.job_id
                    WHERE j.parent_workflow_id=$1 AND a.finished_at IS NULL FOR NO KEY UPDATE OF a`, [task.id])
                : await gate.query('SELECT id FROM knowledge_entries WHERE id=$1 FOR UPDATE', [gateEntry.entry_id]);
              assert.equal(row.rowCount, 1);
              resolve();
            } catch (error) { reject(error); }
          };
          await api(editor, '/jobs/' + task.id + '/visual-workflow', {
            action: 'approve', node: 'n2', operation_hash: progress.operation_hash,
          });
          await Promise.race([promise, delay(10_000, null, { ref: false }).then(() => assert.fail('missing final turn'))]);
          let blocked = false;
          for (let i = 0; i < 200; i++) {
            blocked = !!(await gate.query(`SELECT 1 FROM pg_locks
              WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`)).rowCount;
            if (blocked) break;
            await delay(50);
          }
          assert.ok(blocked, 'waiting for the ' + lock + ' lock');
          await gate.query('UPDATE execution_grants SET revoked_at=clock_timestamp() WHERE id=$1', [activeGrant]);
          await gate.query('COMMIT');
        } finally {
          beforeFinalReply = undefined;
          await gate.query('ROLLBACK');
          gate.release();
        }
        const child = (await db.query('SELECT id FROM research_jobs WHERE parent_workflow_id=$1', [task.id])).rows[0];
        const stopped = await wait(child.id, 'failed');
        assert.equal(stopped.error_code, 'access_changed');
        assert.equal(stopped.result, null);
        await wait(task.id, 'failed');
      }
      await t.test('revocation while locking a condition source prevents a child from sealing its result',
        () => revokeDuringWrite('condition source', grant));
      await t.test('revocation while closing the attempt also blocks the research result',
        async () => revokeDuringWrite('attempt', await allowModel()));
    });

    await t.test('publication pins shared knowledge evidence until commit and rejects expiry during sealing', async () => {
      const version = await save(editor, 'measurement', { value: 17 });
      const sources = [
        { kind: 'block', document_id: doc.id, revision_id: doc.revision_id, source_block_id: blockId },
        { kind: 'version', version_id: version.id },
      ];
      const knowledge = '/projects/' + project + '/knowledge';
      async function confirm(title, expires_at) {
        const entry = await api(editor, knowledge, {
          title, sources, content: 'Cooling measurements', scope: 'thermal', expires_at,
        });
        return api(owner, knowledge + '/' + entry.entry_id + '/review', { action: 'approve', expected_version: 1 });
      }
      const graph = await api(editor, path, { name: '依据核对', visual: {
        concurrency: 1, nodes: [
          { id: 'n1', x: 0, y: 0, op: { kind: 'knowledge', limit: 4 } },
          { id: 'n2', x: 210, y: 0, op: { kind: 'report' } },
          { id: 'n3', x: 420, y: 0, op: { kind: 'publish' } },
        ], edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }],
      } }, 201);
      const fixed = await confirm('Cooling design');
      const until = Date.now() + 15_000;
      const expiring = await confirm('Cooling trial', new Date(until).toISOString());
      const report = await api(editor, path + '/runs', {
        template_id: graph.id, version: 1, bindings: [{ node: 'n1', kind: 'knowledge', q: 'cooling', scope: 'thermal' }],
      }, 202, { 'idempotency-key': randomUUID() });
      const preview = (await wait(report.id, 'waiting_approval')).progress;
      const records = (await api(editor, '/jobs/' + report.id + '/steps')).items;
      assert.equal(records[0].output.references.length, 2);

      // SHARE permits reading evidence but blocks insertion of the report.
      // Wait for a real conflicting lock, not an assumed worker schedule.
      const gate = await db.connect();
      try {
        await gate.query('BEGIN');
        await gate.query('LOCK TABLE work_artifacts IN SHARE MODE');
        await api(editor, '/jobs/' + report.id + '/visual-workflow', {
          action: 'approve', node: 'n3', operation_hash: preview.operation_hash,
        });
        let sealing = false;
        for (let i = 0; i < 200; i++) {
          sealing = !!(await gate.query(`SELECT 1 FROM pg_locks
            WHERE relation='work_artifacts'::regclass AND mode='RowExclusiveLock' AND NOT granted`)).rowCount;
          if (sealing) break;
          await delay(50);
        }
        assert.equal(sealing, true, 'expected a live report transaction at the publication fence');
        for (const [table, column, id] of [
          ['knowledge_entries', 'id', fixed.entry_id], ['knowledge_entries', 'id', expiring.entry_id],
          ['knowledge_revisions', 'entry_id', fixed.entry_id], ['project_documents', 'document_id', doc.id],
          ['source_blocks', 'id', blockId], ['document_indexes', 'revision_id', doc.revision_id],
          ['work_versions', 'id', version.id], ['work_artifacts', 'id', version.artifact_id],
        ]) {
          await assert.rejects(db.query('SELECT 1 FROM ' + table + ' WHERE ' + column + '=$1 FOR UPDATE NOWAIT', [id]),
            { code: '55P03' }, 'expected to hold ' + table);
        }
        // Let the actual deadline pass after the check and before sealing.
        await delay(Math.max(0, until - Date.now()) + 50);
      } finally {
        await gate.query('ROLLBACK');
        gate.release();
      }
      assert.equal((await wait(report.id, 'failed')).error_code, 'knowledge_changed');
      assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [report.id])).rowCount, 0);
      assert.equal((await db.query("SELECT 1 FROM work_artifacts WHERE project_id=$1 AND kind='workflow-report'",
        [project])).rowCount, 0);
    });

    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, doc.id]);
    assert.deepEqual((await api(editor, path)).runs, []);
    await api(editor, '/jobs/' + run.id + '/steps', undefined, 403);
    await api(editor, path + '/runs', body, 403, { 'idempotency-key': randomUUID() });
    await api(editor, path + '/runs', { ...body, restart: { job_id: run.id, node: 'n3' } },
      403, { 'idempotency-key': randomUUID() });

    await t.test('concurrent nodes stop together when a sibling has no attempts left', async () => {
      const upload = new FormData();
      upload.append('project_id', project);
      upload.append('file', new Blob(['mass\n3\n4\n'], { type: 'text/csv' }), 'values.csv');
      const stream = new Response(upload);
      const csv = await api(owner, '/documents', Buffer.from(await stream.arrayBuffer()), 201, {
        'content-type': stream.headers.get('content-type'),
      });
      const prior = process.env.FERAE_DISABLED_WORKFLOW_TOOLS;
      try {
        process.env.FERAE_DISABLED_WORKFLOW_TOOLS = [prior, 'csv.read'].filter(Boolean).join(',');
        for (const retries of [0, 1]) {
          const parallel = await api(editor, path, { name: '并行汇总', visual: {
            concurrency: 2, nodes: [
              { id: 'n1', x: 0, y: 0, op: { kind: 'file' } },
              { id: 'n2', x: 200, y: 0, op: { kind: 'csv', tool: 'sum' }, retries: 2 },
              { id: 'n3', x: 200, y: 100, op: { kind: 'csv', tool: 'mean' }, retries },
            ], edges: [{ source: 'n1', target: 'n2' }, { source: 'n1', target: 'n3' }],
          } }, 201);
          const job = await api(editor, path + '/runs', { template_id: parallel.id, version: 1, bindings: [
            { node: 'n1', kind: 'file', document_id: csv.id, revision_id: csv.revision_id },
            { node: 'n2', kind: 'csv', column: 'mass' }, { node: 'n3', kind: 'csv', column: 'mass' },
          ] }, 202, { 'idempotency-key': randomUUID() });
          const failed = await wait(job.id, 'failed');
          assert.equal(failed.error_code, 'tool_unavailable');
          assert.equal(failed.attempts, retries + 1);
          const attempts = (await api(editor, '/jobs/' + job.id + '/steps')).items;
          for (const id of ['n2', 'n3']) {
            assert.equal(attempts.filter(r => r.pins.node === id && r.reason_code === 'tool_unavailable').length, retries + 1);
          }
          assert.equal(attempts.filter(r => r.pins.node === 'n1').length, 1);
        }
      } finally {
        if (prior === undefined) delete process.env.FERAE_DISABLED_WORKFLOW_TOOLS;
        else process.env.FERAE_DISABLED_WORKFLOW_TOOLS = prior;
      }
    });
  } finally { await stop(); }
});
