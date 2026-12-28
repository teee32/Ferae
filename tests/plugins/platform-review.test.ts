import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { connectReading } from '../../domain-sdk/reading.js';
import { moveProtection, reviewChanges } from '../../server/platform/changes.js';
import { fixture } from '../domain/database.js';

test('three-way review preserves byte boundaries, rejects overlapping edits and stale protection anchors', () => {
  const start = '\ufeffintro\r\n固定\r\nunchanged\r\nend';
  const head = 'preamble\r\n' + start;
  const ranges = moveProtection([{ start: 2, end: 2 }], start, head)!;
  assert.deepEqual(ranges, [{ start: 3, end: 3 }]);
  const review = reviewChanges(start, start.replace('固定', 'removed').replace('end', 'end\n'), head, ranges);
  assert.equal(review.groups.length, 2);
  assert.equal(review.groups[0].reason, 'protected');
  assert.throws(() => review.accept(review.groups.map(g => g.id)), { code: 'edit_blocked' });
  assert.equal(review.accept([review.groups[1].id]), head + '\n');
  const inserts = reviewChanges('a\nb\n', 'a\nx\nb\n', 'a\ny\nb\n', []);
  assert.equal(inserts.groups[0].reason, 'conflict');
  assert.equal(moveProtection([{ start: 1, end: 1 }], 'x\nx\n', 'a\nx\nx\n'), null);
  assert.equal(moveProtection([{ start: 1, end: 1 }], 'x\ny\n', 'z\ny\n'), null);
});

test('two independent revisions, a native file save, and selective review against the current locked head', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, db, workspace, owner, member } = await fixture(t);
  const { transaction } = await import('../../server/db.js');
  const { pinnedVersion } = await import('../../server/platform/versions.js');
  const { saveProposal } = await import('../../server/platform/review.js');
  const user = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='owner'", [workspace])).rows[0].id;
  const editor = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  const project = randomUUID(), group = randomUUID();
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Writing')", [project,workspace,user]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, editor]);
  const request = async (method: 'GET' | 'PUT' | 'POST', path: string, payload?: object, status = 200, headers = owner) => {
    const res = await app.inject({ method, url: '/api/v1/' + path, headers, payload });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const client = connectReading({ api, project_id: project, headers: owner });
  const base = '# Chapter\n\nLocked.\n\nDraft.\n\nEnding.\n';
  const first = await client.save({ kind: 'markdown' }, base);
  const protection = 'artifacts/' + first.artifact_id + '/agent-protection';
  const update = { revision: 0, head_id: first.id, ranges: [{ start: 3, end: 3 }] };
  await request('PUT', protection, update, 403, member);
  assert.equal((await request('PUT', protection, update)).revision, 1);
  await request('PUT', protection, update, 409);
  await db.query(`INSERT INTO agent_groups(id,user_id,project_id,goal,mode,max_concurrency,budget,request_key,request_hash)
    VALUES($1,$2,$3,'Draft','graph',2,'{}','key','hash')`, [group,user,project]);
  const propose = (ordinal: number, candidate: string) => transaction(async client => {
    const job = randomUUID();
    await client.query(`INSERT INTO research_jobs(id,user_id,workspace_id,project_id,kind,queue,status)
      VALUES($1,$2,$3,$4,'agent_task','agent','succeeded')`, [job,user,workspace,project]);
    await client.query(`INSERT INTO agent_tasks(job_id,group_id,task_key,ordinal,spec,pin,budget,phase)
      VALUES($1,$2,$3,$4,'{}','{}','{}','succeeded')`, [job,group,'agent-' + ordinal,ordinal]);
    return 'agent-proposals/' + await saveProposal(client, job, await pinnedVersion(client, project, first.id), candidate, [first.id]);
  });
  const [a, b] = await Promise.all([
    propose(0, base.replace('Locked.', 'Wrong.').replace('Draft.', 'A.')),
    propose(1, base.replace('Draft.', 'B.').replace('Ending.', 'B ends.')),
  ]);
  await request('GET', a, undefined, 404, member);
  const original = await request('GET', a);
  assert.equal(original.groups[0].reason, 'protected');
  await request('POST', a + '/accept', { head_id: first.id, groups: [original.groups[0].id] }, 409);
  // A separate editor process writes a real file. Only a user save can advance the head.
  await mkdir('work', { recursive: true });
  const directory = await mkdtemp(join('work/', 'platform-edit-'));
  const path = join(directory, 'chapter.md');
  await writeFile(path, new Uint8Array(await client.download(first.id)));
  const edit = spawnSync('sed', ['-i.bak', '1i\\\nAuthor preface.', path], { encoding: 'utf8' });
  assert.equal(edit.status, 0, edit.stderr);
  const manual = await client.commit(first, await readFile(path, 'utf8'));
  await request('POST', a + '/accept', { head_id: first.id, groups: [original.groups[1].id] }, 409);
  const choose = { head_id: manual.id, groups: [original.groups[1].id] };
  const result = await request('POST', a + '/accept', choose);
  assert.equal((await request('POST', a + '/accept', choose)).version.id, result.version.id);
  const next = await request('GET', b);
  assert.deepEqual(next.groups.map((item: { reason: string | null }) => item.reason), ['conflict', null]);
  await request('POST', b + '/accept', { head_id: next.head_id, groups: [next.groups[0].id] }, 409);
  const final = await request('POST', b + '/accept', { head_id: next.head_id, groups: [next.groups[1].id] });
  assert.equal(Buffer.from(await client.download(final.version.id)).toString(),
    'Author preface.\n' + base.replace('Draft.', 'A.').replace('Ending.', 'B ends.'));
  assert.equal(Buffer.from(await client.download(first.id)).toString(), base);
  assert.equal((await request('GET', b)).applied_id, final.version.id);
});
