import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { components } from '../generated.js';
import { asExtension, defineTool, ToolRegistry } from '../tools.js';

export async function localTools() {
  const registry = new ToolRegistry();
  registry.register(defineTool('text_stats', 'Count Unicode characters and lines', async (_, { text }) => ({
    media: 'application/json',
    text: JSON.stringify({ characters: Array.from(text).length, lines: text ? text.split(/\r\n?|\n/).length : 0 }, null, 2),
  })));
  const { findProgram } = await import('../../server/tools/manager.js');
  const { sandboxStatus, runSandboxed, trustedSystemTool } = await import('../../server/tools/sandbox.js');
  const prefix = process.env.FERAE_DOMAIN_NGSPICE_ROOT ?? process.env.VIBE_DOMAIN_NGSPICE_ROOT;
  const root = prefix ? resolve(prefix) : null;
  const executable = await findProgram(root ? join(root, 'bin/ngspice') : 'ngspice');
  const status = await sandboxStatus();
  const capabilities = new Set(['text.revisions']);
  const programs = new Set<string>();
  const reasons = new Map<string, string>();
  if (status.available) capabilities.add('sandbox');
  else reasons.set('sandbox', status.reason ?? 'sandbox unavailable');
  if (executable && status.available && (root || trustedSystemTool(executable))) {
    const run = async (input?: string, signal?: AbortSignal) => {
      const dir = await mkdtemp(join(tmpdir(), 'vibe-spice-'));
      try {
        await mkdir(join(dir, 'tmp'));
        if (input !== undefined) await writeFile(join(dir, 'input.cir'), input, { mode: 0o600 });
        return await runSandboxed({ id: 'ngspice', executable, root, version: null, source: root ? 'managed' : 'system' },
          input === undefined ? ['--version'] : ['-n', '-b', 'input.cir'], dir, signal, input === undefined ? 5000 : 15000);
      } finally { await rm(dir, { recursive: true, force: true }); }
    };
    // A file on PATH can still be unusable inside the selected sandbox.
    if (/ngspice-\d/i.test(await run().catch(() => ''))) {
      programs.add('ngspice');
      registry.register(defineTool('ngspice', 'Run a batch netlist in the document sandbox', async ({ signal }, input) => {
        return { media: 'text/plain', text: await run(input.text, signal) };
      }));
    } else reasons.set('ngspice', 'sandboxed --version probe failed');
  } else reasons.set('ngspice', !executable ? 'executable not found' : status.reason ?? 'untrusted installation path');
  return { registry, capabilities, programs, reasons };
}

// Keep local program bindings out of remote tasks. The shared tool registry
// is also used by Reading, which supplies a different execution context.
export function localExtension(pkg: Parameters<typeof asExtension>[0] & { version?: string }, registry: ToolRegistry) {
  const extension = asExtension(pkg, registry);
  // Workbench formats pin one MIME per name. Leave ambiguous declarations
  // to the tool's own input/output checks instead of guessing a type.
  const formats: Record<string, string> = {};
  if (pkg.domain.inputs.length === 1) formats[pkg.title] = pkg.domain.inputs[0];
  if (pkg.domain.outputs.length === 1) {
    for (const tool of extension.tools) for (const name of tool.writes) formats[name] = pkg.domain.outputs[0];
  }
  type Environment = components['schemas']['Catalog']['environments'][number];
  const tools = extension.tools.map(tool => ({
    ...tool,
    async run(ctx: Parameters<typeof tool.run>[0] & { capabilities(): Promise<Environment> }) {
      ctx.signal.throwIfAborted();
      const environment = await ctx.capabilities();
      if (environment.id !== 'local' || environment.connection !== 'local' || environment.runtime !== 'workspace') {
        throw new Error('Local domain adapters require the local workspace');
      }
      // Supply the same checked snapshot to handlers via the shared registry.
      return tool.run({ ...ctx, capabilities: async () => environment });
    },
  }));
  return { ...extension, version: pkg.version ?? '1', formats, tools };
}
