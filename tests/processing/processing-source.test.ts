import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { closeProcessingWorker } from '../../server/processing/client.js';
import { processingPlan, withProcessingContext } from '../../server/processing/context.js';
import type { Revision } from '../../server/research/types.js';

const enabled = process.env.FERAE_RUST_TESTS === '1';
test('Rust Markdown and TeX verify immutable original bytes before decoding or chunking', { skip: !enabled, timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-source-pin-'));
  const names = ['FERAE_PROCESSING_ROOT', 'FERAE_PROCESSING_WORKER', 'FERAE_TEXT_PROCESSOR'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { FERAE_PROCESSING_ROOT: root, FERAE_PROCESSING_WORKER: resolve(process.env.FERAE_PROCESSING_WORKER ?? 'target/debug/ferae-processing-worker'), FERAE_TEXT_PROCESSOR: 'rust' });
  try {
    const { parseRevision } = await import('../../server/research/parsers.js');
    const before = Buffer.from('Alpha 中文😀\r\n'); const after = Buffer.from('Bravo 中文😀\r\n');
    assert.equal(before.length, after.length);
    const hash = createHash('sha256').update(before).digest('hex');
    for (const [format, extension] of [['markdown', 'md'], ['latex', 'tex']] as const) {
      const path = join(root, `source.${extension}`);
      const revision: Revision = { id: '00000000-0000-4000-8000-000000000001', document_id: '00000000-0000-4000-8000-000000000002', hash, filename: `source.${extension}`, mime: 'text/plain', storage_path: path, byte_size: String(before.length), parse_status: 'queued', format, current_revision_id: '00000000-0000-4000-8000-000000000001' };
      await writeFile(path, before);
      assert.equal((await withProcessingContext(1, hash, () => parseRevision(revision))).blocks[0]?.text, before.toString().trim());
      await writeFile(path, after);
      await assert.rejects(withProcessingContext(2, hash, () => parseRevision(revision)), { code: 'source_changed' });
      await assert.rejects(parseRevision(revision), { code: 'source_changed' });
      const legacy = processingPlan(); legacy.processors.text = 'legacy';
      assert.equal((await withProcessingContext(3, hash, () => parseRevision(revision), legacy)).blocks[0]?.text, after.toString().trim());
    }
  } finally {
    closeProcessingWorker();
    for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(root, { recursive: true, force: true });
  }
});
