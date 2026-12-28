import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { sourceDirty, sourceRevision } from './release.mjs';

// Only an explicit --reference can select another tree. It runs as code, so
// use a trusted checkout with its own dependencies and check it again at exit.
export async function benchmarkReference(directory) {
  if (directory === undefined) return null;
  assert.ok(directory.trim(), 'Use --reference with a trusted checkout directory');
  const root = await realpath(directory);
  const sha = sourceRevision(root, null);
  assert.ok(sha, '--reference must be the root of a Git checkout');
  const verify = () => {
    assert.equal(sourceRevision(root, null), sha, 'Reference revision changed');
    assert.equal(sourceDirty(root), false, 'Use a clean reference checkout');
  };
  verify();
  return { root, sha, text: join(root, 'server/research/text.ts'), verify };
}
