import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyPackage } from '../plugins/platform-legacy-package.js';
import { fixture } from '../domain/database.js';
import { client } from '../agents/platform-client.js';

test('re-importing an HTML package derives a plan exactly once without activating new privileges', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { app, db, owner } = await fixture(t);
  const { stage, request, enable } = client(app, owner);
  const { zip } = await legacyPackage();
  const { pkg, staged, path } = await stage(zip);
  const { id: project } = await request('POST', 'projects', { title: 'HTML plugin', visibility: 'private' }, 201);
  const options = () => request('GET', 'projects/' + project + '/agent-options');
  const inspect = () => request('GET', 'plugin-packages/' + pkg.id);
  const installation = async () =>
    (await db.query('SELECT * FROM plugin_installations WHERE id=$1', [staged.id])).rows[0];
  // Reproduce the original normalizer output in the disposable schema. It recognized
  // the domain manifest but unconditionally reported scripts as unsupported.
  const legacy = { ...structuredClone(pkg.model), description: 'previously reviewed description' };
  delete legacy.execution;
  legacy.unsupported.push({ kind: 'scripts', path: 'scripts/csv_summary.py', reason: 'requires_runner' });
  await db.query('UPDATE plugin_packages SET model=$1 WHERE id=$2', [legacy, pkg.id]);
  const active = await enable(path, { version: staged.version, skills: [], domain: true });
  assert.equal(active.state, 'enabled');
  const before = await installation();
  assert.deepEqual((await inspect()).model, legacy);
  const visible = await options();
  assert.deepEqual((await inspect()).model, legacy);

  // Two simultaneous previews fill the import pool. Replay once a slot is free.
  const imports = await Promise.all([stage(zip), stage(zip)]);
  imports.push(await stage(zip));
  for (const copy of imports) {
    assert.equal(copy.pkg.id, pkg.id);
    assert.equal(copy.pkg.digest, pkg.digest);
    assert.deepEqual(copy.pkg.files, pkg.files);
    assert.equal(copy.staged.id, staged.id);
    assert.deepEqual(copy.pkg.model.execution, pkg.model.execution);
    assert.equal(copy.pkg.model.execution.tools[0].name, 'csv_summary');
  }
  assert.deepEqual((await inspect()).model, { ...pkg.model, description: legacy.description });
  assert.deepEqual(await installation(), before);
  assert.deepEqual(await options(), visible);
  assert.equal(before.permissions.frontend, undefined);
  assert.equal(before.permissions.execution, undefined);
  assert.equal((await db.query('SELECT id FROM plugin_packages')).rowCount, 1);
  assert.equal((await db.query('SELECT id FROM research_jobs')).rowCount, 0);
});
