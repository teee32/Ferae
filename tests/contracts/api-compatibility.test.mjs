import { bounds } from '../../scripts/fixtures/openapi-bounds.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertCompatible, compatibilityIssues, operations } from '../../scripts/api-compatibility.mjs';

const api = {
  openapi: '3.0.3', security: [{ session: [] }], paths: { '/api/v1/check': { post: {
    operationId: 'post_check', parameters: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: { type: 'string' } }],
    requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['value'],
      properties: { value: { type: 'string', enum: ['a','b'], nullable: true } } } } } },
    responses: { 200: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } } },
      401: { content: { 'application/json': { schema: { type: 'object' } } } } },
  } } }, components: { schemas: { Item: { type: 'object', required: ['id','items'], properties: {
    id: { type: 'string' }, items: { type: 'array', items: { $ref: '#/components/schemas/Item' } },
  } } } },
};
const post = spec => spec.paths['/api/v1/check'].post;
const body = spec => post(spec).requestBody.content['application/json'].schema;
const item = spec => spec.components.schemas.Item;
test('compatibility follows request and response direction, references and cycles', () => {
  const next = structuredClone(api);
  body(next).properties.value.enum.push('c');
  item(next).properties.note = { type: 'string', nullable: true };
  post(next).parameters[0].required = false;
  assertCompatible(api, next);
  const removed = compatibilityIssues(next, api).join('\n');
  assert.match(removed, /unsupported enum.*c/);
  assert.match(removed, /note removed field/);
  assert.match(removed, /idempotency-key now required/);
});
test('the gate identifies wire-level changes without relying on the document version', () => {
  for (const [change, diagnostic] of [
    [s => delete s.paths['/api/v1/check'], /route removed/],
    [s => post(s).operationId = 'changed', /operationId/],
    [s => body(s).required.push('extra'), /extra new required/],
    [s => delete body(s).properties.value.nullable, /rejects null/],
    [s => body(s).properties.value.maxLength = 10, /maxLength/],
    [s => item(s).properties.id.nullable = true, /may return null/],
    [s => item(s).properties.id.type = 'integer', /changed type/],
    [s => item(s).required.shift(), /id no longer guaranteed/],
    [s => delete post(s).responses[401].content['application/json'], /401 removed application/],
    [s => post(s).security = [{ externalBearer: [] }], /removed authentication/],
    [s => s.paths['/api/v1/check'].get = post(s), /duplicate operationId/],
    [s => delete s.components.schemas.Item, /Missing reference/],
  ]) {
    const next = structuredClone(api);
    change(next);
    assert.throws(() => assertCompatible(api, next), diagnostic);
  }
});
for (const path of ['docs/openapi.json','workbench/openapi.json']) {
  test(path + ' has stable, unique IDs and resolves its own contract', async () => {
    const spec = JSON.parse(await readFile(new URL('../../' + path, import.meta.url), 'utf8'));
    const index = operations(spec);
    assert.ok(index.size >= (path.startsWith('docs/') ? 297 : 24));
    for (const [path,operation] of index) {
      assert.ok(Object.keys(operation.responses).some(status => status.startsWith('2')), path);
    }
    assertCompatible(spec, spec);
  });
}

test('a header cannot be shadowed by a differently cased name', () => {
  const next = structuredClone(api);
  post(next).parameters.push({ ...post(next).parameters[0], name: 'idempotency-key' });
  assert.throws(() => operations(next), /duplicate parameter header.idempotency-key/);
});

const load = async path => JSON.parse(await readFile(new URL('../../' + path, import.meta.url), 'utf8'));
test('both HTTP hosts describe all operations, parameters and authentication', async () => {
  for (const path of ['docs/openapi.json', 'workbench/openapi.json']) {
    const spec = await load(path);
    const index = operations(spec);
    assert.ok(index.size >= (path.startsWith('docs/') ? 301 : 25));
    for (const [route, op] of index) {
      assert.ok(op.summary?.trim(), route);
      if (path.startsWith('docs/')) {
        assert.match(op.summary, /\p{Script=Han}/u, route);
        assert.ok(op['x-ferae-area'] && op['x-ferae-access'], route);
      }
      const placeholders = [...route.matchAll(/\{([^}]+)\}/g)].map(match => match[1]);
      assert.deepEqual([...op.params.values()].filter(p => p.in === 'path').map(p => p.name).sort(), placeholders.sort(), route);
      for (const param of op.params.values()) {
        assert.ok(param.description?.trim(), route + ' ' + param.name);
        if (param.in === 'path') assert.equal(param.required, true, route);
      }
      for (const auth of op.security)
        for (const name of Object.keys(auth)) assert.ok(spec.components.securitySchemes[name], route);
      if (route === 'GET /api/v1/openapi.json' && path.startsWith('workbench/')) continue;
      assert.ok(op.responses.default || Object.keys(op.responses).some(k => k.startsWith('4')), route);
    }
  }
});

