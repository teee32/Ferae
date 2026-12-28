import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProcessingWorker } from '../../server/processing/client.js';

test('malformed native frames reject the attempt without crashing the API and permit restart', { timeout: 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ferae-corrupt-worker-'));
  try {
    for (const mode of ['null-ready', 'array-ready', 'bad-transports', 'wrong-version', 'null-frame', 'null-progress', 'null-complete', 'null-error', 'null-fragment', 'missing-batch', 'null-fragment-result', 'bad-completion', 'wrong-identity', 'ready-then-exit', 'late-completion', 'repeated-cancel']) {
      await t.test(mode, async tt => {
        const script = join(root, `${mode}.mjs`); const marker = join(root, `${mode}.used`);
        await writeFile(script, `
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
const mode = ${JSON.stringify(mode)};
const marker = ${JSON.stringify(marker)};
const corrupt = !existsSync(marker); writeFileSync(marker, 'used');
const write = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
let firstFrame; let cancelScheduled=false;
const complete = frame => { const payload=[{start:0,end:5}]; write({...frame,kind:'batch',payload}); write({...frame,kind:'complete',sequence:1,payload:{count:1,batch_count:1,result_count:1,result_sha256:createHash('sha256').update(JSON.stringify(payload)+'\\n').digest('hex')}}); };
const ready = {kind:'ready',protocol_version:1,engine_version:'vibe-processing-1'};
write(corrupt && mode==='null-ready' ? null : corrupt && mode==='array-ready' ? [] : corrupt && mode==='wrong-version' ? {...ready,protocol_version:2} : corrupt && mode==='bad-transports' ? {...ready,transports:[null]} : ready);
if (corrupt && mode==='ready-then-exit') process.exit(0);
createInterface({input:process.stdin}).on('line', line => {
  const r=JSON.parse(line); const frame={protocol_version:1,engine_version:'vibe-processing-1',request_id:r.request_id,attempt:r.attempt,source_fingerprint:r.source_fingerprint,source_identity:r.source_identity,sequence:0};
  if(mode==='repeated-cancel') {
    if(r.operation==='cancel') { if(!cancelScheduled) {cancelScheduled=true;setTimeout(()=>complete(firstFrame),200);} }
    else if(!firstFrame) firstFrame=frame;
    else setTimeout(()=>complete(frame),200);
    return;
  }
  if(corrupt) {
    if(mode==='late-completion' && r.operation!=='cancel') setTimeout(()=>{ const payload=[{start:0,end:5}]; write({...frame,kind:'batch',payload}); write({...frame,kind:'complete',sequence:1,payload:{count:1,batch_count:1,result_count:1,result_sha256:createHash('sha256').update(JSON.stringify(payload)+'\\n').digest('hex')}}); },200);
    else if(mode==='null-frame') write(null);
    else if(mode==='null-progress') write({...frame,kind:'progress',payload:null});
    else if(mode==='null-complete') write({...frame,kind:'complete',payload:null});
    else if(mode==='null-error') write({...frame,kind:'error',payload:null});
    else if(mode==='null-fragment') write({...frame,kind:'fragment',payload:null});
    else if(mode==='missing-batch') write({...frame,kind:'batch'});
    else if(mode==='null-fragment-result') write({...frame,kind:'fragment',payload:{text:'null',final:true}});
    else if(mode==='bad-completion') write({...frame,kind:'complete',payload:{batch_count:0,result_count:0,result_sha256:'forged'}});
    else if(mode==='wrong-identity') write({...frame,kind:'batch',source_identity:'forged',payload:[]});
    return;
  }
  const payload=[{start:0,end:5}]; write({...frame,kind:'batch',payload});
  write({...frame,kind:'complete',sequence:1,payload:{count:1,batch_count:1,result_count:1,result_sha256:createHash('sha256').update(JSON.stringify(payload)+'\\n').digest('hex')}});
});
`);
        const worker = new ProcessingWorker(root, process.execPath, [script]);
        try {
          if (mode === 'repeated-cancel') {
            tt.mock.timers.enable({ apis: ['setTimeout'] });
            const abort = new AbortController();
            const pending = assert.rejects(worker.run('split_utf16', Buffer.from('hello', 'utf16le'), abort.signal), { name: 'AbortError' });
            while (!(worker as unknown as { active: unknown }).active) await new Promise(resolve => setImmediate(resolve));
            tt.mock.timers.tick(119_000); abort.abort(); tt.mock.timers.tick(1000); await pending;
            const following = worker.run('split_utf16', Buffer.from('hello', 'utf16le'));
            while (!(worker as unknown as { active: unknown }).active) await new Promise(resolve => setImmediate(resolve));
            tt.mock.timers.tick(1000);
            assert.deepEqual((await following).flat(), [{ start: 0, end: 5 }]); tt.mock.timers.reset();
          } else if (mode === 'late-completion') {
            tt.mock.timers.enable({ apis: ['setTimeout'] });
            const pending = assert.rejects(worker.run('split_utf16', Buffer.from('hello', 'utf16le')), /处理超时/u);
            while (!(worker as unknown as { active: unknown }).active) await new Promise(resolve => setImmediate(resolve));
            tt.mock.timers.tick(120_000); await pending; tt.mock.timers.reset();
          } else await assert.rejects(worker.run('split_utf16', mode === 'ready-then-exit' ? Buffer.alloc(8 * 1024 * 1024) : Buffer.from('hello', 'utf16le')), /处理进程/u);
          assert.deepEqual((await worker.run('split_utf16', Buffer.from('hello', 'utf16le'))).flat(), [{ start: 0, end: 5 }]);
        } finally { worker.close(); }
      });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
