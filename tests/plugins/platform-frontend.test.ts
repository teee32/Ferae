import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from '../domain/database.js';
import { archive } from '../../domain-sdk/dev/package.js';
import { connectReading } from '../../domain-sdk/reading.js';
import { client, until } from '../agents/platform-client.js';

test('Ferae broker pins the reviewed worker, grant, project, task and contributed versions', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const inFlight = new Map<string, AbortSignal>();
  const cancelled = new Set<string>();
  const release = Promise.withResolvers<void>();
  let block = false;
  const { app, owner, member, db } = await fixture(t, async () => {
    const executors = (await import('../../server/handoff/domains.js')).projectExecutors();
    const chart = executors.find(e => e.tool === 'plot_csv')!;
    const submit = chart.submit;
    const cancel = chart.cancel;
    chart.cancel = async handle => {
      cancelled.add(handle.run_id);
      return cancel(handle);
    };
    chart.submit = async req => {
      const report = await submit(req);
      if (block) { inFlight.set(req.run_id, req.signal); await release.promise; }
      return report;
    };
    return { executors };
  });
  t.after(() => release.resolve());
  const { request, stage, enable } = client(app, owner);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const { id: project } = await request('POST', 'projects', { title: 'Data', visibility: 'private' }, 201);
  const sdk = connectReading({ api, project_id: project, headers: owner });
  const other = await request('POST', 'projects', { title: 'Another project' }, 201);
  const foreign = await connectReading({ api, project_id: other.id, headers: owner }).save({ kind: 'csv' }, Buffer.from('x,y\n1,2'), randomUUID());
  async function open(name: string, tools: string[]) {
    const { pkg, staged, path } = await stage((await archive('domain-sdk/examples/isolated-' + name)).zip);
    const sha256 = pkg.files.find((f: { path: string }) => f.path === pkg.model.domain.frontend).sha256;
    const declaration = { version: staged.version, skills: [], domain: true };
    const grant = { ...declaration, frontend: { sha256, tools } };
    await request('PUT', path + '/grant', { ...declaration, frontend: { sha256: '0'.repeat(64), tools } }, 422);
    await request('PUT', path + '/grant', { ...declaration, frontend: { sha256, tools: ['foreign'] } }, 422);
    const installation = await enable(path, grant);
    const entry = 'projects/' + project + '/' + path + '/frontend';
    await client(app, member).request('GET', entry, undefined, 404);
    const ui = await request('GET', entry);
    assert.ok(ui.source.length > 0);
    assert.equal(ui.can_write, true);
    const pin = { id: staged.id, package_id: pkg.id, grant_revision: installation.grant_revision, sha256 };
    assert.deepEqual(await request('GET', entry + '/status'), pin);
    assert.deepEqual(await request('GET', entry + '/status?access=1'), { ...pin, can_write: true });
    const upper = 'projects/' + project.toUpperCase() + '/plugins/' + staged.id.toUpperCase() + '/frontend';
    assert.deepEqual(await request('GET', upper + '/status'), pin);
    await request('POST', upper + '/invoke', { ...pin, id: staged.id.toUpperCase(), package_id: pkg.id.toUpperCase(),
      request: { op: 'read', version_id: foreign.id.toUpperCase() } }, 404);
    const invoke = (call: object, status = 200, key = randomUUID()) => request('POST', entry + '/invoke',
      { ...pin, request: call }, status, { 'idempotency-key': key });
    await request('POST', entry + '/invoke', { ...pin, sha256: '0'.repeat(64), request: { op: 'read', version_id: foreign.id } }, 409);
    await invoke({ op: 'read', version_id: foreign.id }, 404);
    return { entry, path, installation, invoke };
  }
  const csv = await open('csv', ['plot_csv']);
  const writing = await open('writing', []);
  // A read-only project membership can outlive edit access to the same project.
  // The old identity stays usable for reads. Current write access is a separate check.
  const peer = client(app, member).request;
  const user_id = (await peer('GET', 'auth/me')).user.id;
  const members = 'projects/' + project + '/members';
  await request('POST', members, { user_id, role: 'editor' });
  const stable = await peer('GET', writing.entry + '/status');
  assert.deepEqual(await peer('GET', writing.entry + '/status?access=1'), { ...stable, can_write: true });
  await request('POST', members, { user_id, role: 'viewer' });
  assert.equal((await peer('GET', writing.entry)).can_write, false);
  assert.deepEqual(await peer('GET', writing.entry + '/status'), stable);
  assert.deepEqual(await peer('GET', writing.entry + '/status?access=1'), { ...stable, can_write: false });
  await request('DELETE', members + '/' + user_id);
  await peer('GET', writing.entry + '/status?access=1', undefined, 404);
  const data = { op: 'save', kind: 'csv', text: 'x,y\n1,2\n2,3\n3,9\n', input_version_ids: [], base_id: null };
  const key = randomUUID();
  const { version: source } = await csv.invoke(data, 200, key);
  assert.equal((await csv.invoke(data, 200, key)).version.id, source.id);
  await csv.invoke({ ...data, text: 'replaced' }, 409, key);
  assert.equal((await csv.invoke({ op: 'read', version_id: source.id.toUpperCase() })).version.id, source.id);
  await writing.invoke({ op: 'read', version_id: source.id }, 403);
  const plot = { op: 'run', tool: 'plot_csv', version: '1', environment: 'local', kind: 'svg', base_id: null, input_version_ids: [source.id] };
  await writing.invoke(plot, 403);
  await csv.invoke({ ...plot, input_version_ids: [foreign.id] }, 404);
  const wait = (run: string) => until(() => csv.invoke({ op: 'task', run_id: run }), r => ['succeeded','failed'].includes(r.run.status));
  const { run } = await csv.invoke(plot);
  await writing.invoke({ op: 'task', run_id: run.id }, 403);
  const { run: done } = await wait(run.id);
  assert.equal(done.status, 'succeeded', done.error_code);
  const chart = done.result.version_id;
  const image = await writing.invoke({ op: 'read', version_id: chart });
  assert.match(image.text, /<svg/);
  const { version: report } = await writing.invoke({ op: 'save', kind: 'markdown', base_id: null,
    input_version_ids: [chart], text: '# Analysis\n\nChart ' + chart });
  const changed = await csv.invoke({ ...data, text: 'x,y\n1,20\n2,3\n3,2\n', base_id: source.id });
  const rerun = await csv.invoke({ ...plot, input_version_ids: [changed.version.id] });
  const { run: second } = await wait(rerun.run.id);
  assert.notEqual(second.result.version_id, chart);
  assert.notEqual((await sdk.version(chart)).sha256, (await sdk.version(second.result.version_id)).sha256);
  block = true;
  const revoked = await csv.invoke(plot);
  const signal = async (id: string) => (await until(async () => inFlight.get(id), value => !!value))!;
  const first = await signal(revoked.run.id);
  // Another process can revoke the project role without touching this worker.
  // Reject any late bytes, abort the live work and deliver a durable cancel.
  const ownerId = (await request('GET', 'auth/me')).user.id;
  await db.query("UPDATE users SET role='viewer' WHERE id=$1", [ownerId]);
  try {
    await until(async () => first.aborted && cancelled.has(revoked.run.id), Boolean);
    const denied = await sdk.task(revoked.run.id);
    assert.equal(denied.status, 'failed');
    assert.equal(denied.error_code, 'access_changed');
  } finally {
    await db.query("UPDATE users SET role='owner' WHERE id=$1", [ownerId]);
  }
  const late = await csv.invoke(plot);
  const secondSignal = await signal(late.run.id);
  await request('POST', csv.path + '/disable', { version: csv.installation.version });
  assert.ok(secondSignal.aborted, 'same-process deactivation stops the active executor');
  await until(async () => cancelled.has(late.run.id), Boolean);
  release.resolve();
  assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [revoked.run.id])).rowCount, 0);
  await request('GET', csv.entry + '/status', undefined, 409);
  await csv.invoke(plot, 409);
  await csv.invoke({ op: 'read', version_id: source.id }, 409);
  const stopped = await until(() => sdk.task(late.run.id), r => r.status === 'failed');
  assert.equal(stopped.error_code, 'plugin_not_enabled');
  assert.equal((await db.query('SELECT id FROM work_versions WHERE run_id=$1 AND sealed_at IS NOT NULL', [late.run.id])).rowCount, 0);
  assert.deepEqual((await sdk.version(report.id)).input_version_ids, [chart]);
  assert.equal(Buffer.from(await sdk.download(chart)).toString(), image.text);
  assert.match(Buffer.from(await sdk.download(report.id)).toString(), new RegExp(chart));
});
