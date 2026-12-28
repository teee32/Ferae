import { writeFile } from 'node:fs/promises';
import openapiTS, { astToString } from 'openapi-typescript';
import { openapi } from '../server/workbench/contracts.js';
const spec = JSON.stringify(openapi(), null, 2) + '\n';
await writeFile('workbench/openapi.json', spec);
await writeFile('workbench/api.d.ts', astToString(await openapiTS(spec)));
