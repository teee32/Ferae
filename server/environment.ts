import { readFileSync } from 'node:fs';

// Read at the point of use. Admitted jobs retain their own immutable plan.
// An explicitly empty value must be able to turn off a legacy opt-in.
export function feraeSetting(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`FERAE_${name}`] ?? env[`VIBE_${name}`];
}

// Never pair an old credential file with a new explicit value. Unreadable
// files are errors, including when an older credential is still configured.
export function feraeFileSetting(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const prefix of ['FERAE_', 'VIBE_']) {
    const file = env[`${prefix}${name}_FILE`];
    if (file) return readFileSync(file, 'utf8').trim();
    const direct = env[prefix + name];
    if (direct !== undefined) return direct;
  }
  return undefined;
}

// This is an existing unprefixed deployment setting. The scheduler must
// reserve foreground capacity against exactly the limit used by pg.Pool.
export function databasePoolSize(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.DATABASE_POOL_SIZE ?? '12';
  if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > 65536)
    throw new Error('DATABASE_POOL_SIZE must be an integer from 1 to 65536');
  return Number(value);
}
