import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const [path = '/catalog', body] = process.argv.slice(2);
const token =
  process.env.WORKBENCH_TOKEN ||
  (await readFile(
    process.env.WORKBENCH_HOME
      ? process.env.WORKBENCH_HOME + '/access.key'
      : new URL('../work/agent-workbench/access.key', import.meta.url),
    'utf8',
  ));
const base = 'http://127.0.0.1:' + (process.env.WORKBENCH_PORT || 4370);
const response = await fetch(base + '/api/v1' + path, {
  method: body ? 'POST' : 'GET',
  redirect: 'error',
  headers: {
    authorization: 'Bearer ' + token.trim(),
    ...(body ? { 'Content-Type': 'application/json' } : {}),
  },
  body: body === '-' ? await new Response(Readable.toWeb(process.stdin)).text() : body,
});
if (!response.ok) {
  console.error(await response.text());
  process.exitCode = 1;
} else await pipeline(Readable.fromWeb(response.body), process.stdout);
