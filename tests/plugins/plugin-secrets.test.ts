import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import pg from 'pg';
import { encryptBytes, decryptBytes, randomKey } from '../../sdk/client/src/crypto/vault.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('remote plugins use independently authorized workspace vault secrets', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1', timeout: 60000,
}, async t => {
  requireDisposableDatabase();
  const url = new URL(process.env.DATABASE_URL!);
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  const schema = 'plugin_secrets_' + randomUUID().replaceAll('-', '');
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(7631001)');
  await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  await client.query('COMMIT');
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = url.href;
  process.env.PLUGINS_ENABLED = 'true';
  process.env.TOOL_ALLOWED_ORIGINS = 'https://example.test';
  process.env.LOG_LEVEL = 'info';

  const { db, migrate, closeDb } = await import('../../server/db.js');
  t.after(async () => {
    await closeDb();
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    await client.end();
  });
  await migrate();
  const { config } = await import('../../server/config.js');
  const { createApp } = await import('../../server/app.js');
  const { hashToken } = await import('../../server/auth.js');
  const { inspectPackage } = await import('../../server/plugins/adapters.js');
  const { installation, installations, publicInstallation } = await import('../../server/plugins/store.js');
  const { secretReady, resolveSecret, clearSecrets } = await import('../../server/plugins/secrets.js');
  const { tracked } = await import('../../server/plugins/inflight.js');

  // Capture the real request logger, forwarding the test runner's own output untouched.
  const logs: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (data: string | Uint8Array, ...args: unknown[]) => {
    if (typeof data === 'string' && data.startsWith('{"level":')) { logs.push(data); return true; }
    return Reflect.apply(write, process.stdout, [data, ...args]);
  });
  const app = await createApp({ });
  await app.ready();
  t.after(() => app.close());

  const workspace = randomUUID(), vault = randomUUID(), personal = randomUUID();
  await db.query("INSERT INTO workspaces(id,name) VALUES($1,'secrets fixture')", [workspace]);
  async function account(role: 'member' | 'admin' | 'owner') {
    const id = randomUUID(), token = randomBytes(32).toString('hex');
    await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [id, workspace, id, role]);
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), id, hashToken(token)]);
    return { id, workspace_id: workspace, role, name: id, cookie: `ferae_session=${token}` };
  }
  const owner = await account('owner'), admin = await account('admin'), member = await account('member');
  await db.query(`INSERT INTO vaults(id,workspace_id,owner_id,name,scope)
    VALUES($1,$2,$3,'Workspace','workspace'),($4,$2,$3,'Personal','personal')`, [vault, workspace, owner.id, personal]);

  async function createInstallation(slug: string) {
    const id = randomUUID(), pkg = randomUUID();
    const remote = { type: 'http', url: 'https://example.test/mcp' };
    const model = inspectPackage(new Map([
      ['.claude-plugin/plugin.json', Buffer.from(JSON.stringify({ name: slug }))],
      ['.mcp.json', Buffer.from(JSON.stringify({ first: remote, second: remote, local: { command: 'node' } }))],
    ]));
    await db.query(`INSERT INTO plugin_packages(id,workspace_id,digest,format,name,model,files,bytes,uploaded_by)
      VALUES($1::uuid,$2,$1::uuid::text,'claude-plugin',$3,$4,'[]',0,$5)`, [pkg, workspace, slug, model, owner.id]);
    await db.query(`INSERT INTO plugin_installations(id,workspace_id,package_id,slug)
      VALUES($1,$2,$3,$4)`, [id, workspace, pkg, slug]);
    return id;
  }
  const id = await createInstallation('one'), other = await createInstallation('two');
  const current = () => installation(owner, id);
  const canary = randomBytes(32).toString('hex');
  const key = randomKey();
  const associated = `vibe-reading:plugin:v1:${id}:first:${vault}`;
  const ciphertext = await encryptBytes(key, new TextEncoder().encode(canary), associated);
  const bind = (version: number) => ({ version, vault_id: vault, ciphertext, mode: 'full', api_key: canary });
  const route = `/plugins/${id}/secrets/first`;
  const request = async (method: 'GET' | 'PUT' | 'DELETE' | 'PATCH', path: string, payload?: object, user = owner) => {
    const res = await app.inject({ method, url: '/api/v1' + path,
      headers: { origin: config.publicOrigin, cookie: user.cookie }, ...(payload && { payload }) });
    assert.equal(res.body.includes(canary), false, 'API returned an execution key');
    return res;
  };
  const missing = { code: 'authorization_required' };

  await t.test('both workspace and vault management are necessary and headers cannot be injected', async () => {
    assert.equal((await request('PUT', route, bind(1), member)).statusCode, 403);
    assert.equal((await request('PUT', route, bind(1), admin)).statusCode, 404);
    assert.equal((await request('PUT', route, { ...bind(1), vault_id: personal })).statusCode, 404);
    for (const server of ['unknown', 'local']) {
      assert.equal((await request('PUT', `/plugins/${id}/secrets/${server}`, bind(1))).statusCode, 404);
    }
    assert.equal((await request('PUT', route, { ...bind(1), api_key: canary + '\r\ninvalid' })).statusCode, 400);
    assert.equal((await request('PUT', route, { ...bind(1), ciphertext: { ...ciphertext, ciphertext: canary } })).statusCode, 400);
    assert.equal((await current()).version, 1);
  });

  await t.test('temporary grants vanish on memory loss, and on expiry in the database', async () => {
    const initial = await current();
    const temporary = { ...bind(initial.version), mode: 'temporary', ttl_seconds: 3600 };
    assert.deepEqual((await request('PUT', route, temporary)).json(), { ok: true });
    assert.equal((await request('PUT', route, temporary)).statusCode, 409);
    const live = await current();
    assert.equal(live.grant_revision, initial.grant_revision + 1);
    assert.equal(live.state, 'approved');
    assert.equal(await secretReady(live, 'first'), true);
    const list = (await request('GET', '/plugins')).json().items;
    assert.deepEqual(list.map((i:{secret_ready:unknown})=>i.secret_ready), [
      { first:true, second:false }, { first:false, second:false },
    ]);
    assert.equal(await resolveSecret(live, 'first'), canary);
    assert.equal((await db.query('SELECT encrypted_key FROM plugin_secret_grants')).rows[0].encrypted_key, null);
    assert.equal((await request('GET', route, undefined, admin)).statusCode, 404);
    assert.equal((await request('DELETE', route, { version: live.version }, admin)).statusCode, 404);
    const encrypted = (await request('GET', route)).json();
    assert.deepEqual(encrypted, { vault_id: vault, ciphertext });
    assert.equal(new TextDecoder().decode(await decryptBytes(key, encrypted.ciphertext, associated)), canary);
    clearSecrets(id);
    assert.equal(await secretReady(live, 'first'), false);
    await assert.rejects(resolveSecret(live, 'first'), missing);
    await request('PUT', route, { ...temporary, version: live.version });
    await db.query("UPDATE plugin_secret_grants SET expires_at=now()-interval '1 second'");
    await assert.rejects(resolveSecret(await current(), 'first'), missing);
  });

  await t.test('persistent execution is bound to installation, server and revision, with no implicit expiry', async () => {
    const initial = await current();
    const grant = { enabled: true, tools: ['old'], idempotent_tools: ['old'] };
    await db.query(`UPDATE plugin_installations SET state='enabled',permissions=$1,catalog_digest='previous' WHERE id=$2`,
      [{ servers: { first: grant } }, id]);
    await assert.rejects(tracked(id, false, new AbortController().signal, async signal => {
      assert.deepEqual((await request('PUT', route, bind(initial.version))).json(), { ok: true });
      assert.ok(signal.aborted);
    }), { code: 'plugin_not_enabled' });
    clearSecrets(id);
    const live = await current();
    assert.equal(live.catalog_digest, null);
    assert.deepEqual(live.permissions.servers?.first.tools, []);
    assert.deepEqual(live.permissions.servers?.first.idempotent_tools, []);
    assert.equal(await secretReady(live, 'first'), true);
    assert.equal(await resolveSecret(live, 'first'), canary);
    await assert.rejects(resolveSecret(initial, 'first'), missing);
    await assert.rejects(resolveSecret(live, 'second'), missing);
    await assert.rejects(resolveSecret(await installation(owner, other), 'first'), missing);
    await assert.rejects(resolveSecret({ ...live, workspace_id: randomUUID() }, 'first'), missing);
    const persisted = (await db.query('SELECT * FROM plugin_secret_grants JOIN plugin_secrets ON secret_id=plugin_secrets.id')).rows;
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].expires_at, null);
    assert.ok(persisted[0].encrypted_key.tag);
    assert.ok(!JSON.stringify(persisted).includes(canary));
    assert.deepEqual((await request('DELETE', route, { version: live.version })).json(), { ok: true });
    assert.equal((await db.query('SELECT 1 FROM plugin_secret_grants')).rowCount, 0);
    await assert.rejects(resolveSecret(await current(), 'first'), missing);
  });

  await t.test('restoring membership after revocation cannot revive an execution copy', async () => {
    const authorize = async () => {
      await db.query("INSERT INTO vault_members(vault_id,user_id,role) VALUES($1,$2,'manager')", [vault, admin.id]);
      assert.equal((await request('PUT', route, bind((await current()).version), admin)).statusCode, 200);
    };
    await authorize();
    assert.equal((await request('DELETE', `/vaults/${vault}/members/${admin.id}`)).statusCode, 200);
    assert.equal((await db.query('SELECT 1 FROM plugin_secret_grants')).rowCount, 0);
    await authorize();
    assert.equal((await request('PATCH', '/members/' + admin.id, { role: 'member' })).statusCode, 200);
    assert.equal((await request('PATCH', '/members/' + admin.id, { role: 'admin' })).statusCode, 200);
    await assert.rejects(resolveSecret(await current(), 'first'), missing);
  });

  await t.test('listing installations fetches only display fields and scopes rows before transfer', async t => {
    for (let n=0;n<6;n++) await createInstallation('staged-'+n);
    const skill = {name:'read', description:'read notes', invocation:'both', arguments:[], argument_hint:null,
      body:'x'.repeat(65536)};
    await db.query(`UPDATE plugin_packages SET model=jsonb_set(model,'{skills}',$2::jsonb) WHERE workspace_id=$1`,
      [workspace,JSON.stringify([skill])]);
    await db.query(`UPDATE plugin_installations SET state='enabled',permissions='{"skills":["read"]}' WHERE id=$1`,[id]);
    const previous = (await db.query(`SELECT i.*,p.digest,p.model,p.files FROM plugin_installations i
      JOIN plugin_packages p ON i.package_id=p.id AND p.workspace_id=i.workspace_id
      WHERE i.workspace_id=$1 AND i.state<>'removed' ORDER BY i.slug,i.id`, [workspace])).rows;
    const bytes = (data:unknown) => Buffer.byteLength(JSON.stringify(data));
    for (const user of [member,owner]) {
      const admin = user.role==='owner';
      const current = await installations(user);
      const visible = previous.filter(i=>admin || i.state==='enabled');
      assert.deepEqual(current.map(i=>publicInstallation(i,admin)),visible.map(i=>publicInstallation(i,admin)));
      assert.equal(current.length,admin ? 8 : 1);
      assert.ok(!JSON.stringify(current).includes('body'));
      assert.ok(bytes(current)<bytes(previous)/10);
      t.diagnostic(user.role+' listing row JSON bytes '+bytes(previous)+' -> '+bytes(current));
    }
  });

  assert.ok(logs.some(line => line.includes('/secrets/first')), 'test must capture real request logs');
  assert.ok(!logs.some(line => line.includes(canary)), 'execution key appeared in logs');
});
