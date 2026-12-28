import pg, { type PoolClient, type QueryResultRow } from 'pg';
import { migrationSql } from './migration-compatibility.js';
import { pendingMigrations, readMigrationPlan } from './migration-plan.js';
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
  const { migrations, workflowPatch } = await readMigrationPlan();
  await transaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(7631001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const ledger = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(ledger.rows.map(row => row.name));
    for (const file of pendingMigrations(migrations, applied)) {
      await client.query(migrationSql(file, applied, workflowPatch));
      await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [file.name]);
    }
  });
}

export async function closeDb(): Promise<void> { await db.end(); }
export type { PoolClient, QueryResultRow };
