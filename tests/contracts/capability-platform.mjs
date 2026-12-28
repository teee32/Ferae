// Exercise populated databases in both historical installation orders using
// the pinned SQL files in this checkout, then upgrade to the current host.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { installHistory, layouts } from '../database/migration-history.mjs';

export async function verifyPlatformMigrations(t, { db, migrate, transaction, names, ledger, reset, seed }) {
  const union = [...new Set([...layouts.platform, ...layouts.capabilities])].sort();
  const upgrade = layout => transaction(client => installHistory(client, layout));
  for (const first of ['platform', 'capabilities']) await t.test(first + ' first', async () => {
    await reset();
    const { owner, project, job, old, bytes } = await transaction(seed);
    const workspace = (await db.query('SELECT workspace_id FROM projects WHERE id=$1', [project])).rows[0].workspace_id;
    const id = randomUUID(), group = randomUUID(), task = randomUUID(), answer = randomUUID();
    async function groupData() {
      await db.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,budget,request_key,request_hash)
        VALUES($1,$2,$3,'Check chart','graph',1,'{}',$4,$5)`, [group,owner,project,randomUUID(),'a'.repeat(64)]);
      await db.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue)
        VALUES($1,$2,$3,$4,'agent_task','agent')`, [task,owner,workspace,project]);
      await db.query(`INSERT INTO agent_tasks(job_id,group_id,task_key,ordinal,spec,pin,budget,phase)
        VALUES($1,$2,'chart',0,'{}','{}','{}','ready')`, [task,group]);
    }
    async function policyData() {
      await db.query('INSERT INTO project_constraints(id,project_id,latest) VALUES($1,$2,1)', [id,project]);
      await db.query(`INSERT INTO constraint_revisions(constraint_id,project_id,revision,title,rule,author_id,status)
        VALUES($1,$2,1,'Review required',$3,$4,'active')`, [id,project,
        { scope: { actor: 'automation' }, check: { type: 'approval', mode: 'each' } },owner]);
    }
    const second = first === 'platform' ? 'capabilities' : 'platform';
    await upgrade(layouts[first]);
    if (first === 'platform') await groupData();
    else await policyData();
    const document = randomUUID();
    await db.query(`INSERT INTO research_conversations(id,user_id,project_id,question,answer,citations,
      provider_revision_id,context_project_id,context_document_ids)
      VALUES($1,$2,$3,'Chart?','Check units',$4,$5,$3,$6)`,
    [answer,owner,project,JSON.stringify([{ document_id: document }]),randomUUID(),[document]]);
    const before = await ledger();
    assert.deepEqual(before.map(row => row.name), layouts[first]);
    await upgrade(layouts[second]);
    if (first === 'platform') await policyData();
    else await groupData();
    const combined = await ledger();
    assert.deepEqual(combined.map(row => row.name), union);
    assert.deepEqual(combined.filter(r => before.some(b => b.name === r.name)), before);
    await migrate();
    const final = await ledger();
    assert.deepEqual(final.map(row => row.name), names);
    assert.deepEqual(final.filter(row => union.includes(row.name)), combined);
    await migrate();
    assert.deepEqual(await ledger(), final);
    assert.deepEqual((await db.query('SELECT context_document_ids,context_project_id,input_dependencies FROM research_conversations WHERE id=$1',
      [answer])).rows, [{ context_document_ids: [document], context_project_id: project, input_dependencies: null }]);
    assert.deepEqual((await db.query('SELECT content FROM work_chunks WHERE version_id=$1', [old])).rows, [{ content: bytes }]);
    assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE id=$1 AND queue='external' AND status='succeeded'", [job])).rowCount, 1);
    assert.equal((await db.query("SELECT 1 FROM constraint_revisions WHERE constraint_id=$1 AND status='active'", [id])).rowCount, 1);
    assert.equal((await db.query("SELECT 1 FROM agent_tasks WHERE job_id=$1 AND phase='ready'", [task])).rowCount, 1);
    // A direct job update must not bypass the peer's deferred
    // consistency check when the two migration ledgers coexist.
    await assert.rejects(db.query("UPDATE research_jobs SET status='cancelled',cancel_requested=true WHERE id=$1", [task]),
      { code: '23514', constraint: 'agent_job_transition' });
    assert.equal((await db.query("SELECT 1 FROM research_jobs WHERE id=$1 AND status='queued'", [task])).rowCount, 1);
  });
}
