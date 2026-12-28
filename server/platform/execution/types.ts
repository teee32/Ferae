import type { Files } from '../../plugins/adapter-input.js';
import type { McpTool } from '../../plugins/mcp.js';
import type { Environment } from '../../workbench/environment.js';
import type { ExecutionTool, ServerModel } from './manifest.js';

export type PluginEnvironment =
  | { kind: 'bubblewrap' }
  | { kind: 'linux'; adapter: Environment; id: string; run_id: string; collectOnly?: boolean; requireMode: 'workspace' | 'container' | 'vm' };

export type StdioRequest =
  | { action: 'list' }
  | { action: 'call'; name: string; arguments: Record<string, unknown>; catalog_digest: string };

export interface PluginRequest {
  files: Files;
  model?: ServerModel;
  packageDigest: string;
  tool: string;
  inputs: Record<string, Uint8Array>;
  signal: AbortSignal;
  /** Re-check installation, revision, environment, project, lease and operation at the host. */
  authorize: () => Promise<void>;
  environment?: PluginEnvironment;
  mcp?: StdioRequest;
}

export interface StdioReport {
  catalog_digest: string;
  tools: McpTool[];
  unsupported: string[];
  text?: string;
  error?: 'tool_error';
}

export interface PluginResult {
  exit_code: number;
  stdout: string;
  stderr: string;
  outputs: Record<string, Buffer>;
  execution_ms: number;
  dependencies: ExecutionTool['dependencies'];
  mcp?: StdioReport;
}

export interface EnvironmentProbe {
  available: boolean;
  kind: PluginEnvironment['kind'];
  programs: string[];
  reason: string | null;
}
