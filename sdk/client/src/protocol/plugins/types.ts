export interface PluginCapabilities {
  enabled: boolean;
  can_manage: boolean;
  l0: boolean;
  l1: boolean;
  l2: boolean;
  programs?: string[];
  environments?: string[];
  formats: string[];
}

export interface Skill {
  name: string;
  description: string;
  invocation: 'both' | 'user' | 'model';
  arguments: string[];
  argument_hint: string | null;
}

export interface CatalogItem {
  server: string;
  name: string;
  origin: string;
  description: string;
  inputSchema: object;
  outputSchema?: object;
}

export interface ServerGrant {
  enabled: true;
  tools: string[];
  idempotent_tools: string[];
  auth?: { header: 'Authorization' | 'x-api-key'; scheme: 'Bearer' | '' };
  limits: { call_timeout_ms: number; max_output_bytes: number; max_calls_per_task: number };
}

export type RemoteServer = {
  name: string; transport: 'streamable-http'; url: { literal: string } | { config: string };
  headers: Record<string, { literal: string } | { config: string; scheme?: 'Bearer' }>;
};

export interface PlatformGrant {
  execution?: { tools: string[]; environments: string[] } | undefined;
  frontend?: { sha256: string; tools: string[] } | undefined;
}

export interface Installation {
  id: string;
  package_id: string;
  slug: string;
  state: 'staged' | 'approved' | 'ready' | 'enabled' | 'disabled' | 'removed';
  version: number;
  grant_revision: number;
  frontend_enabled?: boolean;
  catalog_digest: string | null;
  skills: Skill[];
  domain?: import('../../generated-api.js').components['schemas']['DomainManifest'];
  permissions?: PlatformGrant & { domain?: boolean; skills?: string[]; servers?: Record<string, ServerGrant> };
  tools: CatalogItem[];
  server_status?: Record<string, string>;
  secret_ready?: Record<string, boolean>;
}

export interface PluginPackage {
  id: string;
  name: string;
  format: string;
  digest: string;
  files: { path: string; size: number; sha256: string }[];
  model: {
    execution?: {
      tools: { name: string; runtime: string; entry: string; args: string[]; inputs: string[]; outputs: string[];
        dependencies: { name: string; version: string; sha256: string; path: string }[]; timeout_ms: number; stdio: boolean }[];
      diagnostics: { path: string; code: string }[];
    };
    version: string | null;
    description: string;
    author: { name: string } | null;
    license: string | null;
    tool_servers: (RemoteServer | { name: string; transport: 'stdio' })[];
    skills: (Skill & { license: string | null; compatibility: string | null; metadata: Record<string,string>; dir: string; shell_injections: number; ignored_frontmatter: string[] })[];
    requested_hosts: string[];
    unsupported: { kind: string; path: string; reason: string }[];
    diagnostics: { level: string; code: string; path?: string }[];
  };
}

export interface PluginChoice {
  installation_id: string;
  tools: Pick<CatalogItem, 'server' | 'name' | 'origin'>[];
  confirmed_origins: string[];
  skills: { name: string; activate: boolean; arguments: string[] }[];
}
