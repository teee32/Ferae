// Explicit opt-in only. All six inputs are pinned data files. The optional
// download fetches declarations, never servers, commands or plugin code.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { connectPluginAdmin } from '../../domain-sdk/plugin-admin.js';
import { digest } from '../../server/research/text.js';
import { fixture } from '../domain/database.js';
import { outboundEnvironment } from './platform-marketplace-probe.mjs';

const samples = [
  ['opencode', 'anomalyco/opencode', '3df3d3eeea8bd253dc0e0d7a69d86b2604573ac4', '.opencode/opencode.jsonc',
    'c1c4e3544716f4ee4fa58e88a04001a7fc2d3a55e3cbdbe7457333da6171ec86', 0, /没有可导入/],
  ['beep', 'beep-effect/beep-effect', 'e3f1684ce4fde3993964f41f7cf843f7364c35ed', 'opencode.jsonc',
    '09b6047ce9bb9e630c20455ec4a3df4552251c0edddd4744b1e1381673d2df30', 1, /OAuth/],
  ['racing', 'racedirector/iracing-data-api', '5043689c61be4a355fc30772244f0badb4cfd1f9', 'opencode.jsonc',
    'af099a51fed3768e529270dfcef8a46958117e890e6fc2122893ffa5c9f7ebfa', 0, /已禁用/],
  ['kronk', 'ardanlabs/kronk', '2f07da1915f6f9d36f2bb0761aafa9bcae9ab986', '.agents/default/opencode/opencode.jsonc',
    'fb8825e64f76a14aa7f8b57d1f4ab994e5682280f3ea4d082e2d09a463d27324', 0, /静态 HTTPS/],
  ['libris', 'PlagueHO/libris-maleficarum', '3722a8c83ba454b6f32f139f1b25f9f34d206c59', '.opencode/opencode.jsonc',
    'ffd2d25221cbe6731432f5a6ba94c833cf25e6a792d7b562ea7011aa48736e90', 7, /npx/],
  ['zure', 'Zure/az-infra-harness', 'dcce37ab101a0d87a9bf5930e6dc9217412147db', 'opencode.json',
    'ad63f1368bca0e4105662cef53eb47e98dc206168dea91640da51d6c3dba09fb', 1, /宿主权限/],
];

async function declaration([id, repo, sha, file, expected]) {
  const path = join(process.env.FERAE_OPENCODE_CACHE ?? 'work/opencode-samples', id, basename(file));
  const bytes = await readFile(path).catch(async error => {
    if (error.code !== 'ENOENT' || process.env.FERAE_OPENCODE_FETCH !== '1') throw error;
    const { stdout } = await promisify(execFile)('curl', [
      '--disable', '--proto', '=https', '--fail', '--silent', '--show-error', '--max-time', '20', '--max-filesize', '1048576',
      'https://raw.githubusercontent.com/' + repo + '/' + sha + '/' + file,
    ], { env: outboundEnvironment(), encoding: 'buffer', maxBuffer: 1024 ** 2 });
    return stdout;
  });
  assert.equal(digest(bytes), expected);
  return bytes;
}

test('six locked OpenCode declarations pass through Ferae without running commands or granting host permissions', async t => {
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  const root = await mkdtemp('work/opencode-import-');
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.DATA_DIR = join(root, 'data');
  delete process.env.TOOL_ALLOWED_ORIGINS;
  delete process.env.TOOL_ALLOWED_PRIVATE_ORIGINS;
  const { app, owner, member, db } = await fixture(t);
  const api = await app.listen({ host: '127.0.0.1', port: 0 }) + '/api/v1';
  const admin = connectPluginAdmin({ api, headers: owner });
  const visitor = connectPluginAdmin({ api, headers: member });
  const sources = [];
  for (const item of samples) {
    const [id, title, version, file, sha256] = item;
    const path = join(id, basename(file));
    await mkdir(join(root, id));
    await writeFile(join(root, path), await declaration(item), { mode: 0o600 });
    sources.push({ source: 'local', id, title, version, path, ecosystem: 'opencode', sha256 });
  }
  const catalog = join(root, 'catalog.json');
  await writeFile(catalog, JSON.stringify({ schema_version: 1, sources }));
  process.env.FERAE_PLUGIN_CATALOG_FILE = join(process.cwd(), catalog);
  const { items } = await admin.catalog({ ecosystem: 'opencode' });
  assert.equal(items.length, samples.length);
  await assert.rejects(visitor.preview(items[0]), { status: 403 });
  await assert.rejects(admin.preview({ ...items[0], sha256: '0'.repeat(64) }), { status: 409 });
  const file = new File(['/* api_key=synthetic-literal */ {"mcp":{}}'], 'opencode.jsonc');
  await assert.rejects(admin.upload(file), { status: 422 });
  assert.equal((await db.query('SELECT * FROM plugin_packages')).rowCount, 0);

  for (const [id, , version, path, hash, count, message] of samples) await t.test(id, async () => {
    const row = items.find(r => r.id === id);
    const pkg = await admin.preview(row);
    assert.equal(pkg.source.sha256, hash);
    assert.equal(pkg.source.version, version);
    assert.equal(pkg.compatibility.ecosystem, 'opencode');
    assert.equal(pkg.compatibility.level, count ? 'partial' : 'unsupported');
    assert.equal(pkg.compatibility.permissions.length, count);
    assert.ok(pkg.compatibility.permissions.every(p => p.startsWith('https ')));
    assert.match(pkg.compatibility.diagnostics.join('\n'), message);
    assert.equal(pkg.model.tool_servers.length, count);
    assert.equal(pkg.model.execution, undefined);
    assert.deepEqual(pkg.model.skills, []);
    assert.deepEqual(pkg.files.map(f => f.path), ['.claude-plugin/plugin.json']);
    assert.ok(pkg.model.description.includes(hash));
    assert.equal((await admin.preview(row)).id, pkg.id);
    const bytes = await readFile(join(root, id, basename(path)));
    assert.equal((await admin.upload(new File([bytes], basename(path)))).id, pkg.id);
    const stored = await readFile(join(root, 'data', 'plugins', pkg.digest, pkg.files[0].sha256), 'utf8');
    assert.doesNotMatch(stored, /npx|allow|\.env|localhost|~\/|_comment|references|permission/i);
    if (!count) return;
    const draft = await admin.stage(pkg.id);
    assert.deepEqual(draft.permissions, {});
    assert.deepEqual(draft.tools, []);
    if (id === 'zure') {
      const server = 'microsoft-learn';
      const grant = () => admin.grant(draft.id, { version: draft.version, skills: [],
        servers: { [server]: { enabled: true, tools: [] } } });
      await assert.rejects(grant(), { status: 403 });
      process.env.TOOL_ALLOWED_ORIGINS = 'https://learn.microsoft.com';
      const pending = await grant();
      assert.equal(pending.state, 'approved');
      assert.deepEqual(pending.tools, []);
      assert.deepEqual(pending.permissions.servers[server].tools, []);
      await admin.remove(draft.id, pending.version);
      delete process.env.TOOL_ALLOWED_ORIGINS;
    } else await admin.remove(draft.id, draft.version);
  });
  assert.equal((await db.query('SELECT * FROM plugin_packages')).rowCount, samples.length);
  assert.equal((await db.query('SELECT * FROM plugin_installations WHERE state=$1', ['enabled'])).rowCount, 0);
});
