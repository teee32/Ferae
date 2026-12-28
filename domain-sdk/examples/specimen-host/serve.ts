// Local demonstration host only. Provision a fresh workspace for each trial.
import { mkdir, open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { configuredProvider, startSpecimen } from './host.js';

const host = await startSpecimen(configuredProvider(), Number(process.env.EXAMPLE_PORT ?? 0));
const directory = resolve('work');
const path = join(directory, 'specimen-' + host.space + '.token');
let created = false;
try {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = await open(path, 'wx', 0o600);
  created = true;
  try { await file.writeFile(host.token); }
  finally { await file.close(); }
  console.log(JSON.stringify({ origin: host.origin, space: host.space, token_file: path, model: host.model }));
  await new Promise<void>(resolve => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
} finally {
  try { if (created) await rm(path, { force: true }); }
  finally { await host.close(); }
}
