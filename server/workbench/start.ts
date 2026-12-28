import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createWorkbench } from './http.js';
import { LocalEnvironment } from './environment.js';
import { extensions } from './registry.js';
import { chatProvider } from './provider.js';

const env = process.env;
const root = resolve(
  env.WORKBENCH_HOME || fileURLToPath(new URL('../../work/agent-workbench/', import.meta.url)),
);
await mkdir(root, { recursive: true, mode: 0o700 });
const tokenFile = resolve(root, 'access.key');
async function localKey() {
  try {
    await writeFile(tokenFile, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  console.info('Local access token file:', tokenFile);
  return (await readFile(tokenFile, 'utf8')).trim();
}
const tokens = env.WORKBENCH_ACCOUNTS
  ? JSON.parse(await readFile(env.WORKBENCH_ACCOUNTS, 'utf8'))
  : { owner: await localKey() };
const enabled = env.WORKBENCH_EXTENSIONS?.split(',');
if (enabled?.some((id) => !extensions.some((e) => e.id === id))) throw new Error('Unknown extension');
if (!!env.WORKBENCH_MODEL !== !!env.WORKBENCH_MODEL_URL) throw new Error('Configure both model and URL');
const app = createWorkbench({
  tokens,
  database: resolve(root, 'state.sqlite'),
  extensions: extensions.filter((e) => !enabled || enabled.includes(e.id)),
  host: new LocalEnvironment(),
  environments: ['local'],
  provider: env.WORKBENCH_MODEL_URL
    ? chatProvider(env.WORKBENCH_MODEL_URL, env.WORKBENCH_MODEL!, env.WORKBENCH_MODEL_KEY)
    : undefined,
});
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => void app.close());
console.info(
  'Agent Workbench',
  await app.listen({ host: '127.0.0.1', port: Number(env.WORKBENCH_PORT || 4370) }),
);
