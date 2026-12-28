// Run in a disposable PostgreSQL database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connectReading } from '../../domain-sdk/reading.js';
import { fixture } from './database.js';
import { editWithVi } from './native.js';

test('two SDK clients preserve pins through correction, a fresh login and package removal', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { owner, member, app, db, workspace, login } = await fixture(t, async () => {
    const { projectExecutors } = await import('../../server/handoff/domains.js');
    return { executors: projectExecutors() };
  });
  const native = process.env.FERAE_DOMAIN_EDITOR_TESTS === '1';
  const origin = new URL(owner.origin);
  // native-project sends its own origin header, so listen on the disposable test origin.
  if (native) assert.ok(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname) && origin.port);
  const api = await app.listen({ host: '127.0.0.1', port: native ? Number(origin.port) : 0 }) + '/api/v1';
  const project = await app.inject({
    method: 'POST', url: '/api/v1/projects', headers: owner, payload: { title: '观察记录', visibility: 'private' },
  });
  assert.equal(project.statusCode, 201, project.body);
  const project_id = project.json().id;
  const editor = (await db.query("SELECT id FROM users WHERE workspace_id=$1 AND role='member'", [workspace])).rows[0].id;
  const members = '/api/v1/projects/' + project_id + '/members';
  const access = await app.inject({ method: 'POST', url: members, headers: owner, payload: { user_id: editor, role: 'editor' } });
  assert.equal(access.statusCode, 200, access.body);
  const plotting = connectReading({ api, project_id, headers: owner });
  const notes = connectReading({ api, project_id, headers: member });
  type Client = typeof plotting;
  type Version = Awaited<ReturnType<Client['version']>>;
  const pin = (v: Version) => ({ artifact_id: v.artifact_id, version_id: v.id });
  const read = async (sdk: Client, id: string) => new TextDecoder().decode(await sdk.download(id));
  const tools = (await plotting.catalog()).items;
  async function run(sdk: Client, name: string, kind: string, inputs: Version[], base?: Version) {
    const binding = tools.find(t => t.tool === name);
    assert.ok(binding);
    const run = await sdk.run(binding, { kind, base, input_version_ids: inputs.map(v => v.id) });
    const states = await Array.fromAsync(sdk.subscribe(run.id, '', AbortSignal.timeout(30000)));
    const end = states.at(-1)!;
    assert.equal(end.status, 'succeeded', end.error_code ?? name);
    const output = await sdk.version(end.result!.version_id);
    assert.equal(output.artifact_id, end.result!.artifact_id);
    assert.equal(output.run_id, run.id);
    assert.equal(output.parent_id, base?.id ?? null);
    if (base) assert.equal(output.artifact_id, base.artifact_id);
    assert.deepEqual(output.input_version_ids, inputs.map(v => v.id));
    return output;
  }
  const csv = await plotting.save({ kind: 'csv' }, 'item,count\nA,15\nB,25');
  const chart = await run(plotting, 'plot_csv', 'svg', [csv]);
  const draft = await notes.save({ kind: 'draft' }, '# 观察');
  const note = await run(notes, 'markdown_note', 'markdown', [draft, csv, chart]);
  const original = await read(notes, note.id);
  for (const v of [csv, chart]) {
    const path = '/api/v1/artifact-versions/' + v.id;
    assert.ok(original.includes(v.artifact_id) && original.includes('](' + origin.origin + path + ')'));
    const response = await app.inject({ url: path, headers: member });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().id, v.id);
  }
  assert.ok(!original.includes('#view='));
  // Previously saved Markdown remains byte-for-byte intact, including historical links.
  const historical = '[CSV](#view=workspace&mode=shelf&project=' + project_id + '&locator=' +
    encodeURIComponent(JSON.stringify({ module: 'handoff', version: csv.id, artifact: csv.artifact_id })) + ')';
  const legacy = await notes.save({ kind: 'markdown', input_version_ids: [csv.id] }, historical);
  const annotation = await notes.commit(note, original + '\n手工补充。');
  assert.equal(annotation.parent_id, note.id);
  assert.deepEqual(annotation.input_version_ids, [draft.id, csv.id, chart.id]);
  let returned: Version | undefined;
  if (native) {
    const workflows = await app.inject({ url: '/api/v1/projects/' + project_id + '/workflows', headers: owner });
    assert.equal(workflows.statusCode, 200, workflows.body);
    assert.ok(workflows.json().tools.some((item: { tool: string }) => item.tool === 'chart.plot'));
    returned = await notes.version(await editWithVi(member, project_id, annotation));
    assert.equal(returned.artifact_id, annotation.artifact_id);
    assert.equal(returned.parent_id, annotation.id);
    assert.deepEqual(returned.input_version_ids, annotation.input_version_ids);
    await assert.rejects(notes.commit(annotation, 'stale'), { code: 'version_conflict' });

    const path = '/api/v1/artifacts/' + returned.artifact_id;
    const context = await app.inject({ url: path + '/edit-context', headers: owner });
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().version_id, returned.id);
    const guard = await app.inject({ method: 'POST', url: path + '/edit-boundaries', headers: owner,
      payload: { version_id: returned.id, kind: 'file', object_id: 'file' } });
    assert.equal(guard.statusCode, 200, guard.body);
    const binding = tools.find(t => t.tool === 'markdown_note')!;
    const action = await notes.run(binding, { kind: 'markdown', base: returned, input_version_ids: [draft.id, csv.id, chart.id] });
    const result = (await Array.fromAsync(notes.subscribe(action.id, '', AbortSignal.timeout(30000)))).at(-1)!;
    assert.equal(result.error_code, 'edit_blocked');
    assert.equal((await app.inject({ url: path, headers: owner })).json().id, returned.id);
  }
  const first = await notes.saveHandoff({ ...await notes.handoff(), decisions: '初版', selected: [pin(chart)] });
  const corrected = await plotting.commit(csv, 'item,count\nA,15\nB,35');
  assert.equal(corrected.artifact_id, csv.artifact_id);
  assert.notEqual(corrected.id, csv.id);
  assert.equal(csv.parent_id, null);
  assert.equal(csv.run_id, null);
  assert.equal(corrected.run_id, null);
  assert.equal(corrected.parent_id, csv.id);
  assert.deepEqual(corrected.input_version_ids, []);
  const updated = await run(plotting, 'plot_csv', 'svg', [corrected], chart);
  assert.notEqual(updated.id, chart.id);
  assert.notEqual(updated.run_id, chart.run_id);
  assert.equal(updated.artifact_id, chart.artifact_id);
  assert.equal(updated.parent_id, chart.id);
  assert.deepEqual((await notes.handoff()).selected, [pin(chart)]);
  const saved = await notes.saveHandoff({ ...first, decisions: '使用更正后的读数', todos: '核对单位',
    selected: [pin(updated), ...(returned ? [pin(returned)] : [])], suggestions: ['待确认的建议'] });
  assert.deepEqual(await notes.handoff(first.version), first);
  await assert.rejects(notes.handoff(0), { code: 'invalid_version' });
  await assert.rejects(notes.handoff(saved.version + 1), { code: 'handoff_not_found' });
  await assert.rejects(notes.saveHandoff(first), { code: 'version_conflict' });

  await db.query('DELETE FROM sessions WHERE user_id=$1', [editor]);
  await assert.rejects(notes.handoff(), { status: 401 });
  const freshHeaders = await login(editor);
  const fresh = connectReading({ api, project_id, headers: freshHeaders });
  const thread = await fresh.newThread('继续项目');
  const resumed = await fresh.resume(thread.id);
  assert.deepEqual(resumed, saved);
  if (returned) {
    const selected = resumed.selected.find(item => item.artifact_id === note.artifact_id)!;
    assert.equal(selected.version_id, returned.id);
    const content = await read(fresh, selected.version_id);
    assert.ok([csv.id, chart.id, '手工补充。', 'Native edit'].every(value => content.includes(value)));
  }
  const chartPin = resumed.selected.find(item => item.artifact_id === chart.artifact_id)!;
  const chosen = await fresh.version(chartPin.version_id);
  assert.equal(chosen.artifact_id, chartPin.artifact_id);
  assert.match(await read(fresh, chosen.input_version_ids[0]), /B,35/);
  assert.match(await read(fresh, chosen.id), /B · 35/);

  const previous = process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
  t.after(() => {
    if (previous === undefined) delete process.env.FERAE_DISABLED_DOMAIN_PACKAGES;
    else process.env.FERAE_DISABLED_DOMAIN_PACKAGES = previous;
  });
  process.env.FERAE_DISABLED_DOMAIN_PACKAGES = 'csv-charts';
  assert.deepEqual((await fresh.catalog()).items.map(t => t.tool), ['markdown_note']);
  await assert.rejects(run(fresh, 'plot_csv', 'svg', [csv]), { code: 'tool_unavailable' });
  assert.match(await read(fresh, csv.id), /B,25/);
  assert.match(await read(fresh, chart.id), /B · 25/);
  assert.equal(await read(fresh, note.id), original);
  // Both the graph and the bytes must survive a login change and package
  // removal. Include every input, not just the visible head of each artifact.
  const history = [csv, chart, draft, note, annotation, corrected, updated, ...(returned ? [returned] : [])];
  for (const version of history) {
    assert.deepEqual(await fresh.version(version.id), version);
    const bytes = Buffer.from(await fresh.download(version.id));
    assert.equal(bytes.byteLength, version.byte_size);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), version.sha256);
    if (version.run_id) {
      const run = await fresh.task(version.run_id);
      assert.deepEqual(run.result, pin(version));
      assert.deepEqual(run.input.input_version_ids, version.input_version_ids);
    }
  }
  assert.deepEqual((await fresh.version(note.id)).input_version_ids, [draft.id, csv.id, chart.id]);
  assert.equal(await read(fresh, legacy.id), historical);
  assert.deepEqual((await fresh.version(legacy.id)).input_version_ids, [csv.id]);
  assert.equal(await read(fresh, annotation.id), original + '\n手工补充。');
  const historicalInputs = (await fresh.version(annotation.id)).input_version_ids;
  assert.match(await read(fresh, historicalInputs[2]), /B · 25/);
  const another = await run(fresh, 'markdown_note', 'markdown', [draft, corrected, updated]);
  assert.ok((await read(fresh, another.id)).includes(updated.id));
  const revoke = await app.inject({ method: 'DELETE', url: members + '/' + editor, headers: owner });
  assert.equal(revoke.statusCode, 200, revoke.body);
  if (returned) await assert.rejects(fresh.download(returned.id), { status: 404 });
  await assert.rejects(fresh.download(chart.id), { status: 404 });
  // Test the content route directly as well. SDK downloads first read metadata,
  // which by itself would not prove that a saved byte URL was revoked.
  for (const version of history) {
    const response = await app.inject({
      url: '/api/v1/artifact-versions/' + version.id + '/content', headers: freshHeaders,
    });
    assert.equal(response.statusCode, 404);
    if (version.run_id) await assert.rejects(fresh.task(version.run_id), { status: 404 });
  }
  await assert.rejects(run(fresh, 'markdown_note', 'markdown', [draft, corrected, updated]), { status: 404 });
  await assert.rejects(fresh.handoff(), { status: 404 });
  await assert.rejects(fresh.handoff(first.version), { status: 404 });
  await assert.rejects(fresh.resume(thread.id), { status: 404 });
  assert.equal(await read(plotting, note.id), original);
});
