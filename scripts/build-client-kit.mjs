#!/usr/bin/env node
// No server files, repo metadata or user runtime directories belong in this kit.
import assert from 'node:assert/strict';
import { packClient } from './pack-client.mjs';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) throw Error('Usage: npm run client:kit -- NEW_DIRECTORY');
const here = fileURLToPath(new URL('../', import.meta.url));
const requested = resolve(process.argv[2]);
const output = await mkdtemp(requested + '.staging-');
try {
  await assemble();
  await mkdir(requested, { mode: 0o700 });
  await rename(output, requested);
  console.log('Ferae client kit', requested, 'SHA256SUMS sha256', await hash(join(requested, 'SHA256SUMS')));
} finally {
  await rm(output, { recursive: true, force: true });
}

async function hash(path) { return createHash('sha256').update(await readFile(path)).digest('hex'); }
async function assemble() {
  const manifest = new Set();
  const source = file => join(here, file);
  const json = async file => JSON.parse(await readFile(source(file), 'utf8'));
  const client = await json('sdk/client/package.json');
  const api = await json('docs/openapi.json');
  const events = await json('docs/api/events.json');
  const bench = await json('workbench/openapi.json');
  assert.equal(api.info.version, events.ferae.version);
  assert.equal(bench.info.version, events.workbench.version);
  assert.equal(await hash(source('sdk/client/src/generated-api.d.ts')), await hash(source('sdk/client/dist/generated-api.d.ts')),
    'Rebuild @ferae/client to include the latest contract before packaging');

  // Reject symlinks and existing output directories. Only the named static files
  // and inspected npm contents are shipped, even if a developer has local drafts.
  async function copy(name) {
    assert((await lstat(source(name))).isFile(), 'Expected a public file ' + name);
    await mkdir(dirname(join(output, name)), { recursive: true });
    await copyFile(source(name), join(output, name), constants.COPYFILE_EXCL);
    manifest.add(name);
  }
  async function emit(name, data) {
    await mkdir(dirname(join(output, name)), { recursive: true });
    await writeFile(join(output, name), data, { flag: 'wx' });
    manifest.add(name);
  }
  for (const name of ['LICENSE', 'NOTICE']) {
    const path = source('sdk/client/' + name);
    assert((await lstat(path)).isFile());
    await emit(name, await readFile(path));
  }
  const guides = [
    'README', 'quick-start', 'concepts', 'architecture', 'authentication', 'permissions',
    'vault-and-credentials', 'projects', 'uploads', 'reading', 'search', 'conversations',
    'agents', 'workflows', 'research', 'extensions', 'extension-host', 'events-and-streaming',
    'errors', 'compatibility', 'sdk', 'testing', 'AI-INTEGRATION', 'memory', 'memory-changes', 'upgrade-1.0.1',
  ];
  for (const name of guides) await copy('docs/frontend/' + name + '.md');
  for (const name of ['README.md', 'operations.md', 'fields.md', 'requests.md', 'error-codes.md', 'events.json'])
    await copy('docs/api/' + name);
  for (const name of ['docs/sdk/README.md', 'docs/plugins/README.md', 'docs/openapi.json', 'workbench/openapi.json'])
    await copy(name);
  const packages = [];
  for (const [folder, expected, entry] of [
    ['sdk/client', '@ferae/client', 'dist/browser.js'],
    ['sdk/extension-host', '@ferae/extension-host', 'dist/index.js'],
    ['examples/browser', '@ferae/browser-examples', 'public/app.js'],
  ]) {
    const pkg = await packClient(source(folder), output);
    assert.equal(pkg.name, expected);
    const metadata = await json(folder + '/package.json');
    assert.equal(metadata.license, 'Apache-2.0');
    assert.equal(metadata.repository.directory, folder);
    for (const name of ['LICENSE', 'NOTICE']) {
      assert(pkg.files.some(f => f.path === name), 'Missing distribution file ' + name);
      assert.equal(await hash(source(folder + '/' + name)), await hash(join(output, name)));
    }
    assert(pkg.files.some(f => f.path === entry), 'Missing ' + entry);
    for (const { path } of pkg.files) {
      if (expected === '@ferae/browser-examples') await copy(folder + '/' + path);
    }
    manifest.add(pkg.filename);
    packages.push({ name: pkg.name, version: pkg.version, file: pkg.filename, integrity: pkg.integrity });
  }
  // The portable Linux editor and version clients require only Node 24 and
  // the public Zod validation library. Do not distribute an installation tree.
  const zod = (await json('package-lock.json')).packages['node_modules/zod'];
  assert.match(zod.integrity, /^sha512-/u);
  assert(!zod.dependencies && !zod.link);
  const tool = { name: '@ferae/cli-examples', version: client.version };
  const dependencies = { zod: zod.version };
  await emit('cli/package.json', JSON.stringify({
    ...tool, private: true, type: 'module', engines: { node: '>=24' },
    scripts: { test: 'node --test scripts/native-client.test.mjs' }, dependencies,
  }, null, 2) + '\n');
  await emit('cli/package-lock.json', JSON.stringify({
    ...tool, lockfileVersion: 3, requires: true, packages: {
      '': { ...tool, dependencies, engines: { node: '>=24' } }, 'node_modules/zod': zod,
    },
  }, null, 2) + '\n');
  for (const name of ['work-client.mjs', 'handoff-client.mjs', 'chart-demo.sh', 'chart-handoff.mjs', 'rc-client.mjs',
    'native-artifacts.ts', 'native-files.mjs', 'native-client.test.mjs', 'native-project.mjs', 'native-vim.mjs']) {
    const file = 'scripts/' + name;
    assert((await lstat(source(file))).isFile());
    const code = await readFile(source(file), 'utf8');
    assert(!code.includes('../server/') && !code.includes('src/v2/'), 'Nonportable client ' + file);
    await emit('cli/' + file, code);
  }
  await copy('docs/sdk/native-cli.md');
  // The independent acceptance app is deliberately installed from a plain
  // directory. Its lock must refer to the exact SDK in this release.
  const acceptance = 'examples/acceptance/';
  const lock = await json(acceptance + 'package-lock.json');
  assert.equal(lock.packages['node_modules/@ferae/client'].integrity, packages[0].integrity,
    'Rebuild the client and run npm run consumer:lock before creating a new kit');
  for (const name of ['README.md', 'acceptance.zh-CN.md', 'package.json', 'package-lock.json',
    '.gitignore', 'serve.mjs', 'qa.mjs', 'checks.mjs', 'public/app.css', 'public/index.html',
    'public/main.js', 'public/reader.js', 'public/research.js']) await copy(acceptance + name);
  // The independently written notebook uses only the public browser SDK.
  // Never include its local test data, screenshots or installed dependencies.
  const notebook = 'examples/memory-notebook/';
  const notebookLock = await json(notebook + 'package-lock.json');
  assert.equal(notebookLock.packages['node_modules/@ferae/client'].integrity, packages[0].integrity,
    'Rebuild the client and run npm run consumer:lock before creating a new kit');
  for (const name of ['README.md', 'package.json', 'package-lock.json', '.gitignore', 'serve.mjs',
    'public/index.html', 'public/notebook.js', 'public/theme.css']) await copy(notebook + name);
  for (const name of ['verify', 'harness', 'identity', 'projects', 'review', 'scopes', 'sharing', 'jobs',
    'fixtures', 'chat', 'threads', 'compact', 'nodes', 'shared-model', 'semantic', 'revoke', 'tools',
    'experience', 'evidence', 'expiry', 'final']) await copy(notebook + 'tests/' + name + '.mjs');
  await emit('manifest.json', JSON.stringify({
    product: 'Ferae', sdk: client.version, contracts: { ferae: api.info.version, workbench: bench.info.version }, packages,
  }, null, 2) + '\n');
  await emit('README.md', [
    '# Ferae 客户端开发包', '',
    '[开发者指南](docs/frontend/README.md) · [AI 编程代理接入说明](docs/frontend/AI-INTEGRATION.md) · [公开契约](docs/api/README.md)', '',
    '发行许可见 [LICENSE](LICENSE)，归属及第三方声明见 [NOTICE](NOTICE) 和各包内的依赖声明。', '',
    '先从可信渠道取得服务与客户端的 origin 和登录方式。核对发行摘要，在本目录执行 `sha256sum -c SHA256SUMS`。', '',
    '在独立应用中仅安装本地客户端即可。将下行的相对路径改为该文件的实际位置。', '',
    '```sh', 'npm install ./' + packages[0].file, '```', '',
    '若要直接运行完整接入示例，请按[浏览器示例](examples/browser/README.md)同时安装客户端与示例压缩包。扩展界面宿主按需单独安装。', '',
    '[独立消费验收](examples/acceptance/README.md)使用空实例验证注册、恢复、协作和审批。将主 SDK 压缩包按其说明另存为 ferae-client.tgz。', '',
    '[可选长期记忆](docs/frontend/memory.md)提供账号级偏好、来源与撤销示例。升级已有客户端时先看[客户端升级](docs/frontend/upgrade-1.0.1.md)。', '',
    '[双用户记忆示例](examples/memory-notebook/README.md)可以独立运行，附共享撤回、任务经验、出处和使用回执等浏览器测试。', '',
    '[原生编辑器和命令行](docs/sdk/native-cli.md)放在 `cli/`，Linux 或 macOS 下用 Node 24 独立运行。', '',
    '本包不含服务进程、账号、测试凭据或应用私有数据。维护命令仅适用于服务的源码检出。', '',
  ].join('\n'));

  // Catch public links that accidentally lead back into the private checkout.
  for (const name of manifest) {
    if (!name.endsWith('.md')) continue;
    const body = (await readFile(join(output, name), 'utf8')).replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
    for (const [, link] of body.replace(/`[^`\n]*`/g, '').matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(link)) continue;
      const file = relative(output, resolve(output, dirname(name), decodeURIComponent(link.split(/[?#]/)[0])));
      assert(manifest.has(file), name + ' links outside kit: ' + link);
    }
  }
  const sums = [];
  for (const name of [...manifest].sort()) sums.push(await hash(join(output, name)) + '  ' + name);
  await emit('SHA256SUMS', sums.join('\n') + '\n');
}
