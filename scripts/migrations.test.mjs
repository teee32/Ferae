import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { migrationSql } from '../server/migration-compatibility.ts';
import { migrationDirectory, nextNumber, pendingMigrations, readMigrationPlan } from '../server/migration-plan.ts';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'ferae-migrations-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'server/migrations');
  await cp(migrationDirectory, directory, { recursive: true });
  const path = name => join(directory, name);
  const registry = path('registry.json');
  async function rewrite(name, sql) {
    const recorded = JSON.parse(await readFile(registry, 'utf8'));
    recorded[name] = createHash('sha256').update(sql).digest('hex');
    await writeFile(path(name), sql);
    await writeFile(registry, JSON.stringify(recorded, null, 2) + '\n');
  }
  return { root, directory, path, registry, rewrite };
}

test('every checked-out migration is verified, including the out-of-order workflow fragment', async () => {
  const { migrations, workflowPatch, registry } = await readMigrationPlan();
  assert.deepEqual(migrations.map(file => file.name), Object.keys(registry).filter(name => !name.includes('/')));
  const runs = migrations.find(file => file.name === '022-work-runs.sql');
  const workflows = migrations.find(file => file.name === '036-workflow-templates.sql');
  assert.equal(migrationSql(runs, new Set(), workflowPatch), runs.sql);
  const old = new Set([workflows.name]);
  assert.equal(migrationSql(workflows, old, workflowPatch), workflows.sql);
  const rest = runs.sql.slice(runs.sql.indexOf('ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_queue_check;'));
  assert.equal(migrationSql(runs, old, workflowPatch), workflowPatch + '\n' + rest);
});

test('partial historical installations are supported but newer ledgers cannot skip earlier files', async () => {
  const { migrations } = await readMigrationPlan();
  const old = new Set(['036-workflow-templates.sql']);
  const missing = pendingMigrations(migrations, old);
  assert.deepEqual(missing, migrations.filter(file => !old.has(file.name)));
  const complete = new Set(migrations.map(file => file.name));
  assert.deepEqual(pendingMigrations(migrations, complete), []);
  const next = { name: nextNumber(migrations.at(-1).name) + '-revision.sql' };
  const extended = [...migrations, next];
  assert.deepEqual(pendingMigrations(extended, complete), [next]);
  complete.add(next.name);
  assert.throws(() => pendingMigrations(migrations, complete), /Unknown migration in database ledger/);
  complete.delete(migrations[0].name);
  assert.throws(() => pendingMigrations(extended, complete), /Incomplete database ledger/);
});

test('a changed SQL file fails even if its original registry entry was also overwritten', async t => {
  const { directory, path, rewrite } = await fixture(t);
  const name = '076-memory-deferred.sql';
  const changed = (await readFile(path(name), 'utf8')) + '\n';
  await writeFile(path(name), changed);
  await assert.rejects(readMigrationPlan(directory), /checksum mismatch: 076-memory-deferred/);
  await rewrite(name, changed);
  await assert.rejects(readMigrationPlan(directory), /Published migration registry changed/);
});

test('compatibility SQL cannot be modified, injected or silently skipped', async t => {
  const { directory, path } = await fixture(t);
  const name = 'compat/022-after-036.sql';
  await writeFile(path(name), 'SELECT 1;\n');
  await assert.rejects(readMigrationPlan(directory), /checksum mismatch: compat/);
  await rename(path(name), path('compat/other.sql'));
  await assert.rejects(readMigrationPlan(directory), /compatibility files/);
});

test('new SQL cannot fill a historic gap, duplicate a prefix, jump ahead or bypass registration', async t => {
  const { directory, path } = await fixture(t);
  const { migrations } = await readMigrationPlan(directory);
  const last = migrations.at(-1).name;
  const next = nextNumber(last);
  const file = path(next + '-example.sql');
  await writeFile(file, 'SELECT 1;\n');
  await assert.rejects(readMigrationPlan(directory), /Unregistered migration/);
  for (const number of ['025', '043', last.slice(0, 3), nextNumber(next), '1234']) {
    const bad = path(number + '-invalid.sql');
    await rename(file, bad);
    await assert.rejects(readMigrationPlan(directory, 'register'), /Expected migration|reordered|Unexpected migration entry/);
    await rename(bad, file);
  }
  await writeFile(path(next + '-duplicate.sql'), 'SELECT 2;\n');
  await assert.rejects(readMigrationPlan(directory, 'register'), /Expected migration/);
});

test('the CLI creates and registers only the next draft, protecting later releases against coordinated rewrites', async t => {
  const { root, directory, path, registry, rewrite } = await fixture(t);
  await mkdir(join(root, 'scripts'));
  for (const name of ['server/migration-plan.ts', 'scripts/migrations.mjs'])
    await cp(new URL('../' + name, import.meta.url), join(root, name));
  await writeFile(join(root, 'package.json'), '{"type":"module"}\n');
  const options = { cwd: root, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: root } };
  const run = (...command) => execFileSync(process.execPath, ['scripts/migrations.mjs', ...command], options);
  const git = (...command) => execFileSync('git', command, options).trim();
  const initial = JSON.parse(await readFile(registry, 'utf8'));
  // A disposable Git tree needs neither a real commit nor any user identity.
  git('init', '--quiet');
  git('add', 'server/migrations');
  options.env.FERAE_MIGRATION_BASE_SHA = git('write-tree');
  const next = nextNumber((await readMigrationPlan(directory)).migrations.at(-1).name);
  const name = next + '-reading-index.sql';
  assert.throws(() => run('new', '../outside'), /lower-case description/);
  assert.match(run('new', 'reading-index'), /reading-index\.sql/);
  assert.throws(() => run('new', 'second-draft'), /Unregistered migration/);
  assert.throws(() => run('register'), /non-empty/);
  await writeFile(path(name), 'CREATE TABLE reading_test (id int);\n');
  assert.match(run('register'), /Registered/);
  assert.match(run('check'), /Verified/);
  const recorded = JSON.parse(await readFile(registry, 'utf8'));
  assert.deepEqual(Object.entries(recorded).slice(0, -1), Object.entries(initial));
  assert.equal(Object.keys(recorded).at(-1), name);
  assert.throws(() => run('register'), /exactly one new migration/);
  git('add', 'server/migrations');
  options.env.FERAE_MIGRATION_BASE_SHA = git('write-tree');
  assert.match(run('check'), /Verified/);
  await rewrite(name, 'CREATE TABLE reading_test (id text);\n');
  assert.throws(() => run('check'), /Previously committed migrations changed/);
  await rename(path(name), join(root, 'untracked.sql'));
  await writeFile(registry, JSON.stringify(initial, null, 2) + '\n');
  assert.throws(() => run('check'), /Previously committed migrations changed/);
});
