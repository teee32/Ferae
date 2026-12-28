import { localBudget } from '../scheduling/budget.js';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

export class Fault extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
  ) {
    super(code);
  }
}
export function digest(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface Capabilities {
  id: string;
  connection: 'local' | 'ssh';
  runtime: 'workspace' | 'container' | 'vm';
  programs: string[];
}
// Private host contract. Only trusted extension code constructs these specs.
// No command line, credentials or host paths in the browser protocol.
export interface Execution {
  id: string;
  program: string;
  args: string[];
  inputs: Record<string, Uint8Array>;
  outputs: string[];
}
type State = 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface Environment {
  capabilities(environment: string): Promise<Capabilities>;
  submit(environment: string, request: Execution): Promise<void>;
  status(environment: string, id: string): Promise<State>;
  cancel(environment: string, id: string): Promise<void>;
  collect(environment: string, id: string): Promise<Record<string, Uint8Array>>;
}

interface Job {
  fingerprint: string;
  state: State;
  abort: AbortController;
  files: Record<string, Uint8Array>;
}

export const programs: Record<string, string> = {
  node: process.execPath,
  ngspice: 'ngspice',
  jupyterlab: 'jupyter-lab',
  python: 'python3',
};
async function available(command: string) {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir.startsWith('/')) continue;
    const path = command.startsWith('/') ? command : join(dir, command);
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      /* next PATH entry */
    }
  }
}

// Standalone harnesses do not require a database. All LocalEnvironment
// instances in this process share the FIFO, including independent sessions.
let children = 0;
const waiting = new Set<() => void>();

async function runLocal<T>(signal: AbortSignal, execute: () => Promise<T>) {
  signal.throwIfAborted();
  const budget = localBudget();
  const limit = Math.min(budget.childSlots, budget.cpuCores, Math.max(1, Math.floor(budget.memoryMb / 128)));
  if (children >= limit) {
    if (waiting.size >= 64) throw new Fault('local_queue_full', 429);
    await new Promise<void>((resolve, reject) => {
      function admitted() {
        signal.removeEventListener('abort', cancel);
        waiting.delete(admitted);
        resolve();
      }
      function cancel() {
        waiting.delete(admitted);
        reject(signal.reason);
      }
      waiting.add(admitted);
      signal.addEventListener('abort', cancel, { once: true });
    });
  } else children++;
  try {
    signal.throwIfAborted();
    return await execute();
  } finally {
    const next = waiting.values().next().value;
    if (next) next();
    else children--;
  }
}

