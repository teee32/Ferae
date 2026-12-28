// Verify both independent hosts against their OpenAPI version before publishing.
import { createConfig, lint } from '@redocly/openapi-core';
import { fileURLToPath } from 'node:url';

const config = await createConfig({ extends: ['spec'] });
for (const file of ['docs/openapi.json', 'workbench/openapi.json']) {
  const ref = fileURLToPath(new URL('../' + file, import.meta.url));
  const problems = await lint({ ref, config });
  for (const item of problems) console.error(file, item.location[0]?.pointer, item.ruleId, item.message);
  if (problems.length) process.exitCode = 1;
  console.log(file, problems.length, 'OpenAPI problems');
}
