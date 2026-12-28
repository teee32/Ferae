import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename } from 'node:path';
import { DomainError } from './client.js';
import { connectPluginAdmin, type CatalogItem } from './plugin-admin.js';
import { readingCliConnection, readJsonInput, writeCliResult } from './reading-cli.js';

const help = `Set FERAE_ORIGIN and FERAE_SESSION_FILE. Run npm run --silent plugin:cli -- COMMAND
  capabilities | catalog [QUERY] [ECOSYSTEM] | preview < selected-catalog-row.json
  inspect FILE | import FILE < selected-archive-row.json | upload FILE
  packs | review PACKAGE | stage PACKAGE | list | show INSTALLATION
  grant INSTALLATION < exact-grant.json     Replace permissions, including version and skills
  prepare INSTALLATION VERSION | tools INSTALLATION
  enable INSTALLATION VERSION CATALOG_SHA [none | ACTIVE_INSTALLATION ACTIVE_VERSION]
      Use none to prevent replacing any active version, or specify the one you reviewed
  disable INSTALLATION VERSION | remove INSTALLATION VERSION
Use ZIP, tar.gz, tgz, SKILL.md, opencode.json or opencode.jsonc. Bind secrets only through Ferae credential grants.`;

// Read one explicitly named, bounded regular file. Do not send paths to Ferae.
async function archive(path: string) {
  const name = basename(path);
  if (!['SKILL.md', 'opencode.json', 'opencode.jsonc'].includes(name) && !/\.(?:zip|tar\.gz|tgz)$/i.test(name)) throw new Error();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > 64 * 1024 * 1024) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    if ((await handle.read(bytes)).bytesRead !== bytes.length) throw new Error();
    return new File([bytes], name);
  } finally { await handle.close(); }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help') return console.log(help);
  const [id, version, digest] = args;
  const admin = connectPluginAdmin(readingCliConnection());
  switch (command + '/' + args.length) {
    case 'capabilities/0': return admin.capabilities();
    case 'catalog/0':
    case 'catalog/1':
    case 'catalog/2': return admin.catalog({ q: id, ecosystem: version as CatalogItem['ecosystem'] });
    case 'preview/0': return admin.preview(await readJsonInput());
    case 'inspect/1': return admin.inspect(await archive(id));
    case 'import/1': return admin.importEntry(await archive(id), await readJsonInput());
    case 'upload/1': return admin.upload(await archive(id));
    case 'packs/0': return admin.packages();
    case 'review/1': return admin.review(id);
    case 'stage/1': return admin.stage(id);
    case 'list/0': return admin.list();
    case 'show/1': return admin.show(id);
    case 'grant/1': return admin.grant(id, await readJsonInput());
    case 'prepare/2': return admin.prepare(id, Number(version));
    case 'tools/1': return admin.tools(id);
    case 'enable/3': return admin.enable(id, Number(version), digest);
    case 'enable/4':
      if (args[3] !== 'none') throw new Error();
      return admin.enable(id, Number(version), digest, null);
    case 'enable/5': return admin.enable(id, Number(version), digest, { id: args[3], version: Number(args[4]) });
    case 'disable/2': return admin.disable(id, Number(version));
    case 'remove/2': return admin.remove(id, Number(version));
    default: throw new Error();
  }
}

// Never print raw errors, session values, server declarations or process fields.
main().then(result => {
  const omit = /^(?:headers|tool_servers|config_fields|env|args|auth|ciphertext)$|cookie|api[-_]?key|authorization|secret|token|password/i;
  writeCliResult(result, omit);
}).catch(error => {
  console.error(error instanceof DomainError
    ? 'Plugin request rejected (HTTP ' + error.status + '). Check the reviewed selection, permissions and revision.'
    : 'Plugin command failed. Check connection, file and input. Use --help for syntax.');
  process.exitCode = 1;
});
