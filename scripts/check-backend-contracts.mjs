// Run after npm run api:generate in each checkout. No credentials or database.
// Compare the public run and artifact contracts, including referenced schemas,
// and compile the documented browser example against every generated client.
import assert from 'node:assert/strict';
import { assertCompatible } from './api-compatibility.mjs';
import { historicalContract } from './legacy-openapi.mjs';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const allowLegacy = args[0] === '--allow-legacy-host';
if (allowLegacy) args.shift();
const trees = [root, ...args.map((p) => resolve(p))];
const nullableJobFields = ['document_id', 'revision_id', 'project_id', 'provider_id', 'embedding_provider_id', 'result'];
const example = readFileSync(join(root, 'docs/backend-frontend.md'), 'utf8').split('```ts\n')[1]?.split('```')[0];
assert.ok(example?.includes('function submitRun(') && example.includes('function observe('));
const endpoints = [
  'artifact-uploads', 'artifact-uploads/{id}', 'artifact-uploads/{id}/chunks/{index}',
  'artifact-uploads/{id}/complete', 'artifact-versions/{id}', 'artifact-versions/{id}/content',
  'artifacts/{id}', 'projects/{id}/artifacts', 'run-tools', 'runs', 'runs/{id}', 'runs/{id}/events',
  'projects/{id}/runs', 'jobs/{id}', 'jobs/{id}/events', 'jobs/{id}/outcomes', 'jobs/{id}/cancel',
];

function contract(tree) {
  const api = JSON.parse(readFileSync(join(tree, 'docs/openapi.json'), 'utf8'));
  const normalized = historicalContract(api);
  const historical = api !== normalized;
  const shared = structuredClone({ ...normalized, paths: Object.fromEntries(endpoints.map(entry => {
    const id = '/api/v1/' + entry;
    return [id, normalized.paths[id]];
  })) });
  const paths = {};
  const references = new Set();
  for (const entry of endpoints) {
    const id = '/api/v1/' + entry;
    assert.ok(api.paths[id], 'Missing ' + id);
    paths[id] = api.paths[id];
  }
  const { ApiError, Job } = api.components.schemas;
  assert.ok(ApiError && Job);
  JSON.stringify({ paths, ApiError, Job }, (key, value) => {
    if (key === '$ref') references.add(value);
    return value;
  });
  const expected = ['#/components/schemas/ApiError', '#/components/schemas/Job'];
  if (api.paths['/api/v1/runs/{id}/events'].get['x-ferae-events'])
    expected.push('#/paths/~1api~1v1~1runs~1{id}/get/responses/200/content/application~1json/schema');
  assert.deepEqual([...references].sort(), expected);

  // Compile the historical declarations unchanged. Only known digests are
  // eligible for the old stream-error and nullability corrections.
  const extra = [];
  const fields = Job.properties;
  assert.ok(fields.kind.enum.includes('external_run'));
  // Pre-fix hosts return SQL NULL despite the old schema omitting nullable.
  // Acknowledge only the complete, known legacy shape on an explicit opt-in.
  const legacy = nullableJobFields.every((key) => !Object.hasOwn(fields[key], 'nullable'));
  if (legacy && historical && allowLegacy && tree !== root) {
    console.warn('Legacy host has outdated stream errors, missing upload constraints and Job nullability for ' + nullableJobFields.join(', ') + '. Regenerate after merging.');
  } else {
    for (const key of nullableJobFields) assert.equal(fields[key].nullable, true, 'Job.' + key + ' must be nullable');
  }
  if (fields.kind.enum.includes('workflow')) {
    extra.push('workflow');
  }
  for (const [parent, key] of [['payload', 'edit_mode'], ['result', 'edit']]) {
    const shape = fields[parent];
    if (Object.hasOwn(shape.properties, key)) {
      assert.ok(!shape.required?.includes(key));
      extra.push(parent + '.' + key);
    }
  }
  const operations = Object.values(paths).flatMap((methods) => Object.values(methods).map((m) => m.operationId));
  assert.ok(operations.every(Boolean));
  assert.equal(new Set(operations).size, historical ? 18 : 19);
  assert.equal(operations.length, new Set(operations).size);
  return { shared, operations, extra, legacy, historical };
}

const temp = mkdtempSync(join(tmpdir(), 'backend-contracts-'));
try {
  const base = contract(root);
  const inputs = trees.map((tree, i) => {
    const { shared, operations, extra, legacy, historical } = contract(tree);
    assertCompatible(shared, base.shared);
    if (!historical) assertCompatible(base.shared, shared);
    const dest = join(temp, String(i));
    mkdirSync(dest);
    const clientTypes = join(tree, 'sdk/client/src/generated-api.d.ts');
    copyFileSync(existsSync(clientTypes) ? clientTypes : join(tree, 'src/v2/generated-api.d.ts'), join(dest, 'generated-api.d.ts'));
    const input = join(dest, 'client.ts');
    const keys = operations.map((id) => JSON.stringify(id)).join(' | ');
    const checkNulls = legacy ? '' : `
type Stream404 = operations['get_runs__id_events' | 'get_jobs__id_events']['responses'][404]['content']['application/json'];
type File404 = operations['get_artifact_versions__id_content']['responses'][404]['content']['application/json'];
type Upload422 = operations['put_artifact_uploads__id_chunks__index' | 'post_artifact_uploads__id_complete']['responses'][422]['content']['application/json'];
export type RejectCode = (Stream404 | File404 | Upload422)['error']['code'];
type Cancellation = operations['post_jobs__id_cancel']['responses'][200]['content']['application/json'];
const unbound: Pick<Cancellation, ${nullableJobFields.map((key) => JSON.stringify(key)).join(' | ')}> =
  ${JSON.stringify(Object.fromEntries(nullableJobFields.map((key) => [key, null])))};
`;
    writeFileSync(input, example + '\nexport type PublicMethods = Pick<operations, ' + keys + '>;\n' + checkNulls);
    console.log('Checkout', i, 'Job additions', extra.length ? extra.join(', ') : 'none');
    return input;
  });
  const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [compiler, '--strict', '--noEmit', '--skipLibCheck', '--target', 'ES2022',
    '--module', 'ESNext', '--moduleResolution', 'bundler', '--lib', 'ES2022,DOM', ...inputs],
    { cwd: temp, stdio: 'inherit' });
  console.log('Passed', trees.length, 'checkouts,', endpoints.length, 'paths,', base.operations.length, 'operations.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
