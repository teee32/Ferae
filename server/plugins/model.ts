export const formats = ['agent-plugin', 'claude-plugin', 'agent-skill'] as const;
export type PackageFormat = typeof formats[number];

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  dir: string;
  body: string;
  invocation: 'model' | 'user' | 'both';
  arguments: string[];
  argument_hint: string | null;
  files: number;
  body_bytes: number;
  has_scripts: boolean;
  shell_injections: number;
  expects_shell: boolean;
  expects_subagents: boolean;
  ignored_frontmatter: string[];
  license: string | null;
  compatibility: string | null;
  metadata: Record<string, string>;
}

export type Value = { literal: string } | { config: string; scheme?: 'Bearer' };
export interface RemoteServer {
  name: string;
  transport: 'streamable-http';
  url: Value;
  headers: Record<string, Value>;
}
export interface LocalServer {
  name: string;
  transport: 'stdio';
  command: string;
  args: Value[];
  env: Record<string, Value>;
  cwd: string | null;
  launcher: 'bundled' | 'node' | 'python' | 'npx' | 'uvx' | 'bun' | 'unsupported';
}
export type ToolServerEntry = RemoteServer | LocalServer;
export interface ConfigField {
  key: string;
  label: string;
  sensitive: boolean;
  required: boolean;
  default: string | null;
  used_in: string[];
}

export interface NormalizedPackage {
  execution?: import('../platform/execution/schema.js').ExecutionPlan;
  domain?: import('./domain-model.js').Domain;
  format: PackageFormat;
  spec_version: string | null;
  name: string;
  version: string | null;
  description: string;
  author: { name: string; email?: string; url?: string } | null;
  license: string | null;
  homepage: string | null;
  repository: string | null;
  skills: SkillEntry[];
  tool_servers: ToolServerEntry[];
  config_fields: ConfigField[];
  requested_hosts: string[];
  unsupported: { kind: string; path: string; reason: string }[];
  diagnostics: { level: 'info' | 'warning' | 'error'; code: string; path?: string }[];
}
