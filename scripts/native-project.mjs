#!/usr/bin/env node
// Portable Ferae project version editor. Only public HTTP endpoints are used.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkoutProject, returnProject } from './native-artifacts.ts';
import { readReceipt, stableSource } from './native-files.mjs';
import { client, cliSession, cliSetting } from './work-client.mjs';

const api = client(cliSetting('ORIGIN'), cliSession(), cliSetting('PUBLIC_ORIGIN'));
const [op, arg, folder] = process.argv.slice(2);
if (op === 'checkout' && arg && folder) {
  const { receipt, source } = await checkoutProject(api, arg);
  await mkdir(folder, { mode: 0o700 });
  await writeFile(join(folder, 'handoff.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  await writeFile(join(folder, receipt.filename), source, { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(receipt));
} else if (op === 'return' && arg) {
  const root = resolve(arg);
  const receipt = await readReceipt(root);
  if (!['source.md', 'source.ipynb'].includes(receipt.filename)) throw Error('Invalid filename');
  const source = await stableSource(root, receipt.filename);
  const result = await returnProject(api, receipt, source);
  if (result.outcome === 'conflict') {
    const other = await checkoutProject(api, result.head.id);
    const path = join(root, 'incoming-' + randomUUID() + '-' + receipt.filename);
    await writeFile(path, other.source, { flag: 'wx', mode: 0o600 });
    console.error('Conflict. Your file was retained. Current head saved to', path);
    process.exitCode = 2;
  }
  console.log(JSON.stringify(result));
} else {
  throw Error('checkout VERSION_ID NEW_FOLDER | return FOLDER');
}
