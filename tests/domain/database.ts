import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

export async function fixture(t: TestContext, options: object | (() => Promise<object>) = {}) {
  requireDisposableDatabase();
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const url = new URL(process.env.DATABASE_URL!);
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  cleanup.defer(() => client.end());
  const schema = 'domain_' + randomUUID().replaceAll('-', '');
  await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await client.query('CREATE SCHEMA ' + schema);
  cleanup.defer(async () => { await client.query('DROP SCHEMA ' + schema + ' CASCADE'); });
  await client.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = url.href;
  process.env.PLUGINS_ENABLED = 'true';
  const { db, migrate, closeDb } = await import('../../server/db.js');
  cleanup.defer(closeDb);
  await migrate();
  const { config } = await import('../../server/config.js');
  const { createApp } = await import('../../server/app.js');
  // The benchmark also runs this driver inside the previous service archive,
  // which predates the exported cookie name. Keep the same user and token.
  const { hashToken, SESSION_COOKIE = 'vibe_session' } = await import('../../server/auth.js');
  const opts = typeof options === 'function' ? await options() : options;
  const app = await createApp({ ...opts, logger: false });
  cleanup.defer(() => app.close());
  const workspace = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'Domain')", [workspace]);
  async function account(role: string) {
    const id = randomUUID();
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [id, workspace, role, role]);
    return login(id);
  }
  async function login(id: string) {
    const token = randomUUID();
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), id, hashToken(token)]);
    return { origin: config.publicOrigin, cookie: SESSION_COOKIE + '=' + token };
  }
  const owner = await account('owner'), member = await account('member');
  return { db, app, owner, member, workspace, login };
}
