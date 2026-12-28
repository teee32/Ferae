import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { externalSettings, setting } from '../lib/settings.mjs';

const { endpoint, authorization } = externalSettings();
const api = new Client({ name: 'ferae-chart-example', version: '1' }, {
  capabilities: {}, logger: {}, versionNegotiation: { mode: 'auto' }, inputRequired: { autoFulfill: false },
});
const transport = new StreamableHTTPClientTransport(endpoint, {
  requestInit: { redirect: 'error', headers: { authorization } },
});
async function call<T>(schema: z.ZodType<T>, name: string, args: Record<string, unknown> = {}) {
  const response = await api.callTool({ name, arguments: args });
  const first = response.content[0];
  if (first?.type !== 'text') throw new Error('Unexpected tool output');
  if (response.isError) throw new Error(name + ' failed, check client permissions and project policy');
  return schema.parse(JSON.parse(first.text));
}

const id = z.object({ id: z.uuid() });
const run = id.extend({ status: z.string(), result: z.object({ version_id: z.uuid() }).nullable() });
const page = z.object({
  version_id: z.uuid(), sha256: z.string(), data_base64: z.string(), byte_size: z.int().nonnegative(),
  offset: z.int().nonnegative(), next_offset: z.int().positive().nullable(),
});
async function save(version: string) {
  const parts = [];
  let pinned: { sha256: string; byte_size: number } | undefined;
  let offset = 0;
  for (;;) {
    const part = await call(page, 'read_version', { version_id: version, offset });
    const data = Buffer.from(part.data_base64, 'base64');
    if (part.version_id !== version || part.offset !== offset || part.byte_size > 8 * 1024 * 1024)
      throw new Error('Unexpected chart page');
    pinned ??= { sha256: part.sha256, byte_size: part.byte_size };
    if (part.sha256 !== pinned.sha256 || part.byte_size !== pinned.byte_size || offset + data.length > pinned.byte_size)
      throw new Error('Chart changed during download');
    parts.push(data);
    offset += data.length;
    if (part.next_offset === null) {
      const bytes = Buffer.concat(parts);
      if (bytes.length !== part.byte_size || createHash('sha256').update(bytes).digest('hex') !== part.sha256)
        throw new Error('Downloaded chart failed verification');
      await mkdir('work', { mode: 0o700, recursive: true });
      const path = 'work/chart-' + version + '.svg';
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ version, path, digest: part.sha256 }));
      return;
    }
    if (!data.length || offset !== part.next_offset || offset > part.byte_size) throw new Error('Invalid next offset');
  }
}

async function main() {
  const project = await call(id, 'project_info');
  const input = z.uuid().parse(setting('INPUT_VERSION'));
  const spec = { tool: 'plot_csv', version: '1', environment: 'local', kind: 'svg', input_version_ids: [input] };
  const policy = await call(z.object({ client_requires_approval: z.boolean() }), 'list_tools');
  const approval = z.uuid().optional().parse(setting('APPROVAL_ID'));
  if (policy.client_requires_approval && !approval) {
    const request = await call(id, 'request_approval', spec);
    console.log(JSON.stringify({ approval_id: request.id, status: 'pending' }));
    return;
  }
  const key = z.string().trim().min(1).max(128).parse(setting('REQUEST_KEY') ?? randomUUID());
  console.log(JSON.stringify({ project: project.id, idempotency_key: key }));
  const job = await call(id, 'submit_run', { ...spec, approval_id: approval, idempotency_key: key });
  console.log(JSON.stringify({ run_id: job.id }));
  for (let i = 0; i < 60; i++) {
    const current = await call(run, 'get_run', { run_id: job.id });
    if (current.id !== job.id) throw new Error('Unexpected run receipt');
    if (current.status === 'succeeded' && current.result) return save(current.result.version_id);
    if (['failed','cancelled'].includes(current.status)) throw new Error(current.status);
    await delay(1000);
  }
  throw new Error('Task is still pending. Use the same FERAE_REQUEST_KEY (legacy VIBE_REQUEST_KEY) to reconnect.');
}

try {
  await api.connect(transport);
  await main();
} finally {
  await api.close();
}
