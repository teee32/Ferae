import { build } from 'esbuild';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// TypeScript only emits declarations for .ts inputs. Preserve the public
// generated files also when this package is built outside the Ferae checkout.
for (const path of await readdir('src', { recursive: true })) {
  if (!path.endsWith('.d.ts')) continue;
  await mkdir(dirname(join('dist', path)), { recursive: true });
  await copyFile(join('src', path), join('dist', path));
}
await build({
  entryPoints: { browser: 'src/index.ts', 'hash-worker': 'src/hash-worker.ts' },
  outdir: 'dist', platform: 'browser', target: 'es2023', format: 'esm',
  bundle: true, minify: true, legalComments: 'inline',
});
const { packages } = JSON.parse(await readFile('package-lock.json', 'utf8'));
const notices = [];
for (const [dir, pkg] of Object.entries(packages)) {
  if (!dir || pkg.dev) continue;
  const name = dir.split('node_modules/').at(-1);
  const file = (await readdir(dir)).find(entry => /^licen[cs]e(\.(md|txt))?$/i.test(entry));
  if (!file) throw new Error('Missing license for ' + name);
  notices.push(name + '@' + pkg.version + '\n' + (await readFile(join(dir, file), 'utf8')).trim());
}
await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n') + '\n');
