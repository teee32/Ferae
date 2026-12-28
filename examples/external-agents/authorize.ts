import { selectedProject } from '../project-session.js';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import createClient from 'openapi-fetch';
import { z } from 'zod';
import type { paths } from '../../domain-sdk/public-types.js';
import { trustedSession, setting } from '../lib/settings.mjs';

// Only an authorized issuer needs a personal session. The delegated agent
// receives its own scoped token and never receives the issuer's cookie.
const { origin, publicOrigin, token: session } = trustedSession();
const project = z.uuid().parse(selectedProject());
if (process.argv.length !== 2 && (process.argv.length !== 4 || process.argv[2] !== 'revoke')) {
  throw new Error('Expected no arguments to issue, or revoke CLIENT_ID');
}
const api = createClient<paths>({
  baseUrl: origin, redirect: 'error',
  headers: { cookie: 'ferae_session=' + session, origin: publicOrigin },
});

if (process.argv[2] === 'revoke') {
  const id = z.uuid().parse(process.argv[3]);
  const { response } = await api.DELETE('/api/v1/projects/{id}/external-clients/{client}', {
    params: { path: { id: project, client: id } },
  });
  if (!response.ok) throw new Error('Cannot revoke client, HTTP ' + response.status);
  console.log(JSON.stringify({ revoked: id }));
} else {
  const version = z.uuid().parse(setting('INPUT_VERSION'));
  await mkdir('work', { mode: 0o700, recursive: true });
  const path = 'work/external-' + randomUUID() + '.token';
  const file = await open(path, 'wx', 0o600);
  let saved = false;
  try {
    const { data, response } = await api.POST('/api/v1/projects/{id}/external-clients', {
      params: { path: { id: project } },
      body: {
        label: 'CSV chart client',
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        scopes: ['project.read', 'file.read', 'run.submit', 'run.read', 'run.cancel',
          ...(setting('REQUIRE_APPROVAL') === '1' ? ['approval.request' as const] : [])],
        tools: [{ tool: 'plot_csv', version: '1', environment: 'local' }],
        version_ids: [version], output_kinds: ['svg'],
      },
    });
    if (!data) throw new Error('Cannot create client, HTTP ' + response.status);
    try {
      if (!/^vrc_[A-Za-z0-9_-]{43}$/.test(data.token)) throw Error('Unexpected credential format');
      await file.writeFile(data.token);
      await file.sync();
      saved = true;
    } catch {
      throw new Error('Unable to save credential. Revoke client ' + z.uuid().parse(data.client.id));
    }
    console.log(JSON.stringify({ client_id: data.client.id, expires_at: data.client.expires_at, token_file: path }));
  } finally {
    try { await file.close(); }
    finally { if (!saved) await rm(path, { force: true }); }
  }
}
