#!/usr/bin/env node
// Compile only the code a frontend developer receives. All snippets on one
// page form a module. A clean install must not resolve private server types.
import assert from 'node:assert/strict';
import { packClient } from './pack-client.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'ferae-guides-'));
const execute = (command, args, cwd = directory) =>
  execFileSync(command, args, { cwd, stdio: 'inherit' });
const frontend = join(root, 'docs/frontend');
try {
  const packages = [];
  for (const folder of ['sdk/client', 'sdk/extension-host']) {
    const pkg = await packClient(join(root, folder), directory);
    assert(pkg.files.some(file => file.path === 'dist/index.d.ts'), 'Build ' + folder + ' first');
    packages.push('./' + pkg.filename);
  }
  await writeFile(join(directory, 'package.json'), '{"type":"module","private":true}');
  execute('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', ...packages]);
  let typescript = 0;
  let javascript = 0;
  for (const name of await readdir(frontend)) {
    if (!name.endsWith('.md')) continue;
    const contents = await readFile(join(frontend, name), 'utf8');
    for (const language of ['ts', 'js']) {
      const code = [...contents.matchAll(/^```(ts|js)\n([\s\S]*?)^```\s*$/gm)]
        .filter(([, lang]) => lang === language).map(([, , body]) => body);
      if (!code.length) continue;
      const file = name.slice(0, -3) + '.' + language;
      await writeFile(join(directory, file), code.join('\n'));
      if (language === 'js') {
        execute(process.execPath, ['--check', file]);
        javascript += code.length;
      } else typescript += code.length;
    }
  }
  assert(typescript && javascript, 'Expected TypeScript and JavaScript guides');
  await writeFile(join(directory, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      strict: true, target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext',
      types: [], noEmit: true, verbatimModuleSyntax: true,
    },
    include: ['*.ts'],
  }));
  execute(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--pretty', 'false']);
  console.log('Verified', typescript, 'TypeScript snippets and', javascript, 'JavaScript snippets against installed client packages.');
} finally {
  await rm(directory, { recursive: true, force: true });
}
