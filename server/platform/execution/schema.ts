import { z } from 'zod';
import { credentialField } from '../../plugins/credential-fields.js';
import { hasLiteralCredential } from './credentials.js';

// Persisted package metadata and runtime constraints. Importing this module
// must not pull archive parsing or package installation into research jobs.
export const cliPrograms = ['cat', 'cut', 'head', 'sort', 'tail', 'tr', 'uniq', 'wc', 'sha256sum'] as const;
export const limits = {
  inputs: 16, outputs: 8, inputBytes: 8 * 1024 ** 2, outputBytes: 8 * 1024 ** 2,
  streamBytes: 256 * 1024, dependencyBytes: 32 * 1024 ** 2, timeoutMs: 60_000,
} as const;

const reserved = new Set(['__proto__', 'constructor', 'prototype']);
const safeName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,90}$/u).refine(name => !reserved.has(name));
export const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const path = z.string().max(512).regex(/^(?:[\w-][\w.-]*\/){0,11}[\w-][\w.-]*$/u);
const dependency = z.strictObject({
  name: z.string().max(128).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/u),
  version: z.string().max(64).regex(/^\d[\w.+-]*$/u),
  path, sha256: hash,
});
const argument = z.string().max(512).refine(arg =>
  !/[\p{Cc}\p{Cs}]|\$\{|-----BEGIN [\w ]*PRIVATE KEY-----|^Bearer\s/iu.test(arg)
    && !credentialField.test(arg.split('=', 1)[0]) && !hasLiteralCredential(arg));
export const toolSchema = z.strictObject({
  name: safeName.max(64),
  runtime: z.enum(['python', 'node', 'sh', 'cli']),
  entry: path,
  args: z.array(argument).max(32).default([]),
  inputs: z.array(safeName).max(limits.inputs).default([]),
  outputs: z.array(safeName).max(limits.outputs).default([]),
  dependencies: z.array(dependency).max(16).default([]),
  timeout_ms: z.number().int().min(100).max(limits.timeoutMs).default(15_000),
  stdio: z.boolean().default(false),
});
export const execution = z.strictObject({
  schema_version: z.literal(1),
  network: z.literal('none').optional(),
  tools: z.array(toolSchema).min(1).max(64),
});

export type ExecutionTool = z.infer<typeof toolSchema>;
/** Only runtimes explicitly supported by the V1 Linux agent program registry. */
export function supportsLinuxTool(tool: Pick<ExecutionTool, 'runtime' | 'stdio'>) {
  return !tool.stdio && (tool.runtime === 'python' || tool.runtime === 'node');
}

export interface ExecutionPlan {
  schema_version: 1;
  network: 'none';
  tools: ExecutionTool[];
  diagnostics: { code: string; path: string }[];
}

// Keep diagnostics for undeclared files, disabled launchers and all unrelated
// components. A declared stdio tool with a matching name cannot repair a
// different launcher that failed the bundled-entry checks.
export function resolvedByPlan(
  issue: { kind: string; path: string; reason: string },
  plan?: ExecutionPlan,
) {
  if (!plan) return false;
  if (issue.kind !== 'mcp') return issue.reason === 'requires_runner' &&
    plan.tools.some(t => t.runtime !== 'cli' && t.entry === issue.path);
  if (issue.reason !== 'requires_runner' && issue.reason !== 'launcher_not_supported') return false;
  return plan.tools.some(t => t.stdio && issue.path.endsWith('#' + t.name) &&
    !plan.diagnostics.some(d => d.path === t.name));
}
