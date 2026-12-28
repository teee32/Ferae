import { eventContract } from './event-contracts.js';
import { operationGuide } from './api-guide.js';
import { bodyExamples, describeParameters, pathParameter } from './api-descriptions.js';
import { capabilityContracts } from './capabilities.js';
import { externalContracts } from './external/contracts.js';
import { provenanceContracts } from './provenance/contracts.js';
import { memoryContracts } from './memory/contracts.js';
import { knowledgeContracts } from './knowledge/routes.js';
import { constraintContracts } from './constraints/routes.js';
import { marketplaceContracts } from './platform/marketplace/contracts.js';
import { agentContracts } from './platform/orchestration/contracts.js';
import { platformContracts } from './platform/routes.js';
import { frontendContracts } from './platform/frontend-contracts.js';
import { reviewContracts } from './platform/review.js';
import { handoffContracts } from './handoff/routes.js';
import { workContracts } from './runs/contracts.js';
import { nativeContracts } from './native-editor/contracts.js';
import type { FastifySchema } from 'fastify';
import { coreContracts } from './core-contracts.js';
import { credentialContracts } from './credentials/contracts.js';
import { workflowContracts } from './research/workflows/contracts.js';
import { scienceContracts } from './research/science/contracts.js';
import { researchContracts } from './research/contracts.js';
import { modelOriginContracts } from './model-origins.js';
import { editContracts } from './edits/contracts.js';
import { threadContracts } from './research/threads-contracts.js';
import { coverContracts } from './research/cover-routes.js';
import { toolContracts } from './tools/contracts.js';
import { pluginContracts } from './plugins/contracts.js';
import { uploadContracts } from './uploads/contracts.js';
import { pdfContracts } from './pdf/routes.js';
import { readingContracts } from './reading/routes.js';
import { importContracts } from './imports/routes.js';
import { choice, error, obj, str, schemas, type ContractMap, type JsonSchema } from './api-schema.js';

const sharedSchemas = new Map<object,string>(Object.entries(schemas).map(([name,value])=>[value,name]));
function referenceSchemas(value: unknown): unknown {
  if (!value || typeof value!=='object') return value;
  const shared=sharedSchemas.get(value);
  if (shared) return {$ref:`#/components/schemas/${shared}`};
  if (Array.isArray(value)) return value.map(referenceSchemas);
  const output: JsonSchema = Object.fromEntries(Object.entries(value).map(([key,item])=>[key,referenceSchemas(item)]));
  // OpenAPI 3.0 nullable extends the type, but enum still limits values.
  // A pending knowledge review, for example, has no decision yet.
  if (output.nullable === true && Array.isArray(output.enum) && !output.enum.includes(null))
    output.enum.push(null);
  return output;
}

// Build the registry once. Missing schemas are generation failures, never
// silently replaced by an untyped 200.
const contracts: ContractMap = {
  ...capabilityContracts, ...coreContracts, ...credentialContracts, ...researchContracts, ...scienceContracts, ...workflowContracts, ...handoffContracts,
  ...memoryContracts, ...knowledgeContracts, ...constraintContracts, ...externalContracts, ...provenanceContracts,
  ...editContracts,
  ...modelOriginContracts, ...threadContracts, ...coverContracts, ...toolContracts, ...pluginContracts,
  ...workContracts, ...uploadContracts, ...pdfContracts, ...readingContracts, ...importContracts, ...nativeContracts,
  ...marketplaceContracts, ...agentContracts, ...platformContracts, ...frontendContracts, ...reviewContracts,
};

const failures: Record<number, string> = {
  400: 'Invalid request', 401: 'Authentication required or session changed',
  403: 'Insufficient permission, rejected origin or missing CSRF token',
  404: 'Resource not found or no longer visible', 409: 'Conflict with the current version or state',
  413: 'Payload too large', 415: 'Unsupported media type', 422: 'Input cannot be processed',
  429: 'Rate or capacity limit reached', 500: 'Unexpected service error',
  502: 'Upstream service failed', 503: 'Required component unavailable',
};
const retryHeader = {
  'Retry-After': { ...str, description: '如有返回，按秒数或 HTTP 日期等待。仅在可安全重试时重新提交。' },
};
function jsonError(description: string): JsonSchema {
  return { description, content: { 'application/json': { schema: error } } };
}
const jsonErrors = Object.fromEntries(Object.entries(failures).map(([code, description]) => [
  code, { ...jsonError(description), ...(code === '429' && { headers: retryHeader }) },
]));

