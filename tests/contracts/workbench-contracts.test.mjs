import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createApp } from '../../server/app.ts';
import { closeDb } from '../../server/db.ts';
import { openapi } from '../../server/workbench/contracts.ts';

async function checkedIn(path) {
  return JSON.parse(await readFile(new URL('../../' + path, import.meta.url), 'utf8'));
}

function fields(schema, ...names) {
  for (const name of names) assert.ok(schema.properties[name], 'Missing property ' + name);
}

test('Reading exposes workflows, work runs, protected files and execution in one client contract', async t => {
  const app = await createApp({ logger: false });
  t.after(async () => { await app.close(); await closeDb(); });
  await app.ready();
  const { paths, components } = JSON.parse(JSON.stringify(app.swagger()));
  const generated = await checkedIn('docs/openapi.json');
  assert.deepEqual(paths, generated.paths);
  assert.deepEqual(components, generated.components);
  const operations = Object.values(paths).flatMap(path => Object.values(path).map(op => op.operationId));
  assert.ok(operations.every(Boolean));
  assert.equal(new Set(operations).size, operations.length);
  const { Document, DomainManifest, Job } = components.schemas;
  assert.ok(Document.properties.format.enum.includes('csv'));
  assert.ok(DomainManifest);
  const { kind, queue, payload, result } = Job.properties;
  for (const type of ['workflow', 'external_run', 'research_task']) assert.ok(kind.enum.includes(type));
  assert.ok(queue.enum.includes('external'));
  fields(Job, 'event_cursor');
  fields(payload, 'edit_mode');
  fields(result, 'edit');
  const submission = paths['/api/v1/jobs'].post.requestBody.content['application/json'].schema;
  for (const field of ['document_id', 'revision_id', 'project_id', 'provider_id', 'embedding_provider_id']) {
    assert.equal(Job.properties[field].nullable, true, field);
    assert.equal(submission.properties[field].format, 'uuid');
    assert.notEqual(submission.properties[field].nullable, true, field);
  }
  assert.equal(result.nullable, true);
  assert.equal(paths['/api/v1/projects/{projectId}/visual-workflows/runs'].post.responses[202]
    .content['application/json'].schema.$ref, '#/components/schemas/Job');
  assert.equal(paths['/api/v1/external/mcp'].post.responses[202].content, undefined);
  const response = (route, method = 'get') =>
    paths['/api/v1/' + route][method].responses[200].content['application/json'].schema;
  const decision = response('projects/{projectId}/knowledge', 'post').properties.decision;
  assert.equal(decision.nullable, true);
  assert.deepEqual(decision.enum, ['approved', 'rejected', null]);
  fields(response('runs/{id}'), 'input', 'event_cursor', 'result');
  fields(response('artifact-versions/{id}'), 'id', 'artifact_id', 'parent_id', 'input_version_ids', 'run_id', 'sha256');
  fields(response('projects/{projectId}/handoff'), 'selected', 'version');
  fields(response('projects/{projectId}/workflows'), 'items', 'tools');
  fields(response('projects/{project}/execution/environments', 'post'), 'target', 'mode');
  fields(response('documents/{id}/edit-context'), 'revision_id', 'boundaries');
  for (const host of ['artifacts', 'native-sources']) {
    fields(response(host + '/{id}/edit-context'), 'artifact_id', 'version_id', 'boundaries', 'objects');
    for (const [verb, suffix] of [['post', ''], ['delete', '/{boundaryId}']]) {
      assert.ok(paths['/api/v1/' + host + '/{id}/edit-boundaries' + suffix][verb].responses[200]);
    }
  }
});

test('standalone Workbench edit protection remains scoped to workspace revisions', async () => {
  const api = JSON.parse(JSON.stringify(openapi()));
  assert.deepEqual(api, await checkedIn('workbench/openapi.json'));
  const context = api.paths['/api/v1/workspaces/{space}/versions/{id}/edit-context'].get;
  assert.equal(context.responses[200].content['application/json'].schema.$ref, '#/components/schemas/EditContext');
  fields(api.components.schemas.EditContext, 'revision_id', 'artifactId', 'boundaries');
  assert.ok(api.paths['/api/v1/workspaces/{space}/tasks/{id}/review'].post);
});
