import { writeFile } from 'node:fs/promises';
import { createApp } from '../server/app.js';
import { closeDb } from '../server/db.js';
const app = await createApp({ logger:false, agentWorker:false, executorWorker:false });
try {
  await app.ready();
  const document = app.swagger();
  if ('servers' in document) document.servers = [{ url:'/', description:'Current deployment origin' }];
  await writeFile('docs/openapi.json', JSON.stringify(document,null,2)+'\n');
  console.log(`OpenAPI generated: ${Object.keys(document.paths ?? {}).length} paths`);
} finally { await app.close(); await closeDb(); }
