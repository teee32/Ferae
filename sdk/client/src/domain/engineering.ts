/** A domain application composed of ordinary Ferae saves and runs.
 * No model, workflow engine, privileged credentials or extra scheduler. */
import { DomainError } from './client.js';
import type { connectReading } from './reading.js';
import type { components } from './reading.generated.js';

type Client = ReturnType<typeof connectReading>;
type Version = components['schemas']['Version'];
type Run = components['schemas']['Run'];
export type BeamModel = {
  material: '6061-T6' | 'S235';
  length_mm: number;
  width_mm: number;
  height_mm: number;
  payload: { value: number; unit: 'kg' };
};
export type BeamMetrics = { mass_kg: number; tip_mm: number; root_mpa: number };
export type BeamStudy = {
  model: Version;
  result: Version;
  csv: Version;
  chart: Version;
  report: Version;
  parameters: BeamModel;
  metrics: BeamMetrics;
};
export const sampleBeam: BeamModel = {
  material: '6061-T6',
  length_mm: 500,
  width_mm: 40,
  height_mm: 50,
  payload: { value: 5, unit: 'kg' },
};
export const beamTool = { tool: 'beam.solve', version: '1', environment: 'local' };
const chartTool = { ...beamTool, tool: 'plot_csv' };
export type BeamStep = 'beam-result' | 'csv' | 'svg' | 'markdown';
type ApprovalOperation = Parameters<Client['approvals']['request']>[0] & { kind: BeamStep };
type Approval = Awaited<ReturnType<Client['approvals']['list']>>['items'][number];
export type BeamApproval = Approval & { operation: ApprovalOperation };
export type BeamCandidate = { model: Version; parameters: BeamModel; request: BeamApproval };
export type BeamSolution = { result: Version; metrics: BeamMetrics };

/** Send the exact request to an authorized reviewer. No permission is
 * created or consumed when the caller simply inspects this exception. */
export class BeamApprovalRequired extends DomainError {
  readonly operation: ApprovalOperation;
  constructor(operation: ApprovalOperation) {
    super(403, 'approval_required', '此步骤需要针对当前输入的执行许可');
    this.operation = operation;
  }
}
export const canAnalyze = (catalog: components['schemas']['Binding'][]) =>
  [beamTool, chartTool].every((t) =>
    catalog.some((b) => b.tool === t.tool && b.version === t.version && b.environment === t.environment),
  );

export interface BeamOptions {
  /** Reuse only for a retry of exactly the same request. */
  key?: string;
  /** Keep the same key and grants when resuming an interrupted multi-step call. */
  approvals?: Partial<Record<BeamStep, string>>;
  onProgress?: (stage: string, run?: Run) => void;
  /** Explicitly cancel any active run as well as the remaining sequence. */
  signal?: AbortSignal;
  /** Leave the active run alone and stop observing or starting further steps. */
  detach?: AbortSignal;
}

const invalid = () => new DomainError(422, 'invalid_beam', '输入或结果与指定梁算例不匹配');
const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0;

// Valid dimensions are in [1, 20000], so their decimal strings have no
// exponent. Align the decimal points before multiplying the height by ten.
function longEnough(length: number, height: number) {
  const [wholeLength, fractionLength = ''] = String(length).split('.');
  const [wholeHeight, fractionHeight = ''] = String(height).split('.');
  const scale = Math.max(fractionLength.length, fractionHeight.length);
  const lengthUnits = BigInt(wholeLength + fractionLength.padEnd(scale, '0'));
  const heightUnits = BigInt(wholeHeight + fractionHeight.padEnd(scale, '0'));
  return lengthUnits >= 10n * heightUnits;
}

export function isBeamModel(m: BeamModel) {
  return (
    !!m &&
    Object.keys(m).length === 5 &&
    ['6061-T6', 'S235'].includes(m.material) &&
    m.payload?.unit === 'kg' &&
    Object.keys(m.payload).length === 2 &&
    finite(m.payload.value) &&
    m.payload.value >= 0.001 &&
    m.payload.value <= 10000 &&
    [m.length_mm, m.height_mm, m.width_mm].every((n) => finite(n) && n >= 1 && n <= 20000) &&
    longEnough(m.length_mm, m.height_mm)
  );
}
async function read<T>(client: Client, v: Version, kind: string): Promise<T> {
  if (v.kind !== kind || !v.sealed_at || v.byte_size > 16384) throw invalid();
  const bytes = await client.download(v.id);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== v.sha256) throw invalid();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export async function openBeamModel(client: Client, id: string) {
  const model = await client.version(id);
  const parameters = await read<BeamModel>(client, model, 'beam-model');
  if (!isBeamModel(parameters)) throw invalid();
  return { model, parameters };
}

