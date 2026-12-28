import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('project removal serializes with admission, parked work and retries', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { api, db, owner, editor } = await capabilityProject(t);
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  async function create(visibility = 'private') {
    const { id } = await api(owner, '/projects', { title: 'lifecycle', visibility }, 201);
    await api(owner, '/projects/' + id + '/members', { user_id: editor.id, role: 'editor' });
    return id;
  }
  const remove = (id, status = 200) => api(owner, '/projects/' + id, undefined, status, {}, 'DELETE');
  const revoke = id => api(owner, '/projects/' + id + '/members/' + editor.id, undefined, 200, {}, 'DELETE');
  const suggest = (id, status = 202) => api(editor, '/jobs', { kind: 'suggestions', project_id: id }, status);
  const job = id => '/jobs/' + id;
  async function workflow(id) {
    const base = '/projects/' + id + '/visual-workflows';
    const template = await api(editor, base, { name: 'approval', visual: {
      concurrency: 1,
      nodes: [{ id: 'n1', op: { kind: 'input' }, x: 0, y: 0 },
        { id: 'n2', op: { kind: 'approval', mode: 'manual' }, x: 1, y: 0 },
        { id: 'n3', op: { kind: 'report' }, x: 2, y: 0 }],
      edges: [{ source: 'n1', target: 'n2' }, { source: 'n2', target: 'n3' }],
    } }, 201);
    return api(editor, base + '/runs', {
      template_id: template.id, version: template.version,
      bindings: [{ kind: 'input', node: 'n1', value: 3 }, { kind: 'approval', node: 'n2', automatic: false }],
    }, 202, { 'idempotency-key': randomUUID() });
  }
  async function blocked(id) {
    const error = await remove(id, 409);
    assert.match(JSON.stringify(error), /PROJECT_HAS_ACTIVE_JOBS/);
    assert.ok(!JSON.stringify(error).includes(editor.id));
  }

  await t.test('a manager can remove an abandoned private project without seeing former members’ prompts', async () => {
    const id = await create();
    const missing = await suggest(id);
    assert.equal(missing.status, 'waiting_authorization');
    const paused = await workflow(id);
    await api(editor, job(paused.id) + '/visual-workflow', { action: 'pause' });
    const review = await workflow(id);
    const stop = await startResearchWorker([]);
    try {
      for (let i = 0; i < 160; i++) {
        const current = await api(editor, job(review.id));
        if (current.progress.stage === 'waiting_approval') break;
        assert.ok(['queued', 'running'].includes(current.status), current.error_code);
        await delay(50);
      }
      assert.equal((await api(editor, job(review.id))).progress.stage, 'waiting_approval');
    } finally { await stop(); }
    await blocked(id);
    const ready = await workflow(id);
    await revoke(id);
    for (const { id: jobId } of [paused, review, missing, ready]) {
      await api(owner, job(jobId), undefined, 404);
      await api(editor, job(jobId), undefined, 404);
    }
    await blocked(id);
    // An unrelated runnable job must roll the whole deletion back.
    assert.equal((await db.query('SELECT status FROM research_jobs WHERE id=$1', [missing.id])).rows[0].status,
      'waiting_authorization');
    await db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [ready.id]);
    // A different transaction may own the job before requesting the project lock.
    const tx = await db.connect();
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT id FROM research_jobs WHERE id=$1 FOR UPDATE', [paused.id]);
      await blocked(id);
    } finally { await tx.query('ROLLBACK'); tx.release(); }
    await remove(id);
    assert.equal((await db.query('SELECT id FROM research_jobs WHERE project_id=$1', [id])).rowCount, 0);
  });

  await t.test('workspace visibility preserves access even after an explicit membership is removed', async () => {
    const id = await create('workspace');
    const pending = await suggest(id);
    await revoke(id);
    await blocked(id);
    await api(editor, job(pending.id) + '/cancel', {});
    await remove(id);
  });

  // Wait until PostgreSQL actually observes the competing request behind our
  // project lock. No timing assumption about session lookup or request parsing.
  async function race(id, request, change) {
    const tx = await db.connect();
    let pending, completed = false, blocked = false;
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [id]);
      pending = request().catch(error => error).finally(() => { completed = true; });
      for (let i = 0; i < 200 && !completed; i++) {
        await tx.query('SELECT pg_stat_clear_snapshot()');
        if ((await tx.query('SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))')).rowCount) {
          blocked = true;
          break;
        }
        await delay(15);
      }
      await change(tx, id);
      await tx.query('COMMIT');
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally { tx.release(); }
    const result = await pending;
    if (result instanceof Error) throw result;
    assert.ok(blocked, 'admission must serialize with project deletion');
  }
  const evict = (tx, id) => tx.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [id, editor.id]);
  for (const change of ['delete', 'revoke']) {
    await t.test('an earlier project ' + change + ' fences an ordinary retry', async () => {
      const id = await create();
      const stopped = await workflow(id);
      await api(editor, job(stopped.id) + '/cancel', {});
      await race(id, () => api(editor, job(stopped.id) + '/retry', {}, 404),
        change === 'delete' ? tx => tx.query('DELETE FROM projects WHERE id=$1', [id]) : evict);
      if (change === 'revoke') {
        assert.equal((await db.query('SELECT status FROM research_jobs WHERE id=$1', [stopped.id])).rows[0].status, 'cancelled');
        await remove(id);
      }
    });
  }
  await t.test('initial admission cannot insert a new job for a revoked member', async () => {
    const id = await create();
    await race(id, () => suggest(id, 404), evict);
    assert.equal((await db.query('SELECT id FROM research_jobs WHERE project_id=$1', [id])).rowCount, 0);
    await remove(id);
  });
  await t.test('a document kept by its owner but unlinked from the selected project cannot be admitted', async () => {
    const id = await create();
    const doc = randomUUID(), rev = randomUUID();
    await db.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format)
      VALUES ($1,$2,$3,'scope','markdown')`, [doc, editor.workspace_id, editor.id]);
    await db.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
      VALUES ($1,$2,$3,'file.md','text/markdown','test',0)`, [rev, doc, '0'.repeat(64)]);
    await db.query('UPDATE documents SET current_revision_id=$1 WHERE id=$2', [rev, doc]);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES ($1,$2)', [id, doc]);
    await race(id, () => api(editor, '/jobs', {
      kind: 'summary', document_id: doc, revision_id: rev, project_id: id,
    }, 403), tx => tx.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [id, doc]));
    assert.equal((await db.query('SELECT id FROM research_jobs WHERE project_id=$1', [id])).rowCount, 0);
    await remove(id);
  });
  await t.test('an earlier retry blocks deletion until the job has stopped', async () => {
    const id = await create();
    const stopped = await workflow(id);
    await api(editor, job(stopped.id) + '/cancel', {});
    assert.equal((await api(editor, job(stopped.id) + '/retry', {})).status, 'queued');
    await blocked(id);
    await api(editor, job(stopped.id) + '/cancel', {});
    await remove(id);
  });
});
