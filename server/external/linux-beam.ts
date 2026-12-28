import { feraeSetting } from '../environment.js';
import { readFileSync } from 'node:fs';
import { db } from '../db.js';
import { beamFacts, parseBeamModel } from '../engineering/beam.js';
import { cancelLinuxRun, linuxRunEnvironment } from '../execution/runs.js';
import { HttpError } from '../errors.js';
import { packageEnabled } from '../handoff/availability.js';
import { canonicalJson, digest } from '../research/text.js';
import type { Dispatch, Executor, Handle, Report } from '../runs/executor.js';
import { uuid } from '../validation.js';
import type { Capabilities, Environment } from '../workbench/environment.js';

export interface LinuxBeamOptions {
  binding: { user_id: string; project_id: string };
  /** Immutable environment UUID. The host resolves the private target on each call. */
  environmentId: string;
  connection: Capabilities['connection'];
  runtime: Capabilities['runtime'];
  host: Environment;
  enabled(): boolean;
}

// The user contributes exactly one JSON data file. The approved solver, argv
// and output names come from the host, never from a client, project or model.
const entry = `import os, sys
if os.geteuid() == 0:
    raise RuntimeError("Use a non-root account")
sys.stdin = open("model.json", "rb")
`;
const invalid = () => new HttpError(422, 'invalid_output', '无法核验梁模型或计算结果');
const denied = () => new HttpError(403, 'access_changed', '运行与个人环境的绑定已改变');

/** One fixed program on an authorized Workbench-compatible Linux environment.
 * Rebuild this adapter with the same binding on restart. The remote worker owns
 * its task receipts. All project state stays in Reading's ordinary run service. */
export function linuxBeamExecutor(options: LinuxBeamOptions): Executor {
  return buildExecutor(options);
}

export type ReadingBeamOptions = Omit<LinuxBeamOptions, 'host'> & { environment: string };

/** Production Reading projects resolve a private connection for every broker
 * operation. Only the public alias and version appear in a run or grant. */
export function readingBeamExecutor(options: ReadingBeamOptions): Executor {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/.test(options.environment) ||
      options.environment.toLowerCase() === options.environmentId.toLowerCase())
    throw new Error('Use a public alias for the beam environment');
  return buildExecutor(options);
}

