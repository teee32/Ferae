import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { processingPlan, selectedProcessor, withProcessingContext } from '../../server/processing/context.js';
import { uploadChunkBytes } from '../../server/uploads/limits.js';

test('automatic assembly is bounded, respects explicit selection and pins its initial branch', async t => {
  const keys = ['FERAE_PROCESSING_POLICY','FERAE_PROCESSING_WORKER','FERAE_FILE_PROCESSOR',
    'FERAE_TEXT_PROCESSOR','FERAE_STRUCTURE_PROCESSOR','FERAE_EPUB_PROCESSOR','FERAE_PDF_TEXT_PROCESSOR'];
  const saved = { ...process.env };
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  for (const key of keys) delete process.env[key];
  const candidate = { format:'csv', bytes:uploadChunkBytes + 1 };
  // Probe only availability here. Native operation and handshake have separate tests.
  process.env.FERAE_PROCESSING_WORKER = process.execPath;
  assert.equal(processingPlan(candidate).processors.file, 'legacy');
  process.env.FERAE_PROCESSING_POLICY = 'auto';
  const selected = 'legacy';
  const plan = processingPlan(candidate);
  assert.equal(plan.assembly, 'stream');
  assert.deepEqual(plan.processors, { file:selected, structure:'legacy', text:'legacy', epub:'legacy', pdf_text:'legacy' });
  for (const bytes of [0, 1, uploadChunkBytes - 1, uploadChunkBytes, 4*uploadChunkBytes + 1, NaN]) {
    const automatic = processingPlan({ format:'csv', bytes });
    assert.equal(automatic.processors.file, 'legacy');
    assert.equal(automatic.assembly, !Number.isSafeInteger(bytes) || !bytes ? undefined : bytes <= uploadChunkBytes ? 'promote' : 'stream');
  }
  for (const format of ['pdf','epub','markdown','latex','office','unknown']) {
    assert.equal(processingPlan({...candidate, format}).processors.file, 'legacy');
  }
  for (const bytes of [uploadChunkBytes+1, 2*uploadChunkBytes, 4*uploadChunkBytes]) {
    assert.equal(processingPlan({format:'csv',bytes}).processors.file, selected);
  }
  process.env.FERAE_FILE_PROCESSOR = 'legacy';
  assert.equal(processingPlan(candidate).processors.file, 'legacy');
  delete process.env.FERAE_FILE_PROCESSOR;
  process.env.FERAE_PROCESSING_WORKER = '/unavailable/' + randomUUID();
  assert.equal(processingPlan(candidate).processors.file, 'legacy');
  process.env.FERAE_FILE_PROCESSOR = 'rust';
  await withProcessingContext(2,'d'.repeat(64),async () => {
    assert.equal(selectedProcessor('file'), selected);
  }, plan);
  const native = processingPlan({...candidate,bytes:1});
  assert.equal(native.processors.file,'rust');
  assert.equal(native.assembly,'native');
  assert.throws(() => withProcessingContext(1,'d'.repeat(64),async () => undefined, { ...plan, assembly: 'native' }), /装配方式/);
  process.env.FERAE_FILE_PROCESSOR = 'legacy';
  await withProcessingContext(3,'d'.repeat(64),async () => {
    assert.equal(selectedProcessor('file'), 'rust');
  }, native);
  process.env.FERAE_PROCESSING_POLICY = 'invalid';
  assert.throws(() => processingPlan(candidate), /FERAE_PROCESSING_POLICY/);
});
