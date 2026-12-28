import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { checkedAssembly, type AssemblyInput } from '../../server/processing/files.js';

const content = Buffer.alloc(513, 65);
const sha256 = createHash('sha256').update(content).digest('hex');
const file = { bytes: content.length, sha256 };
const identity = { dev: '8', ino: '9007199254740993', mtime_ns: '940551600000000001', ctime_ns: '940551600000000002' };
const request = { ...file, chunks: [{ path: 'chunk', ...file }], output: 'part' };
const extension = { verified_chunk_v1: identity };
const result = { ...file, leading: [...content.subarray(0, 512)] };

test('a native single chunk can move only after the exact identity is acknowledged', () => {
  const expected = { ...file, leading: content.subarray(0, 512) };
  assert.deepEqual(checkedAssembly(request, [result]), expected);
  assert.deepEqual(checkedAssembly({ ...request, ...extension }, [result]), expected);
  assert.deepEqual(checkedAssembly({ ...request, ...extension }, [{ ...result, ...extension }]), { ...expected, promote: true });
});

test('a partial or unexpected acknowledgement never becomes a successful legacy assembly', () => {
  const input = { ...request, ...extension };
  const verified = { ...result, ...extension };
  const reject = (args: AssemblyInput, rows: unknown[]) =>
    assert.throws(() => checkedAssembly(args, rows), { code: 'processing_output_invalid' });
  reject(request, [verified]);
  reject({ ...input, chunks: [...input.chunks, ...input.chunks] }, [verified]);
  reject({ ...input, chunks: [{ ...input.chunks[0]!, sha256: '0'.repeat(64) }] }, [verified]);
  reject({ ...input, chunks: [{ ...input.chunks[0]!, bytes: file.bytes - 1 }] }, [verified]);
  for (const field of Object.keys(identity)) {
    reject(input, [{ ...verified, verified_chunk_v1: { ...identity, [field]: '0' } }]);
  }
  for (const bad of [null, true, undefined, {}, { ...identity, ino: 9007199254740992 }]) {
    reject(input, [{ ...result, verified_chunk_v1: bad }]);
  }
  reject(input, [verified, verified]);
  reject(input, [{ ...verified, bytes: 1 }]);
  reject(input, [{ ...verified, sha256: '0'.repeat(64) }]);
  reject(input, [{ ...verified, leading: result.leading.slice(1) }]);
  reject(input, [{ ...verified, leading: [256, ...result.leading.slice(1)] }]);
});
