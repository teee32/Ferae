// Isolate frontend digestFile and its real Blob reads. This does not simulate
// browser startup, scheduling, worker messaging, network or server-side work.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { digestFile } from '../sdk/client/src/uploads/hash-core.ts';
import { uploadChunkBytes } from '../server/uploads/limits.ts';
import { assemblyCsv,assemblySizes,chunkBytes } from './benchmark-processing-assembly.corpus.mjs';

const { values } = parseArgs({ options:{ output:{type:'string'} } });
const output = resolve(values.output);
assert.ok(!existsSync(output),'Use a new output filename');
assert.equal(uploadChunkBytes,chunkBytes);
const hash = data => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git',args,{cwd:new URL('..',import.meta.url),encoding:'utf8'}).trim();
function identity() {
  assert.equal(git('status','--porcelain','--untracked-files=no'),'','Use a clean application and driver');
  const entry = new URL(import.meta.resolve('hash-wasm'));
  return {sha:git('rev-parse','HEAD'),script_sha256:hash(readFileSync(new URL(import.meta.url))),
    corpus_sha256:hash(readFileSync(new URL('./benchmark-processing-assembly.corpus.mjs',import.meta.url))),
    hash_core_sha256:hash(readFileSync(new URL('../sdk/client/src/uploads/hash-core.ts',import.meta.url))),
    hash_wasm_sha256:hash(readFileSync(entry))};
}
const pinned = identity();
function start() {
  const wall = performance.now(), cpu = process.cpuUsage();
  return () => {
    const elapsed_ms = performance.now()-wall;
    const {user,system} = process.cpuUsage(cpu);
    return {elapsed_ms,process_cpu_ms:(user+system)/1000};
  };
}

function unicodeCsv() {
  // The first byte of 测 is in one chunk and its two continuation bytes in
  // the next. SHA-256 is always computed on the original bytes of each slice.
  const prefix = Buffer.from('温度,备注\r\n23.5,');
  const padding = Buffer.alloc(chunkBytes-1-prefix.length,0x78);
  const bytes = Buffer.concat([prefix,padding,Buffer.from('测量结果中文😀\r\n')]);
  assert.deepEqual(bytes.subarray(chunkBytes-1,chunkBytes+2),Buffer.from('测'));
  assert.deepEqual(Buffer.from(bytes.toString('utf8')),bytes);
  return bytes;
}

async function run(input,bytes) {
  const size = bytes.length;
  const chunks = [], progress = [];
  class MeasuredBlob extends Blob {
    slice(from,to,type) {
      const stop = start();
      const part = super.slice(from,to,type);
      const row = {offset:from,bytes:part.size,slice:stop()};
      chunks.push(row);
      const read = part.arrayBuffer.bind(part);
      part.arrayBuffer = async () => {
        const finish = start();
        const buffer = await read();
        row.read = finish();
        return buffer;
      };
      return part;
    }
  }
  const file = new MeasuredBlob([bytes],{type:'text/csv'});
  const stop = start();
  const result = await digestFile(file,uploadChunkBytes,n => progress.push(n));
  const digest = stop();
  // All reference calculations and comparisons are outside the observed call.
  assert.equal(result.sha256,hash(bytes));
  assert.equal(chunks.length,Math.ceil(size/chunkBytes));
  assert.equal(result.chunks.length,chunks.length);
  assert.equal(progress.length,chunks.length);
  for (const [i,chunk] of chunks.entries()) {
    const start = i*chunkBytes;
    const end = Math.min(start+chunkBytes,size);
    assert.equal(chunk.offset,start);
    assert.equal(chunk.bytes,end-start);
    assert.equal(progress[i],end);
    assert.ok(chunk.read);
    assert.equal(result.chunks[i],hash(bytes.subarray(start,end)));
  }
  return {input,bytes:size,utf16_units:bytes.toString('utf8').length,sha256:result.sha256,digest,chunks,progress};
}
function summarize(samples) {
  const stats = key => {
    const sorted = samples.map(row => row[key]).sort((a,b) => a-b);
    const q = p => sorted[Math.ceil(sorted.length*p)-1];
    return {n:samples.length,p50:q(.5),p95:q(.95),...(samples.length>=100 && {p99:q(.99)}),max:sorted.at(-1)};
  };
  return {elapsed_ms:stats('elapsed_ms'),process_cpu_ms:stats('process_cpu_ms')};
}

const runs = [];
for (const size of assemblySizes) runs.push(await run('assembly-csv',assemblyCsv(size)));
runs.push(await run('unicode-byte-boundary',unicodeCsv()));
assert.deepEqual(identity(),pinned);
const chunks = runs.flatMap(run => run.chunks);
const summary = {
  digest:summarize(runs.map(run => run.digest)),
  slice:summarize(chunks.map(chunk => chunk.slice)),
  read:summarize(chunks.map(chunk => chunk.read)),
};
writeFileSync(output,JSON.stringify({schema:1,diagnostic:true,...pinned,node:process.version,
  chunk_bytes:chunkBytes,summary,runs,caveats:[
    'The production frontend hashing routine runs in Node.js on memory-backed Blobs, outside a browser or web worker.',
    'Fixture generation and reference SHA-256 checks are excluded. The first digest includes hash-wasm initialization.',
    'Read and slice spans are nested in digest. CPU covers the whole Node process. Do not add overlapping durations.',
    'One pass in fixed order. Pooled sizes and warm-up differ. No throughput or per-size percentile claim.',
  ]},null,2)+'\n',{mode:0o600,flag:'wx'});
