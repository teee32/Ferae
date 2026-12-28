#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const directory = path.resolve('work/v2-tests/compiler');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const tokenFile = path.join(directory, 'token');
writeFileSync(tokenFile, randomBytes(32).toString('base64url'), { mode: 0o444 }); chmodSync(tokenFile, 0o444);
const name = 'ferae-compiler-test-' + randomBytes(8).toString('hex');
function docker(args, input) {
  const result = spawnSync('docker', args, { encoding: 'utf8', input, maxBuffer: 4 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(result.stderr || 'Docker compiler test failed.');
  return result.stdout;
}
const client = `const fs=require('node:fs'); const body=JSON.parse(fs.readFileSync(0,'utf8')); fetch('http://127.0.0.1:8081/compile',{method:'POST',headers:{authorization:'Bearer '+fs.readFileSync('/run/secrets/compiler_token','utf8').trim(),'content-type':'application/json'},body:JSON.stringify(body)}).then(async r=>process.stdout.write(JSON.stringify({status:r.status,body:await r.json()}))).catch(e=>{console.error(e.message);process.exit(1)});`;
const compile = text => JSON.parse(docker(['exec', '-i', name, 'node', '-e', client], JSON.stringify({ main_file: 'main.tex', files: [{ path: 'main.tex', content_base64: Buffer.from(text).toString('base64') }] })));
try {
  docker(['run', '-d', '--name', name, '--network', 'none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=64', '--memory=1g', '--cpus=1', '--tmpfs', '/tmp:rw,nosuid,noexec,size=256m,mode=1777', '--mount', `type=bind,source=${tokenFile},target=/run/secrets/compiler_token,readonly`, '-e', 'LATEX_SERVICE_TOKEN_FILE=/run/secrets/compiler_token', '-e', 'COMPILE_TIMEOUT_MS=30000', process.env.FERAE_TEST_COMPILER_IMAGE || process.env.VIBE_TEST_COMPILER_IMAGE || 'ferae-compiler:local']);
  for (let attempt = 0; attempt < 30; attempt++) {
    try { docker(['exec', name, 'node', '-e', "fetch('http://127.0.0.1:8081/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]); break; }
    catch { if (attempt === 29) throw new Error('Compiler failed to become ready.'); await new Promise(resolve => setTimeout(resolve, 200)); }
  }
  const success = compile(readFileSync('deploy/compiler/warmup.tex', 'utf8'));
  assert.equal(success.status, 200, JSON.stringify(success.body));
  const pdf = Buffer.from(success.body.pdf_base64, 'base64');
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(success.body.synctex_base64);
  writeFileSync(path.join(directory, 'compiled.pdf'), pdf, { mode: 0o600 });
  const refused = compile('\\documentclass{article}\\begin{document}\\input{/run/secrets/compiler_token}\\end{document}');
  assert.equal(refused.status, 422);
  assert.ok(!JSON.stringify(refused.body).includes(readFileSync(tokenFile, 'utf8')));
  console.log(`Isolated compiler passed: Chinese/math PDF ${pdf.length} bytes, SyncTeX, no network, absolute secret read rejected.`);
} finally {
  spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
  rmSync(tokenFile, { force: true });
}
