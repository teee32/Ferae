#!/usr/bin/env node
// A local client, never executed by the server. Keep the working copy on errors.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliSession, cliSetting, client, sha } from './work-client.mjs';
import { downloadSource, filename as validName, hash, id as validId, stableSource, validateSource } from './native-files.mjs';

async function vim(path) {
  const env = Object.fromEntries(['PATH', 'TERM', 'HOME', 'LANG', 'LC_ALL', 'VIMRUNTIME']
    .filter(name => process.env[name]).map(name => [name, process.env[name]]));
  const child = spawn('vi', ['-Nu', 'NONE', '-i', 'NONE', '-n', '--cmd', 'set nomodeline', '--', path], { stdio: 'inherit', env });
  if ((await once(child, 'exit'))[0] !== 0) throw Error('Editor exited without confirmation');
}

export async function edit(origin, token, id, folder, launch = vim, publicOrigin = origin) {
  const api = client(origin, token, publicOrigin);
  const base = '/native-sources/' + validId.parse(id);
  const request = (path, data) => api.request(base + path, { method: data ? 'POST' : 'GET', data });
  const { head, filename } = await (await request('')).json();
  validName.parse(filename);
  if (!Number.isSafeInteger(head) || head < 1) throw Error('Invalid source');
  const ticket = await (await request('/handoffs', { channel: 'manual', version: head })).json();
  if (!validId.safeParse(ticket.id).success || !hash.safeParse(ticket.base_sha256).success ||
      ticket.artifact_id !== id || ticket.base_version !== head) throw Error('Invalid handoff');
  const bytes = await downloadSource(await request('/versions/' + ticket.base_version));
  if (sha(bytes) !== ticket.base_sha256) throw Error('Download fingerprint mismatch');
  validateSource(filename, bytes);
  const root = resolve(folder);
  await mkdir(root, { mode: 0o700 });
  const destination = await lstat(root);
  if (!destination.isDirectory() || destination.uid !== process.getuid() || (destination.mode & 0o077))
    throw Error('Use a private editor directory');
  const directory = join(root, ticket.id);
  const location = join(directory, filename);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(location, bytes, { flag: 'wx', mode: 0o600 });
  await writeFile(join(root, 'handoff.json'), JSON.stringify(ticket), { flag: 'wx', mode: 0o600 });
  await launch(location);
  const saved = await stableSource(directory, filename);
  return (await request('/handoffs/' + ticket.id + '/return', { filename, content_base64: saved.toString('base64') })).json();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await edit(cliSetting('ORIGIN'), cliSession(), process.argv[2], process.argv[3], vim, cliSetting('PUBLIC_ORIGIN'));
  console.log(JSON.stringify(result));
  if (result.outcome === 'conflict') process.exitCode = 2;
}
