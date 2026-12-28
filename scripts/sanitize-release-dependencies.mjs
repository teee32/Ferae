import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const modules = process.argv[2];
if (!modules) throw new Error('Usage: node scripts/sanitize-release-dependencies.mjs <staged-node_modules>');

// DOMPurify's coverage build records the upstream build account in its counters.
for (const file of ['purify.cov.cjs.js', 'purify.cov.cjs.js.map']) {
  await rm(join(modules, 'dompurify', 'dist', file), { force: true });
}

// The stack fixture tests file basenames. Keep its Windows and POSIX path formats.
const stackFixture = join(modules, 'fastify-plugin', 'test', 'extractPluginName.test.js');
if (existsSync(stackFixture)) {
  const before = await readFile(stackFixture, 'utf8');
  const after = before
    .replace(/([A-Z]:[\\/]+Users[\\/]+)[^\\/\r\n]+(?=[\\/])/giu, '$1fixture')
    .replace(/(\/(?:home|Users)\/)[^/\r\n]+(?=\/)/gu, '$1fixture');
  if (after !== before) await writeFile(stackFixture, after);
}
