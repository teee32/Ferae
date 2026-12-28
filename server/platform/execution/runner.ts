import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HttpError } from '../../errors.js';
import { hasLiteralCredential, sensitiveOutput } from './credentials.js';
import type { ExecutionTool } from './manifest.js';
import { cliPrograms, limits, supportsLinuxTool } from './manifest.js';
import { prepare } from './prepare.js';
import type { EnvironmentProbe, PluginEnvironment, PluginResult, StdioReport, StdioRequest } from './types.js';

const launcher = fileURLToPath(new URL('./runner.py', import.meta.url));
const knownPrograms = new Set<string>(['prlimit', 'python3', 'sh', 'node', ...cliPrograms]);
const setupErrors = new Map([
  ['identity', '执行环境必须使用非 root 账号'],
  ['platform', '需要 Linux 和 /usr/bin/python3 3.11 或更高版本'],
  ['bubblewrap', '缺少 Bubblewrap 或不支持所需的沙箱选项'],
  ['seccomp', '无法建立 seccomp 过滤器，请检查 libseccomp2 与内核支持'],
  ['namespace', '执行环境不允许建立所需的 Linux 命名空间，请使用支持隔离的专用环境'],
  ['mount', '无法建立沙箱挂载或安全策略，请检查执行环境'],
  ['program', '执行环境缺少所需程序'],
  ['supervisor', '执行环境无法监管沙箱进程'],
]);
const unavailable = (reason?: unknown) => new HttpError(503, 'plugin_runner_unavailable',
  (typeof reason === 'string' && setupErrors.get(reason)) || '此环境无法建立所需的离线沙箱');
const unknown = () => new HttpError(502, 'plugin_execution_unknown', '执行状态未知，请按原运行 ID 核对');
export const timedOut = () => new HttpError(504, 'plugin_timeout', '插件执行超时');
const exceeded = () => new HttpError(413, 'plugin_output_limit', '插件输出超出限制');
const missing = () => new HttpError(422, 'plugin_missing_output', '缺少声明的输出文件');

type Collected = Record<string, Uint8Array>;
type Requirement = { check: () => Promise<void>; signal: AbortSignal };
type Inputs = Record<string, Buffer>;

export function bounded<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void task.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

function receipt(tool: ExecutionTool, files: Collected) {
  const data = files['receipt.json'];
  if (!data || data.length > 2048) throw unavailable();
  let result;
  try { result = JSON.parse(Buffer.from(data).toString()); }
  catch { throw unavailable(); }
  if (result?.error === 'timeout') throw timedOut();
  if (result?.error === 'output_limit' || result?.error === 'stream_limit') throw exceeded();
  if (result?.error === 'missing_output') throw missing();
  if (result?.error === 'sandbox_unavailable') throw unavailable(result.reason);
  if (!Number.isSafeInteger(result?.exit_code) || 'error' in result || !Array.isArray(result.programs)
    || result.programs.some((name: unknown) => typeof name !== 'string' || !knownPrograms.has(name))
    || result.programs.length !== new Set(result.programs).size) throw unavailable();
  const out = files['stream.out'], err = files['stream.err'];
  if (!out || !err || out.length + err.length > limits.streamBytes) throw exceeded();
  const outputs: Record<string, Buffer> = Object.create(null);
  if (result.exit_code === 0) {
    let size = 0;
    for (const [i, name] of tool.outputs.entries()) {
      const bytes = tool.runtime === 'cli' ? out : files['o' + i];
      if (!bytes) throw missing();
      if ((size += bytes.length) > limits.outputBytes) throw exceeded();
      outputs[name] = Buffer.from(bytes);
    }
  }
  const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8').replaceAll('\0', '\uFFFD');
  // Check complete streams before any downstream truncation. Never rewrite
  // the bytes of an approved output, including a CLI artifact from stdout.
  const stdout = text(out), stderr = text(err);
  const sensitive = hasLiteralCredential(stdout);
  if (sensitive && result.exit_code === 0 && !tool.outputs.length) throw sensitiveOutput();
  const hidden = '[已隐藏含凭据的诊断信息]';
  return { exit_code: result.exit_code as number, stdout: sensitive ? hidden : stdout,
    stderr: hasLiteralCredential(stderr) ? hidden : stderr, outputs, programs: result.programs as string[] };
}

function names(tool: ExecutionTool) {
  return ['receipt.json', 'stream.out', 'stream.err', ...tool.outputs.map((_, i) => 'o' + i)];
}

// Node's spawn overload for four descriptors does not narrow stdin/stdout.
function piped(child: ChildProcess): child is ChildProcessByStdio<Writable, Readable, null> {
  return !!child.stdin && !!child.stdout && !child.stderr;
}

