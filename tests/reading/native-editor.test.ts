import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatOf } from '../../server/native-editor/formats.js';
import { localWorkspace, stableSource } from '../../server/native-editor/workspace.js';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

test('Notebook classification preserves independent categories and rejects partial saves', () => {
  const format = formatOf('analysis.ipynb');
  const book = { nbformat: 4, nbformat_minor: 5, metadata: { custom: 1 }, cells: [
    { id: 'a', cell_type: 'code', metadata: {}, source: ['1'], outputs: [], execution_count: null },
    { id: 'b', cell_type: 'markdown', metadata: {}, source: 'hello', attachments: { pic: { 'image/png': 'aA==' } } },
  ] };
  const before = Buffer.from(JSON.stringify(book));
  const diff = (patch: object, index = 0) => format.changes(before, Buffer.from(JSON.stringify({
    ...book, cells: book.cells.map((c, i) => i === index ? { ...c, ...patch } : c),
  })));
  assert.deepEqual(diff({ execution_count: 1, outputs: [{ output_type: 'stream', name: 'stdout', text: '1' }] }), ['outputs']);
  assert.deepEqual(diff({ source: '2' }), ['code']);
  assert.deepEqual(diff({ source: '你好' }, 1), ['text']);
  assert.deepEqual(diff({ attachments: { pic: { 'image/png': ['aA=='] } } }, 1), ['serialization']);
  assert.deepEqual(diff({ attachments: {} }, 1), ['attachments']);
  assert.deepEqual(diff({ custom: true }), ['metadata']);
  assert.throws(() => diff({ id: 'b' }));
  assert.throws(() => format.validate(before.subarray(0, -1)));
  for (const name of ['.temp.md', 'x.md~', 'x.bak.md', 'x-checkpoint.ipynb', '../x.md']) assert.throws(() => formatOf(name));
});

test('editor reads only the exact stable target, rejects half writes and links', async () => {
  const root = await mkdtemp(join(tmpdir(), 'native-save-'));
  const workspace = localWorkspace(root);
  const file = { user: { id: randomUUID(), workspace_id: randomUUID(), name: 'test', role: 'owner' as const },
    projectId: randomUUID(), sessionId: randomUUID(), filename: 'note.md' };
  try {
    const { location } = await workspace.openEditor(file, Buffer.from('initial'));
    await writeFile(location + '.tmp', 'half');
    await writeFile(location + '~', 'backup');
    assert.equal((await stableSource(workspace, file)).toString(), 'initial');
    let reads = 0;
    await assert.rejects(stableSource({ ...workspace, async readFile(item, limit) {
      if (++reads === 2) await writeFile(location, 'part two');
      return workspace.readFile(item, limit);
    } }, file), { code: 'SAVE_PENDING' });
    await writeFile(location, '');
    await assert.rejects(stableSource(workspace, file), { code: 'SAVE_PENDING' });
    await rm(location);
    await symlink(location + '.tmp', location);
    await assert.rejects(stableSource(workspace, file), { code: 'SAVE_PENDING' });
    await rm(location);
    await writeFile(location, 'saved');
    const directory = join(root,file.sessionId);
    await rename(directory,directory+'-moved');
    await symlink(directory+'-moved',directory);
    await assert.rejects(stableSource(workspace,file), { code:'SAVE_PENDING' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native editor: offline handoff, concurrent preservation, pinned dependencies and atomic save',
  { skip: process.env.FERAE_INTEGRATION_TESTS !== '1' }, async () => {
    requireDisposableDatabase();
    const { db, migrate, closeDb } = await import('../../server/db.js');
    const store = await import('../../server/native-editor/store.js');
    const root = await mkdtemp(join(tmpdir(), 'native-'));
    const user = { id: randomUUID(), workspace_id: randomUUID(), name: 'test', role: 'owner' as const };
    const project = randomUUID();
    try {
      await migrate();
      await db.query("INSERT INTO workspaces(id,name) VALUES($1,'native')", [user.workspace_id]);
      await db.query("INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,'native','owner')", [user.id, user.workspace_id]);
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title) VALUES($1,$2,$3,'native')", [project, user.workspace_id, user.id]);
      const initial = Buffer.from('# Agent\r\n');
      const first = await store.createSource(user, project, 'note.md', initial);
      const id = first.artifact_id;
      await assert.rejects(store.createSource(user, project, 'duplicate.md', initial, [first, first]), { code: 'DUPLICATE_INPUT' });
      const next = await store.createSource(user, project, 'report.md', initial, [first]);
      await store.createSource(user, project, 'output.md', initial, [next]);
      const manual = await store.checkout(user, id, 1, 'manual');
      assert.equal(manual.base_sha256, first.sha256);
      const edited = Buffer.from('# 用户\r\n');
      const saved = await store.publish(user, id, manual.id, edited, 'note.md');
      assert.equal(saved.version, 2);
      assert.deepEqual(await store.publish(user, id, manual.id, edited, 'note.md'), saved);
      assert.equal((await store.listSources(user, project)).filter(row => row.stale).length, 2);
      const base = await store.readSource(user, id);
      assert.deepEqual(base.source, edited);
      const same = await store.checkout(user, id, 2, 'manual');
      assert.equal((await store.publish(user, id, same.id, edited)).outcome, 'unchanged');
      const agent = await store.checkout(user, id, 2, 'agent');
      const workspace = localWorkspace(root);
      const local = await store.checkout(user, id, 2, 'workspace', workspace);
      await writeFile(local.location! + '~', 'backup');
      await writeFile(local.location! + '.tmp', '# human');
      await rename(local.location! + '.tmp', local.location!);
      const candidate = await store.inspectSave(user, id, local.id, workspace);
      assert.equal(candidate.source.toString(), '# human');
      const results = await Promise.all([store.publish(user, id, agent.id, Buffer.concat([base.source, Buffer.from('continued')])),
        store.publish(user, id, local.id, candidate.source)]);
      assert.deepEqual(results.map(r => r.outcome).sort(), ['conflict', 'published']);
      assert.equal((await store.history(user, id)).versions.length, 4);
      assert.equal((await store.readSource(user, id)).version, 3);
      assert.deepEqual((await store.readSource(user, id, 1)).source, initial);
      assert.deepEqual((await store.readSource(user, id, results[1].version)).source, candidate.source);
      await assert.rejects(store.readSource({ ...user, id: randomUUID() }, id));
    } finally {
      await rm(root, { recursive: true, force: true });
      await db.query('DELETE FROM projects WHERE id=$1', [project]);
      await db.query('DELETE FROM users WHERE id=$1', [user.id]);
      await db.query('DELETE FROM workspaces WHERE id=$1', [user.workspace_id]);
      await closeDb();
    }
  });