function buildExecutor(options: LinuxBeamOptions | ReadingBeamOptions): Executor {
  const { connection, runtime, enabled } = options;
  const host = 'host' in options ? options.host : null;
  const environmentId = uuid(options.environmentId).toLowerCase();
  const environment = 'environment' in options ? options.environment : environmentId;
  const solver = Buffer.concat([Buffer.from(entry), readFileSync(new URL('../engineering/beam.py', import.meta.url))]);
  const version = ['1', connection, runtime, digest(solver)].join('-');
  const tool = 'beam.solve';
  const binding = Object.freeze({
    user_id: uuid(options.binding.user_id).toLowerCase(),
    project_id: uuid(options.binding.project_id).toLowerCase(),
    ...(!host && { environment_id: environmentId, configuration_hash:
      digest(canonicalJson({ environmentId, tool, version, connection, runtime })) }),
  });
  const target = { tool, version, environment, environmentId, binding };
  const available = () => (host !== null || Boolean(feraeSetting('EXECUTION_SOCKET'))) &&
    packageEnabled('beam-analysis') && enabled();

  function identity(handle: Handle) {
    handle.signal.throwIfAborted();
    if (handle.user_id !== binding.user_id || handle.project_id !== binding.project_id ||
        (handle.external_id !== null && handle.external_id !== handle.run_id)) throw denied();
  }

  async function authorize(handle: Handle) {
    identity(handle);
    if (!available() || !handle.authorize) throw denied();
    await handle.authorize();
    handle.signal.throwIfAborted();
  }

  async function verifyHost(handle: Handle) {
    await authorize(handle);
    const current = host ?? await linuxRunEnvironment(handle, target, () => authorize(handle));
    const caps = await current.capabilities(environmentId);
    if (caps.id !== environmentId || caps.runtime !== runtime || caps.connection !== connection ||
        !caps.programs.includes('python')) throw denied();
    return current;
  }

  async function submit(request: Dispatch): Promise<Report> {
    await authorize(request);
    const target = request.input;
    if (target.tool !== tool || target.version !== version || target.environment !== environment ||
        target.project_id !== binding.project_id || target.kind !== 'beam-result' ||
        target.input_version_ids.length !== 1) throw invalid();
    const id = target.input_version_ids[0];
    const row = await request.describe(id);
    if (row.id !== id || row.project_id !== binding.project_id || row.kind !== 'beam-model' ||
        !row.sealed_at || row.byte_size > 4096) throw invalid();
    const data = [];
    let size = 0;
    for await (const chunk of request.read(id)) {
      size += chunk.length;
      if (size > row.byte_size) throw invalid();
      data.push(chunk);
    }
    const model = Buffer.concat(data);
    if (size !== row.byte_size || digest(model) !== row.sha256) throw invalid();
    parseBeamModel(model);
    const current = await verifyHost(request);
    await authorize(request);
    await current.submit(environmentId, {
      id: request.run_id, program: 'python', args: ['-I', '-S', 'solver.py'],
      inputs: { 'model.json': model, 'solver.py': Buffer.from(solver) },
      outputs: ['model.json'],
    });
    return { status: 'running', external_id: request.run_id };
  }

  async function lookup(handle: Handle): Promise<Report> {
    const current = await verifyHost(handle);
    await authorize(handle);
    const id = handle.run_id;
    let state;
    try {
      state = await current.status(environmentId, id);
    } catch (error) {
      // A transport failure is never proof that the previous submission failed.
      if (error instanceof HttpError && error.statusCode === 404 && error.code === 'run_unknown') return { status: 'missing' };
      throw error;
    }
    if (state === 'running') return { status: 'running', external_id: id };
    if (state !== 'succeeded') return { status: 'failed', external_id: id };
    await authorize(handle);
    const files = await current.collect(environmentId, id);
    await authorize(handle);
    const model = files['model.json'], output = files.stdout;
    if (!model || !output || model.length > 4096 || output.length > 16384) throw invalid();
    // On a new process there is no in-memory input. Authenticate the returned
    // model against the immutable pin, then recompute the analytic reference.
    const { rows } = await db.query<{ sha256: string }>(`SELECT v.sha256 FROM research_jobs j
      JOIN work_versions v ON v.id=(j.payload->'input_version_ids'->>0)::uuid AND v.sealed_at IS NOT NULL
      JOIN work_artifacts a ON a.id=v.artifact_id AND a.project_id=j.project_id AND a.kind='beam-model'
      WHERE j.id=$1 AND j.user_id=$2 AND j.project_id=$3 AND j.kind='external_run'
        AND j.payload->>'tool'=$4 AND j.payload->>'version'=$5 AND j.payload->>'environment'=$6
        AND j.payload->>'kind'='beam-result' AND jsonb_array_length(j.payload->'input_version_ids')=1`,
    [id, binding.user_id, binding.project_id, tool, version, environment]);
    const bytes = Buffer.from(output);
    if (rows[0]?.sha256 !== digest(Buffer.from(model)) ||
        !beamFacts({ inputs: [Buffer.from(model)], output: bytes })) throw invalid();
    return {
      status: 'succeeded', external_id: id, tool_calls: 1,
      content: { byte_size: bytes.length, sha256: digest(bytes) },
      bytes: (async function* () { handle.signal.throwIfAborted(); yield bytes; })(),
    };
  }

  return {
    tool, version, environment, binding, enabled: available, idempotent: true, submit, lookup,
    async cancel(handle) {
      // Only the bound task may be cancelled. Do not require a still-valid
      // submission grant to stop a previously authorized operation.
      identity(handle);
      if (host) await host.cancel(environmentId, handle.run_id);
      else await cancelLinuxRun(handle, target);
    },
  };
}
