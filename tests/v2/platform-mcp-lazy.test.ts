import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { mcpFixture } from './mcp-fixture.js';

test('plugin startup stays independent of MCP until permitted discovery', async t => {
  const server = await mcpFixture(t);
  for (const name of ['TOOL_ALLOWED_ORIGINS', 'TOOL_ALLOWED_PRIVATE_ORIGINS']) {
    const old = process.env[name];
    process.env[name] = server.origin;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }

  // Observe normal module resolution. No stub modules or alternate loaders.
  let sdkResolved = false;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === '@modelcontextprotocol/client') sdkResolved = true;
      return next(specifier, context);
    },
  });
  t.after(() => hook.deregister());

  const { discoverTools } = await import('../../server/plugins/mcp.js');
  await import('../../server/platform/execution/runner.js');
  assert.equal(sdkResolved, false);
  const target = { url: server.url, headers: {} };
  await assert.rejects(discoverTools(target, AbortSignal.abort()), { name: 'AbortError' });
  await assert.rejects(discoverTools({ ...target, url: 'https://example.invalid' }, t.signal), {
    code: 'plugin_origin_not_allowed',
  });
  assert.equal(sdkResolved, false);
  assert.equal(server.requests.length, 0);

  const tools = await discoverTools(target, t.signal);
  assert.equal(sdkResolved, true);
  assert.deepEqual(tools, server.tools);
  assert.equal(server.requests.filter(r => r.method === 'tools/list').length, 1);
});