const linked = (v: Version, kind: string, ...sources: Version[]) =>
  v.kind === kind && v.sealed_at && v.run_id && v.input_version_ids.join() === sources.map((i) => i.id).join();

async function study(
  client: Client,
  model: Version,
  result: Version,
  csv: Version,
  chart: Version,
  report: Version,
): Promise<BeamStudy> {
  if (
    !linked(result, 'beam-result', model) ||
    !linked(csv, 'csv', model, result) ||
    !linked(chart, 'svg', csv) ||
    !linked(report, 'markdown', model, result, csv, chart)
  )
    throw invalid();
  const [parameters, metrics, task] = await Promise.all([
    read<BeamModel>(client, model, 'beam-model'),
    read<BeamMetrics>(client, result, 'beam-result'),
    client.task(report.run_id!),
  ]);
  if (
    !isBeamModel(parameters) ||
    ![metrics.mass_kg, metrics.tip_mm, metrics.root_mpa].every(finite) ||
    task.status !== 'succeeded' ||
    task.result?.version_id !== report.id ||
    task.input.tool !== beamTool.tool ||
    task.input.version !== beamTool.version ||
    task.input.environment !== beamTool.environment
  )
    throw invalid();
  return { parameters, metrics, model, result, csv, chart, report };
}

/** Reopen exactly these versions, even when the heads changed. */
export async function openBeamStudy(client: Client, reportId: string) {
  const report = await client.version(reportId);
  if (report.kind !== 'markdown' || report.input_version_ids.length !== 4) throw invalid();
  const [model, result, csv, chart] = await Promise.all(report.input_version_ids.map((id) => client.version(id)));
  if (!model || !result || !csv || !chart) throw invalid();
  return study(client, model, result, csv, chart, report);
}

function runner(client: Client, { signal: cancel, detach, onProgress, approvals, key = crypto.randomUUID() }: BeamOptions) {
  const signal = cancel && detach ? AbortSignal.any([cancel, detach]) : cancel ?? detach;
  return async (kind: BeamStep, inputs: Version[], base?: Version) => {
    signal?.throwIfAborted();
    const tool = kind === 'svg' ? chartTool : beamTool;
    const input_version_ids = inputs.map((i) => i.id);
    const approval_id = approvals?.[kind];
    let run: Run;
    try {
      run = await client.run(
        tool,
        { kind, ...(base && { base }), input_version_ids, ...(approval_id && { approval_id }) },
        key + ':' + kind,
      );
    } catch (error) {
      if (!(error instanceof DomainError && error.code === 'approval_required')) throw error;
      throw new BeamApprovalRequired({
        ...tool,
        kind,
        input_version_ids,
        artifact_id: base?.artifact_id ?? null,
        expected_version_id: base?.id ?? null,
      });
    }
    const done = () => ['succeeded', 'failed', 'cancelled'].includes(run.status);
    try {
      onProgress?.(kind, run);
      signal?.throwIfAborted();
      if (!done()) {
        for await (const next of client.subscribe(run.id, '', signal)) {
          run = next;
          onProgress?.(kind, next);
          if (done()) break;
        }
      }
      signal?.throwIfAborted();
    } catch (error) {
      if (cancel?.aborted && !done()) await client.cancel(run.id);
      throw error;
    }
    if (!done()) run = await client.task(run.id);
    if (run.status !== 'succeeded' || !run.result) throw new DomainError(409, run.error_code ?? run.status);
    return client.version(run.result.version_id);
  };
}

/** A selected historical input always starts an independent result chain.
 * Only an explicit previous study requests a compare-and-swap update. */
export async function analyzeBeam(
  client: Client,
  input: BeamModel | { version_id: string },
  options: BeamOptions & { previous?: BeamStudy } = {},
) {
  const { previous, signal, onProgress, key = crypto.randomUUID() } = options;
  const run = runner(client, { ...options, key });
  signal?.throwIfAborted();
  options.detach?.throwIfAborted();
  onProgress?.('beam-model');
  signal?.throwIfAborted();
  options.detach?.throwIfAborted();
  let model: Version;
  if ('version_id' in input) {
    if (previous) throw invalid();
    model = (await openBeamModel(client, input.version_id)).model;
  } else {
    if (!isBeamModel(input)) throw invalid();
    model = await client.save(
      { kind: 'beam-model', ...(previous && { base: previous.model }) },
      JSON.stringify(input),
      key + ':beam-model',
    );
  }
  const result = await run('beam-result', [model], previous?.result);
  const csv = await run('csv', [model, result], previous?.csv);
  const chart = await run('svg', [csv], previous?.chart);
  const report = await run('markdown', [model, result, csv, chart], previous?.report);
  return study(client, model, result, csv, chart, report);
}

