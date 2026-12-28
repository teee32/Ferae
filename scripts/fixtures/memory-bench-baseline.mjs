import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evidence } from './memory-bench-corpus.mjs';
import { chatMeasure } from './memory-bench-load.mjs';
import { environment, report } from './memory-bench-metrics.mjs';

import { previousRelease as previous } from './previous-release.mjs';
export { previous };

// Only the optional historical comparison reads Git. Use the fixed local
// commit and identical dependencies. No checkout, installation or network.
function archive() {
  const root = process.env.TMPDIR;
  assert.match(root, /^\/tmp\/ferae-memory-bench-[a-zA-Z0-9]{6}$/u);
  const dir = join(root, 'prior');
  const tar = join(root, 'prior.tar');
  mkdirSync(dir);
  const opts = { env: { PATH: process.env.PATH, HOME: root, GIT_NO_LAZY_FETCH: '1' }, stdio: 'pipe' };
  execFileSync('git', ['--no-replace-objects', 'archive', '--output', tar, previous, 'server',
    'package.json', 'package-lock.json'], opts);
  execFileSync('tar', ['-xf', tar, '-C', dir], opts);
  const deps = file => {
    const lock = JSON.parse(readFileSync(file, 'utf8'));
    delete lock.version;
    delete lock.packages[''].version;
    return lock;
  };
  assert.deepEqual(deps(join(dir, 'package-lock.json')), deps('package-lock.json'));
  for (const name of ['node_modules', 'sdk']) symlinkSync(join(process.cwd(), name), join(dir, name), 'dir');
  // Use today's identical HTTP driver and protocol fixture. Its relative
  // imports must resolve the archived server's migration and application.
  for (const file of ['domain/database.ts', 'memory/memory-fixture.mjs', 'database/disposable-database.mjs',
    'research/research-model-fixture.ts', 'reading/reading-model-output.mjs']) {
    mkdirSync(join(dir, 'tests', file.split('/')[0]), { recursive: true });
    copyFileSync('tests/' + file, join(dir, 'tests', file));
  }
  return pathToFileURL(dir + '/');
}

export async function baseline(cluster, cleanup, workload, samples, sourceDigest) {
  const old = workload === 'previous', enabled = workload === 'enabled';
  const source = old ? previous : sourceDigest();
  const root = old ? archive() : new URL('../../', import.meta.url);
  const { memoryLab } = await import(new URL('tests/memory/memory-fixture.mjs', root));
  const lab = Object.assign(await memoryLab({ after: fn => cleanup.defer(fn) }), cluster);
  const request = lab.a;
  const { user } = await request('GET', 'auth/me');
  lab.chat = await lab.provider(lab.b, 'chat', 'workspace');
  const id = await lab.project(lab.b);
  lab.projects = [id];
  await lab.b('POST', 'projects/' + id + '/members', { user_id: user.id, role: 'editor' });
  lab.source = await evidence(lab, id, workload, new URL('server/research/worker.ts', root));
  const columns = await lab.db.query("SELECT to_regclass('memory_items') IS NULL AS legacy");
  assert.equal(columns.rows[0].legacy, old);
  const expected = [];
  if (enabled) {
    await lab.enable(request, { across_projects: true, provider_revision_ids: [lab.chat.id] });
    expected.push(await lab.item(request, '研究员 0 偏好中文回答', { slot: 'language' }));
    expected.push(await lab.item(request, 'Cooling manifold alignment for researcher 0 circuit 0', { category: 'method' }));
  }
  lab.size = expected.length;
  const example = { actor: { request }, scope: {} };
  await environment(lab, { workload, samples, source });
  for (const concurrency of [1, 8]) {
    const ids = await chatMeasure(lab, 'chat/' + workload, concurrency, samples, example, expected);
    if (!old) {
      const { rows } = await lab.db.query('SELECT target_id,item_id,version FROM memory_uses WHERE target_id=ANY($1)', [ids]);
      const pins = expected.map(r => r.id + '/' + r.version).sort();
      for (const target of ids)
        assert.deepEqual(rows.filter(r => r.target_id === target).map(r => r.item_id + '/' + r.version).sort(), pins);
      if (!enabled) assert.equal((await lab.db.query('SELECT FROM memory_settings')).rowCount, 0);
    }
  }
  const source_unchanged = old || source === sourceDigest();
  assert.ok(source_unchanged);
  report('complete', { workload, source_unchanged,
    chat: lab.model.state.chatCalls, embeddings: lab.model.state.embeddingCalls });
}