// For trusted, bounded, server-authored operations only. This is not a sandbox.
export class LocalEnvironment implements Environment {
  private jobs = new Map<string, Job>();
  private check(environment: string) {
    if (environment !== 'local') throw new Fault('environment_unknown', 404);
  }
  async capabilities(environment: string): Promise<Capabilities> {
    this.check(environment);
    const found = [];
    for (const [name, command] of Object.entries(programs)) if (await available(command)) found.push(name);
    return { id: environment, connection: 'local', runtime: 'workspace', programs: found };
  }
  private get(environment: string, id: string) {
    this.check(environment);
    const job = this.jobs.get(id);
    if (!job) throw new Fault('run_unknown', 404);
    return job;
  }
  async submit(environment: string, spec: Execution) {
    this.check(environment);
    if (!Object.hasOwn(programs, spec.program)) throw new Fault('program_denied');
    for (const name of [...Object.keys(spec.inputs), ...spec.outputs]) {
      if (!/^[a-zA-Z0-9][\w.-]{0,90}$/.test(name) || name === 'stdout') throw new Fault('invalid_filename');
    }
    const command = await available(programs[spec.program]);
    if (!command) throw new Fault('program_unavailable');
    const fingerprint = digest(
      JSON.stringify({ ...spec, inputs: Object.entries(spec.inputs).map(([k, v]) => [k, digest(v)]) }),
    );
    const existing = this.jobs.get(spec.id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Fault('run_conflict', 409);
      return;
    }
    const job: Job = { state: 'running', fingerprint, abort: new AbortController(), files: {} };
    this.jobs.set(spec.id, job);
    void runLocal(job.abort.signal, () => this.execute(command, spec, job))
      .then(
        (files) => {
          if (job.state === 'running') {
            job.files = files;
            job.state = 'succeeded';
          }
        },
        () => {
          if (job.state === 'running') job.state = 'failed';
        },
      )
      .finally(() => {
        setTimeout(() => this.jobs.delete(spec.id), 300_000).unref();
      });
  }
  private async execute(command: string, spec: Execution, job: Job) {
    const cwd = await mkdtemp(join(tmpdir(), 'agent-run-'));
    try {
      for (const [name, bytes] of Object.entries(spec.inputs))
        await writeFile(join(cwd, name), bytes, { flag: 'wx' });
      const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(60_000)]);
      signal.throwIfAborted();
      const child = spawn(command, spec.args, {
        cwd,
        signal,
        killSignal: 'SIGKILL',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          PATH: process.env.PATH, HOME: cwd, LANG: 'C.UTF-8', MPLCONFIGDIR: cwd,
          OMP_NUM_THREADS: '1', OMP_THREAD_LIMIT: '1', OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1',
          BLIS_NUM_THREADS: '1', RAYON_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1',
        },
      });
      const stdout: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        let size = 0;
        child.stdout.on('data', (b: Buffer) => {
          size += b.length;
          if (size > 1024 * 1024) child.kill('SIGKILL');
          else stdout.push(b);
        });
        // An AbortError precedes close. Hold the slot until the child has actually exited.
        let problem: Error | undefined;
        child.once('error', error => { problem = error; });
        child.once('close', code => {
          if (problem) reject(problem);
          else if (code !== 0) reject(new Fault('program_failed'));
          else resolve();
        });
      });
      const files: Record<string, Uint8Array> = { stdout: Buffer.concat(stdout) };
      for (const name of spec.outputs) files[name] = await readFile(join(cwd, name));
      return files;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  async status(env: string, id: string) {
    return this.get(env, id).state;
  }
  async cancel(env: string, id: string) {
    const job = this.get(env, id);
    if (job.state === 'running') {
      job.state = 'cancelled';
      job.abort.abort();
    }
  }
  async collect(env: string, id: string) {
    const job = this.get(env, id);
    if (job.state !== 'succeeded') throw new Fault('run_incomplete', 409);
    return structuredClone(job.files);
  }
}

// Third-party tools may ignore their signal. Stop waiting at the deadline,
// fence any late writes and keep an attached rejection handler for cleanup.
export async function bounded<T>(operation: Promise<T>, signal: AbortSignal) {
  let abort: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([operation, stopped]);
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

export async function execute(
  host: Environment,
  environment: string,
  spec: Execution,
  signal: AbortSignal,
  onSubmitted?: () => void,
) {
  signal.throwIfAborted();
  const cancel = async () => {
    try {
      await host.cancel(environment, spec.id);
    } catch {
      // A lost connection or a revoked grant must not hide the original error.
    }
  };
  const receipt = host.submit(environment, spec);
  try {
    await bounded(receipt, signal);
  } catch (error) {
    if (signal.aborted && error === signal.reason) {
      // Each dispatch has its own run UUID. The broker may have started it
      // already, or cancellation may arrive before registration. Cover both
      // orderings without waiting for a missing receipt or replaying the job.
      void cancel();
      void receipt.then(cancel, () => {});
    }
    throw error;
  }
  // A broker may be slow to answer status or collect. Cancellation must
  // reach it even while the previous request is still outstanding.
  const poll = async () => {
    signal.throwIfAborted();
    onSubmitted?.();
    for (;;) {
      signal.throwIfAborted();
      const state = await host.status(environment, spec.id);
      signal.throwIfAborted();
      if (state === 'succeeded') return host.collect(environment, spec.id);
      if (state !== 'running') throw new Fault('execution_' + state);
      await delay(40, undefined, { signal });
    }
  };
  try {
    return await bounded(poll(), signal);
  } catch (error) {
    void cancel();
    throw error;
  }
}
