import assert from 'node:assert/strict';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { action, correctPlan, expectStale, reviewPaused, snapshot } from './platform-planner-correction.mjs';

const task = (group, key) => group.tasks.find(t => t.key === key);
export async function waitForGroup(view, project, id, status, timeout, cancelledTour = false) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const group = await snapshot(view, project, id);
    if (cancelledTour) assert.equal(task(group, 'a6').status, 'cancelled');
    const failed = group.tasks.find(t => !(cancelledTour && t.key === 'a6') && ['failed', 'unknown', 'cancelled'].includes(t.status));
    if (failed) throw new Error(failed.key + ' error_code=' + (failed.error_code ?? failed.status));
    if (group.status === status) return group;
    if (group.status !== 'running') throw new Error('Expected ' + status + ', received ' + group.status);
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + status);
}

// Diagnostics contain public operation metadata only. Never snapshot raw model
// prompts, submitted credentials or the contents of the test passkey ceremony.
async function display(view, record, name, rows) {
  await view.evaluate(({ name, rows }) => {
    document.querySelector('h1').textContent = 'Ferae · ' + name;
    document.querySelector('pre').textContent = rows.join('\n\n');
  }, { name, rows });
  const main = view.locator('main');
  assert.ok(await main.evaluate(node => node.scrollHeight <= node.clientHeight + 1));
  await record.take(name, main);
}

async function compose(page, project, provider, csv, documentId, goal, selectRoles) {
  const path = '/api/v1/projects/' + project + '/agent-groups';
  const [post, group] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === path),
    page.evaluate(async ({ project, provider, csv, documentId, goal, selectRoles }) => {
      const { agents } = window.ferae.project(project);
      const { tools, models } = await agents.options();
      const selected = models.find(p => p.id === provider);
      if (!selected?.revision_id) throw Error('Missing authorized provider revision');
      function tool(key, name, goal, configuration) {
        const chosen = tools.find(t => t.tool === name && t.environment === 'local' && !t.installation_id);
        if (!chosen) throw Error('Unavailable tool ' + name);
        return { key, kind: 'tool', tool: name, version: chosen.version, environment: chosen.environment, goal, ...configuration };
      }
      const share = (...keys) => ({ depends_on: keys, share_from: keys });
      const model = { provider_id: provider, expected_provider_revision_id: selected.revision_id };
      const body = { mode: 'dynamic', goal, max_concurrency: 2, tasks: [{
        key: 'planner', kind: 'plan', goal, ...model, review_plan: true,
        plan_format: selectRoles ? 'select_roles' : 'json_schema',
        budget: { model_calls: 1, output_tokens: 480, wall_seconds: 120 },
      }], agents: [
        tool('a1', 'library.search', 'Qwen', { document_ids: [documentId] }),
        tool('a2', 'csv.stats', 'Compute Qwen latency statistics', { input_version_ids: [csv] }),
        tool('a3', 'plot_csv', 'Plot a Qwen latency chart', { input_version_ids: [csv], depends_on: ['a2'] }),
        tool('a4', 'research.report', 'Write a Qwen report', { approval: true, ...share('a1', 'a2', 'a3') }),
        { key: 'a5', kind: 'summary', goal: 'Verify the Qwen report', ...share('a2', 'a4') },
        ...(selectRoles ? [{ key: 'a6', kind: 'model', goal: 'Write a tourist guide', ...model }] : []),
      ] };
      return agents.start(body, crypto.randomUUID());
    }, { project, provider, csv, documentId, goal, selectRoles }),
  ]);
  assert.equal(post.status(), 202);
  const body = post.request().postDataJSON();
  assert.ok(group.id && group.project_id === project && group.mode === 'dynamic' && group.goal === goal);
  const lead = task(group, 'planner');
  assert.equal(lead.kind, 'plan');
  assert.equal(lead.goal, goal);
  assert.equal(lead.provider_id, provider);
  assert.equal(lead.plan_format, selectRoles ? 'select_roles' : 'json_schema');
  assert.equal(lead.review_plan, true);
  assert.deepEqual(body.tasks[0].budget, { model_calls: 1, output_tokens: 480, wall_seconds: 120 });
  assert.deepEqual(body.agents.map(a => [a.key, a.depends_on ?? [], a.share_from ?? []]), [
    ['a1', [], []], ['a2', [], []], ['a3', ['a2'], []],
    ['a4', ['a1', 'a2', 'a3'], ['a1', 'a2', 'a3']], ['a5', ['a2', 'a4'], ['a2', 'a4']],
    ...(selectRoles ? [['a6', [], []]] : []),
  ]);
  assert.equal(body.agents[0].goal, 'Qwen');
  assert.deepEqual(body.agents[0].document_ids, [documentId]);
  for (const role of body.agents.slice(1, 3)) assert.deepEqual(role.input_version_ids, [csv]);
  return group.id;
}

