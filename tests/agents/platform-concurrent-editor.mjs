// Combined native editor + platform checkout, with an unused loopback PUBLIC_ORIGIN.
// Run as a non-root user with Bubblewrap and vi, against a disposable PostgreSQL database.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { zipSync } from 'fflate';
import { connectReading } from '../../domain-sdk/reading.ts';
import { fixture } from '../domain/database.ts';
import { client, until } from './platform-client.ts';

const exec = promisify(execFile);
const original = '# Chapter\n\nQuoted passage\n\nResult\n\nFinal words\n';
const tools = ['revise_result', 'revise_closing'];

// Each isolated process announces itself after reading the pinned input. The
// pause leaves time for the CLI's stable-file check. The actual window is
// measured from the live markers and the two persisted execution receipts.
const script = `import os, secrets, sys, time
from pathlib import Path
assert os.geteuid() != 0
tool = sys.argv[1]
text = Path('/input/draft.md').read_text()
print(tool, secrets.token_hex(16), time.monotonic_ns(), flush=True)
time.sleep(5)
if tool == 'revise_result':
    text = text.replace('Quoted passage', 'Overwrite quote').replace('Result', 'Result A')
else:
    text = text.replace('# Chapter', '# Suggested title').replace('Result', 'Result B').replace('Final words', 'New closing')
Path('/output/next.md').write_text(text)
print(time.monotonic_ns(), flush=True)
`;

async function install(admin) {
  const { pkg, staged, path } = await admin.stage(zipSync({
    'plugin.json': Buffer.from(JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'concurrent-edits', version: '1.0.0',
      extensions: { 'ferae-execution': { schema_version: 1, network: 'none', tools: tools.map(name => ({
        name, runtime: 'python', entry: 'scripts/revise.py', args: [name], inputs: ['draft.md'], outputs: ['next.md'],
      })) } },
    })),
    'scripts/revise.py': Buffer.from(script),
  }));
  const active = await admin.enable(path, { version: staged.version, skills: [],
    execution: { tools, environments: ['bubblewrap'] } });
  return { installation_id: active.id, version: pkg.digest, environment: 'bubblewrap' };
}

