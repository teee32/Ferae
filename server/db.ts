import pg, { type PoolClient, type QueryResultRow } from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { config } from './config.js';
import { databasePoolSize } from './environment.js';

export const db = new pg.Pool({ connectionString: config.databaseUrl, max: databasePoolSize(), statement_timeout: 30_000, connectionTimeoutMillis: 10_000 });

export async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try { return await transactionOn(client, run); }
  finally { client.release(); }
}

/** Use an already checked-out connection without giving up a session lock.
 * The caller owns the connection and must not already have a transaction. */
export async function transactionOn<T>(client: PoolClient, run: (client: PoolClient) => Promise<T>): Promise<T> {
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function migrate(): Promise<void> {
  const directory = fileURLToPath(new URL('./migrations/', import.meta.url));
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(7631001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const names = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
    // Each historical filename is a separate migration. 042–044 each have
    // two legitimate entries. Read the ledger once under the migration lock.
    const ledger = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(ledger.rows.map(row => row.name));
    for (const name of names) {
      if (applied.has(name)) continue;
      let sql = await readFile(join(directory, name), 'utf8');
      // The workflow candidate was independently installable on 021. Applying
      // 022's original list of job kinds afterwards would reject existing jobs,
      // or silently exclude future workflow jobs on an empty installation.
      if (name === '022-work-runs.sql' && applied.has('036-workflow-templates.sql')) {
        const queue = sql.indexOf('ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_queue_check;');
        if (queue < 0) throw new Error('Unexpected migration layout for ' + name);
        const kinds = await readFile(join(directory, 'compat', '022-after-036.sql'), 'utf8');
        sql = kinds + '\n' + sql.slice(queue);
      }
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
    }
  });
}

export async function closeDb(): Promise<void> { await db.end(); }
export type { PoolClient, QueryResultRow };
