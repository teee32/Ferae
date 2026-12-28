import { z } from 'zod';
import type { Action, ToolCall, ToolDefinition, ToolMessage, Turn } from './agent.js';
import type { Capabilities, Execution } from './environment.js';

export const filename = z
  .string()
  .regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _.-]{0,120}$/u)
  .refine((name) => !Object.hasOwn(Object.prototype, name));
export const mediaType = z
  .string()
  .regex(/^[\w.+-]+\/[\w.+-]+$/)
  .max(100);
export const fileLimit = 8 * 1024 * 1024;
export const uuid = z.uuid();
export const inputSchema = z.strictObject({
  name: filename,
  media: mediaType,
  base: uuid.nullable(),
  content: z.string().max(fileLimit * 2),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
});
const toolId = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const requestSchema = z.strictObject({
  session: uuid,
  goal: z.string().trim().min(1).max(8192),
  template: toolId,
  // An empty list is reserved for one plain generation, with no attachments.
  tools: z.array(toolId).max(32),
  // Only registered templates with a parameter schema can consume these.
  parameters: z
    .record(z.string().min(1).max(100), z.unknown())
    .refine((values) => Buffer.byteLength(JSON.stringify(values)) <= 32768)
    .optional(),
  inputs: z.array(uuid).max(32).default([]),
  environment: z
    .string()
    .regex(/^[\w.-]{1,80}$/)
    .default('local'),
  budget: z
    .strictObject({
      calls: z.int().min(1).max(32).default(8),
      models: z.int().min(0).max(20).default(4),
      seconds: z.int().min(1).max(600).default(90),
    })
    .prefault({}),
});
export type Request = z.infer<typeof requestSchema>;
export interface Revision {
  id: string;
  artifactId: string;
  name: string;
  media: string;
  hash: string;
  size: number;
  created: number;
  parent: string | null;
  independentParagraphs?: boolean;
  origin: 'user' | 'tool' | 'proposal' | 'accepted' | 'restore';
  task: string | null;
  sources: string[];
}
export interface Output {
  name: string;
  media: string;
  data: string | Uint8Array;
  proposal?: boolean;
  independentParagraphs?: boolean;
}
export interface Result {
  summary: string;
  observation?: string;
  validation: 'pending' | 'passed' | 'failed' | 'human';
  files: Output[];
}
export interface TaskScope {
  workspace: string;
  actor: string;
  task: string;
  session: string;
  template: string;
  environment: string;
}
export interface Context {
  // Present on Engine calls. Standalone test/tool adapters may omit it.
  readonly scope?: Readonly<TaskScope>;
  goal: string;
  signal: AbortSignal;
  inputs: Revision[];
  read(name: string): Buffer;
  generate(prompt: string): Promise<string>;
  capabilities(): Promise<Capabilities>;
  execute(spec: Omit<Execution, 'id'>): Promise<Record<string, Uint8Array>>;
}
export interface Tool extends Action<Context, unknown, Result> {
  reads: string[];
  writes: string[];
  requires?: string[];
  optionalPrograms?: string[];
}
export function tool<A>(
  definition: Action<Context, A, Result> & Omit<Tool, keyof Action<Context, A, Result>>,
): Tool {
  return definition;
}
export type Decision = { tool: string; args: unknown } | { done: string };
export interface PlanState {
  goal: string;
  steps: Step[];
  inputs: Revision[];
  parameters?: Record<string, unknown>;
}
// Trusted templates can delegate just one turn to the existing metered loop.
export type Next = Decision | { model: true };
export interface Template<D extends Next = Decision> {
  name: string;
  example: string;
  tools: string[];
  needsModel?: boolean;
  parameters?: z.ZodType;
  decide(context: PlanState): D;
}

// Policies see snapshots, never the mutable task, its lease or the provider.
// Caller-supplied context may inform a decision but cannot grant a tool.
export interface HarnessState extends PlanState, TaskScope {
  signal: AbortSignal;
}
export interface Harness {
  version: string;
  instructions?: string;
  context?(state: HarnessState): string | Promise<string>;
  allowTool?(state: HarnessState, tool: string, args: unknown): boolean | Promise<boolean>;
  validate?(state: HarnessState, tool: string, result: Result): boolean | Promise<boolean>;
  acceptAnswer?(state: HarnessState, answer: string): boolean | Promise<boolean>;
}
export interface Extension {
  version?: string;
  // Media types for domain objects, keyed by the same names as reads/writes.
  formats?: Record<string, string>;
  id: string;
  tools: Tool[];
  templates: Template<Next>[];
  // Optional validator for named, domain-specific files, including manual imports.
  validators?: Record<string, (data: Buffer, media: string) => void>;
}
export interface Step {
  tool: string;
  inputs: string[];
  outputs: string[];
  summary: string;
  validation: Result['validation'];
  started: number;
  finished: number;
  runs: string[];
}
export interface Provider {
  id: string;
  revision?: string;
  generate(prompt: string, signal: AbortSignal): Promise<string>;
  decide(messages: ToolMessage[], tools: ToolDefinition[], signal: AbortSignal): Promise<Turn>;
}
// Opt a reviewed tool into direct use, without a planner or model budget.
// The host validates arguments before persistence and invokes the tool via
// the same authorization, schema, file and cancellation checks as an agent.
export function single(action: Tool): Template {
  return {
    name: action.name,
    example: action.description,
    tools: [action.name],
    parameters: action.schema,
    decide({ steps, parameters }) {
      return steps.length ? { done: steps[0].summary } : { tool: action.name, args: parameters ?? {} };
    },
  };
}
export function sequence(name: string, example: string, ...tools: string[]): Template {
  return {
    name,
    example,
    tools,
    decide({ steps }) {
      const last = steps.at(-1);
      if (last?.validation === 'failed' || steps.length >= tools.length) return { done: last?.summary ?? '' };
      return { tool: tools[steps.length], args: {} };
    },
  };
}
export function turn(decision: Decision): Turn {
  const calls: ToolCall[] =
    'done' in decision ? [] : [{ id: crypto.randomUUID(), name: decision.tool, arguments: decision.args }];
  return { text: 'done' in decision ? decision.done : '', calls };
}
