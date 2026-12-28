import { build } from 'esbuild';
import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { clientOrigin } from '../../lib/settings.mjs';

const root = new URL('.', import.meta.url);
const input = name => new URL(name, root);
const output = name => new URL('dist/' + name, root);
const origin = process.env.FERAE_BEAM_ORIGIN ? clientOrigin(process.env.FERAE_BEAM_ORIGIN) : '';
await mkdir(output(''), { recursive: true });
await build({
  entryPoints: [fileURLToPath(input('app.ts'))],
  outfile: fileURLToPath(output('app.js')),
  bundle: true, format: 'esm', platform: 'browser', target: 'es2023',
});
const page = (await readFile(input('index.html'), 'utf8'))
  .replace('./app.ts', './app.js').replace('name="ferae-origin" content=""', 'name="ferae-origin" content="' + origin + '"');
await writeFile(output('index.html'), page);
await copyFile(input('beam.css'), output('beam.css'));
