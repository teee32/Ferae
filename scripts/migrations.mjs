#!/usr/bin/env node
// Operates on the checkout only. No config, credentials or database required.
import { execFileSync } from 'node:child_process';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { migrationDirectory, migrationName, nextNumber, readMigrationPlan } from '../server/migration-plan.ts';

const [action, description, ...rest] = process.argv.slice(2);
if (rest.length || !['new', 'check', 'register'].includes(action) || (action === 'new') !== (description !== undefined))
  throw new Error('Usage: node scripts/migrations.mjs check | new <short-description> | register');

const { migrations, registry } = await readMigrationPlan(migrationDirectory, action === 'register' ? 'register' : 'check');
const last = migrations.at(-1);
if (action === 'new') {
  const name = nextNumber(last.name) + '-' + description + '.sql';
  if (!migrationName.test(name)) throw new Error('Use a short lower-case description such as document-preferences.');
  await writeFile(join(migrationDirectory, name), '-- ' + description + '\n', { flag: 'wx' });
  console.log('Edit server/migrations/' + name + ' then run npm run migrations:register.');
} else if (action === 'register') {
  // All earlier hashes are already verified. Never re-hash a changed release.
  registry[last.name] = last.hash;
  const target = join(migrationDirectory, 'registry.json');
  await writeFile(target + '.tmp', JSON.stringify(registry, null, 2) + '\n', { flag: 'wx' });
  await rename(target + '.tmp', target);
  console.log('Registered', last.name, last.hash);
} else {
  // In CI, also protect everything added since the initial snapshot. A
  // coordinated edit of SQL and registry cannot hide a rewrite or deletion.
  const base = process.env.FERAE_MIGRATION_BASE_SHA;
  if (base && !/^0{40}$/u.test(base)) {
    if (!/^[0-9a-f]{40}$/u.test(base)) throw new Error('FERAE_MIGRATION_BASE_SHA must be a full commit ID.');
    const changed = execFileSync('git', ['--no-replace-objects', 'diff', '--no-ext-diff', '--no-renames',
      '--name-only', '--diff-filter=a', base, '--', 'server/migrations/*.sql'],
    { cwd: join(migrationDirectory, '../..'), encoding: 'utf8' });
    if (changed) throw new Error('Previously committed migrations changed:\n' + changed);
  }
  console.log('Verified', migrations.length, 'migrations through', last.name, 'and the workflow compatibility fragment.');
}
