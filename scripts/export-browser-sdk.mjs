// Build only the browser entry points and their TypeScript dependencies.
// The server, credentials, dev host and agent implementations stay in the checkout.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../sdk/client/src/', import.meta.url));
const entries = ['client', 'harness', 'reading', 'workflow-approval', 'engineering', 'agents', 'agent-types', 'platform/index'];
const [target, ...extra] = process.argv.slice(2);
if (!target || target.startsWith('-') || extra.length) {
  throw new Error('Usage: node scripts/export-browser-sdk.mjs EMPTY_DIRECTORY');
}
const out = resolve(target);
await mkdir(out, { recursive: true });
if ((await readdir(out)).length) throw new Error('Expected an empty directory: ' + out);

const program = ts.createProgram(entries.map(name => join(root, 'domain', name + '.ts')), {
  module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2023, rootDir: root,
  strict: true, types: [], declaration: true, noEmitOnError: true,
  lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts', 'lib.dom.asynciterable.d.ts'],
});
const files = new Map();
function add(filename, text) {
  const path = relative(root, filename).replaceAll('\\', '/');
  if (!/^domain\/(?:platform\/)?[\w.-]+\.(js|d\.ts)$/.test(path) && path !== 'generated-api.d.ts') {
    throw new Error('Unexpected browser dependency: ' + path);
  }
  files.set(path, text);
}
// Existing OpenAPI declarations are compiler inputs, never emitted by tsc.
for (const source of program.getSourceFiles()) {
  if (source.isDeclarationFile && !program.isSourceFileDefaultLibrary(source)) add(source.fileName, source.text);
}
const result = program.emit(undefined, add);
if (result.emitSkipped) {
  throw new Error(ts.formatDiagnostics(result.diagnostics, {
    getCurrentDirectory: () => root, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }));
}
const { version } = JSON.parse(await readFile(join(root, '../package.json'), 'utf8'));
const manifest = {
  name: '@ferae/client', version, private: true, type: 'module',
  exports: Object.fromEntries(entries.map(name => ['./' + name.replace('/index', ''), './domain/' + name + '.js'])),
};
files.set('package.json', JSON.stringify(manifest, null, 2) + '\n');
for (const [name, text] of files) {
  const file = join(out, name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text, { flag: 'wx' });
}
console.log('Exported ' + files.size + ' browser SDK files to ' + out);
