import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

// Every suite gets a disposable search_path, accounts and sessions. Import
// the app only after installing the connection string in this test process.
export async function capabilityProject(t, options = {}) {
  requireDisposableDatabase();
  assert.ok(!process.env.DATABASE_URL_FILE);
  const url = new URL(process.env.DATABASE_URL);
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  const schema = 'cap_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await admin.query('CREATE SCHEMA ' + schema);
  await admin.query(
    'CREATE TABLE ' +
      schema +
      '.schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())',
  );
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, migrate } = await import('../../server/db.ts');
  let app;
  t.after(async () => {
    await app?.close();
    await db.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  await migrate();
  const { createApp } = await import('../../server/app.ts');
  const { hashToken } = await import('../../server/auth.ts');
  const { config } = await import('../../server/config.ts');
  const workspace = randomUUID(),
    project = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'test')", [workspace]);
  const sessions = new Map();
  async function account() {
    const id = randomUUID(),
      token = randomUUID();
    const user = (
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'tester','member') RETURNING *", [
        id,
        workspace,
      ])
    ).rows[0];
    await db.query(
      `INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')`,
      [randomUUID(), id, hashToken(token)],
    );
    sessions.set(id, token);
    return user;
  }
  const owner = await account(),
    editor = await account(),
    outsider = await account();
  await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'project')", [
    project,
    workspace,
    owner.id,
  ]);
  await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [
    project,
    editor.id,
  ]);
  const host = typeof options === 'function' ? options({ project, owner, editor, outsider }) : options;
  app = await createApp({ logger: false, ...host });
  await app.ready();
  async function api(
    user,
    path,
    payload,
    expected = 200,
    headers = {},
    method = payload === undefined ? 'GET' : 'POST',
  ) {
    const response = await app.inject({
      url: '/api/v1' + path,
      method,
      payload,
      headers: { cookie: 'ferae_session=' + sessions.get(user.id), origin: config.publicOrigin, ...headers },
    });
    assert.equal(response.statusCode, expected, path + ' ' + response.body.slice(0, 250));
    return response.json();
  }
  const { beginUpload, completeVersion, insertChunk } = await import('../../server/runs/versions.ts');
  const { digest } = await import('../../server/research/text.ts');
  async function save(user, kind, data, target = {}, publish = true) {
    const bytes = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
    const sha256 = digest(bytes);
    const row = await beginUpload(
      user,
      { project_id: project, kind, byte_size: bytes.length, sha256, ...target },
      randomUUID(),
    );
    if (bytes.length) await insertChunk(db, row.id, 0, sha256, bytes);
    return publish ? completeVersion(user, row.id) : row;
  }
  return { db, app, project, workspace, owner, editor, outsider, api, save };
}