test('file and event errors use JSON before streaming and HEAD never promises a body', async () => {
  const spec = await load('docs/openapi.json');
  const index = operations(spec);
  assert.deepEqual(index.get('GET /health').security, []);
  assert.deepEqual(index.get('GET /api/v1/system/capabilities').security, [{}, { session: [] }]);
  const download = index.get('GET /api/v1/native-sources/{id}/versions/{version}').responses[200];
  assert.equal(download.content['application/octet-stream'].schema.format, 'binary');
  assert.equal(download.headers['X-Version-Id'].schema.format, 'uuid');
  assert.equal(download.headers['X-Source-SHA256'].schema.pattern, '^[a-f0-9]{64}$');
  assert.equal(download.headers['Content-Disposition'].schema.type, 'string');
  for (const key of ['documents/{id}/file', 'artifact-versions/{id}/content']) {
    for (const response of Object.values(index.get('HEAD /api/v1/' + key).responses)) assert.equal(response.content, undefined);
    const get = index.get('GET /api/v1/' + key);
    const mime = key.startsWith('documents') ? 'application/pdf' : 'application/octet-stream';
    assert.equal(get.responses[206].content[mime].schema.format, 'binary');
    if (key.startsWith('documents')) assert.ok(get.responses[200].content['application/msword']);
    for (const verb of ['GET', 'HEAD']) {
      const response = index.get(verb + ' /api/v1/' + key).responses;
      assert.ok(response[200].headers.ETag);
      assert.ok(response[206].headers['Content-Length']);
      assert.ok(response[416].headers['Content-Range']);
    }
    assert.equal(get.responses[416].content, undefined);
  }
  for (const [route, op] of index) {
    if (route.startsWith('HEAD ') || route.endsWith('/health')) continue;
    for (const [status, value] of Object.entries(op.responses)) {
      if (Number(status) >= 400 && status !== '416') assert.ok(value.content?.['application/json'], route + ' ' + status);
    }
  }
  for (const [name, schema] of Object.entries(spec.components.schemas)) {
    assert.ok(schema.description?.trim(), name);
    for (const [field, property] of Object.entries(schema.properties)) assert.ok(property.description?.trim(), name + '.' + field);
  }
});

test('documented JSON requests satisfy the emitted schemas, including nested constraints', async () => {
  const { default: Ajv } = await import('ajv');
  const { default: formats } = await import('ajv-formats');
  const validator = formats(new Ajv({ strict: false }));
  const spec = await load('docs/openapi.json');
  bounds(spec);
  let count = 0;
  for (const [route, op] of operations(spec)) {
    const schema = op.requestBody?.content?.['application/json']?.schema;
    if (!schema?.example) continue;
    count++;
    assert.ok(validator.validate({ ...schema, components: spec.components }, schema.example), route + ' ' + validator.errorsText());
    assert.doesNotMatch(JSON.stringify(schema.example), /api_key|csrf_token|password|ciphertext/);
  }
  assert.ok(count >= 11);
  const requests = operations(spec);
  const memory = path => requests.get(path)?.requestBody.content['application/json'].schema.example;
  assert.equal(memory('PATCH /api/v1/memory/settings').expected_version, 0);
  assert.equal(memory('POST /api/v1/memory/items').confirmed, false);
  const reviewed = memory('POST /api/v1/memory/items/{id}/review');
  assert.ok(reviewed.expected_version > 0 && reviewed.replace.id && reviewed.replace.version > 0);
  assert.equal(memory('POST /api/v1/memory/items/{id}/share').expected_sharing_version, 0);
  const selection = memory('POST /api/v1/memory/recall');
  assert.ok(selection.items.length && !selection.mode && !selection.provider_revision_id);
});

test('event data and recovery metadata distinguish snapshots, ordered replay, live answers and MCP', async () => {
  const { ferae, workbench } = await load('docs/api/events.json');
  const channel = name => ferae.channels['GET /api/v1/' + name + '/{id}/events'];
  for (const name of ['jobs', 'runs', 'agent-groups']) {
    const spec = channel(name);
    assert.equal(spec.resume.header, 'Last-Event-ID');
    assert.equal(spec.resume.query, 'cursor');
    assert.equal(spec.mode, name === 'agent-groups' ? 'ordered' : 'snapshot');
    assert.equal(spec.events.complete.properties.status.enum.includes('partial'), name === 'agent-groups');
    assert.ok(spec.events.error.required.includes('code'));
  }
  const batch = channel('memory/jobs');
  assert.equal(batch.resume.header, 'Last-Event-ID');
  assert.equal(batch.mode, 'snapshot');
  assert.equal(batch.id_field, 'event_cursor');
  assert.equal(batch.replay_terminal, true);
  assert.ok(batch.events.complete.properties.status.enum.includes('cancelled'));
  assert.equal(batch.events.memory_job.$ref,
    '../openapi.json#/paths/~1api~1v1~1memory~1jobs~1{id}/get/responses/200/content/application~1json/schema');
  const job = (await load('docs/openapi.json')).paths['/api/v1/memory/jobs/{id}'].get;
  assert.equal(job.responses[200].content['application/json'].schema.properties.event_cursor.type, 'string');
  const live = ferae.channels['POST /api/v1/conversations/stream'];
  assert.equal(live.resume, null);
  assert.deepEqual(live.events.progress.properties.stage.enum, ['retrieving', 'generating', 'validating']);
  assert.equal(live.events.complete.$ref, '../openapi.json#/components/schemas/Conversation');
  assert.equal(ferae.channels['POST /api/v1/external/mcp'].subscriptions, false);
  const bench = workbench.channels['GET /api/v1/workspaces/{space}/tasks/{id}/events'];
  assert.equal(bench.resume.query, 'after');
  assert.equal(bench.id_field, 'seq');
  assert.deepEqual(Object.keys(bench.events), ['message']);
});
