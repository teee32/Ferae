import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const migrationDirectory = fileURLToPath(new URL('./migrations', import.meta.url));
export const migrationName = /^\d{3}-[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.sql$/u;

const workflowPatch = 'compat/022-after-036.sql';
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
// The compatibility fragment and all 65 published files through 076, in order.
// Frozen once. New migrations extend the registry without changing this pin.
const publishedCount = 65;
const publishedDigest = 'd3afbbcff0dda4191d14ccbf680ad0741beabd6e77f13d03452b556f5948de2b';

export function nextNumber(last: string): string {
  const next = Number(last.slice(0, 3)) + 1;
  if (next > 999) throw new Error('Migration sequence exhausted. Review filename ordering before continuing.');
  return String(next).padStart(3, '0');
}

// A partial checkout or a stale build must fail before executing any SQL.
// Read and hash the same bytes we pass to PostgreSQL, outside the transaction.
export async function readMigrationPlan(directory = migrationDirectory, mode: 'check' | 'register' = 'check') {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Expected a regular migrations directory');
  const files = await readdir(directory, { withFileTypes: true });
  const names: string[] = [];
  for (const file of files) {
    if (file.name === 'compat' && file.isDirectory()) continue;
    if (file.name === 'registry.json' && file.isFile()) continue;
    if (!file.isFile() || !migrationName.test(file.name)) throw new Error('Unexpected migration entry: ' + file.name);
    names.push(file.name);
  }
  const compat = await readdir(join(directory, 'compat'), { withFileTypes: true });
  if (compat.length !== 1 || !compat[0].isFile() || 'compat/' + compat[0].name !== workflowPatch)
    throw new Error('Unexpected migration compatibility files');

  const raw = await readFile(join(directory, 'registry.json'), 'utf8');
  const registry: Record<string, string> = JSON.parse(raw);
  const registered = Object.entries(registry);
  if (raw.replaceAll('\r\n', '\n') !== JSON.stringify(registry, null, 2) + '\n' ||
      digest(JSON.stringify(registered.slice(0, publishedCount + 1))) !== publishedDigest)
    throw new Error('Published migration registry changed. Restore it and append a new migration.');

  names.sort();
  for (let i = publishedCount; i < names.length; i++) {
    const expected = nextNumber(names[i - 1]);
    if (!names[i].startsWith(expected + '-')) throw new Error('Expected migration ' + expected + ', found ' + names[i]);
  }
  const paths = [workflowPatch, ...names];
  for (const [index, [name]] of registered.entries()) {
    if (paths[index] !== name) throw new Error('Missing, reordered or replaced migration: ' + name);
  }
  if (mode === 'register' && paths.length !== registered.length + 1)
    throw new Error('Registration requires exactly one new migration after the last registered file.');
  if (mode !== 'register' && paths.length !== registered.length)
    throw new Error('Unregistered migration: ' + paths[registered.length] + '. Run npm run migrations:register.');

  async function readVerified(name: string) {
    const bytes = await readFile(join(directory, name));
    const hash = digest(bytes);
    if (Object.hasOwn(registry, name) && registry[name] !== hash) throw new Error('Migration checksum mismatch: ' + name);
    const sql = bytes.toString('utf8');
    const statement = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, '').replaceAll(';', '').trim();
    if (!statement || sql.includes('\r') || !Buffer.from(sql).equals(bytes))
      throw new Error('Expected non-empty UTF-8 SQL with LF line endings: ' + name);
    return { name, sql, hash };
  }

  // Bound open file descriptors independently of the migration count.
  const verified = [];
  const batchSize = 8;
  for (let i = 0; i < paths.length; i += batchSize)
    verified.push(...await Promise.all(paths.slice(i, i + batchSize).map(readVerified)));
  const [patch, ...migrations] = verified;
  return { migrations, workflowPatch: patch.sql, registry };
}

// Only pre-registry installations could install subsets independently. Once
// an ordered migration is recorded, every predecessor must already be there.
export function pendingMigrations<T extends { name: string }>(migrations: readonly T[], applied: ReadonlySet<string>): T[] {
  const pending: T[] = [];
  const known = new Set(migrations.map(file => file.name));
  for (const name of applied) {
    if (!known.has(name)) throw new Error('Unknown migration in database ledger. Check the target database and application version.');
  }
  for (const [index, file] of migrations.entries()) {
    if (!applied.has(file.name)) pending.push(file);
    else if (index >= publishedCount && pending.length)
      throw new Error('Incomplete database ledger: ' + file.name + ' was applied without ' + pending[0].name);
  }
  return pending;
}
