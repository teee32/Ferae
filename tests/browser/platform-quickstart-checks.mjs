import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { browserAPI, browserProject } from './platform-browser-fixture.mjs';
import { checkBooks, checkNote } from './platform-reading-browser.mjs';
import { until } from '../agents/platform-client.js';
import { withWorkspaceMember } from '../agents/platform-participant.js';
import { action, expectStale } from '../agents/platform-planner-correction.mjs';
import { waitForGroup } from '../agents/platform-planner-interaction.mjs';

async function readVersion(sdk, versionId, inputIds) {
  const saved = await sdk.version(versionId);
  assert.deepEqual(saved.input_version_ids.toSorted(), inputIds.toSorted());
  const bytes = Buffer.from(await sdk.download(saved.id));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), saved.sha256);
  return bytes.toString();
}

async function graphExample({ page: peer, peer: page, user }) {
  const api = browserAPI(page);
  const { id: project } = await api('projects', 'POST', { title: 'Ferae quickstart', visibility: 'private' }, 201);
  const sdk = browserProject(peer, project);
  const csv = await sdk.save({ kind: 'csv' }, 'sample,value\nA,12\nB,24\n');
  const quote = '实验方法：先校准温度计，再测量两个样本。';
  const form = new FormData();
  form.set('project_id', project);
  form.set('file', new Blob(['# 测量\n\n' + quote + '\n\n' + project], { type: 'text/markdown' }), 'method.md');
  const doc = await api('documents', 'POST', form, 201);
  const job = await until(() => api('jobs/' + doc.job_id), j => ['succeeded', 'failed'].includes(j.status), 60_000);
  assert.equal(job.status, 'succeeded');

  const start = await page.evaluate(async args => {
    const { firstRun } = await import('/examples.js');
    window.quick = await firstRun(args);
    return window.quick.group;
  }, { project, documentId: doc.id, csv: csv.id });
  const inspect = () => page.evaluate(() => window.quick.inspect());
  const approve = reviewed => page.evaluate(view => window.quick.approve(view), reviewed);
  const waiting = await waitForGroup(peer, project, start.id, 'waiting_approval', 60_000);
  const reviewed = await inspect();
  assert.equal(reviewed.revision, waiting.revision);
  assert.deepEqual(reviewed.tasks.map(t => t.status), ['succeeded', 'succeeded', 'succeeded', 'waiting_approval', 'pending']);
  const [source, stats, chart, report] = reviewed.tasks;
  assert.ok(source.result.text.includes(quote));
  assert.ok(source.result.text.includes(doc.revision_id));
  assert.equal(JSON.parse(stats.result.text).columns[1].mean, 18);
  assert.deepEqual(chart.input_version_ids, [csv.id]);
  assert.partialDeepStrictEqual(report, { key: 'report', attempts: 0, goal: '编写报告', result: null });
  const replay = await page.evaluate(() => window.quick.replay());
  assert.equal(replay.id, start.id);
  assert.equal(replay.revision, reviewed.revision);

  const goal = '复核后发布测量记录';
  const amendment = await action(peer, reviewed, { action: 'amend', task_key: 'report', goal });
  const [rejected] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' &&
      new URL(r.url()).pathname === '/api/v1/agent-groups/' + start.id + '/actions'),
    assert.rejects(approve(reviewed), /revision_conflict/),
  ]);
  assert.equal(rejected.status(), 409);
  await expectStale(peer, reviewed, { action: 'approve', task_key: 'report' });
  const updated = await inspect();
  assert.equal(updated.revision, amendment.revision);
  assert.partialDeepStrictEqual(updated.tasks[3], { goal, status: 'waiting_approval', attempts: 0, result: null });
  assert.equal(updated.tasks[4].attempts, 0);
  assert.equal((await sdk.agents.history(start.id)).items.some(event => event.kind === 'approve'), false);

  const newer = await sdk.commit(csv, 'sample,value\nA,90\nB,100\n');
  await approve(updated);
  await approve(updated); // Replay the identical decision after a lost response.
  const closed = await page.evaluate(() => window.quick.closed);
  const result = await inspect();
  const history = await sdk.agents.history(start.id, start.event_cursor);
  assert.deepEqual(closed, { id: start.id, status: 'succeeded', received: history.items, state: 2 });
  assert.deepEqual(history.items.filter(e => e.kind === 'approve').map(e => e.task_key), ['report']);
  let cursor = BigInt(start.event_cursor);
  for (const item of closed.received) {
    assert.ok(BigInt(item.cursor) > cursor);
    cursor = BigInt(item.cursor);
  }
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.tasks.map(t => t.attempts), [1, 1, 1, 1, 1]);
  assert.equal(result.charged.model_calls, 0);
  const reportId = result.tasks[3].result.version_id;
  const text = await readVersion(sdk, reportId, [stats.result.version_id, chart.result.version_id]);
  for (const expected of [goal, quote, '"mean": 18', chart.result.version_id]) assert.ok(text.includes(expected));
  assert.equal(text.includes(newer.id), false);
  assert.ok(result.tasks[4].result.text.includes(reportId));
  assert.equal((await sdk.agents.list()).items.length, 1);

  const args = { project_id: project, csv_version_id: csv.id, activeUserId: user.id };
  await assert.rejects(peer.evaluate(async args => {
    const { reading } = await import('/examples.js');
    await reading({ ...args, requestKey: crypto.randomUUID(), activeUserId: crypto.randomUUID() });
  }, args), /请核对当前账号/);
  assert.equal((await sdk.agents.list()).items.length, 1);
  const plot = await peer.evaluate(async args => {
    const { reading } = await import('/examples.js');
    const { result, events, agents, lifetime } = await reading({ ...args, requestKey: crypto.randomUUID() });
    lifetime.abort();
    const after = await agents.show(result.id).then(() => null, error => error.name);
    return { result, events, after };
  }, args);
  assert.equal(plot.result.status, 'succeeded');
  assert.equal(plot.after, 'AbortError');
  assert.ok(plot.events.length > 0);
  assert.deepEqual(plot.events, (await sdk.agents.history(plot.result.id)).items);
  const svg = await readVersion(sdk, plot.result.tasks[0].result.version_id, [csv.id]);
  for (const label of ['A · 12', 'B · 24']) assert.ok(svg.includes('<title>' + label + '</title>'));

  // A fresh ceremony for the same account must invalidate the raw request's
  // original CSRF binding. No cookie is copied between browser contexts.
  const current = await page.evaluate(async () => {
    await window.ferae.auth.logout();
    return (await window.ferae.auth.login()).user.id;
  });
  assert.equal(current, user.id);
  await assert.rejects(inspect(), /SESSION_CHANGED/);
}

