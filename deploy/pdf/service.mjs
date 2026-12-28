import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MIB = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const OWNER = 'vibe-pdf-source-v1';
const BINARIES = { info: '/usr/bin/pdfinfo', text: '/usr/bin/pdftotext', image: '/usr/bin/pdftoppm' };

export class PdfServiceError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** A single child process at a time; foreground page requests overtake queued indexing. */
export class ProcessQueue {
  active = false;
  pending = [];
  closed = false;
  constructor(maxPending = 32) { this.maxPending = maxPending; }
  run(task, { signal, priority = 'batch' } = {}) {
    if (this.closed) return Promise.reject(new PdfServiceError(503, 'service_stopping', 'PDF service is stopping.'));
    if (signal?.aborted) return Promise.reject(new PdfServiceError(499, 'request_cancelled', 'PDF request was cancelled.'));
    if (this.pending.length >= this.maxPending) return Promise.reject(new PdfServiceError(503, 'pdf_busy', 'PDF service is busy; retry shortly.'));
    return new Promise((resolveTask, reject) => {
      const item = { task, signal, priority, resolve: resolveTask, reject, abort: undefined };
      item.abort = () => {
        const index = this.pending.indexOf(item);
        if (index !== -1) { this.pending.splice(index, 1); reject(new PdfServiceError(499, 'request_cancelled', 'PDF request was cancelled.')); }
      };
      signal?.addEventListener('abort', item.abort, { once: true });
      this.pending.push(item);
      this.drain();
    });
  }
  drain() {
    if (this.active || this.closed || !this.pending.length) return;
    const foreground = this.pending.findIndex(item => item.priority === 'preview');
    const [item] = this.pending.splice(foreground < 0 ? 0 : foreground, 1);
    item.signal?.removeEventListener('abort', item.abort);
    this.active = true;
    Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => { this.active = false; this.drain(); });
  }
  close() {
    this.closed = true;
    for (const item of this.pending.splice(0)) {
      item.signal?.removeEventListener('abort', item.abort);
      item.reject(new PdfServiceError(503, 'service_stopping', 'PDF service is stopping.'));
    }
  }
}

/** Capture bounded output only. Never return Poppler stderr, document paths or tokens. */
export async function runPdfProcess(binary, args, { signal, cwd, timeout = 45_000, maxOutput = 8 * MIB, stderrResult = false, limitResources = process.platform === 'linux' && Object.values(BINARIES).includes(binary) } = {}) {
  if (signal?.aborted) throw new PdfServiceError(499, 'request_cancelled', 'PDF request was cancelled.');
  return new Promise((resolveProcess, reject) => {
    // The container's cgroup is the primary aggregate limit. A per-child address
    // space ceiling also works on rootless hosts that cannot delegate cgroups.
    // Verified against a real image-heavy 2 GiB PDF; no whole-file mmap required.
    const command = limitResources ? '/usr/bin/prlimit' : binary;
    const commandArgs = limitResources ? ['--as=1610612736:1610612736', '--core=0:0', '--', binary, ...args] : args;
    const child = spawn(command, commandArgs, {
      cwd, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TMPDIR: cwd ?? '/tmp', XDG_CACHE_HOME: cwd ?? '/tmp', OMP_THREAD_LIMIT: '1' },
    });
    let error;
    let size = 0;
    let errorSize = 0;
    const output = [];
    const errors = [];
    const kill = failure => {
      error ??= failure;
      try { if (child.pid) process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* already stopped */ }
    };
    const abort = () => kill(new PdfServiceError(499, 'request_cancelled', 'PDF request was cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => kill(new PdfServiceError(422, 'pdf_timeout', 'PDF page processing exceeded its time limit.')), timeout);
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > maxOutput) kill(new PdfServiceError(413, 'pdf_output_limit', 'PDF page output exceeds the processing limit.'));
      else output.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errorSize += chunk.length;
      if (stderrResult && errorSize <= 16 * 1024) errors.push(chunk);
      // Consume diagnostics without logging private document content.
    });
    child.once('error', () => { error ??= new PdfServiceError(503, 'pdf_engine_unavailable', 'The PDF engine could not be started.'); });
    child.once('close', (code, reason) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else if (code !== 0) reject(new PdfServiceError(422, reason === 'SIGKILL' ? 'pdf_resource_limit' : 'pdf_processing_failed', 'The PDF could not be processed within the available limits.'));
      else resolveProcess(Buffer.concat(stderrResult ? errors : output));
    });
    if (signal?.aborted) abort();
  });
}

function positive(value, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > maximum) throw new Error('Invalid PDF service resource limit.');
  return number;
}

