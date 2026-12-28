import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { Study } from '../../sdk/client/src/protocol/science/types.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';
import { selectedProject } from '../../examples/project-session.js';

test('terminal commands retain the original issuer argument and reject ambiguous project settings', () => {
  assert.equal(selectedProject({ FERAE_PROJECT: 'selected' }), 'selected');
  assert.equal(selectedProject({ FERAE_PROJECT_ID: 'original' }), 'original');
  assert.equal(selectedProject({ FERAE_PROJECT: 'one', FERAE_PROJECT_ID: 'one' }), 'one');
  assert.throws(() => selectedProject({ FERAE_PROJECT: 'one', FERAE_PROJECT_ID: 'two' }), /different projects/);
  assert.throws(() => selectedProject({}), /Set FERAE_PROJECT/);
});

test(
  'published TypeScript commands work in independent processes with only HTTP session access',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { app, owner, db } = await fixture(t, async () => {
      const { projectExecutors } = await import('../../server/handoff/domains.js');
      const { installBeam } = await import('../../server/engineering/beam.js');
      return { executors: [...projectExecutors(), installBeam()] };
    });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const create = await app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: owner,
      payload: { title: 'Example applications' },
    });
    assert.equal(create.statusCode, 201, create.body);
    const project_id = create.json().id as string;
    const token = owner.cookie.replace(/^ferae_session=/, '');
    const client = connectReading({ project_id, api: origin + '/api/v1', headers: owner });
    const { startResearchWorker } = await import('../../server/research/worker.js');
    const stop = await startResearchWorker();
    async function example(name: string, options: Record<string, string> = {}, args: string[] = []) {
      const result = await promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', 'examples/' + name + '/run.ts', ...args],
        {
          // No database, server key, model credential, or worker privileges in the developer process.
          env: {
            PATH: process.env.PATH,
            FERAE_ORIGIN: origin,
            FERAE_PUBLIC_ORIGIN: owner.origin,
            FERAE_PROJECT: project_id,
            FERAE_SESSION: token,
            ...options,
          },
        },
      );
      assert.ok(!result.stdout.includes(token) && !result.stderr.includes(token));
      return result.stdout;
    }
    try {
      await t.test(
        'two real solves, an independent report re-export and a fresh client opening the first revision',
        async () => {
          const table = await example('beam-study');
          assert.match(table, /2\.7\b/);
          assert.match(table, /2\.97\b/);
          const ids = table.match(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/gi);
          assert.equal(ids?.length, 2);
          assert.notEqual(ids![0], ids![1]);
          const historical = await example('beam-study', { FERAE_REPORT: ids![0] });
          assert.ok(historical.includes(ids![0]) && !historical.includes(ids![1]));
          assert.equal((await db.query('SELECT 1 FROM executor_runs')).rowCount, 9);
        },
      );
      await t.test('the report comparison imports both real excerpts and saves a private study', async () => {
        const output = await example('evidence-comparison');
        assert.match(output, /true/);
        assert.equal(
          (await db.query('SELECT 1 FROM project_documents WHERE project_id=$1', [project_id])).rowCount,
          2,
        );
        assert.equal(
          (await db.query('SELECT 1 FROM knowledge_entries WHERE project_id=$1', [project_id])).rowCount,
          0,
        );
      });
      await t.test('repeating a comparison pins both new uploads when unrelated excerpts fill search', async () => {
        // Each paragraph fills most of a source block and outranks either
        // sample. The previous run also left identical articles in the project.
        const noise = Array.from({ length: 40 }, (_, i) => 'Hubble '.repeat(220) + i).join('\n');
        const body = new FormData();
        body.set('project_id', project_id);
        body.set('file', new File([noise], 'other.md', { type: 'text/markdown' }));
        const response = await fetch(origin + '/api/v1/documents', { method: 'POST', headers: owner, body });
        assert.equal(response.status, 201);
        const uploaded = await response.json();
        const signal = AbortSignal.timeout(30_000);
        for (;;) {
          const job = await app.inject({ method: 'GET', url: '/api/v1/jobs/' + uploaded.job_id, headers: owner });
          assert.equal(job.statusCode, 200, job.body);
          if (job.json().status === 'succeeded') break;
          assert.ok(['queued', 'running'].includes(job.json().status), job.body);
          await delay(100, undefined, { signal });
        }
        const documents = async () => (await db.query<{ id: string; revision_id: string }>(
          'SELECT d.id,d.current_revision_id AS revision_id FROM project_documents p ' +
            'JOIN documents d ON d.id=p.document_id WHERE p.project_id=$1', [project_id],
        )).rows;
        const before = new Set((await documents()).map(row => row.id));
        const output = await example('evidence-comparison');
        const studyId = output.trim().match(/([a-f0-9-]{36})$/)?.[1];
        assert.ok(studyId);
        const science = '/api/v1/projects/' + project_id + '/science';
        const search = await app.inject({ method: 'GET', url: science + '/sources?q=Hubble', headers: owner });
        assert.equal(search.statusCode, 200, search.body);
        const hits = search.json().items;
        assert.equal(hits.length, 30);
        assert.ok(hits.every((item: { document_id: string }) => item.document_id === uploaded.id));
        const fresh = (await documents()).filter(row => !before.has(row.id));
        assert.equal(fresh.length, 2);
        const responseStudy = await app.inject({ method: 'GET', url: science + '/' + studyId, headers: owner });
        assert.equal(responseStudy.statusCode, 200, responseStudy.body);
        const { draft }: Study = responseStudy.json();
        assert.equal(draft.evidence.length, 2);
        assert.match(draft.evidence[0]!.source!.quote, /1807\.06209v4/);
        assert.match(draft.evidence[1]!.source!.quote, /2112\.04510v3/);
        for (const doc of fresh) {
          const source = draft.evidence.find(row => row.source?.document_id === doc.id)?.source;
          assert.equal(source?.revision_id, doc.revision_id);
          assert.ok(source?.source_block_id && source.source_fingerprint && source.content_hash);
        }
      });
      await t.test('the paper selector rejects incomplete arguments instead of importing new documents', async () => {
        const count = async () => (await db.query('SELECT count(*) FROM documents')).rows[0].count;
        const before = await count();
        await assert.rejects(example('evidence-comparison', {}, ['--pdf-revisions', project_id]), /Usage: run.ts/);
        assert.equal(await count(), before);
      });
      const dir = process.env.FERAE_PUBLISHED_PDF_DIR;
      await t.test('two full published PDFs keep their existing versions and page coordinates', {
        skip: !dir,
      }, async () => {
        const refs: string[][] = [];
        for (const paper of ['1807.06209v4', '2112.04510v3']) {
          const bytes = await readFile(join(dir!, paper + '.pdf'));
          const body = new FormData();
          body.set('project_id', project_id);
          body.set('file', new Blob([bytes], { type: 'application/pdf' }), paper + '.pdf');
          const res = await fetch(origin + '/api/v1/documents', { method: 'POST', headers: owner, body });
          assert.equal(res.status, 201);
          const doc = await res.json();
          refs.push([doc.id, doc.revision_id]);
          const signal = AbortSignal.timeout(120_000);
          for (;;) {
            const job = await app.inject({ method: 'GET', url: '/api/v1/jobs/' + doc.job_id, headers: owner });
            assert.equal(job.statusCode, 200);
            if (job.json().status === 'succeeded') break;
            assert.ok(['queued', 'running'].includes(job.json().status), job.body);
            await delay(500, undefined, { signal });
          }
        }
        const count = async (table: 'documents' | 'science_records') =>
          (await db.query('SELECT 1 FROM ' + table)).rowCount!;
        const initial = await count('documents');
        const studies = await count('science_records');
        const run = (order: string[][]) => example('evidence-comparison', {}, ['--pdf-revisions', ...order.flat()]);
        await assert.rejects(run([...refs].reverse()), /Expected arXiv PDF/);
        assert.equal(await count('science_records'), studies);
        const output = await run(refs);
        const studyId = output.trim().match(/([a-f0-9-]{36})$/)?.[1];
        assert.ok(studyId);
        assert.equal(await count('documents'), initial);
        assert.equal(await count('science_records'), studies + 1);
        const study = await app.inject({ method: 'GET',
          url: '/api/v1/projects/' + project_id + '/science/' + studyId, headers: owner });
        assert.equal(study.statusCode, 200);
        const { draft }: Study = study.json();
        assert.equal(draft.plan.confirmed, false);
        assert.equal(draft.claims[0]!.text, '');
        assert.equal(draft.evidence.length, 2);
        for (const [i, row] of draft.evidence.entries()) {
          const source = row.source!;
          assert.deepEqual([source.document_id, source.revision_id], refs[i]);
          assert.ok(source.quote.replace(/\s/gu, '').includes(i === 0 ? '67.4±0.5' : '73.04±1.04'));
          assert.equal(source.locator.type, 'pdf');
          assert.equal(source.locator.page, 1);
          assert.ok(Array.isArray(source.locator.rects) && source.locator.rects.length > 0);
          assert.ok(source.source_block_id && source.source_fingerprint && source.content_hash);
        }
      });
      await t.test('a separate invocation observes the same approved job without resubmitting', async () => {
        const first = await example('visual-workflow');
        assert.match(first, /waiting_approval/);
        const id = first.match(/FERAE_WORKFLOW_RUN=([a-f0-9-]{36})/)?.[1];
        assert.ok(id);
        const { job } = await client.workflows.status(id);
        const review = client.workflows.pendingApproval(job);
        assert.ok(review);
        const { node, operation_hash } = review;
        assert.ok(first.includes(operation_hash));
        assert.ok(first.includes('"value": 9'));
        assert.ok(first.includes(review.preview.policy));
        assert.equal(node, 'n4');
        assert.ok(typeof operation_hash === 'string');
        await client.workflows.control(id, { action: 'approve', node, operation_hash });
        const second = await example('visual-workflow', { FERAE_WORKFLOW_RUN: id });
        assert.match(second, /succeeded/);
        assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE kind='workflow'")).rowCount, 1);
      });
      await t.test('each CLI confirmation covers one reviewed node, even across process restarts', async () => {
        const { workflows } = client;
        const plan = await workflows.create({
          name: '双重复核',
          visual: {
            concurrency: 1,
            nodes: [
              { id: 'n1', x: 0, y: 0, op: { kind: 'input' } },
              { id: 'n2', x: 240, y: 0, op: { kind: 'approval', mode: 'manual' } },
              { id: 'n3', x: 480, y: 0, op: { kind: 'approval', mode: 'manual' } },
              { id: 'n4', x: 720, y: 0, op: { kind: 'report' } },
            ],
            edges: [
              { source: 'n1', target: 'n2' },
              { source: 'n2', target: 'n3' },
              { source: 'n3', target: 'n4' },
            ],
          },
        });
        const { id } = await workflows.start({
          template_id: plan.id,
          version: plan.version,
          bindings: [
            { node: 'n1', kind: 'input', value: 7 },
            { node: 'n2', kind: 'approval', automatic: false },
            { node: 'n3', kind: 'approval', automatic: false },
          ],
        });
        const env = { FERAE_WORKFLOW_RUN: id };
        const marker = (output: string) => {
          const token = output.match(/--approve ([1-9][0-9]*:[0-9a-f]{64})/)?.[1];
          assert.ok(token);
          return token;
        };
        const first = await example('visual-workflow', env);
        assert.match(first, /"node": "n2"/);
        assert.match(first, /"value": 7/);
        const confirm = ['--approve', marker(first)];
        await assert.rejects(example('visual-workflow', {}, confirm), /FERAE_WORKFLOW_RUN/);
        await assert.rejects(example('visual-workflow', env, ['--approve']), /FERAE_WORKFLOW_RUN/);
        const second = await example('visual-workflow', env, confirm);
        assert.match(second, /waiting_approval/);
        assert.match(second, /"node": "n3"/);
        assert.notEqual(marker(first), marker(second));
        await assert.rejects(example('visual-workflow', env, confirm), /审批已变化/);
        const next = await workflows.status(id);
        assert.equal(next.decisions.length, 1);
        assert.equal(workflows.pendingApproval(next.job)?.node, 'n3');
        const finished = await example('visual-workflow', env, ['--approve', marker(second)]);
        assert.match(finished, /succeeded/);
        assert.equal((await workflows.status(id)).decisions.length, 2);
        assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE kind='workflow'")).rowCount, 2);
      });
    } finally {
      await stop();
    }
  },
);
