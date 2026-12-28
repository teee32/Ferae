import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

// The optional editor branch owns this CLI. Only the disposable test user's
// session is passed to it. Do not forward database credentials or model keys.
export async function editWithVi(member: { origin: string; cookie: string }, projectId: string,
  base: { artifact_id: string; id: string }) {
  const work = join(process.cwd(), 'work');
  await mkdir(work, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(work, 'domain-editor-'));
  const folder = join(root, 'note');
  const token = member.cookie.slice('ferae_session='.length);
  const env = { PATH: process.env.PATH, HOME: root, NODE_ENV: 'test' };
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, ['scripts/native-project.mjs', ...args], {
      env: { ...env, FERAE_ORIGIN: member.origin, FERAE_SESSION: token }, timeout: 60000,
    });
    return JSON.parse(stdout);
  };
  try {
    const receipt = await cli('checkout', base.id, folder);
    assert.equal(receipt.project_id, projectId);
    assert.equal(receipt.artifact_id, base.artifact_id);
    assert.equal(receipt.base_version_id, base.id);
    assert.equal(receipt.filename, 'source.md');
    assert.ok(!(await readFile(join(folder, 'handoff.json'), 'utf8')).includes(token));
    await promisify(execFile)('vi', ['-Nu', 'NONE', '-n', '-es', '-c', 'normal! GoNative edit', '-c', 'wq',
      '--', join(folder, receipt.filename)], { env, timeout: 20000 });
    const result = await cli('return', folder);
    assert.equal(result.outcome, 'published');
    return result.head.id as string;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
