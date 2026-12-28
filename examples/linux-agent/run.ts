/** A standalone agent or CLI. It never receives a Ferae session cookie,
 * SSH host, directory, private key, shell command or installed module list. */
import { createHash, randomUUID } from 'node:crypto';
import createClient from 'openapi-fetch';
import { z } from 'zod';
import { externalSettings, setting } from '../lib/settings.mjs';
import type { paths } from '../../domain-sdk/public-types.js';

const { endpoint, authorization } = externalSettings();
const api = createClient<paths>({ baseUrl: endpoint.origin, redirect: 'error', headers: { authorization } });
type Call = paths['/api/v1/external/call']['post']['requestBody']['content']['application/json'];
async function call<T>(body: Call, schema: z.ZodType<T>): Promise<T> {
  const { data, response } = await api.POST('/api/v1/external/call', { body });
  if (!data) throw new Error(body.name + ' failed, HTTP ' + response.status);
  return schema.parse(data.result);
}

const binding = z.object({ tool: z.string(), version: z.string(), environment: z.string() });
const id = z.object({ id: z.uuid(), status: z.string() });
const run = id.extend({ error_code: z.string().nullable(), result: z.object({ version_id: z.uuid() }).nullable() });
const file = z.object({
  version_id: z.uuid(), kind: z.literal('beam-result'), next_offset: z.null(), offset: z.literal(0),
  data_base64: z.string().max(22000), sha256: z.string(), byte_size: z.int().positive().max(16384),
});
const log = (value: object) => console.log(JSON.stringify(value));

async function main() {
  const [, , command, argument] = process.argv;
  if (command === 'get' || command === 'cancel') {
    const run_id = z.uuid().parse(argument);
    if (command === 'cancel') {
      log(await call({ name: 'cancel_run', arguments: { run_id } }, id));
      return;
    }
    const status = await call({ name: 'get_run', arguments: { run_id } }, run);
    if (status.id !== run_id) throw new Error('Unexpected run');
    log(status);
    if (status.status !== 'succeeded' || !status.result) return;
    const version_id = status.result.version_id;
    const part = await call({ name: 'read_version', arguments: { version_id } }, file);
    const bytes = Buffer.from(part.data_base64, 'base64');
    if (part.version_id !== version_id || part.byte_size !== bytes.length ||
        createHash('sha256').update(bytes).digest('hex') !== part.sha256) throw new Error('Invalid result');
    const metrics = z.object({ mass_kg: z.number(), tip_mm: z.number(), root_mpa: z.number() }).parse(JSON.parse(bytes.toString()));
    log({ version_id, sha256: part.sha256, ...metrics });
    return;
  }
  if (!['list', 'run', 'request'].includes(command)) throw new Error('Expected list | request | run | get ID | cancel ID');
  const catalog = await call({ name: 'list_tools', arguments: {} },
    z.object({ items: z.array(binding), output_kinds: z.array(z.string()), client_requires_approval: z.boolean() }));
  const allowed = catalog.items.filter(item => item.tool === 'beam.solve' && /^1-(local|ssh)-(workspace|container|vm)-[a-f0-9]{64}$/.test(item.version));
  if (command === 'list') {
    log({ ...catalog, items: allowed });
    return;
  }
  const environment = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,99}$/).parse(setting('ENVIRONMENT'));
  const version = setting('TOOL_VERSION');
  const selected = allowed.find(item => item.environment === environment && item.version === version);
  if (!selected || !catalog.output_kinds.includes('beam-result')) throw new Error('Selected tool or output not authorized');
  const spec = { ...selected, input_version_ids: [z.uuid().parse(setting('INPUT_VERSION'))], kind: 'beam-result' };
  if (command === 'request') {
    log(await call({ name: 'request_approval', arguments: spec }, id));
    return;
  }
  const approval_id = z.uuid().optional().parse(setting('APPROVAL_ID'));
  if (catalog.client_requires_approval && !approval_id) throw new Error('Request approval for this exact operation first');
  const idempotency_key = z.uuid().parse(setting('REQUEST_KEY') ?? randomUUID());
  log({ idempotency_key });
  log(await call({ name: 'submit_run', arguments: { ...spec, idempotency_key, ...(approval_id && { approval_id }) } }, id));
}

await main();
