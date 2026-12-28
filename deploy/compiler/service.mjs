import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, mkdtemp, rm, access } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';

const MAX_BODY = 24 * 1024 * 1024;
const MAX_FILES = 128;
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 16 * 1024 * 1024;
const MAX_LOG = 64 * 1024;
const allowedExtensions = new Set(['.tex', '.bib', '.sty', '.cls', '.cfg', '.def', '.bst', '.bbx', '.cbx', '.lbx', '.clo', '.fd', '.ist', '.png', '.jpg', '.jpeg', '.pdf', '.eps', '.svg', '.ttf', '.otf']);

export class CompileError extends Error {
  constructor(status, code, message, log = '') { super(message); this.status = status; this.code = code; this.log = log; }
}

export function validateProject(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.files) || !body.files.length || body.files.length > MAX_FILES) {
    throw new CompileError(400, 'invalid_project', `A project must contain 1–${MAX_FILES} regular files.`);
  }
  const names = new Set();
  let total = 0;
  const files = body.files.map(file => {
    const name = file?.path;
    if (typeof name !== 'string' || !name || name.length > 240 || /[\\\0\r\n]/.test(name) || path.posix.isAbsolute(name) || name.split('/').some(part => !part || part === '.' || part === '..' || part === '.ferae-output' || part === '.vibe-output') || path.posix.normalize(name) !== name) {
      throw new CompileError(400, 'invalid_path', 'Project files must have safe relative paths.');
    }
    if (!allowedExtensions.has(path.posix.extname(name).toLowerCase()) || names.has(name)) throw new CompileError(400, 'invalid_file', 'Unsupported or duplicate project file.');
    if (typeof file.content_base64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.content_base64)) throw new CompileError(400, 'invalid_content', 'File content must be canonical base64.');
    const bytes = Buffer.from(file.content_base64, 'base64');
    total += bytes.length;
    if (bytes.length > MAX_FILE || total > MAX_TOTAL) throw new CompileError(413, 'project_too_large', 'Decoded project exceeds compilation limits.');
    names.add(name);
    return { path: name, bytes };
  });
  if (typeof body.main_file !== 'string' || !names.has(body.main_file) || !body.main_file.toLowerCase().endsWith('.tex')) throw new CompileError(400, 'invalid_main_file', 'Choose an existing .tex main file.');
  return { files, mainFile: body.main_file };
}

export async function compileProject(project, options = {}) {
  const work = await mkdtemp(path.join(tmpdir(), 'ferae-tex-'));
  const output = path.join(work, '.ferae-output');
  await mkdir(output);
  try {
    for (const file of project.files) {
      const destination = path.join(work, file.path);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, file.bytes, { flag: 'wx', mode: 0o600 });
    }
    const timeout = Math.min(120000, Math.max(1000, options.timeout ?? Number(process.env.COMPILE_TIMEOUT_MS || 90000)));
    let log = '';
    const deadline = Date.now() + timeout;
    for (let pass = 0; pass < 2; pass++) await new Promise((resolve, reject) => {
      const child = spawn(options.binary || process.env.LATEX_BIN || 'xelatex', ['-no-shell-escape', '-halt-on-error', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-output-directory=.ferae-output', project.mainFile], {
        cwd: work,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        // Do not give untrusted TeX the service token or inherited proxy credentials.
        env: { PATH: process.env.PATH, HOME: work, XDG_CACHE_HOME: work, TEXMFOUTPUT: output, openin_any: 'p', openout_any: 'p', shell_escape: 'f', LANG: 'C.UTF-8' },
      });
      let failure;
      const kill = () => { try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* process already exited */ } };
      const timer = setTimeout(() => { failure = new CompileError(422, 'compile_timeout', 'Compilation exceeded its time limit.'); kill(); }, Math.max(1, deadline - Date.now()));
      const abort = () => { failure = new CompileError(499, 'compile_cancelled', 'Compilation was cancelled.'); kill(); };
      options.signal?.addEventListener('abort', abort, { once: true });
      const capture = chunk => { log = (log + chunk.toString('utf8')).slice(-MAX_LOG); };
      child.stdout.on('data', capture);
      child.stderr.on('data', capture);
      child.once('error', error => { failure = new CompileError(503, 'compiler_unavailable', error.message); });
      child.once('close', code => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        if (failure) { failure.log = log; reject(failure); }
        else if (code !== 0) reject(new CompileError(422, 'compile_failed', 'LaTeX compilation failed. Inspect the log and the supported package list.', log));
        else resolve();
      });
      if (options.signal?.aborted) abort();
    });
    const stem = path.basename(project.mainFile, path.extname(project.mainFile));
    const pdf = await readFile(path.join(output, stem + '.pdf')).catch(() => { throw new CompileError(422, 'missing_pdf', 'The compiler did not produce a PDF.', log); });
    if (pdf.length > 32 * 1024 * 1024 || !pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new CompileError(422, 'invalid_pdf', 'Compiler output is not an acceptable PDF.', log);
    const synctex = await readFile(path.join(output, stem + '.synctex.gz')).catch(() => null);
    return { pdf_base64: pdf.toString('base64'), ...(synctex ? { synctex_base64: synctex.toString('base64') } : {}), log };
  } finally { await rm(work, { recursive: true, force: true }); }
}

export function createCompilerServer({ token, compile = compileProject } = {}) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('A compiler service token of at least 32 characters is required.');
  let active = false;
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  return createServer(async (req, res) => {
    if (req.url === '/health' && req.method === 'GET') return send(res, 200, { status: 'ok', engine: 'xelatex' });
    if (req.url !== '/compile' || req.method !== 'POST') return send(res, 404, { error: { code: 'not_found', message: 'Not found.' } });
    const authorization = String(req.headers.authorization || '');
    const supplied = Buffer.from(authorization.startsWith('Bearer ') ? authorization.slice(7) : '');
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return send(res, 401, { error: { code: 'unauthorized', message: 'Compiler authorization required.' } });
    if (active) { res.setHeader('retry-after', '5'); return send(res, 503, { error: { code: 'compiler_busy', message: 'Another compilation is running.' } }); }
    const controller = new AbortController();
    res.once('close', () => { if (!res.writableEnded) controller.abort(); });
    try {
      const parts = []; let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) throw new CompileError(413, 'body_too_large', 'Compilation request is too large.');
        parts.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(parts).toString('utf8')); }
      catch { throw new CompileError(400, 'invalid_json', 'Expected a JSON project.'); }
      const project = validateProject(body);
      if (active) throw new CompileError(503, 'compiler_busy', 'Another compilation is running.');
      active = true;
      try { send(res, 200, await compile(project, { signal: controller.signal })); }
      finally { active = false; }
    } catch (error) {
      if (!res.destroyed) send(res, error instanceof CompileError ? error.status : 500, { error: { code: error instanceof CompileError ? error.code : 'compiler_error', message: error instanceof CompileError ? error.message : 'Compiler failed.' }, ...(error.log ? { log: error.log } : {}) });
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const token = process.env.LATEX_SERVICE_TOKEN_FILE ? readFileSync(process.env.LATEX_SERVICE_TOKEN_FILE, 'utf8').trim() : process.env.LATEX_SERVICE_TOKEN;
  await access('/opt/compiler/package-versions.txt');
  const server = createCompilerServer({ token });
  server.listen(Number(process.env.PORT || 8081), '0.0.0.0');
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(1), 5000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
