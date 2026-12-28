#!/usr/bin/env node
// Run against a locally reviewed image only; all containers/networks/volumes are
// disposable, uniquely named, and never touch application or database volumes.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { pdfFixture } from '../tests/support/fixtures.mjs';

const execute = promisify(execFile);
const argument = (name, fallback) => { const index = process.argv.indexOf(name); return index < 0 ? fallback : process.argv[index + 1]; };
const legacy = process.argv.includes('--legacy');
const image = argument('--image', legacy ? 'ferae-pdf:local' : 'ferae-pdf:rust');
const compare = argument('--compare');
const file = resolve(argument('--file', 'work/pdf-verification/large.pdf'));
const report = resolve(argument('--report', legacy ? 'work/pdf-verification/legacy.json' : 'work/pdf-verification/container.json'));
const source = JSON.parse(await readFile(file + '.json', 'utf8'));
const docker = async args => (await execute('docker', args, { maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const imageId = await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('A locally built PDF image is required.');
// The legacy image does not include curl. Use the same local client image
// for both arms, by immutable ID to avoid an implicit pull.
const clientImage = legacy
  ? await docker(['image', 'inspect', '--format', '{{.Id}}', argument('--client-image', 'ferae-pdf:rust')]) : imageId;
assert.match(clientImage, /^sha256:[a-f0-9]{64}$/);
assert.equal((await stat(file)).size, source.bytes);
const prefix = `ferae-pdf-verify-${randomUUID()}`;
const network = prefix + '-net'; const volume = prefix + '-cache';
const client = prefix + '-client';
const token = 'synthetic-' + randomUUID();
const cleanup = [];
// A separate curl container speaks the actual private-network HTTP protocol.
// Feed curl's stdin with backpressure. Never mount the source into the PDF
// service, expose a port on the host or allocate a second multi-GiB input copy.
async function request(path, { bytes, inputFile, size, sha256 } = {}) {
  const upload = bytes !== undefined || inputFile !== undefined;
  const args = ['exec', '-i', '--user', '1000', client, 'curl', '--silent', '--show-error', '--include', '--http1.1', '--noproxy', '*', '--max-time', '900', '--header', 'Expect:', '--header', `Authorization: Bearer ${token}`];
  if (upload) args.push('--request', 'POST', '--header', 'Content-Type: application/pdf', '--header', `Content-Length: ${size ?? bytes.length}`, '--header', `X-Content-SHA256: ${sha256 ?? createHash('sha256').update(bytes).digest('hex')}`, ...(inputFile ? ['--header', 'Transfer-Encoding:', '--upload-file', '-'] : ['--data-binary', '@-']));
  args.push(`http://${prefix}:8082${path}`);
  return new Promise((resolveRequest, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let total = 0; const chunks = []; let diagnostics = '';
    child.stdout.on('data', chunk => { total += chunk.length; if (total > 20 * 1024 ** 2) child.kill(); else chunks.push(chunk); });
    child.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk.toString()).slice(0, 1024); }); child.on('error', reject);
    if (inputFile) {
      pipeline(createReadStream(inputFile), child.stdin).catch(error => {
        child.kill();
        reject(error);
      });
    } else {
      child.stdin.on('error', reject);
      child.stdin.end(bytes);
    }
    child.on('close', code => {
      if (code !== 0) { reject(new Error(`Private PDF HTTP transport failed (${code}): ${diagnostics}`)); return; }
      const output = Buffer.concat(chunks); const split = output.indexOf('\r\n\r\n');
      if (split < 0) { reject(new Error('Invalid private PDF HTTP response.')); return; }
      const status = Number(output.subarray(0, split).toString().match(/^HTTP\/1\.1 (\d+)/)?.[1]);
      const body = output.subarray(split + 4);
      resolveRequest({ status, body, json: () => JSON.parse(body.toString('utf8')) });
    });
  });
}
async function healthy() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await request('/health').catch(() => null);
    if (response?.status === 200) return response.json();
    await delay(100);
  }
  throw new Error('Disposable PDF container did not become healthy.');
}
try {
  const warnings = JSON.parse(await docker(['info', '--format', '{{json .Warnings}}'])) ?? [];
  await docker(['network', 'create', '--internal', network]);
  cleanup.unshift(['network', 'rm', network]);
  await docker(['volume', 'create', volume]);
  cleanup.unshift(['volume', 'rm', volume]);
  await docker(['run', '-d', '--name', prefix, '--network', network, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '64', '--memory', '2g', '--cpus', '2', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m,mode=1777', '--mount', `type=volume,source=${volume},target=/var/lib/ferae-pdf`, '-e', `PDF_SERVICE_TOKEN=${token}`, imageId]);
  cleanup.unshift(['rm', '--force', prefix]);
  await docker(['run', '-d', '--name', client, '--network', network, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--no-healthcheck', '--entrypoint', '/bin/sleep', clientImage, 'infinity']);
  cleanup.unshift(['rm', '--force', client]);
  const health = await healthy();
  assert.equal(health.engine, 'poppler'); assert.equal(health.engine_version, '22.12.0');
  assert.match(health.engine_build_id, /^[a-f0-9]{64}$/);
  const user = await docker(['exec', prefix, 'id', '-u']); assert.equal(user, '1000');
  const permissions = await docker(['exec', prefix, 'stat', '-c', '%a %u', '/var/lib/ferae-pdf']); assert.equal(permissions, '700 1000');
  await assert.rejects(docker(['exec', prefix, 'touch', '/opt/pdf/forbidden-write']));
  const internal = await docker(['network', 'inspect', '--format', '{{.Internal}}', network]); assert.equal(internal, 'true');
  const hostConfig = JSON.parse(await docker(['inspect', '--format', '{{json .HostConfig}}', prefix]));
  assert.equal(hostConfig.ReadonlyRootfs, true); assert.ok(hostConfig.CapDrop.includes('ALL'));
  const limitsConfigured = hostConfig.PidsLimit === 64 && hostConfig.Memory === 2 * 1024 ** 3 && hostConfig.NanoCpus === 2 * 1e9;
  const kernelLimits = {};
  for (const file of ['cpu.max', 'memory.max', 'pids.max']) {
    const limit = await docker(['exec', prefix, 'cat', '/sys/fs/cgroup/' + file]).catch(() => null);
    kernelLimits[file] = limit?.trim() ?? null;
  }
  const [quota, period] = (kernelLimits['cpu.max'] ?? '').split(' ').map(Number);
  const limitsVisible = Number.isFinite(quota) && period > 0 && quota / period === 2 &&
    kernelLimits['memory.max'] === String(2 * 1024 ** 3) && kernelLimits['pids.max'] === '64';
  let materials;
  if (!legacy) {
    const sources = await docker(['exec', prefix, 'cat', '/opt/pdf/source-packages.txt']);
    for (const component of ['poppler', 'glibc', 'zlib']) {
      assert(sources.split('\n').some(line => line.startsWith(component + '=')), 'Missing ' + component + ' source');
    }
    const hashes = await docker(['exec', prefix, 'cat', '/opt/pdf/source-sha256.txt']);
    await docker(['exec', '--workdir', '/opt/pdf/source', prefix, 'sha256sum', '--check', '--quiet', '/opt/pdf/source-sha256.txt']);
    materials = { packages: sources.trim().split('\n').length, files: hashes.trim().split('\n').length,
      inventory_sha256: createHash('sha256').update(sources).digest('hex'), checksums_verified: true };
  }
  const started = Date.now();
  console.error('PDF container streaming', source.bytes, 'bytes over its private network.');
  const transfer = await request('/sources', { inputFile: file, size: source.bytes, sha256: source.sha256 });
  assert.equal(transfer.status, 201); const accepted = transfer.json();
  assert.equal(accepted.sha256, source.sha256);
  const metadata = await request(`/sources/${accepted.source_id}`); assert.equal(metadata.status, 200);
  const info = metadata.json(); assert.equal(info.pages, source.pages); const pages = [];
  for (const page of [1, info.pages]) {
    const text = await request(`/sources/${accepted.source_id}/pages/${page}/text?priority=preview`); assert.equal(text.status, 200);
    assert.match(text.body.toString(), /Blade/); assert.match(text.body.toString(), /cooling/); assert.match(text.body.toString(), /turbine/);
    const image = await request(`/sources/${accepted.source_id}/pages/${page}/image?priority=preview`); assert.equal(image.status, 200);
    assert.deepEqual([...image.body.subarray(0, 2)], [255, 216]);
    pages.push({ page, text_bytes: text.body.length, image_bytes: image.body.length,
      text_sha256: createHash('sha256').update(text.body).digest('hex'),
      image_sha256: createHash('sha256').update(image.body).digest('hex') });
  }
  const verified = { bytes: source.bytes, sha256: source.sha256, page_count: info.pages, engine_version: info.engine_version, pages, elapsed_ms: Date.now() - started };
  const memory = await docker(['exec', prefix, 'grep', '^VmHWM:', '/proc/1/status']);
  const parentHighWaterKiB = Number(memory.match(/^VmHWM:\s*(\d+) kB$/)?.[1]);
  assert(parentHighWaterKiB > 0);
  await docker(['exec', prefix, '/bin/sh', '-c', 'printf keep > /var/lib/ferae-pdf/foreign']);
  await docker(['restart', '--time', '10', prefix]);
  const restarted = await healthy(); assert.equal(restarted.engine_build_id, health.engine_build_id);
  assert.equal((await request(`/sources/${accepted.source_id}`)).status, 404);
  assert.equal(await docker(['exec', prefix, 'cat', '/var/lib/ferae-pdf/foreign']), 'keep');
  const bytes = pdfFixture();
  const uploaded = await request('/sources', { bytes });
  assert.equal(uploaded.status, 201); const cached = uploaded.json();
  await docker(['kill', '--signal', 'KILL', prefix]); await docker(['start', prefix]);
  await healthy();
  assert.equal((await request(`/sources/${cached.source_id}`)).status, 404);
  assert.equal(await docker(['exec', prefix, 'find', '/var/lib/ferae-pdf', '-maxdepth', '1', '-type', 'd', '-name', 'source-*']), '');
  assert.equal(await docker(['exec', prefix, 'cat', '/var/lib/ferae-pdf/foreign']), 'keep');
  const executable = legacy ? '/opt/pdf/service.mjs' : '/opt/pdf/ferae-pdf-service';
  const sha256 = (await docker(['exec', prefix, 'sha256sum', executable])).split(' ')[0];
  const build = await docker(['exec', prefix, 'cat', legacy ? '/opt/pdf/node-version.txt' : '/opt/pdf/build-record.txt']);
  await docker(['stop', '--time', '10', prefix]);
  assert.equal(await docker(['inspect', '--format', '{{.State.ExitCode}}', prefix]), '0');
  const result = {
    image_id: imageId, client_image_id: clientImage, implementation: legacy ? 'legacy' : 'rust',
    ...(legacy ? { script_sha256: sha256 } : { binary_sha256: sha256 }),
    parent_high_water_kib: parentHighWaterKiB, build_record: build, health,
    requested_limits: { cpu: 2, memory_bytes: 2 * 1024 ** 3, pids: 64 },
    observed_limits: { nano_cpus: hostConfig.NanoCpus, memory_bytes: hostConfig.Memory, pids: hostConfig.PidsLimit },
    requested_limits_retained: limitsConfigured, kernel_limits: kernelLimits, limits_visible: limitsVisible,
    ...(materials && { materials }), docker_warnings: warnings,
    aggregate_resource_enforcement_verified: false,
    isolation_checks: { non_root: true, read_only_root: true, capabilities_dropped: true, private_cache_permissions: true, internal_network: true },
    recovery_checks: { graceful_restart_expires_handles: true, forced_restart_cleans_owned_cache: true, foreign_files_preserved: true, shutdown_exit_zero: true },
    large_pdf: verified,
    notes: [
      'Correctness run. Parent VmHWM excludes Poppler children and the transport client.',
      'Requested cgroup limits require target-host enforcement verification; Docker warnings are preserved.',
      'This container run does not replace native Windows/macOS installation or sandbox acceptance.',
    ],
  };
  await mkdir(dirname(report), { recursive: true }); await writeFile(report, JSON.stringify(result, null, 2) + '\n');
  if (compare) {
    const other = JSON.parse(await readFile(compare, 'utf8'));
    assert.notEqual(other.implementation, result.implementation);
    assert.equal(other.client_image_id, clientImage);
    assert.deepEqual(other.requested_limits, result.requested_limits);
    assert.deepEqual(other.observed_limits, result.observed_limits);
    assert.deepEqual(other.kernel_limits, result.kernel_limits);
    assert.deepEqual({ ...other.large_pdf, elapsed_ms: 0 }, { ...result.large_pdf, elapsed_ms: 0 });
  }
  console.log(JSON.stringify(result));
} finally {
  for (const args of cleanup) {
    try { await docker(args); }
    catch {
      console.error('Could not release disposable PDF resource', args.at(-1));
      process.exitCode = 1;
    }
  }
}
