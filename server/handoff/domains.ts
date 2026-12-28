import { canonicalJson, digest } from '../research/text.js';
import { configuredResults, type ChartResults } from './results.js';
import { packageEnabled } from './availability.js';
import { HttpError } from '../errors.js';
import { inspectDomain } from '../plugins/domain.js';
import { invoke } from '../workbench/agent.js';
import { defineTool, ToolRegistry } from '../workbench/domain-tools.js';
import { parseCsv, plot, selectColumns } from '../research/workflows/csv.js';
import { available } from '../research/workflows/definition.js';
import type { Dispatch, Executor } from '../runs/executor.js';
import type { Version } from '../runs/versions.js';
import { versionReference } from '../runs/version-reference.js';

// Trusted built-ins only. Uploaded manifests cannot supply implementations.
interface ChartOptions { style: 'line' | 'bar'; limit: number; revision: number }
const standard = { style: 'line', limit: 2000, revision: 1 } as const;
function chart({ style, limit }: ChartOptions) {
  return defineTool('plot_csv', '从 CSV 前两列制作' + (style === 'line' ? '折线图' : '柱状图'), async (_, { text }) => {
    const table = parseCsv(Buffer.from(text));
    if (table.columns.length < 2) throw new HttpError(422, 'invalid_csv', '制图需要至少两列');
    const pair = selectColumns(table, table.columns[0], table.columns[1]);
    return { media: 'image/svg+xml', text: plot(pair, style, limit).svg };
  });
}
const registry = new ToolRegistry()
  .register(chart(standard))
  .register(defineTool('markdown_note', '将草稿和所选数据、图表版本保存为 Markdown 笔记', async (_, { text }) =>
    ({ media: 'text/markdown', text })));

const invalid = () => new HttpError(400, 'invalid_output', '输入类型、图表来源或文件大小不符合要求');
const formats = { csv: 'text/csv', draft: 'text/markdown', markdown: 'text/markdown', svg: 'image/svg+xml' };
type Kind = keyof typeof formats;

// Use the same validated declaration and trusted registry as the SDK. Order
// matters for the two Markdown references even when formats repeat.
function domain(name: string, tool: string, inputs: Kind[], output: Kind) {
  const manifest = inspectDomain({
    schema_version: 1, api_versions: [1],
    inputs: inputs.map(kind => formats[kind]), outputs: [formats[output]],
    tools: [{ name: tool, required: true }], capabilities: [],
  }, new Map());
  const handler = registry.get(manifest.tools[0].name);
  if (!handler) throw new Error('Unregistered project tool: ' + tool);
  return { name, tool, manifest, handler, inputs, output };
}
export const packages = [
  domain('csv-charts', 'plot_csv', ['csv'], 'svg'),
  domain('markdown-notes', 'markdown_note', ['draft', 'csv', 'svg'], 'markdown'),
];

async function read(request: Dispatch, version: Version) {
  if (version.byte_size > 512 * 1024) throw invalid();
  const parts = [];
  let size = 0;
  for await (const part of request.read(version.id)) {
    size += part.byteLength;
    if (size > version.byte_size) throw invalid();
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  if (size !== version.byte_size || digest(bytes) !== version.sha256) throw invalid();
  try { return new TextDecoder('utf8', { fatal: true }).decode(bytes); }
  catch { throw invalid(); }
}

// Only host code may install a variant. Its published binding changes with
// the parameters so a queued run can never pick up a different renderer.
export function projectExecutors(options: { cache?: ChartResults; chart?: Partial<ChartOptions> } = {}): Executor[] {
  const cache = options.cache ?? configuredResults();
  const settings = Object.freeze({ ...standard, ...options.chart });
  if (!['line', 'bar'].includes(settings.style) || !Number.isInteger(settings.limit) ||
      settings.limit < 1 || settings.limit > 5000 || !Number.isSafeInteger(settings.revision) || settings.revision < 1) {
    throw new RangeError('Invalid chart settings');
  }
  const variant = settings.style !== standard.style || settings.limit !== standard.limit || settings.revision !== standard.revision;
  return packages.map(pkg => {
    const plotCsv = pkg.tool === 'plot_csv';
    const tool = plotCsv && variant ? chart(settings) : pkg.handler;
    const version = plotCsv && variant ? [settings.revision, settings.style, settings.limit].join('-') : '1';
    const enabled = () => packageEnabled(pkg.name) &&
      (pkg.tool !== 'plot_csv' || ['csv.read', 'csv.select', 'chart.plot'].every(available));
    return {
      tool: pkg.tool, version, environment: 'local', enabled, idempotent: true,
      // Pure in-process computations have no external state or side effects.
      async lookup() { return { status: 'missing' as const }; },
      async cancel() {},
      async submit(request: Dispatch) {
        const start = performance.now();
        const ids = request.input.input_version_ids;
        if (ids.length !== pkg.inputs.length || request.input.kind !== pkg.output) throw invalid();
        const inputs = await Promise.all(ids.map(id => request.describe(id)));
        if (inputs.some((v, i) => v.kind !== pkg.inputs[i])) throw invalid();
        const [source, csv, chart] = inputs;
        let text = await read(request, source);
        if (pkg.tool === 'markdown_note') {
          if (!chart.input_version_ids.includes(csv.id)) throw invalid();
          text += '\n\n## 引用版本\n\n- ' + versionReference(csv) + '\n- ' + versionReference(chart) + '\n';
        }
        const guard = () => {
          request.signal.throwIfAborted();
          if (!enabled()) throw new HttpError(409, 'tool_unavailable', '领域包已停用');
        };
        const render = async () => {
          const output = await invoke(tool, { signal: request.signal }, {
            id: source.id, artifactId: source.artifact_id, text, name: 'input.' + source.kind,
            media: pkg.manifest.inputs[0],
          }, guard);
          if (!pkg.manifest.outputs.includes(output.media)) throw invalid();
          return Buffer.from(output.text);
        };
        guard();
        // A chart depends solely on the checked CSV bytes and the pinned renderer.
        // New runs get fresh publication, provenance and edit/lease checks, even on a hit.
        const { bytes, reused } = plotCsv && cache
          ? await cache.get(digest(canonicalJson({
            user: request.user_id, project: request.project_id, input: request.input,
            source: [source.id, source.artifact_id, source.parent_id, source.sha256, source.input_version_ids],
            settings, version, algorithm: 'csv-svg-1', constraints: request.boundaries,
          })), request.signal, render)
          : { bytes: await render(), reused: false };
        guard();
        return {
          status: 'succeeded' as const, tool_calls: reused ? 0 : 1, execution_ms: Math.round(performance.now() - start),
          content: { byte_size: bytes.length, sha256: digest(bytes) },
          bytes: (async function* () { yield bytes; })(),
        };
      },
    };
  });
}
