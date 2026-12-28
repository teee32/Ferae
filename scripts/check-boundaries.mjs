#!/usr/bin/env node
// Keep the production and client packages independently consumable. Docker
// and the standalone kit also build them with their counterpart absent.
import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = async path => JSON.parse(await readFile(resolve(root, path), 'utf8'));
const ui = /^(?:@mantine\/|@vitejs\/|react(?:-dom)?(?:\/|$)|vue(?:\/|$)|electron(?:-|$)|vite$)/;
const server = await json('package.json');
const cli = server.scripts;
assert.equal(server.name, 'ferae');
assert.equal(cli.build, 'node scripts/build-server.mjs --native');
assert.equal(cli.start, 'node dist-server/index.js');
for (const key of ['prebuild', 'postbuild', 'dev:web', 'build:web', 'test:e2e'])
  assert(!Object.hasOwn(cli, key), 'Review backend build entry point: ' + key);
const config = await json('tsconfig.server.json');
assert.deepEqual(config.include, ['server/**/*.ts']);
assert.equal(config.compilerOptions.rootDir, 'server');
assert.equal(config.compilerOptions.outDir, 'dist-server');
assert(!config.compilerOptions.paths, 'No path aliases to sibling applications');

let total = 0;
async function inspect(folder, pkg, isServer) {
  const home = resolve(root, folder);
  const allowed = { ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies };
  for (const dep of Object.keys(allowed)) {
    assert(!ui.test(dep), 'Unexpected application framework dependency: ' + dep);
    if (isServer) assert(!dep.startsWith('@ferae/'), 'Backend package requires its own public SDK');
    assert(!/^(file|link|workspace):/.test(allowed[dep]), 'Unpublished directory dependency: ' + dep);
  }
  async function walk(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.name === 'node_modules') continue;
      assert(!entry.isSymbolicLink(), 'Source link in ' + relative(root, path));
      if (entry.isDirectory()) { await walk(path); continue; }
      if (!/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/.test(entry.name)) continue;
      const src = await readFile(path, 'utf8');
      const file = relative(root, path);
      assert(!/\.[jt]sx$/.test(file), 'Unexpected product component: ' + file);
      for (const { fileName } of ts.preProcessFile(src, true, true).importedFiles) {
        const label = file + ' -> ' + fileName;
        if (fileName.startsWith('.')) {
          assert(resolve(dirname(path), fileName).startsWith(home + sep), 'Import outside package: ' + label);
        } else if (isBuiltin(fileName)) {
          assert(isServer, 'Browser SDK needs a Node polyfill: ' + label);
        } else {
          const dep = fileName.split('/').slice(0, fileName.startsWith('@') ? 2 : 1).join('/');
          if (!Object.hasOwn(allowed, dep)) {
            // Ambient type packages (e.g. @types/mdast) may only supply
            // erased imports, never JavaScript executed by the server.
            const syntax = ts.createSourceFile(file, src, ts.ScriptTarget.Latest);
            const typeOnly = syntax.statements.some(s => ts.isImportDeclaration(s) &&
              s.importClause?.isTypeOnly && s.moduleSpecifier.text === fileName);
            assert(typeOnly && Object.hasOwn(pkg.devDependencies, '@types/' + dep),
              'Undeclared runtime dependency: ' + label);
          }
        }
      }
      total++;
    }
  }
  await walk(home);
}
await inspect('server', server, true);
for (const pkg of ['sdk/client', 'sdk/extension-host']) {
  await inspect(pkg + '/src', await json(pkg + '/package.json'), false);
}
for (const file of [
  'scripts/build-server.mjs', 'scripts/build-rust.mjs', 'scripts/copy-server-assets.mjs',
  'scripts/collect-rust-licenses.mjs', 'scripts/release.mjs', 'scripts/pack-runtime.mjs', 'Dockerfile',
]) {
  const text = await readFile(resolve(root, file), 'utf8');
  assert(!/(?:src\/v2|sdk\/client|examples\/browser|dist-web|build:web|vite build|electron-builder)/u.test(text),
    'Production build reaches into a client in ' + file);
}
console.log('Checked independent server and SDK imports in', total, 'source files.');
