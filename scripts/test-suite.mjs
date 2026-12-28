#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { testFiles } from './test-files.mjs';

const [, , suite, option] = process.argv;
const suites = testFiles();
assert(Object.hasOwn(suites, suite), 'Select server, domain or workbench');
assert(!option || option === '--list');
const paths = suites[suite];
if (option === '--list') {
  console.log(paths.join('\n'));
} else {
  console.log('Running', paths.length, suite, 'test files');
  const preload = suite === 'workbench' ? [] : ['--import', './scripts/env-test.mjs'];
  const child = spawnSync(process.execPath, [...preload, '--import', 'tsx', '--test', '--test-concurrency=1', ...paths],
    { stdio: 'inherit' });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}
