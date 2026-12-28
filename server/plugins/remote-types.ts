import { z } from 'zod';
import type { McpTool } from './mcp.js';

export const serverPermissions = z.object({
  enabled:z.literal(true),
  tools:z.array(z.string().min(1).max(128)).max(64).default([]),
  idempotent_tools:z.array(z.string()).max(64).default([]),
  auth:z.object({header:z.enum(['Authorization','x-api-key']),scheme:z.enum(['Bearer',''])}).strict().optional(),
  limits:z.object({
    call_timeout_ms:z.int().min(200).max(60000).default(30000),
    max_output_bytes:z.int().min(512).max(262144).default(65536),
    max_calls_per_task:z.int().min(1).max(40).default(10),
  }).strict().prefault({}),
}).strict();
export type ServerPermissions = z.infer<typeof serverPermissions>;
export interface CatalogItem extends McpTool {origin:string;server:string}
export interface RemoteSelection extends CatalogItem {
  model_name:string;
  idempotent:boolean;
  limits:ServerPermissions['limits'];
}
export const configured = () => !!process.env.TOOL_ALLOWED_ORIGINS?.split(',').some(s => {
  const origin = s.trim().replace(/\/$/u,'');
  return origin.startsWith('https://') && URL.canParse(origin) && new URL(origin).origin===origin;
});
