// Trusted server-side extension fixture. Excluded from all client exports.
import { randomUUID } from 'node:crypto';
import { chatProvider } from '../../../server/workbench/provider.js';
import { modelSettings } from '../../../examples/lib/model-settings.js';
import { LocalEnvironment } from '../../../server/workbench/environment.js';
import { syntax } from '../../../server/workbench/examples/syntax.js';
import { context } from '../../../server/workbench/extensions/context.js';
import { createWorkbench } from '../../../server/workbench/http.js';
import type { Provider } from '../../../server/workbench/sdk.js';
import { specimenLab, type Limits } from './specimen.js';

export function configuredProvider() {
  const { url, model, key } = modelSettings();
  if (!!url !== !!model) throw Error('Set WORKBENCH_MODEL_URL and WORKBENCH_MODEL together');
  return url && model ? chatProvider(url, model, key) : undefined;
}

export async function startSpecimen(provider?: Provider, port = 0) {
  const limits = new Map<string, Limits>();
  const { harness, extension } = specimenLab((workspace) => limits.get(workspace));
  const tokens = { developer: randomUUID() };
  const app = createWorkbench({
    tokens, database: ':memory:', extensions: [extension, syntax, context], harness, provider,
    host: new LocalEnvironment(), environments: ['local'],
  });
  try {
    const origin = await app.listen({ host: '127.0.0.1', port });
    const api = origin + '/api/v1';
    const headers = { authorization: 'Bearer ' + tokens.developer, 'content-type': 'application/json' };
    async function create(path: string, title: string): Promise<string> {
      const response = await fetch(api + path, {
        method: 'POST', headers, body: JSON.stringify({ title }), redirect: 'error',
      });
      if (!response.ok) throw Error('Setup failed: ' + response.status);
      return (await response.json()).id;
    }
    const space = await create('/workspaces', 'Synthetic specimens');
    limits.set(space, { revision: 1, material: '6061', maxAppliedLoadN: 500, maxStressMPa: 60 });
    return { origin, token: tokens.developer, space, model: provider?.id, close: () => app.close() };
  } catch (error) {
    await app.close();
    throw error;
  }
}
