import { z } from 'zod';

const name = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/);
const mime = z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,95}$/);
const types = z.array(mime).min(1).max(32);
const dependency = z.strictObject({ name, required: z.boolean() });
const dependencies = z.array(dependency).max(64);
export const schema = z.strictObject({
  schema_version: z.literal(1),
  api_versions: z.array(z.number().int().positive()).min(1).max(16),
  inputs: types,
  outputs: types,
  tools: dependencies,
  capabilities: dependencies,
  frontend: z.string().max(256).regex(/^(?:[\w-]+\/)*[\w-]+\.(?:html|js)$/).optional(),
});
export type Domain = z.infer<typeof schema>;
