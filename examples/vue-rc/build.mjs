// Developer-side build of this reviewed example only. Never evaluate plugin
// build scripts, external configs, or package lifecycle hooks during installation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { archivePlugin } from '../../domain-sdk/dev/package.ts';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out?.endsWith('.zip')) throw new Error('Specify --out PATH.zip');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const dir = import.meta.dirname;
const licenses = [];
for (const name of ['runtime-core', 'reactivity', 'shared']) {
  const folder = join(dir, 'node_modules/@vue', name);
  const pkg = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8'));
  assert.equal(pkg.name, '@vue/' + name);
  assert.equal(pkg.version, '3.5.48');
  assert.equal(pkg.license, 'MIT');
  const license = await readFile(join(folder, 'LICENSE'));
  assert.equal(sha(license), '1bb85cc9b13b81ef41c81c51866172fc345e0503c86726a6755b796590b70175');
  licenses.push(license);
}

const result = await build({
  absWorkingDir: dir, entryPoints: ['worker.ts'], outfile: 'worker.js',
  platform: 'browser', format: 'iife', globalName: 'RC', target: 'es2022',
  bundle: true, write: false, metafile: true, sourcemap: false, minify: false, legalComments: 'inline',
  define: {
    'process.env.NODE_ENV': '"production"',
    __VUE_OPTIONS_API__: 'false', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
  },
});
const chunks = Object.values(result.metafile.outputs);
if (result.outputFiles.length !== 1 || chunks.length !== 1 || chunks[0].imports.length ||
    result.outputFiles[0].contents.byteLength > 512 * 1024) {
  throw new Error('Expected one self-contained worker within 512 KiB');
}
const worker = result.outputFiles[0].contents;
const temp = await mkdtemp(join(tmpdir(), 'vue-rc-'));
try {
  await mkdir(join(temp, 'ui'));
  const path = 'ui/main.js';
  await writeFile(join(temp, path), worker);
  await writeFile(join(temp, 'UPSTREAM-LICENSE.txt'), licenses[0]);
  for (const file of ['NOTICE.txt', 'plugin.json']) await writeFile(join(temp, file), await readFile(join(dir, file)));
  const { zip, files, model } = await archivePlugin(temp);
  assert.deepEqual([...files.keys()].sort(), ['NOTICE.txt', 'UPSTREAM-LICENSE.txt', 'plugin.json', path]);
  assert.equal(model.domain?.frontend, path);
  await writeFile(values.out, zip, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ name: model.name, worker: sha(files.get(path)), bytes: files.get(path).length, sha256: sha(zip) }));
} finally {
  await rm(temp, { recursive: true, force: true });
}