/** Only the requested final step is submitted. The adapter revalidates the four pinned inputs. */
export async function regenerateBeamReport(client: Client, from: BeamStudy, options: BeamOptions = {}) {
  const { model, result, csv, chart } = from;
  const report = await runner(client, options)('markdown', [model, result, csv, chart], from.report);
  return study(client, model, result, csv, chart, report);
}

/** An approval queue may include requests by other members and delegated
 * clients. A chart request is only a candidate until its CSV lineage is checked. */
export function isBeamRequest(item: Approval, project: string, user: string): item is BeamApproval {
  if (item.project_id !== project || item.user_id !== user || item.client_id !== null) return false;
  const op = item.operation;
  const count = op.kind === 'beam-result' || op.kind === 'svg' ? 1 : op.kind === 'csv' ? 2 : op.kind === 'markdown' ? 4 : 0;
  const tool = op.kind === 'svg' ? chartTool : beamTool;
  return count > 0 && op.input_version_ids.length === count && op.tool === tool.tool &&
    op.environment === tool.environment && op.version === tool.version &&
    !!op.artifact_id === !!op.expected_version_id;
}

type Confirmation = { id: string; user_id: string; operation: ApprovalOperation };
const denied = () => new DomainError(403, 'approval_changed', '本次许可或权限已变化，请重新核对审批记录。');

/** Re-open only the caller's exact request, including an update's target and
 * expected head. Reading the request never consumes the execution allowance. */
export async function checkBeamApproval(client: Client, expected: Confirmation) {
  const list: (query: { id: string }) => ReturnType<Client['approvals']['list']> = client.approvals.list;
  const [project, { items }] = await Promise.all([client.project(), list({ id: expected.id })]);
  const row = items.find(item => item.id === expected.id);
  if (!row || project.status !== 'active' || !project.can_write || !isBeamRequest(row, project.id, expected.user_id))
    throw denied();
  const { operation } = expected;
  const op = row.operation;
  if (op.kind !== operation.kind || op.tool !== operation.tool || op.version !== operation.version ||
    op.environment !== operation.environment || op.input_version_ids.join() !== operation.input_version_ids.join() ||
    (op.artifact_id ?? null) !== (operation.artifact_id ?? null) ||
    (op.expected_version_id ?? null) !== (operation.expected_version_id ?? null)) throw denied();
  if (row.used_runs || row.runs.length)
    throw new DomainError(409, 'approval_used', '许可已用于执行，请在后台任务或历史报告中查看结果。');
  if (row.status !== 'pending' && (row.status !== 'approved' || !row.expires_at ||
    !(Date.parse(row.expires_at) > Date.now()) || row.max_runs < 1)) throw denied();
  return row;
}

async function producer(client: Client, output: Version, kind: BeamStep, ...inputs: Version[]) {
  if (!linked(output, kind, ...inputs)) throw invalid();
  const task = await client.task(output.run_id!);
  const tool = kind === 'svg' ? chartTool : beamTool;
  if (task.status !== 'succeeded' || task.result?.version_id !== output.id || task.input.tool !== tool.tool ||
    task.input.version !== tool.version || task.input.environment !== tool.environment || task.input.kind !== kind ||
    task.input.input_version_ids.join() !== output.input_version_ids.join()) throw invalid();
}

/** Inspect all inputs before asking a manager to approve a recovered request.
 * A general plot_csv approval may be unrelated to this engineering example. */
export async function inspectBeamApproval(client: Client, expected: Confirmation) {
  const request = await checkBeamApproval(client, expected);
  const op = request.operation;
  const pins = await Promise.all(op.input_version_ids.map(id => client.version(id)));
  // A plot takes just the CSV. Follow its two immutable inputs instead of
  // guessing which model or solver produced this tabular data.
  if (op.kind === 'svg') {
    const csv = pins[0]!;
    if (csv.kind !== 'csv' || csv.input_version_ids.length !== 2) throw invalid();
    pins.unshift(...await Promise.all(csv.input_version_ids.map(id => client.version(id))));
  }
  const [model, result, csv, chart] = pins;
  if (!model || !isBeamModel(await read<BeamModel>(client, model, 'beam-model'))) throw invalid();
  if (result) await producer(client, result, 'beam-result', model);
  if (csv && result) await producer(client, csv, 'csv', model, result);
  if (chart && csv) await producer(client, chart, 'svg', csv);
  const base = op.expected_version_id ? await client.version(op.expected_version_id) : undefined;
  if (base && (!base.sealed_at || base.artifact_id !== op.artifact_id || base.kind !== op.kind)) throw invalid();
  return { request, model, result, csv, chart, base };
}