/** Add descriptive schemas in Swagger's transform, without changing runtime payloads. */
export function apiSchema(schema: FastifySchema | undefined, url: string, method: string | string[]): FastifySchema {
  schema ??= {};
  const verb = (Array.isArray(method) ? method[0] ?? 'GET' : method).toUpperCase();
  if (schema.hide) return schema;
  if (url === '/health') return {
    tags: ['system'], operationId: 'get_health',
    ...operationGuide('GET /health', 'Check HTTP and PostgreSQL readiness'),
    security: [], response: {
      200: obj({ status: choice('ok') }, ['status']),
      503: obj({ status: choice('unavailable') }, ['status']),
      429: jsonErrors[429],
    },
  };
  if (!url.startsWith('/api/v1/')) return schema;
  const route = url.slice('/api/v1'.length);
  const key = verb + ' ' + route;
  const explicit = contracts[key];
  if (!explicit?.summary || !explicit.response) {
    if (verb === 'HEAD' || verb === 'OPTIONS') return schema;
    throw new Error('Missing public contract for ' + key);
  }
  const parameters: Record<string, JsonSchema> = {};
  for (const [, name] of url.matchAll(/:(\w+)/g)) parameters[name!] = pathParameter(url, name!);
  if (url.endsWith('/*')) parameters['*'] = { ...str, description: '包内清单返回的相对路径，按段编码，保留路径分隔符。' };
  const headers = explicit.headers ?? obj();
  const write = verb !== 'GET' && verb !== 'HEAD';
  const fields = { ...(headers.properties as Record<string, JsonSchema>) };
  if (!route.startsWith('/external/')) {
    if (write) fields.Origin = { ...str, description: '浏览器发送的精确来源，必须是 PUBLIC_ORIGIN 或明确配置的可信客户端。没有会话时写入也需受信来源。' };
    if (write || explicit.security?.length !== 0) fields['X-CSRF-Token'] = str;
  }
  // A file or SSE success MIME type must never leak onto a JSON error sent
  // before the data stream is opened. HEAD and 304/416 have no entity body.
  const response: Record<string, JsonSchema> = {
    ...jsonErrors,
    default: jsonError('Other service error before response streaming begins'),
  };
  if (route === '/uploads' || route.startsWith('/uploads/:id')) {
    if (route !== '/uploads') response[410] = jsonError('Upload expired before completion');
    if (verb === 'PUT' || verb === 'POST') response[507] = jsonError('Upload storage budget or space exhausted');
  }
  for (const [status, value] of Object.entries(explicit.response)) {
    if (value === error && jsonErrors[status]) continue;
    response[status] = value.description && Object.keys(value).length === 1
      ? { type: 'null', description: value.description } : value;
  }
  if (verb === 'HEAD') for (const [status, item] of Object.entries(response)) {
    response[status] = { type: 'null', description: item.description ?? 'No body',
      ...(item.headers ? { headers: item.headers } : {}) };
  }
  if (route === '/documents/:id/file' || route === '/artifact-versions/:id/content') {
    for (const status of ['200', '206', '304', '416']) {
      const schema = response[status];
      if (!schema) continue;
      const headers: JsonSchema = {
        ETag: { ...str, description: '带双引号的内容摘要，原样用于 If-Range。' },
        'Accept-Ranges': { ...str, enum: ['bytes'], description: '支持单段字节范围。' },
        'Content-Disposition': { ...str, description: '原文提示内联显示，执行产物提示下载。' },
      };
      if (status === '200' || status === '206') headers['Content-Length'] = {
        type: 'integer', minimum: 0, description: '选中部分的字节数。HEAD 与相应 GET 相同。',
      };
      if (status === '206' || status === '416') headers['Content-Range'] = {
        ...str, description: '所选范围和总长度。不满足时为 bytes */总长度。',
      };
      response[status] = { ...schema, headers };
    }
  }
  const result = {
    ...schema, ...explicit, ...operationGuide(key, explicit.summary, explicit.description), ...eventContract(key),
    tags: schema.tags ?? [route.split('/')[1] ?? 'system'],
    operationId: `${verb.toLowerCase()}${route.replace(/[:/-]/g, '_')}`,
    ...(Object.keys(parameters).length ? { params: obj(parameters, Object.keys(parameters)) } : {}),
    ...(Object.keys(fields).length ? { headers: describeParameters({ ...headers, properties: fields }) } : {}),
    ...(explicit.querystring ? { querystring: describeParameters(explicit.querystring) } : {}),
    ...(explicit.body && bodyExamples[key] ? { body: { ...explicit.body, example: bodyExamples[key] } } : {}),
    response,
  };
  return referenceSchemas(result) as FastifySchema;
}
