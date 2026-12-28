#!/usr/bin/env node
// Materialize a private client project. Never copy an entire working tree or
// recursively include any directory that may contain credentials or results.
import { packClient } from '../scripts/pack-client.mjs';
import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.argv.length !== 3) throw Error('Usage: node examples/export.mjs NEW_DIRECTORY');
const root = fileURLToPath(new URL('../', import.meta.url));
const sdk = join(root, 'sdk/client');
const destination = resolve(process.argv[2]);
const modules = {
  'public-types': '', 'browser-client': '',
  reading: '/reading', client: '/client', harness: '/harness', engineering: '/engineering',
  science: '/protocol/science/compare-evidence', 'science-types': '/protocol/science/types',
};
const files = [
  'tsconfig.json', 'standalone.test.ts', 'project-session.ts',
  'lib/beam-provider.ts', 'lib/model-settings.ts', 'lib/settings.mjs',
  'agent-harness/client.ts', 'agent-harness/remote.ts',
  'beam-study/agent.ts', 'beam-study/run.ts', 'beam-study/web/README.md',
  'beam-study/web/app.ts', 'beam-study/web/beam.css', 'beam-study/web/build.mjs', 'beam-study/web/index.html',
  'evidence-comparison/run.ts', 'evidence-comparison/tsconfig.json',
  'evidence-comparison/planck.md', 'evidence-comparison/shoes.md',
  'external-agents/authorize.ts', 'external-agents/chart.ts',
  'linux-agent/run.ts', 'linux-agent/tsconfig.json', 'visual-workflow/run.ts',
];
for (const file of ['index.js', 'index.d.ts', 'generated-api.d.ts', 'domain/engineering.js', 'protocol/science/compare-evidence.js'])
  await access(join(sdk, 'dist', file)).catch(() => { throw Error('Build the public SDK first: npm --prefix sdk/client run build'); });

// Refuse any existing path, including a symlink or a project with local work.
await mkdir(destination, { mode: 0o700 });
for (const source of [...files.map(name => 'examples/' + name), 'scripts/work-client.mjs', 'examples/standalone.md']) {
  const name = source === 'examples/standalone.md' ? 'README.md' : source.replace('agent-harness/remote.ts', 'agent-harness/run.ts');
  const target = join(destination, name);
  await mkdir(dirname(target), { recursive: true });
  if (source === 'examples/standalone.md') {
    const readme = await readFile(join(root, source), 'utf8');
    await writeFile(target, readme.replace('(./beam-study/', '(./examples/beam-study/'), { flag: 'wx' });
    continue;
  }
  if (!/\.(?:ts|mjs)$/.test(source)) {
    await copyFile(join(root, source), target);
    continue;
  }
  const content = (await readFile(join(root, source), 'utf8')).replace(
    /(from\s+['"])(?:\.\.\/)+domain-sdk\/([\w-]+)\.js(['"])/g,
    (_, before, entry, after) => {
      if (!Object.hasOwn(modules, entry)) throw Error('Unmapped public SDK entry ' + entry);
      return before + '@ferae/client' + modules[entry] + after;
    },
  );
  if (/(?:domain-sdk|sdk\/client\/src|\.\.\/(?:server|scripts))\//.test(content))
    throw Error('Repository-only reference in ' + source);
  await writeFile(target, content, { flag: 'wx' });
}
const artifact = await packClient(sdk, destination);
if (artifact.name !== '@ferae/client') throw Error('Expected the public Ferae client package');
const manifest = {
  name: 'ferae-independent-examples', version: '1.0.0', type: 'module', private: true,
  engines: { node: '>=24' },
  scripts: {
    typecheck: 'tsc -p examples/tsconfig.json',
    test: 'node --import tsx --test examples/standalone.test.ts',
    'build:beam': 'node examples/beam-study/web/build.mjs',
  },
  dependencies: {
    '@ferae/client': 'file:./' + artifact.filename,
    '@modelcontextprotocol/client': '2.6.0', 'openapi-fetch': '0.17.0', zod: '4.6.7',
  },
  devDependencies: { '@types/node': '24.12.2', esbuild: '0.28.2', tsx: '4.23.15', typescript: '5.9.3' },
};
await writeFile(join(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
await writeFile(join(destination, '.gitignore'), 'node_modules/\nwork/\n*.token\n.env*\ndist/\n');
console.log(JSON.stringify({ destination, package: artifact.filename, integrity: artifact.integrity }));
