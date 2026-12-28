// Normalize only exact, pre-Ferae publications. A new release can never opt
// into the old corrections through its version number or individual fields.
import { createHash } from 'node:crypto';
import baselines from '../docs/api/baselines.json' with { type: 'json' };

export function historicalContract(doc) {
  const digest = createHash('sha256').update(JSON.stringify(doc)).digest('hex');
  const entry = baselines.find(row => row.api?.sha256 === digest || row.workbench?.sha256 === digest);
  if (!entry?.corrections) return doc;
  const copy = structuredClone(doc);
  const schemas = copy.components.schemas;
  if (entry.workbench?.sha256 === digest) {
    // A model-only task or a graph with no tools has an empty array.
    if (schemas.Task?.properties?.tools?.minItems === 1) delete schemas.Task.properties.tools.minItems;
    const tools = schemas.Snapshot?.properties?.tasks?.items?.properties?.tools;
    if (tools?.minItems === 1) delete tools.minItems;
    return copy;
  }
  const job = schemas.Job?.properties;
  if (job) {
    for (const key of ['document_id','revision_id','project_id','provider_id','embedding_provider_id','result']) {
      if (job[key]) job[key].nullable = true;
    }
    // Existing consumers must handle newly registered job kinds and queues.
    for (const key of ['research_task','external_run','workflow']) {
      if (job.kind?.enum && !job.kind.enum.includes(key)) job.kind.enum.push(key);
    }
    if (job.queue?.enum && !job.queue.enum.includes('external')) job.queue.enum.push('external');
  }
  const path = p => copy.paths['/api/v1/' + p];
  // The old path already contained a required catch-all. Fastify omitted
  // its Parameter Object from the published contract.
  const files = path('plugin-packages/{id}/files/{*}')?.get;
  if (files && !files.parameters?.some(p => p.in === 'path' && p.name === '*')) {
    (files.parameters ??= []).push({ in: 'path', name: '*', required: true, schema: { type: 'string' } });
  }
  for (const endpoint of ['documents','documents/{id}','documents/{id}/revisions']) {
    for (const op of Object.values(path(endpoint) ?? {})) {
      for (const status of [200,201]) {
        const data = op.responses?.[status]?.content?.['application/json']?.schema;
        const format = (data?.properties?.items?.items ?? data)?.properties?.format;
        if (format?.enum && !format.enum.includes('csv')) format.enum.push('csv');
      }
    }
  }
  const formats = schemas.Document?.properties?.format?.enum;
  if (formats && !formats.includes('csv')) formats.push('csv');
  // Older Fastify schemas copied the success MIME types to pre-stream
  // ApiErrors. Only fix the affected routes on known historical releases.
  const file = 'documents/{id}/file';
  for (const endpoint of ['jobs/{id}/events','runs/{id}/events','artifact-versions/{id}/content',
    'agent-groups/{id}/events',file,'documents/{id}/cover','documents/{id}/pdf/pages/{page}/image',
    'native-sources/{id}/versions/{version}','projects/{project}/execution/environments/{id}/tasks/{task}/artifacts/{name}',
    'projects/{project}/execution/published/{task}/{name}','conversations/stream','external/mcp']) {
    const method = ['conversations/stream','external/mcp'].includes(endpoint) ? 'post' : 'get';
    for (const [status, response] of Object.entries(path(endpoint)?.[method]?.responses ?? {})) {
      if ((endpoint === file && ['304','416'].includes(status)) ||
          (endpoint === 'artifact-versions/{id}/content' && status === '416')) {
        delete response.content;
        continue;
      }
      if (Number(status) < 400) continue;
      const parts = Object.values(response.content ?? {});
      if (parts.length && parts.every(p => p.schema?.$ref === '#/components/schemas/ApiError'))
        response.content = { 'application/json': parts[0] };
    }
  }
  // These limits were already enforced on the wire by the upload/run hosts.
  for (const endpoint of ['artifact-uploads','runs']) {
    const op = path(endpoint)?.post;
    const key = op?.parameters?.find(p => p.in === 'header' && p.name.toLowerCase() === 'idempotency-key');
    if (key) Object.assign(key.schema, { minLength: 1, maxLength: 200 });
    const body = op?.requestBody?.content?.['application/json']?.schema?.properties;
    if (endpoint === 'artifact-uploads' && body?.byte_size && body?.sha256) {
      body.byte_size.minimum = 0;
      body.sha256.pattern = '^[a-f0-9]{64}$';
    }
  }
  return copy;
}
