import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { archivePlugin } from '../../dev/package.ts';

// Developer command for these reviewed sources only. Neither an import
// adapter nor an install hook. It accepts no external entry or build configuration.
const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out?.endsWith('.zip')) throw new Error('Specify --out FILE.zip');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const dir = import.meta.dirname;
const license = '../../examples/isolated-budget/UPSTREAM-LICENSE.txt';
const expected = [
  ['upstream/types.ts', '7596ebecc185801f548666b8a823119e3bcc2ff9f5defd4bbdd4ad9d2c32e7ac'],
  ['upstream/lib/calculations.ts', '8d471e39094e1cb40a073644ddd5e9cfbe9936682ae120bf2b4fc9378c7544ed'],
  [license, '0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a'],
];
for (const [path, digest] of expected) {
  if (sha(await readFile(join(dir, path))) !== digest) throw new Error('Upstream identity changed: ' + path);
}
const result = await build({
  absWorkingDir: dir, entryPoints: ['worker.ts'], outfile: 'worker.js',
  platform: 'browser', format: 'iife', globalName: 'Scenario', target: 'es2022',
  bundle: true, write: false, metafile: true, sourcemap: false, minify: false, legalComments: 'inline',
});
const chunks = Object.values(result.metafile.outputs);
if (result.outputFiles.length !== 1 || chunks.length !== 1 || chunks[0].imports.length ||
    result.outputFiles[0].contents.byteLength > 512 * 1024) {
  throw new Error('Expected one self-contained worker within 512 KiB');
}
const worker = result.outputFiles[0].contents;
const temp = await mkdtemp(join(tmpdir(), 'ferae-scenario-'));
try {
  await mkdir(join(temp, 'ui'));
  const path = 'ui/main.js';
  await writeFile(join(temp, path), worker);
  for (const name of ['plugin.json', 'NOTICE.txt', 'UPSTREAM-LICENSE.txt']) {
    const bytes = await readFile(join(dir, name === 'UPSTREAM-LICENSE.txt' ? license : name));
    await writeFile(join(temp, name), bytes);
  }
  const { zip, files, model } = await archivePlugin(temp);
  if (model.domain?.frontend !== path || files.size !== 4) throw new Error('Unexpected archive contents');
  await writeFile(values.out, zip, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ name: model.name, version: model.version, sha256: sha(zip), worker: sha(files.get(path)) }));
} finally {
  await rm(temp, { recursive: true, force: true });
}
