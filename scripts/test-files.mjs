import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { sep } from 'node:path';

// Adding a new service area does not require changing a glob in CI. Domain
// and Workbench run separately, with their own configuration and dependencies.
export function testFiles() {
  const suites = { server: [], domain: [], workbench: [] };
  const files = readdirSync('tests', { recursive: true, withFileTypes: true });
  for (const file of files) {
    if (!file.isFile() || !/\.test\.(ts|mjs)$/u.test(file.name)) continue;
    const path = file.parentPath.split(sep).join('/') + '/' + file.name;
    const folder = path.split('/')[1];
    const kind = folder === 'domain' || folder === 'workbench' ? folder : 'server';
    suites[kind].push(path);
  }
  for (const [name, paths] of Object.entries(suites)) {
    assert(paths.length, 'No tests discovered for ' + name);
    paths.sort();
  }
  return suites;
}
