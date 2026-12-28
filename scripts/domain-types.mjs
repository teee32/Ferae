import { readFile, writeFile } from 'node:fs/promises';
import openapiTS, { astToString } from 'openapi-typescript';
const source = process.argv[2] ?? 'workbench/openapi.json';
const api = JSON.parse(await readFile(source, 'utf8'));
const names = ['Revision', 'Start', 'Task', 'Event', 'Edit', 'Item', 'Catalog', 'Extensions', 'Graph', 'GraphAnalysis'];
const schemas = Object.fromEntries(names.map(name => {
  if (!api.components.schemas[name]) throw new Error('Missing workbench schema ' + name);
  return [name, api.components.schemas[name]];
}));
const tree = await openapiTS({ openapi: api.openapi, info: api.info, paths: {}, components: { schemas } });
await writeFile('sdk/client/src/domain/generated.d.ts', '// Generated from workbench/openapi.json by node scripts/domain-types.mjs\n' + astToString(tree));

// Extract the project-run DTOs from Ferae, whose API has a different auth
// boundary. No server-only implementation or second ID allocator in the SDK.
const reading = JSON.parse(await readFile(process.argv[3] ?? 'docs/openapi.json', 'utf8'));
const get = path => reading.paths['/api/v1/' + path].get.responses[200].content['application/json'].schema;
{
  const dto = {
    Version: get('artifact-versions/{id}'), Run: get('runs/{id}'),
    Binding: get('run-tools').properties.items.items,
    Artifact: get('projects/{id}/artifacts').properties.items.items,
  };
  const types = await openapiTS({ openapi: reading.openapi, info: reading.info, paths: {}, components: { schemas: dto } });
  await writeFile('sdk/client/src/domain/reading.generated.d.ts', '// Generated from docs/openapi.json by node scripts/domain-types.mjs\n' + astToString(types));
}

const handoff = reading.paths['/api/v1/projects/{projectId}/handoff'];
{
  const schemas = {
    Handoff: get('projects/{projectId}/handoff'),
    HandoffEdit: handoff.put.requestBody.content['application/json'].schema,
  };
  const types = await openapiTS({ openapi: reading.openapi, info: reading.info, paths: {}, components: { schemas } });
  await writeFile('sdk/client/src/domain/handoff.generated.d.ts', '// Generated from docs/openapi.json by node scripts/domain-types.mjs\n' + astToString(types));
}