export async function runPlanner({ page, peer, project, provider, csv, documentId, goal, selectRoles, correct, record }) {
  const groupId = await compose(page, project, provider, csv, documentId, goal, selectRoles);
  const paused = await waitForGroup(page, project, groupId, 'paused', 120_000);
  const lead = task(paused, 'planner');
  assert.equal(lead.status, 'succeeded');
  assert.equal(lead.attempts, 1);
  assert.equal(lead.usage.model_calls, 1);
  let reviewed = { group: paused, cancelledTour: false };
  if (correct) reviewed = await correctPlan({ page, peer, paused });
  else {
    assert.deepEqual(paused.tasks.map(t => t.key).sort(), ['a1', 'a2', 'a3', 'a4', 'a5', 'planner']);
    await reviewPaused(page, paused);
  }
  const current = await reviewPaused(peer, reviewed.group);
  await display(peer, record, 'plan', current.tasks.map(t =>
    [t.key, t.status, t.kind, t.goal, t.depends_on, t.share_from].join(' · ')));
  const resumed = await action(peer, current, { action: 'resume' });
  assert.ok(!resumed.review_pending);
  const waiting = await waitForGroup(peer, project, groupId, 'waiting_approval', 60_000, reviewed.cancelledTour);
  assert.deepEqual(['a1', 'a2', 'a3', 'a4', 'a5'].map(key => task(waiting, key).status),
    ['succeeded', 'succeeded', 'succeeded', 'waiting_approval', 'pending']);
  for (const key of ['a4', 'a5']) assert.equal(task(waiting, key).attempts, 0);
  const updated = 'Reviewed Qwen latency report';
  const amended = await action(peer, waiting, { action: 'amend', task_key: 'a4', goal: updated });
  await expectStale(page, waiting, { action: 'approve', task_key: 'a4' });
  const role = task(await snapshot(peer, project, groupId), 'a4');
  assert.equal(role.status, 'waiting_approval');
  assert.equal(role.goal, updated);
  assert.equal(role.tool, 'research.report');
  assert.equal(role.version, '1');
  assert.equal(role.environment, 'local');
  assert.deepEqual(role.share_from, ['a1', 'a2', 'a3']);
  await display(peer, record, 'approval', [role.goal, role.tool, role.version, role.environment, role.share_from.join(', ')]);
  await action(peer, amended, { action: 'approve', task_key: 'a4' });
  const done = await waitForGroup(peer, project, groupId, reviewed.cancelledTour ? 'partial' : 'succeeded', 60_000, reviewed.cancelledTour);
  assert.ok(done.tasks.every(t => reviewed.cancelledTour && t.key === 'a6'
    ? t.status === 'cancelled' && t.attempts === 0 : t.status === 'succeeded' && t.attempts === 1));
  const reportId = task(done, 'a4').result.version_id;
  assert.ok(reportId && task(done, 'a5').result.text.includes(reportId));
  assert.equal(task(await snapshot(page, project, groupId), 'a5').status, 'succeeded');
  const timeline = tasks => tasks.map(t => [t.key, t.status, t.started_at, t.finished_at].join(' · '));
  await display(peer, record, 'timing', timeline(done.tasks));
  await display(peer, record, 'overlap', timeline([task(done, 'a1'), task(done, 'a2')]));
  return groupId;
}

