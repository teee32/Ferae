import { z } from 'zod';
import type { Revision } from './sdk.js';

import type { schemas } from './contracts.js';

type Environment = z.output<typeof schemas.Catalog>['environments'][number];
type ToolInput = Pick<Revision, 'artifactId' | 'id' | 'name' | 'media'> & { text: string };
export type ToolContext = { signal: AbortSignal; environment?: Environment };
export type Output = { media: string; text: string };
export interface DomainTool {
  name: string;
  description: string;
  schema: z.ZodType<ToolInput>;
  run(context: ToolContext, input: ToolInput): Promise<Output>;
}

export function defineTool(name: string, description: string, run: DomainTool['run']): DomainTool {
  return {
    name, description, run,
    schema: z.object({ artifactId: z.uuid(), id: z.uuid(), name: z.string(), media: z.string(), text: z.string() }),
  };
}

export class ToolRegistry {
  readonly #tools = new Map<string, DomainTool>();
  register(tool: DomainTool) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || this.#tools.has(tool.name)) {
      throw new Error('Invalid or duplicate tool: ' + tool.name);
    }
    this.#tools.set(tool.name, tool);
    return this;
  }
  get(name: string) { return this.#tools.get(name); }
}

/** A trusted host resolves declarations to reviewed handlers before passing this
 * extension to createWorkbench. A manifest cannot supply executable code. */
export function asExtension(pkg: {
  name: string; title: string; tools: string[];
  domain: { inputs: string[]; outputs: string[] };
}, registry: ToolRegistry) {
  const tools = pkg.tools.map(name => {
    const handler = registry.get(name);
    if (!handler) throw new Error('Missing tool: ' + name);
    const output = name + '.output';
    return {
      name, description: handler.description, reads: [pkg.title], writes: [output],
      schema: z.strictObject({}),
      async run(ctx: ToolContext & {
        capabilities?(): Promise<Environment>;
        inputs: Omit<ToolInput, 'text'>[]; read(name: string): Buffer;
      }) {
        ctx.signal.throwIfAborted();
        const source = ctx.inputs.find(v => v.name === pkg.title);
        if (!source || !pkg.domain.inputs.includes(source.media)) throw new Error('invalid_input');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(ctx.read(source.name));
        const environment = await ctx.capabilities?.();
        ctx.signal.throwIfAborted();
        const result = await handler.run({ signal: ctx.signal, environment }, handler.schema.parse({ ...source, text }));
        ctx.signal.throwIfAborted();
        if (!pkg.domain.outputs.includes(result.media) || typeof result.text !== 'string' || Buffer.byteLength(result.text) > 1024 ** 2) {
          throw new Error('invalid_output');
        }
        return { summary: name, validation: 'pending' as const, files: [{ name: output, media: result.media, data: result.text }] };
      },
    };
  });
  const templates = tools.map(({ name, description }) => ({
    name, example: description, tools: [name],
    decide({ steps }: { steps: unknown[] }) {
      return steps.length ? { done: name } : { tool: name, args: {} };
    },
  }));
  return { id: pkg.name, tools, templates };
}
