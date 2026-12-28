import test from 'node:test';
import assert from 'node:assert/strict';
import { zipSync } from 'fflate';
import { fixture } from '../domain/database.js';
import { archive } from '../../domain-sdk/dev/package.js';
import { connectReading } from '../../domain-sdk/reading.js';

test('workspace review, upgrade and independent revocation for domain-only packages', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const { owner, member, app } = await fixture(t);
  const request = async (method: 'GET'|'POST'|'PUT', path: string, payload?: object, headers: Record<string, string> = owner, status = 200) => {
    const res = await app.inject({ method, url: '/api/v1/' + path, headers, payload });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  };
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  async function client(headers: Record<string, string>) {
    const { id } = await request('POST', 'projects', { title: 'My project' }, headers, 201);
    return connectReading({ api, project_id: id, headers });
  }
  const admin = await client(owner), reader = await client(member);
  async function activate(name: string, upgrade = false) {
    const source = await archive('domain-sdk/examples/' + name);
    const manifest = JSON.parse(source.files.get('plugin.json')!.toString());
    const zip = upgrade ? zipSync({
      ...Object.fromEntries(source.files),
      'skills/about/SKILL.md': Buffer.from('---\nname: about\ndescription: About this package\n---\nRead the manual.'),
      'plugin.json': Buffer.from(JSON.stringify({ ...manifest, version: '2.0.0' })),
    }) : source.zip;
    const payload = Buffer.concat([Buffer.from('--test\r\nContent-Disposition: form-data; name="file"; filename="package.zip"\r\nContent-Type: application/zip\r\n\r\n'), zip, Buffer.from('\r\n--test--\r\n')]);
    const pkg = await request('POST', 'plugin-packages', payload, { ...owner, 'content-type': 'multipart/form-data; boundary=test' }, 201);
    const staged = await request('POST', 'plugins', { package_id: pkg.id }, owner, 201);
    const base = 'plugins/' + staged.id;
    const grant = { version: staged.version, skills: [], domain: true };
    await request('PUT', base + '/grant', grant, member, 403);
    const ready = await request('PUT', base + '/grant', grant);
    await request('PUT', base + '/grant', grant, owner, 409);
    assert.ok(!(await admin.workspaceDomains()).some(item => item.id === staged.id));
    return request('POST', base + '/enable', { version: ready.version, catalog_digest: ready.catalog_digest });
  }
  const first = await activate('circuit');
  const notes = await activate('writing');
  const next = await activate('circuit', true);
  const installed = await reader.workspaceDomains();
  assert.deepEqual(installed, await admin.workspaceDomains());
  assert.deepEqual(installed.map(pkg => pkg.id), [next.id, notes.id]);
  assert.equal(installed[0].package_id, next.package_id);
  assert.equal(installed[0].domain.frontend, 'ui/index.html');
  await request('GET', 'plugins/' + first.id, undefined, member, 404);
  assert.deepEqual((await request('GET', 'plugins/' + next.id, undefined, member)).domain.inputs, ['text/x-spice']);
  const disabled = await request('POST', 'plugins/' + next.id + '/disable', { version: next.version });
  const list = await request('GET', 'plugins', undefined, member);
  assert.deepEqual(list.items.map((i: { id: string }) => i.id), [notes.id]);
  assert.equal(list.items[0].domain.schema_version, 1);
  assert.equal(list.items[0].domain.frontend, 'ui/index.html');
  const skill = await request('PUT', 'plugins/' + next.id + '/grant', { version: disabled.version, skills: ['about'] });
  const skillOnly = await request('POST', 'plugins/' + next.id + '/enable', { version: skill.version, catalog_digest: skill.catalog_digest });
  assert.deepEqual((await admin.workspaceDomains()).map(pkg => pkg.id), [notes.id]);
  assert.deepEqual(await reader.workspaceDomains(), await admin.workspaceDomains());
  const revoked = await request('PUT', 'plugins/' + notes.id + '/grant', { version: notes.version, skills: [] });
  await request('POST', 'plugins/' + notes.id + '/enable', {
    version: revoked.version, catalog_digest: revoked.catalog_digest,
  }, owner, 409);
  assert.deepEqual(await reader.workspaceDomains(), []);
  assert.deepEqual(await admin.workspaceDomains(), []);
  const remaining = (await request('GET', 'plugins', undefined, member)).items;
  assert.deepEqual(remaining.map((i: { id: string }) => i.id), [next.id]);
  assert.equal(remaining[0].domain, undefined);
  assert.equal(remaining[0].skills[0].name, 'about');
  await request('POST', 'plugins/' + next.id + '/disable', { version: skillOnly.version });
  assert.deepEqual((await request('GET', 'plugins', undefined, member)).items, []);
});