export async function reviewReport({ page, peer, original, text, chartId, record }) {
  const staleText = text + '\n\nSecond reviewer: double-check the first measurement.\n';
  const revised = text + '\n\nReviewer: confirmed the chart and the mean of 13440.5 ms.\n';
  async function edit(view, draft) {
    const read = await view.evaluate(async ({ original, draft }) => {
      const project = window.ferae.project(original.project_id);
      const bytes = await project.download(original.id);
      const field = document.createElement('textarea');
      field.setAttribute('aria-label', 'Report');
      field.value = new TextDecoder().decode(bytes);
      document.body.appendChild(field);
      const text = field.value;
      field.value = draft;
      return text;
    }, { original, draft });
    assert.ok(read === text, 'The source is the exact report read by the verifier');
  }
  await edit(peer, staleText);
  await edit(page, revised);
  async function save(view, draft) {
    const [request, result] = await Promise.all([
      view.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/artifact-uploads'),
      view.evaluate(async original => {
        const project = window.ferae.project(original.project_id);
        try { return { version: await project.commit(original, document.querySelector('textarea').value, crypto.randomUUID()) }; }
        catch (error) { return { status: error.status, code: error.code }; }
      }, original),
    ]);
    const body = request.postDataJSON();
    assert.equal(body.project_id, original.project_id);
    assert.equal(body.artifact_id, original.artifact_id);
    assert.equal(body.expected_version_id, original.id);
    assert.deepEqual(body.input_version_ids, original.input_version_ids);
    assert.equal(body.byte_size, Buffer.byteLength(draft));
    return result;
  }
  const [completion, { version }] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'POST' &&
      /^\/api\/v1\/artifact-uploads\/[^/]+\/complete$/.test(new URL(r.url()).pathname)),
    save(page, revised),
  ]);
  assert.ok(version?.id);
  assert.equal(new URL(completion.url()).pathname, '/api/v1/artifact-uploads/' + version.id + '/complete');
  assert.equal((await completion.json()).id, version.id);
  await display(page, record, 'revision', [version.id, version.parent_id, ...version.input_version_ids]);
  const width = await page.evaluate(async ({ version, chartId }) => {
    if (!version.input_version_ids.includes(chartId)) throw Error('Unpinned chart');
    const data = await window.ferae.project(version.project_id).download(chartId);
    const image = new Image();
    const url = URL.createObjectURL(new Blob([data], { type: 'image/svg+xml' }));
    try {
      image.src = url;
      await image.decode();
      document.querySelector('main').appendChild(image);
      return image.naturalWidth;
    } finally { URL.revokeObjectURL(url); }
  }, { version, chartId });
  assert.ok(width > 0);
  await display(page, record, 'chart', [chartId]);
  assert.deepEqual(await save(peer, staleText), { status: 409, code: 'version_conflict' });
  const latest = await peer.evaluate(async original => {
    const project = window.ferae.project(original.project_id);
    const head = await project.head(original.artifact_id);
    const saved = new TextDecoder().decode(await project.download(head.id));
    const prior = new TextDecoder().decode(await project.download(head.parent_id));
    return { head, saved, prior };
  }, original);
  assert.equal(latest.head.id, version.id);
  assert.ok(latest.saved === revised && latest.prior === text, 'Original and current report remain readable');
  await display(peer, record, 'conflict', ['version_conflict', original.id, version.id]);
  const [message] = await Promise.all([
    peer.waitForEvent('dialog').then(async prompt => { await prompt.dismiss(); return prompt.message(); }),
    peer.evaluate(() => { if (window.confirm('Discard unsaved report?')) document.querySelector('textarea').value = ''; }),
  ]);
  assert.equal(message, 'Discard unsaved report?');
  assert.ok(await peer.getByRole('textbox').inputValue() === staleText);
  const [file] = await Promise.all([peer.waitForEvent('download'), peer.evaluate(() => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([document.querySelector('textarea').value], { type: 'text/markdown' }));
    link.download = 'review.md';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  })]);
  try {
    assert.match(file.suggestedFilename(), /\.md$/i);
    const bytes = await buffer(await file.createReadStream());
    assert.ok(bytes.equals(Buffer.from(staleText)), 'The downloaded Markdown must preserve the full unsaved draft');
  } finally { await file.delete(); }
  return { version, revised };
}
