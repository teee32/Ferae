import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import Ajv from 'ajv';
import formats from 'ajv-formats';
import { bounds } from './openapi-bounds.mjs';
import { packClient } from '../pack-client.mjs';

const run = promisify(execFile);
import { previousRelease as commit } from './previous-release.mjs';
const json = async file => JSON.parse(await readFile(file, 'utf8'));

// Compile the previous SDK without a current SDK or a checkout in its
// resolver path. The original npm lock is also our package integrity pin.
export async function previousConsumer(root) {
  const tar = join(root,'baseline.tar');
  const prior = join(root,'baseline');
  await mkdir(prior);
  await run('git',['--no-replace-objects','archive','--output',tar,commit,'sdk/client','examples/acceptance']);
  await run('tar',['-xf',tar,'-C',prior]);
  const source = join(prior,'sdk','client');
  const cwd = join(prior,'examples','acceptance');
  await run('npm',['ci','--no-fund','--no-audit','--prefer-offline'],{cwd:source});
  await run('npm',['run','build'],{cwd:source});
  const packed = await packClient(source,root);
  const lock = await json(join(cwd,'package-lock.json'));
  assert.equal(lock.packages['node_modules/@ferae/client'].integrity,packed.integrity);
  await copyFile(join(root,packed.filename),join(cwd,'ferae-client.tgz'));
  await rm(join(prior,'sdk'),{recursive:true});
  console.log('Previous unchanged client',commit,packed.integrity);
  return cwd;
}

// Run the old self-contained browser module from the same integrity-checked
// tarball as the independent app. Compile before creating the disposable DB.
export async function previousReader() {
  const root = await mkdtemp(join(tmpdir(), 'ferae-reader-'));
  let createFeraeClient;
  try {
    const cwd = await previousConsumer(root);
    await run('tar', ['-xzf', join(cwd, 'ferae-client.tgz'), '-C', root,
      'package/dist/browser.js', 'package/package.json']);
    ({ createFeraeClient } = await import(pathToFileURL(join(root, 'package/dist/browser.js'))));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const { stdout } = await run('git', ['--no-replace-objects', 'show', commit + ':docs/openapi.json'],
    { maxBuffer: 32 * 1024 * 1024 });
  const old = JSON.parse(stdout);
  const schema = old.paths['/api/v1/agent-groups/{id}'].get.responses[200].content['application/json'].schema;
  assert.equal(schema.properties.tasks.items.additionalProperties, false);
  bounds(schema);
  const validate = formats(new Ajv({ strict: false })).compile(schema);
  return async function check(lab, session, user, group, detailed) {
    const baseUrl = 'http://127.0.0.1:' + lab.port;
    const client = createFeraeClient({ baseUrl, fetch: request => {
      // Attach the actual authenticated session to this disposable server only.
      assert.equal(new URL(request.url).origin, baseUrl);
      assert.equal(request.method, 'GET');
      request.headers.set('origin', process.env.PUBLIC_ORIGIN);
      request.headers.set('cookie', Object.entries(session.cookies).map(pair => pair.join('=')).join('; '));
      return fetch(request, { redirect: 'error' });
    } });
    try {
      assert.ok(!('memory' in client));
      assert.equal((await client.auth.me()).user.id, user);
      assert.equal((await client.capabilities()).memory.available, true);
      const agents = client.project(lab.project_id).agents;
      const snapshot = await agents.show(group.id);
      assert.equal(snapshot.status, 'succeeded');
      assert.equal(snapshot.tasks.length, 2);
      assert.ok(validate(snapshot));
      assert.ok(snapshot.tasks.every(t => !('memory' in t)));
      assert.ok(detailed.tasks.some(t => t.memory?.mode === 'selected'));
      assert.ok(detailed.tasks.some(t => t.memory?.mode === 'off'));
      assert.ok(!validate(detailed));
      assert.ok(validate.errors.some(e => e.keyword === 'additionalProperties' && e.params.additionalProperty === 'memory'));
      for (const { key, result, run_id } of group.tasks) {
        const node = snapshot.tasks.find(t => t.key === key);
        assert.equal(node.run_id, run_id);
        assert.deepEqual(node.result, result);
        assert.ok(!Object.hasOwn(node, 'memory'));
      }
      assert.ok((await agents.history(group.id)).items.length > 0);
      console.log('Prior SDK and strict response schema accepted the group. Selections were opt-in');
    } finally { client.close(); }
  };
}