// Only observe this test's private runner directories. They disappear on exit.
async function liveMarkers(root) {
  const markers = new Map();
  for (const name of await readdir(root)) {
    if (!name.startsWith('ferae-plugin-')) continue;
    const text = await readFile(join(root, name, 'stream.out'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const match = /^(\w+) ([a-f0-9]{32}) (\d+)\n$/u.exec(text);
    if (match && tools.includes(match[1])) markers.set(match[1], match[0].trim());
  }
  return markers;
}

test('two running Python editors bracket a Vim return and publish only reviewed paragraphs', async t => {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.FERAE_INTEGRATION_TESTS, '1');
  assert.notEqual(process.getuid(), 0);
  assert.ok(!process.env.DATABASE_URL_FILE && !process.env.DATA_DIR_FILE);
  const root = await mkdtemp(join(tmpdir(), 'concurrent-editor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.TMPDIR = root;
  process.env.DATA_DIR = join(root, 'data');
  process.env.FERAE_PLUGIN_SANDBOX = 'bubblewrap';
  const { app, owner, member, db } = await fixture(t);
  const origin = new URL(owner.origin);
  assert.ok(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname) && origin.port);
  const api = await app.listen({ host: '127.0.0.1', port: Number(origin.port) }) + '/api/v1';
  const admin = client(app, owner);
  const { id: project_id } = await admin.request('POST', 'projects', { title: 'Concurrent editing', visibility: 'private' }, 201);
  const editor = (await client(app, member).request('GET', 'auth/me')).user;
  await admin.request('POST', 'projects/' + project_id + '/members', { user_id: editor.id, role: 'editor' });
  const sdk = connectReading({ api, project_id, headers: member });
  const base = await sdk.save({ kind: 'markdown' }, original);
  const artifact = 'artifacts/' + base.artifact_id;
  const objects = (await admin.request('GET', artifact + '/edit-context')).objects;
  const quote = objects.find(o => o.kind === 'paragraph' && original.slice(o.start, o.end) === 'Quoted passage');
  assert.ok(quote);
  await admin.request('POST', artifact + '/edit-boundaries', {
    version_id: base.id, kind: quote.kind, object_id: quote.object_id,
  });

  const env = { PATH: process.env.PATH, HOME: root, NODE_ENV: 'test' };
  const cli = async (...args) => {
    const { stdout } = await exec(process.execPath, ['scripts/native-project.mjs', ...args], {
      env: { ...env, FERAE_ORIGIN: owner.origin, FERAE_SESSION: owner.cookie.slice('ferae_session='.length) },
    });
    return JSON.parse(stdout);
  };
  const folder = join(root, 'working-copy');
  const ticket = await cli('checkout', base.id, folder);
  assert.equal(ticket.base_version_id, base.id);
  const file = join(folder, ticket.filename);
  const vi = command => exec('vi', ['-Nu', 'NONE', '-n', '-i', 'NONE', '-es', '-c', command, '-c', 'wq', '--', file], { env });
  const plugin = await install(admin);
  const tasks = tools.map(tool => ({ ...plugin, key: tool, tool, kind: 'tool', approval: true,
    goal: 'Propose ' + tool, input_version_ids: [base.id], edit_version_id: base.id, output_kind: 'md' }));
  let group = await sdk.agents.start({ goal: 'Review two edits', max_concurrency: 2, tasks });
  const { id } = group;
  assert.deepEqual(group.tasks.map(task => task.status), ['waiting_approval', 'waiting_approval']);
  for (const task_key of tools) {
    group = await sdk.agents.act(id, { revision: group.revision, action: 'approve', task_key });
  }

  const { readingHost } = await import('../../server/platform/reading.ts');
  const { startAgentWorker } = await import('../../server/platform/orchestration/worker.ts');
  const stop = startAgentWorker(readingHost([]), { concurrency: 2 });
  const edited = original.replace('Chapter', 'Edited in Vim');
  let manual;
  try {
    const markers = await until(async () => {
      const current = await sdk.agents.show(id);
      assert.equal(current.status, 'running', JSON.stringify(current.tasks.map(task => [task.status, task.error_code])));
      return liveMarkers(root);
    }, ready => ready.size === 2);
    const before = process.hrtime.bigint();
    await vi('1s/Chapter/Edited in Vim/');
    const saved = await cli('return', folder);
    const after = process.hrtime.bigint();
    assert.equal(saved.outcome, 'published');
    manual = saved.head;
    group = await until(() => sdk.agents.show(id), result => result.status !== 'running');
    assert.equal(group.status, 'succeeded');
    assert.equal((await admin.request('GET', artifact)).id, manual.id);

    const { rows } = await db.query(`SELECT t.task_key,r.report,p.id AS proposal,
      t.approved_at <= e.created_at AND e.created_at < v.sealed_at
        AND v.sealed_at < p.created_at AND v.sealed_at < t.finished_at AS overlaps
      FROM agent_tasks t JOIN agent_events e ON e.group_id=t.group_id AND e.task_key=t.task_key AND e.kind='dispatched'
      JOIN plugin_execution_receipts r ON r.job_id=t.job_id
      JOIN agent_proposals p ON p.job_id=t.job_id AND p.base_id=$2 AND p.applied_id IS NULL
      JOIN work_versions v ON v.id=$3 AND v.parent_id=$2
      WHERE t.group_id=$1 ORDER BY t.ordinal`, [id, base.id, manual.id]);
    assert.deepEqual(rows.map(row => row.task_key), tools);
    assert.deepEqual(rows.map(row => row.proposal), group.tasks.map(task => task.result.proposal_id));
    const nonces = new Set();
    for (const { task_key, report, overlaps } of rows) {
      assert.equal(overlaps, true);
      assert.equal(report.runtime, 'python');
      assert.equal(report.exit_code, 0);
      assert.equal(report.digest, plugin.version);
      assert.equal(report.inputs[0].version_id, base.id);
      const [start, end] = report.stdout.trim().split('\n');
      assert.equal(start, markers.get(task_key));
      const [, nonce, begin] = start.split(' ');
      nonces.add(nonce);
      // On Linux both runtimes read CLOCK_MONOTONIC. The database comparison
      // above uses only PostgreSQL timestamps, independently of the host clock.
      const lead = before - BigInt(begin), tail = BigInt(end) - after;
      assert.ok(lead > 0n && tail > 0n, task_key + ' did not span the full manual edit and save');
      t.diagnostic(`${task_key} started ${lead / 1000000n} ms before vi and ended ${tail / 1000000n} ms after the return`);
    }
    assert.equal(nonces.size, 2);
    t.diagnostic(`Vim edit and native return took ${(after - before) / 1000000n} ms inside both approved executions`);
  } finally { await stop(); }

  const [a, b] = group.tasks.map(task => task.result.proposal_id);
  const accept = (review, index) => sdk.agents.accept(id, review.id, {
    head_id: review.head_id, groups: [review.groups[index].id],
  });
  const first = await sdk.agents.review(id, a);
  assert.equal(first.head_id, manual.id);
  assert.deepEqual(first.groups.map(g => [g.at, g.reason]), [[3, 'protected'], [5, null]]);
  await assert.rejects(accept(first, 0), { status: 409, code: 'edit_blocked' });
  const stale = await sdk.agents.review(id, b);
  assert.deepEqual(stale.groups.map(g => g.reason), ['conflict', null, null]);
  const accepted = await accept(first, 1);
  await assert.rejects(accept(stale, 2), { status: 409, code: 'version_conflict' });
  const second = await sdk.agents.review(id, b);
  assert.equal(second.head_id, accepted.id);
  assert.deepEqual(second.groups.map(g => [g.at, g.reason]), [[1, 'conflict'], [5, 'conflict'], [7, null]]);
  for (const i of [0, 1]) await assert.rejects(accept(second, i), { status: 409, code: 'edit_blocked' });
  const merged = await accept(second, 2);
  const partial = edited.replace('Result', 'Result A');
  const final = partial.replace('Final words', 'New closing');
  assert.equal(accepted.parent_id, manual.id);
  assert.equal(merged.parent_id, accepted.id);

  // The old ticket cannot silently rebase the working copy. The actual
  // native CLI keeps both the author's file and the current incoming head.
  await vi('5s/Result/Late correction/');
  await assert.rejects(cli('return', folder), error => {
    assert.equal(error.code, 2);
    const result = JSON.parse(error.stdout);
    assert.equal(result.outcome, 'conflict');
    assert.equal(result.head.id, merged.id);
    return true;
  });
  const incoming = (await readdir(folder)).filter(name => name.startsWith('incoming-'));
  assert.equal(incoming.length, 1);
  assert.equal(await readFile(file, 'utf8'), edited.replace('Result', 'Late correction'));
  assert.equal(await readFile(join(folder, incoming[0]), 'utf8'), final);
  assert.equal((await admin.request('GET', artifact)).id, merged.id);
  for (const [version, text] of [[base, original], [manual, edited], [accepted, partial], [merged, final]]) {
    assert.equal(Buffer.from(await sdk.download(version.id)).toString(), text);
  }
  assert.equal((await db.query('SELECT id FROM work_versions WHERE artifact_id=$1 AND sealed_at IS NOT NULL',
    [base.artifact_id])).rowCount, 4);
});
