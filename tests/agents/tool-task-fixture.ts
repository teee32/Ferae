import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

type Turn = { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] };

export function call(name: string, args: object) {
  return { type: 'function', id: randomUUID(), function: { name, arguments: JSON.stringify(args) } };
}

export function tools(...calls: ReturnType<typeof call>[]) {
  return { content: null, tool_calls: calls };
}

export function answer(...ids: string[]) {
  return { content: JSON.stringify({ answer: 'Cooling protects blades.', source_block_ids: ids }) };
}

// Capture actual provider traffic, with an optional barrier to revoke access mid-request.
export async function modelFixture(t: TestContext) {
  const turns: Turn[] = [];
  const replies: (ReturnType<typeof tools> | ReturnType<typeof answer>)[] = [];
  const hooks: ((response: import('node:http').ServerResponse) => Promise<void>)[] = [];
  const failures: unknown[] = [];
  const http = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      const data: Buffer[] = [];
      for await (const chunk of req) data.push(chunk);
      turns.push(JSON.parse(Buffer.concat(data).toString()));
      const message = replies.shift();
      assert.ok(message, 'unexpected additional model request');
      await hooks.shift()?.(res);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: randomUUID(), model: 'fixture', object: 'chat.completion', created: 1,
        choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: message.content ? 'stop' : 'tool_calls' }],
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
      }));
    } catch (error) { failures.push(error); res.writeHead(500); res.end(); }
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => http.close(() => resolve()));
    assert.deepEqual(failures, []);
  });
  const address = http.address();
  assert.ok(address && typeof address !== 'string');
  return { origin: `http://127.0.0.1:${address.port}`, turns, replies, hooks };
}

// Job claims are global, so keep this suite in its own schema even on a disposable DB.
export async function taskDatabase(t: TestContext) {
  requireDisposableDatabase();
  const url = new URL(process.env.DATABASE_URL!);
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  const schema = `task_test_${randomUUID().replaceAll('-', '')}`;
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(7631001)');
  await client.query('CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public');
  await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public');
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`CREATE TABLE ${schema}.schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  await client.query('COMMIT');
  url.searchParams.set('options', `-csearch_path=${schema},public`);
  process.env.DATABASE_URL = url.href;
  const database = await import('../../server/db.js');
  t.after(async () => {
    await database.closeDb();
    await client.query(`DROP SCHEMA ${schema} CASCADE`);
    await client.end();
  });
  await database.migrate();
  return database.db;
}