async function marketplaceExample({ page, user }, plugins) {
  const writes = [];
  const observe = request => {
    const path = new URL(request.url()).pathname;
    if (!['GET', 'OPTIONS'].includes(request.method()) && path.startsWith('/api/v1/plugin')) writes.push(path);
  };
  page.on('request', observe);
  try {
    await assert.rejects(page.evaluate(async () => {
      const { marketplace } = await import('/examples.js');
      await marketplace(crypto.randomUUID());
    }), /请核对当前账号/);
    assert.deepEqual(writes, []);
    if (!plugins) {
      const disabled = await page.evaluate(async id => {
        const { marketplace } = await import('/examples.js');
        try { await marketplace(id); }
        catch (error) { return { status: error.status, code: error.code }; }
      }, user.id);
      assert.deepEqual(disabled, { status: 409, code: 'plugins_disabled' });
      assert.deepEqual(writes, []);
      return;
    }
    const [preview, info, listing] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/api/v1/plugin-catalog/brand/preview')),
      page.waitForResponse(r => r.request().method() === 'GET' && r.url().endsWith('/compatibility')),
      page.evaluate(async id => {
        const { marketplace } = await import('/examples.js');
        const { review, selected, admin, lifetime } = await marketplace(id);
        const audit = await admin.review(review.pkg.id);
        lifetime.abort();
        const after = await admin.stage(review.pkg.id).then(() => null, error => error.name);
        return { selected, audit, after, installed: (await window.ferae.pluginAdmin().list()).items.length };
      }, user.id),
    ]);
    assert.equal(preview.status(), 201);
    const { id, source, ecosystem, entry, version, sha256 } = listing.selected;
    assert.equal(id, 'brand');
    assert.equal(source, 'local');
    assert.equal(ecosystem, 'agent-skill');
    assert.equal(entry, 'skill:skills/brand-guidelines');
    assert.equal(version, process.env.FERAE_TEST_BRAND_ARCHIVE ? '719bc4d770751e89b8937629f83a2f87bcdef070' : '1');
    assert.deepEqual(preview.request().postDataJSON(), { sha256,
      expected: { source, ecosystem, entry, version, repo: null, commit: null } });
    const pkg = await preview.json();
    assert.partialDeepStrictEqual(pkg.source, { id, source, version, sha256 });
    assert.deepEqual(pkg.model.skills.map(s => s.name), ['brand-guidelines']);
    assert.equal(new URL(info.url()).pathname, '/api/v1/plugin-packages/' + pkg.id + '/compatibility');
    assert.equal(info.status(), 200);
    assert.partialDeepStrictEqual(listing.audit, {
      pkg: { id: pkg.id, digest: pkg.digest }, compatibility: { level: 'direct', permissions: ['skill brand-guidelines'] },
      sources: [{ id, source, ecosystem, entry, version, sha256 }],
    });
    assert.equal(listing.after, 'AbortError');
    assert.equal(listing.installed, 0);
    assert.deepEqual(writes, ['/api/v1/plugin-catalog/brand/preview']);
  } finally { page.off('request', observe); }
}

export async function checkPublicExamples({ account, project, group, api, plugins }) {
  const { page, browser, connection } = account;
  await graphExample(account);
  await marketplaceExample(account, plugins);
  if (!plugins) await checkBooks(account, project);
  await withWorkspaceMember(browser, page, connection, async (member, userId) => {
    const reportId = group.tasks.find(task => task.key === 'a4').result.version_id;
    const inspect = () => member.evaluate(async ({ projectId, groupId, reportId }) => {
      const project = window.ferae.project(projectId);
      const denied = error => error.status;
      const version = await project.version(reportId).catch(denied);
      return { group: await project.agents.show(groupId).catch(denied),
        version: version?.id, privateReceipt: version?.run_id, denied: typeof version === 'number' ? version : null };
    }, { projectId: project, reportId, groupId: group.id });
    const before = await inspect();
    assert.equal(before.group, 404);
    assert.equal(before.denied, 404);
    await api('projects/' + project + '/members', 'POST', { user_id: userId, role: 'editor' });
    const accessible = await inspect();
    assert.equal(accessible.group, 404);
    assert.equal(accessible.version, reportId);
    assert.equal(accessible.privateReceipt, null);
    const afterRevocation = await checkNote(account, project, member, userId);
    await api('projects/' + project + '/members/' + userId, 'DELETE');
    await afterRevocation();
    const revoked = await inspect();
    assert.equal(revoked.group, 404);
    assert.equal(revoked.denied, 404);
  });
}
