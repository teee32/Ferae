import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { requestBeamWidths, sampleBeam } from '../../domain-sdk/engineering.js';
import { connectReading } from '../../domain-sdk/reading.js';

test('validate all widths before creating any project models', async t => {
  const client = connectReading({ project_id: randomUUID() });
  const save = t.mock.method(client, 'save', () => assert.fail('unexpected write'));
  for (const widths of [[40], [1, 2, 3, 4, 5, 6], [40, 40], [40, NaN], [40, 20001], [40, 0]]) {
    await assert.rejects(requestBeamWidths(client, randomUUID(), sampleBeam, widths), { code: 'invalid_beam' });
  }
  assert.equal(save.mock.callCount(), 0);
});

test('only request the exact sealed model and stop preparing widths after an interruption', async t => {
  const project_id = randomUUID();
  const client = connectReading({ project_id });
  const owner = randomUUID();
  const model = { id: randomUUID(), kind: 'beam-model', parent_id: null, project_id, sealed_at: new Date().toISOString() };
  let bytes: Uint8Array;
  const signal = new AbortController();
  const save = t.mock.method(client, 'save', async () => model);
  t.mock.method(client, 'version', async () => ({
    ...model, sha256: createHash('sha256').update(bytes).digest('hex'), byte_size: bytes.length,
  }));
  const download = t.mock.method(client, 'download', async () => bytes);
  const request = t.mock.method(client.approvals, 'request', () => assert.fail('unexpected request'));
  // Even a correctly hashed file is not the selected first model if the
  // saved width differs. Never publish a misleading review preview.
  bytes = new TextEncoder().encode(JSON.stringify({ ...sampleBeam, width_mm: 44 }));
  await assert.rejects(requestBeamWidths(client, owner, sampleBeam, [40, 44]), { code: 'invalid_beam' });
  bytes = new TextEncoder().encode(JSON.stringify(sampleBeam));
  download.mock.mockImplementationOnce(async () => {
    signal.abort();
    return bytes;
  });
  await assert.rejects(requestBeamWidths(client, owner, sampleBeam, [40, 44], signal.signal), { name: 'AbortError' });
  assert.equal(save.mock.callCount(), 2);
  assert.equal(request.mock.callCount(), 0);
});