/** Save independent models and submit their exact inputs for human review.
 * This step never approves an operation or schedules a solve. */
export async function requestBeamWidths(
  client: Client, userId: string, source: BeamModel, widths: readonly number[], signal?: AbortSignal,
): Promise<BeamCandidate[]> {
  if (widths.length < 2 || widths.length > 5 || new Set(widths).size !== widths.length ||
    !isBeamModel(source)) throw invalid();
  const inputs = widths.map(width_mm => ({ ...source, width_mm, payload: { ...source.payload } }));
  if (!inputs.every(isBeamModel)) throw invalid();
  const rows: BeamCandidate[] = [];
  for (const input of inputs) {
    signal?.throwIfAborted();
    const saved = await client.save({ kind: 'beam-model' }, JSON.stringify(input));
    const { model, parameters } = await openBeamModel(client, saved.id);
    if (model.id !== saved.id || model.parent_id || JSON.stringify(parameters) !== JSON.stringify(input)) throw invalid();
    const operation = { ...beamTool, kind: 'beam-result' as const, input_version_ids: [model.id] };
    signal?.throwIfAborted();
    const { id } = await client.approvals.request(operation);
    const request = await checkBeamApproval(client, { id, user_id: userId, operation });
    if (request.status !== 'pending') throw denied();
    rows.push({ model, parameters, request });
  }
  return rows;
}

/** Consume one reviewed solve. Use the same admission key as full-study
 * recovery, so concurrent attempts cannot submit two different solves. */
export async function solveBeamApproval(
  client: Client, expected: Confirmation, options: Pick<BeamOptions, 'onProgress' | 'detach' | 'signal'> = {},
): Promise<BeamSolution> {
  options.signal?.throwIfAborted();
  options.detach?.throwIfAborted();
  const { request, model, base } = await inspectBeamApproval(client, expected);
  if (request.status !== 'approved' || request.operation.kind !== 'beam-result' || base) throw denied();
  let runId: string | undefined;
  const run = runner(client, {
    ...options, key: 'beam-approval:' + request.id, approvals: { 'beam-result': request.id },
    onProgress(stage, run) {
      runId ??= run?.id;
      options.onProgress?.(stage, run);
    },
  });
  const result = await run('beam-result', [model]);
  if (result.run_id !== runId || result.parent_id) throw invalid();
  await producer(client, result, 'beam-result', model);
  const metrics = await read<BeamMetrics>(client, result, 'beam-result');
  if (!metrics || ![metrics.mass_kg, metrics.tip_mm, metrics.root_mpa].every(finite)) throw invalid();
  return { result, metrics };
}

/** Resume at the reviewed step. Reconstruct the immutable prefix from the
 * operation, never by searching for the latest report, model or task. */
export async function resumeBeamApproval(
  client: Client,
  expected: Confirmation,
  options: Pick<BeamOptions, 'onProgress' | 'detach' | 'signal'> & { previous?: BeamStudy } = {},
): Promise<BeamStudy> {
  options.signal?.throwIfAborted();
  options.detach?.throwIfAborted();
  const { request, model, result, csv, chart, base } = await inspectBeamApproval(client, expected);
  if (request.status !== 'approved') throw denied();
  const op = request.operation;
  // Two tabs racing the same request share the admission key, even when the
  // manager allowed multiple runs. The server rechecks scope and policy.
  const run = runner(client, {
    ...options, key: 'beam-approval:' + request.id, approvals: { [op.kind]: request.id },
  });
  const solved = result ?? await run('beam-result', [model], base);
  const table = csv ?? await run('csv', [model, solved], op.kind === 'csv' ? base : options.previous?.csv);
  const plot = chart ?? await run('svg', [table], op.kind === 'svg' ? base : options.previous?.chart);
  const report = await run('markdown', [model, solved, table, plot], op.kind === 'markdown' ? base : options.previous?.report);
  return study(client, model, solved, table, plot, report);
}
