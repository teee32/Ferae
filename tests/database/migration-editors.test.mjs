import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { requireDisposableDatabase } from './disposable-database.mjs';

const directory = new URL('../../server/migrations/', import.meta.url);
const names = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('standalone editor data upgrades without making private versions public or losing open handoffs', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async () => {
  requireDisposableDatabase();
  const original = process.env.DATABASE_URL;
  const admin = new pg.Client({ connectionString: original });
  await admin.connect();
  const schema = 'editor_upgrade_' + randomUUID().replaceAll('-', '');
  await admin.query('CREATE SCHEMA ' + schema);
  const url = new URL(original);
  url.searchParams.set('options', '-csearch_path=' + schema + ',public');
  process.env.DATABASE_URL = url.href;
  const { db, transaction, migrate, closeDb } = await import('../../server/db.ts');
  try {
    const workspace = randomUUID(), project = randomUUID(), owner = randomUUID();
    const user = { id: randomUUID(), workspace_id: workspace, role: 'member', name: 'Editor' };
    const document = randomUUID(), revision = randomUUID(), artifact = randomUUID(), session = randomUUID();
    const versions = ['# First\r\n', '# Accepted\r\n', '# Conflict\r\n'].map(text => Buffer.from(text));
    const standalone = names.filter(name => name < '022-' || name === '028-agent-edit-boundaries.sql' || name === '032-native-editor.sql');
    await transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(7631001)');
      await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
      await client.query('CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
      for (const name of standalone) {
        await client.query(await readFile(new URL(name, directory), 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES($1)', [name]);
      }
      await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Editor upgrade')", [workspace]);
      await client.query(`INSERT INTO users(id,workspace_id,name,role) VALUES
        ($1,$3,'Owner','owner'), ($2,$3,'Editor','member')`, [owner,user.id,workspace]);
      await client.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'Drafts')", [project,workspace,owner]);
      await client.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project,user.id]);

      // Identical filenames do not transfer Reading protections or ownership to private native sources.
      await client.query(`INSERT INTO documents(id,workspace_id,owner_id,title,format,current_revision_id)
        VALUES($1,$2,$3,'Draft','markdown',$4)`, [document,workspace,owner,revision]);
      await client.query(`INSERT INTO document_revisions(id,document_id,hash,filename,mime,storage_path,byte_size)
        VALUES($1,$2,$3,'draft.md','text/markdown','fixture-not-a-file',$4)`, [revision,document,digest(versions[0]),versions[0].length]);
      await client.query(`INSERT INTO edit_boundaries(id,document_id,revision_id,path,kind,object_id,anchor)
        VALUES(gen_random_uuid(),$1,$2,'draft.md','file','file',$3)`, [document,revision,{start:0,end:versions[0].length,excerpt:versions[0].toString()}]);
      await client.query(`INSERT INTO native_artifacts(id,project_id,owner_id,filename,head)
        VALUES($1,$2,$3,'draft.md',2)`, [artifact,project,user.id]);
      for (const [index, source] of versions.entries()) {
        await client.query(`INSERT INTO native_versions(artifact_id,version,base_version,sha256,source,channel,conflict)
          VALUES($1,$2,$3,$4,$5,'manual',$6)`, [artifact,index+1,index ? 1 : null,digest(source),source,index === 2]);
      }
      await client.query(`INSERT INTO native_handoffs(id,artifact_id,base_version,base_sha256,channel)
        VALUES($1,$2,2,$3,'manual')`, [session,artifact,digest(versions[1])]);
    });

    const ledger = async () => (await db.query('SELECT name,applied_at::text FROM schema_migrations ORDER BY name')).rows;
    const snapshot = async () => (await db.query(`SELECT
      (SELECT jsonb_agg(b) FROM edit_boundaries b) AS protections,
      (SELECT to_jsonb(a)-'edit_boundaries' FROM native_artifacts a) AS artifact,
      (SELECT jsonb_agg(v ORDER BY version) FROM native_versions v) AS versions,
      (SELECT jsonb_agg(h) FROM native_handoffs h) AS handoffs`)).rows[0];
    const before = await snapshot(), previous = await ledger();
    await migrate();
    const upgraded = await ledger();
    assert.deepEqual(upgraded.map(row => row.name), names);
    assert.deepEqual(upgraded.filter(row => standalone.includes(row.name)), previous);
    assert.deepEqual(await snapshot(), before);
    await migrate();
    assert.deepEqual(await ledger(), upgraded);
    assert.deepEqual(await snapshot(), before);

    const native = await import('../../server/native-editor/store.ts');
    const { readVersion } = await import('../../server/runs/versions.ts');
    assert.deepEqual((await native.editContext(user,artifact)).boundaries, []);
    assert.equal((await db.query('SELECT * FROM artifact_edit_boundaries')).rowCount, 0);
    assert.equal((await native.readSource(user,artifact)).version, 2);
    await assert.rejects(native.readSource({...user,id:owner,role:'owner'},artifact), {code:'SOURCE_NOT_FOUND'});
    const saved = await native.publish(user,artifact,session,Buffer.from('# Reconnected\n'));
    assert.equal(saved.outcome, 'published');
    assert.equal(saved.head, 4);
    for (const [index, bytes] of versions.entries()) {
      const version = await native.readSource(user,artifact,index+1);
      assert.equal(version.version_id, before.versions[index].version_id);
      assert.deepEqual(version.source, bytes);
      assert.equal(version.sha256, digest(bytes));
      await assert.rejects(readVersion(user,version.version_id), {code:'version_not_found'});
    }
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project,user.id]);
    await assert.rejects(native.history(user,artifact), {code:'PROJECT_NOT_FOUND'});
    await assert.rejects(native.readSource(user,artifact,1), {code:'PROJECT_NOT_FOUND'});
  } finally {
    await closeDb();
    process.env.DATABASE_URL = original;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