// The trusted supervisor consumes fd 3 before creating the sandbox. Each
// length-delimited file maps to one already checked path in request.json.
// The final byte authorizes execution only after the full transfer.
async function* transfer(sources: Inputs, { check, signal }: Requirement) {
  const count = Object.keys(sources).length - 1;
  for (let i = 0; i < count; i++) {
    signal.throwIfAborted();
    const data = sources['f' + i];
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32LE(data.byteLength);
    yield length;
    if (data.byteLength) yield data;
  }
  await check();
  signal.throwIfAborted();
  yield Buffer.of(1);
}

async function local(sources: Inputs, tool: ExecutionTool, { check, signal }: Requirement, mcp?: StdioRequest) {
  if (process.platform !== 'linux') throw unavailable('platform');
  if (!process.getuid?.()) throw unavailable('identity');
  const directory = await mkdtemp(join(tmpdir(), 'vibe-plugin-'));
  try {
    signal.throwIfAborted();
    await writeFile(join(directory, 'request.json'), sources['request.json'], { mode: 0o400, flag: 'wx' })
      .catch(() => { throw unavailable(); });
    const session = mcp ? await import('./stdio.js') : null;
    await check();
    signal.throwIfAborted();
    const child = spawn('/usr/bin/python3', ['-I', '-B', '-S', launcher, process.execPath, '--local-feed', String(process.pid)], {
      cwd: directory, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    });
    const done = new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null));
      child.once('close', code => resolve(code));
    });
    let kill: NodeJS.Timeout | undefined;
    const stop = () => {
      if (kill || child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), 500);
    };
    // A small transfer can finish before Python reads fd 3. Killing the
    // supervisor in that window resets the socket *after* pipeline resolves.
    // Keep listeners until child close, including on the MCP pipes before
    // its transport starts. A reset without an abort must fail closed.
    let streamFailed = false;
    for (const channel of child.stdio) channel?.on('error', () => {
      streamFailed = true;
      stop();
    });
    signal.addEventListener('abort', stop, { once: true });
    let report: StdioReport | undefined;
    try {
      signal.throwIfAborted();
      const input = child.stdio[3];
      if (!piped(child) || !(input instanceof Writable)) throw unavailable();
      await pipeline(transfer(sources, { check, signal }), input, { signal }).catch(error => {
        signal.throwIfAborted();
        if (error instanceof HttpError) throw error;
        throw unavailable();
      });
      if (mcp && session) report = await session.communicate(child, mcp, { check, signal });
      else child.stdin.end();
      const code = await done;
      signal.throwIfAborted();
      if (streamFailed || code !== 0) throw unavailable();
    } finally {
      signal.removeEventListener('abort', stop);
      if (child.exitCode === null && child.signalCode === null) stop();
      await done;
      clearTimeout(kill);
    }
    const files: Collected = Object.create(null);
    for (const name of names(tool)) {
      try { files[name] = await readFile(join(directory, name)); }
      catch { /* Missing data fails closed in receipt(), including missing output files. */ }
    }
    return { ...receipt(tool, files), ...(report ? { mcp: report } : {}) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// A separately loaded V1 adapter can have its own HttpError constructor.
// Normalize only its explicit revocation, never a transport error or text.
function throwIfRevoked(error: unknown) {
  if (error instanceof HttpError && ['approval_required', 'approval_changed', 'constraint_violation',
    'constraint_unverified', 'plugin_not_enabled', 'lease_lost'].includes(error.code)) throw error;
  if (error && typeof error === 'object' && 'statusCode' in error && error.statusCode === 403 &&
      'code' in error && error.code === 'access_changed') {
    throw new HttpError(403, 'access_changed', '执行环境授权已撤销');
  }
}

async function remote(
  env: Extract<PluginEnvironment, { kind: 'linux' }>, sources: Inputs, tool: ExecutionTool, { check, signal }: Requirement,
) {
  const { adapter, id, run_id } = env;
  if (tool.stdio) throw new HttpError(409, 'plugin_stdio_unsupported', '科研执行服务不提供双向标准流');
  // The Python supervisor must not make another program available when the
  // selected V1 binding does not advertise it, including during recovery.
  if (!supportsLinuxTool(tool)) throw new HttpError(403, 'plugin_tool_denied', '科研执行服务仅支持 Python 和 Node 脚本');
  signal.throwIfAborted();
  let capability;
  try {
    capability = await bounded(adapter.capabilities(id), signal);
  } catch (error) {
    signal.throwIfAborted();
    throwIfRevoked(error);
    if (error instanceof HttpError && [401, 403, 404].includes(error.statusCode)) {
      throw new HttpError(error.statusCode, 'plugin_tool_denied', '无权使用此执行环境');
    }
    // No initial submit could have occurred. During receipt recovery the
    // external run already exists, so a broker outage must stay retryable.
    throw env.collectOnly ? unknown() : unavailable();
  }
  if (capability.id !== id || capability.runtime !== env.requireMode) throw unavailable();
  if (!capability.programs.includes('python') || !capability.programs.includes(tool.runtime)) throw unavailable('program');
  const collect = async () => {
    await check();
    signal.throwIfAborted();
    const result = receipt(tool, await bounded(adapter.collect(id, run_id), signal));
    result.programs = result.programs.filter(name => name === 'python3' || (name === 'node' && capability.programs.includes(name)));
    return result;
  };
  const cancel = () => {
    // Shutdown and a lost lease transfer responsibility to a new owner.
    // An explicit cancellation has its own durable, run-bound outbox.
    if (signal.reason instanceof HttpError && ['agent_worker_stopping', 'lease_lost'].includes(signal.reason.code)) return;
    void adapter.cancel(id, run_id).catch(() => {});
  };
  try {
    if (env.collectOnly) return await collect();
    const inputs = { ...sources, 'runner.py': await readFile(launcher) };
    if (Object.values(inputs).reduce((sum, bytes) => sum + bytes.length, 0) > 1_400_000) {
      throw new HttpError(413, 'input_too_large', '远程执行包超过科研执行服务输入限制');
    }
    await check();
    signal.throwIfAborted();
    signal.addEventListener('abort', cancel, { once: true });
    const submission = adapter.submit(id, {
      id: run_id, program: 'python', args: ['-I', '-B', '-S', 'runner.py'], inputs, outputs: names(tool),
    });
    void submission.then(() => { if (signal.aborted) cancel(); }, () => {});
    await bounded(submission, signal);
    while (true) {
      signal.throwIfAborted();
      const state = await bounded(adapter.status(id, run_id), signal);
      if (state === 'succeeded') break;
      if (state === 'cancelled' || state === 'failed') throw unavailable();
      if (state !== 'running') throw unknown();
      await delay(100, undefined, { signal });
    }
    return await collect();
  } catch (error) {
    signal.throwIfAborted();
    throwIfRevoked(error);
    if (error && typeof error === 'object' && 'code' in error && error.code === 'run_conflict') {
      throw new HttpError(409, 'run_conflict', '运行 ID 已绑定其他输入');
    }
    if (error instanceof HttpError && (error.statusCode < 500 || ['plugin_runner_unavailable', 'plugin_timeout'].includes(error.code))) throw error;
    throw unknown();
  } finally { signal.removeEventListener('abort', cancel); }
}

export async function run(
  environment: PluginEnvironment, sources: Inputs, tool: ExecutionTool, guard: Requirement, mcp?: StdioRequest,
): Promise<Omit<PluginResult, 'dependencies' | 'execution_ms'> & { programs: string[] }> {
  if (environment.kind === 'linux') return remote(environment, sources, tool, guard);
  if (environment.kind === 'bubblewrap') return local(sources, tool, guard, mcp);
  throw unavailable();
}

/** Run a fixed probe through the full policy. Never use a successful check as permission to skip isolation. */
export async function probePluginEnvironment(
  environment: PluginEnvironment = { kind: 'bubblewrap' },
): Promise<EnvironmentProbe> {
  const signal = AbortSignal.timeout(10_000);
  const check = async () => signal.throwIfAborted();
  const tool: ExecutionTool = { name: 'probe', runtime: 'python', entry: 'probe.py', inputs: [], outputs: [],
    dependencies: [], args: [], stdio: false, timeout_ms: 5000 };
  const code = Buffer.from([
    'import os, socket, sys',
    'if os.getuid() == 0 or os.path.exists("/etc/passwd"): sys.exit(1)',
    'try: socket.socket()',
    'except PermissionError: sys.exit(0)',
    'sys.exit(1)',
  ].join('\n'));
  try {
    const sources = await prepare(new Map([['probe.py', code]]), new Map(), tool, check);
    const env = environment.kind === 'linux' ? { ...environment, run_id: randomUUID(), collectOnly: false } : environment;
    const result = await run(env, sources, tool, { signal, check });
    if (result.exit_code !== 0) throw unavailable();
    const programs = result.programs.filter(p => p !== 'prlimit').map(p => p === 'python3' ? 'python' : p);
    return { kind: environment.kind, available: true, programs, reason: null };
  } catch (error) {
    const reason = error instanceof HttpError && error.code === 'plugin_runner_unavailable'
      && [...setupErrors.values()].includes(error.message) ? error.message : unavailable().message;
    return { kind: environment.kind, available: false, programs: [], reason };
  }
}