function headers(res, type = 'application/json') {
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, no-store, no-transform');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}
function send(res, status, body) { headers(res); res.statusCode = status; res.end(JSON.stringify(body)); }
function failure(res, error) {
  if (res.destroyed || res.writableEnded) return;
  const known = error instanceof PdfServiceError;
  const status = known ? error.status : error?.code === 'ENOSPC' ? 507 : 500;
  if (status === 503) res.setHeader('Retry-After', '2');
  send(res, status, { error: { code: known ? error.code : status === 507 ? 'pdf_disk_full' : 'pdf_service_failed', message: known ? error.message : 'PDF processing is unavailable; the original file is preserved by the application.' } });
}

/** No user-controlled paths or URLs enter this service; only authenticated byte streams. */
export async function createPdfServer(options = {}) {
  const engineBuildId = options.engineBuildId;
  if (engineBuildId !== undefined && (typeof engineBuildId !== 'string' || !/^[A-Za-z0-9._+-]{1,96}$/u.test(engineBuildId))) throw new Error('Invalid PDF engine build identity.');
  const buildIdentity = engineBuildId === undefined ? {} : { engine_build_id: engineBuildId };
  const { token } = options;
  if (typeof token !== 'string' || token.length < 32) throw new Error('PDF_SERVICE_TOKEN must contain at least 32 characters.');
  const dataDir = resolve(options.dataDir ?? '/var/lib/ferae-pdf');
  const maxSourceBytes = positive(options.maxSourceBytes, 2 * 1024 * MIB, 2 * 1024 * MIB);
  const maxCacheBytes = positive(options.maxCacheBytes, 4 * 1024 * MIB);
  const maxSources = positive(options.maxSources, 2, 16);
  const idleMs = positive(options.idleMs, 30 * 60_000);
  const minFreeBytes = positive(options.minFreeBytes, 64 * MIB);
  const now = options.now ?? Date.now;
  const binaries = options.binaries ?? BINARIES; // Trusted test injection; never populated from HTTP.
  const execute = options.execute ?? runPdfProcess;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // Only remove directories bearing our own marker. Unrelated paths are untouched.
  for (const item of await readdir(dataDir, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^source-[0-9a-f-]{36}-/u.test(item.name)) continue;
    const directory = join(dataDir, item.name);
    if ((await readFile(join(directory, '.owner'), 'utf8').catch(() => '')) === OWNER) await rm(directory, { recursive: true, force: true });
  }
  const versionText = (await execute(binaries.info, ['-v'], { timeout: 5_000, maxOutput: 16 * 1024, stderrResult: true })).toString('utf8');
  const engineVersion = /pdfinfo version ([\w.+~-]+)/u.exec(versionText)?.[1];
  if (!engineVersion) throw new Error('Could not determine the Poppler version.');
  const sources = new Map();
  const controllers = new Set();
  const requests = new Set();
  const queue = new ProcessQueue();
  let stopping = false;
  let storeLock = Promise.resolve();
  const locked = task => {
    const result = storeLock.then(task);
    storeLock = result.catch(() => undefined);
    return result;
  };
  const describe = source => ({ source_id: source.id, size: source.size, sha256: source.sha256, engine_version: engineVersion, ...buildIdentity, ...(source.pages ? { pages: source.pages } : {}) });
  const remove = async source => { sources.delete(source.id); await rm(source.directory, { recursive: true, force: true }); };
  const expire = () => locked(async () => {
    for (const source of sources.values()) if (!source.refs && now() - source.touched >= idleMs) await remove(source);
  });
  const housekeeping = setInterval(() => { void expire().catch(() => undefined); }, Math.min(idleMs, 30_000));
  housekeeping.unref();
  async function allocate(size, sha256) {
    return locked(async () => {
      if (stopping) throw new PdfServiceError(503, 'service_stopping', 'PDF service is stopping.');
      while (sources.size >= maxSources || [...sources.values()].reduce((sum, source) => sum + source.size, 0) + size > maxCacheBytes) {
        const oldest = [...sources.values()].filter(source => !source.refs).sort((a, b) => a.touched - b.touched)[0];
        if (!oldest) throw new PdfServiceError(503, 'pdf_cache_busy', 'PDF sources are in use; retry shortly.');
        await remove(oldest);
      }
      const disk = await statfs(dataDir, { bigint: true });
      const pending = [...sources.values()].filter(source => !source.ready).reduce((sum, source) => sum + source.size - source.received, 0);
      if (disk.bavail * disk.bsize < BigInt(size + pending + minFreeBytes)) throw new PdfServiceError(507, 'pdf_disk_full', 'Insufficient working space for this PDF.');
      const id = randomUUID();
      const directory = await mkdtemp(join(dataDir, `source-${id}-`));
      await writeFile(join(directory, '.owner'), OWNER, { flag: 'wx', mode: 0o600 });
      const source = { id, directory, path: join(directory, 'input.pdf'), size, sha256, received: 0, ready: false, refs: 1, touched: now() };
      sources.set(id, source);
      return source;
    });
  }
  function obtain(id) {
    const source = sources.get(id);
    if (!source?.ready || (!source.refs && now() - source.touched >= idleMs)) throw new PdfServiceError(404, 'source_expired', 'PDF source expired; transfer the original again.');
    source.refs++;
    source.touched = now();
    return source;
  }
  function release(source) { source.refs--; source.touched = now(); }
  async function metadata(source, signal, priority) {
    if (!source.pages) {
      const info = await queue.run(() => execute(binaries.info, ['-enc', 'UTF-8', source.path], { cwd: source.directory, signal, timeout: 30_000, maxOutput: 512 * 1024 }), { signal, priority });
      const value = info.toString('utf8');
      if (/^Encrypted:\s+yes/imu.test(value)) throw new PdfServiceError(422, 'pdf_encrypted', 'Encrypted PDFs must be unlocked before online processing.');
      const pages = Number(/^Pages:\s+(\d+)\s*$/mu.exec(value)?.[1]);
      if (!Number.isSafeInteger(pages) || pages < 1) throw new PdfServiceError(422, 'pdf_invalid', 'The PDF has no readable pages.');
      if (pages > 10_000) throw new PdfServiceError(413, 'pdf_page_limit', 'PDF page count exceeds the 10000-page limit.');
      source.pages = pages;
    }
    return describe(source);
  }
  async function handle(req, res, signal) {
    if (req.method === 'GET' && req.url === '/health') return send(res, stopping ? 503 : 200, { status: stopping ? 'stopping' : 'ok', engine: 'poppler', engine_version: engineVersion, ...buildIdentity });
    const auth = String(req.headers.authorization ?? '');
    const expected = Buffer.from(token);
    const supplied = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new PdfServiceError(401, 'unauthorized', 'PDF service authorization required.');
    if (stopping) throw new PdfServiceError(503, 'service_stopping', 'PDF service is stopping.');
    const url = new URL(req.url ?? '/', 'http://pdf.internal');
    const priority = url.searchParams.get('priority') === 'preview' ? 'preview' : 'batch';
    if (req.method === 'POST' && url.pathname === '/sources') {
      if (String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/pdf' || (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity')) throw new PdfServiceError(415, 'pdf_content_type', 'Send an uncompressed application/pdf byte stream.');
      const rawSize = String(req.headers['content-length'] ?? '');
      const size = Number(rawSize);
      if (!/^[1-9]\d*$/u.test(rawSize) || !Number.isSafeInteger(size)) throw new PdfServiceError(411, 'pdf_length_required', 'A valid Content-Length is required.');
      if (size > maxSourceBytes || size > maxCacheBytes) throw new PdfServiceError(413, 'pdf_source_limit', 'PDF source exceeds the configured 2 GiB limit.');
      const sha256 = String(req.headers['x-content-sha256'] ?? '');
      if (!/^[a-f0-9]{64}$/u.test(sha256)) throw new PdfServiceError(400, 'pdf_hash_required', 'A lowercase SHA-256 digest is required.');
      // Reusing identical sources still validates the actual stream, not just its header.
      const existing = [...sources.values()].find(source => source.ready && (source.refs || now() - source.touched < idleMs) && source.sha256 === sha256 && source.size === size);
      const source = existing ? obtain(existing.id) : await allocate(size, sha256);
      let received = 0;
      let leading = Buffer.alloc(0);
      const hash = createHash('sha256');
      try {
        const meter = new Transform({ transform(chunk, _encoding, done) {
          received += chunk.length;
          if (!existing) source.received = received;
          if (received > size) return done(new PdfServiceError(413, 'pdf_length_mismatch', 'PDF body exceeds its declared length.'));
          hash.update(chunk);
          if (leading.length < 1024) leading = Buffer.concat([leading, chunk.subarray(0, 1024 - leading.length)]);
          done(null, chunk);
        } });
        const destination = existing ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : createWriteStream(source.path, { flags: 'wx', mode: 0o600 });
        await pipeline(req, meter, destination, { signal });
        if (received !== size) throw new PdfServiceError(400, 'pdf_length_mismatch', 'PDF body is shorter than its declared length.');
        if (hash.digest('hex') !== sha256) throw new PdfServiceError(422, 'pdf_hash_mismatch', 'PDF source failed its SHA-256 integrity check.');
        if (!leading.toString('latin1').includes('%PDF-')) throw new PdfServiceError(415, 'pdf_invalid', 'The source does not contain a PDF header.');
        source.ready = true;
        send(res, existing ? 200 : 201, describe(source));
      } catch (error) {
        if (!existing) await locked(() => remove(source));
        throw error;
      } finally { release(source); }
      return;
    }
    const match = /^\/sources\/([^/]+)(?:\/pages\/([1-9]\d*)\/(text|image))?$/u.exec(url.pathname);
    if (!match || !UUID.test(match[1])) throw new PdfServiceError(404, 'not_found', 'PDF service route not found.');
    const source = obtain(match[1]);
    try {
      if (!match[2] && req.method === 'DELETE') {
        await locked(() => {
          if (source.refs > 1) throw new PdfServiceError(409, 'source_in_use', 'PDF source is currently in use.');
          return remove(source);
        });
        return send(res, 200, { deleted: true });
      }
      if (req.method !== 'GET') throw new PdfServiceError(405, 'method_not_allowed', 'Method not allowed.');
      const info = await metadata(source, signal, priority);
      if (!match[2]) return send(res, 200, info);
      const page = Number(match[2]);
      if (!Number.isSafeInteger(page) || page > info.pages) throw new PdfServiceError(404, 'pdf_page_not_found', 'PDF page not found.');
      const text = match[3] === 'text';
      const args = text
        ? ['-f', String(page), '-l', String(page), '-bbox-layout', '-cropbox', '-enc', 'UTF-8', source.path, '-']
        : ['-f', String(page), '-l', String(page), '-singlefile', '-cropbox', '-scale-to', '2048', '-jpeg', '-jpegopt', 'quality=85', source.path];
      const output = await queue.run(() => execute(text ? binaries.text : binaries.image, args, { cwd: source.directory, signal, timeout: 45_000, maxOutput: text ? 8 * MIB : 16 * MIB }), { signal, priority });
      if (!text && !(output[0] === 0xff && output[1] === 0xd8 && output[output.length - 2] === 0xff && output[output.length - 1] === 0xd9)) throw new PdfServiceError(422, 'pdf_image_invalid', 'The PDF engine did not produce a valid page image.');
      headers(res, text ? 'application/xml; charset=utf-8' : 'image/jpeg');
      res.setHeader('Content-Length', output.length);
      res.setHeader('X-PDF-Engine-Version', engineVersion);
      if (engineBuildId !== undefined) res.setHeader('X-PDF-Engine-Build-Id', engineBuildId);
      res.end(output);
    } finally { release(source); }
  }
  const server = createServer({ requestTimeout: 15 * 60_000, headersTimeout: 30_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    req.once('aborted', abort);
    const onClose = () => { if (!res.writableEnded) abort(); };
    res.once('close', onClose);
    const done = handle(req, res, controller.signal).catch(error => failure(res, error)).finally(() => {
      req.off('aborted', abort); res.off('close', onClose); controllers.delete(controller); requests.delete(done);
    });
    requests.add(done);
  });
  server.stop = async () => {
    if (stopping) return;
    stopping = true; clearInterval(housekeeping); queue.close();
    for (const controller of controllers) controller.abort();
    const closed = new Promise(resolveClose => server.close(() => resolveClose()));
    server.closeAllConnections();
    await Promise.allSettled([...requests]);
    await closed;
    await storeLock;
    for (const source of sources.values()) await remove(source);
  };
  server.pdfState = () => ({ sources: sources.size, reserved_bytes: [...sources.values()].reduce((sum, source) => sum + source.size, 0), active: queue.active, queued: queue.pending.length });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const token = process.env.PDF_SERVICE_TOKEN_FILE ? readFileSync(process.env.PDF_SERVICE_TOKEN_FILE, 'utf8').trim() : process.env.PDF_SERVICE_TOKEN;
  const engineBuildId = process.env.PDF_ENGINE_BUILD_ID ?? (process.env.PDF_ENGINE_BUILD_ID_FILE ? readFileSync(process.env.PDF_ENGINE_BUILD_ID_FILE, 'utf8').trim() : undefined);
  const server = await createPdfServer({ token, engineBuildId, dataDir: process.env.PDF_DATA_DIR, maxCacheBytes: process.env.PDF_CACHE_BYTES, maxSources: process.env.PDF_CACHE_SOURCES, idleMs: process.env.PDF_CACHE_IDLE_MS });
  server.listen(positive(process.env.PORT, 8082, 65535), '0.0.0.0');
  const stop = () => { void server.stop().then(() => process.exit(0), () => process.exit(1)); setTimeout(() => process.exit(1), 5_000).unref(); };
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
}
