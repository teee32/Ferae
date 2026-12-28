import assert from 'node:assert/strict';
import test from 'node:test';
import { taskPlugins, toolsForTask, validSelection } from '../../sdk/client/src/protocol/plugins/task-choices.js';
import type { CatalogItem, Installation, PluginChoice, ServerGrant } from '../../sdk/client/src/protocol/plugins/types.js';

test('members must confirm every external destination and set a positive byte budget', () => {
  const choice: PluginChoice = {
    installation_id: 'a', skills: [], tools: [
      { server: 'first', name: 'search', origin: 'https://one.example' },
      { server: 'other', name: 'search', origin: 'https://two.example' },
    ], confirmed_origins: ['https://one.example'],
  };
  assert.equal(validSelection([choice], 1024), false);
  choice.confirmed_origins.push('https://two.example');
  for (const budget of [0, -1, '', 1.1, 16777217]) assert.equal(validSelection([choice], budget), false);
  assert.equal(validSelection([choice], 1024), true);
  assert.deepEqual(taskPlugins([choice]), [{
    installation_id: 'a', skills: [], tools: [{ server: 'first', name: 'search' }, { server: 'other', name: 'search' }],
    confirmed_origins: ['https://one.example', 'https://two.example'],
  }]);
  assert.ok(validSelection([], 0));
});

test('manager task choices only expose authorized tools from reviewed catalogs', () => {
  const permission: ServerGrant = {
    enabled: true, tools: ['search'], idempotent_tools: [],
    limits: { call_timeout_ms: 1000, max_output_bytes: 512, max_calls_per_task: 1 },
  };
  const item: CatalogItem = {
    name: 'search', origin: 'https://one.example', server: 'first', description: 'Find', inputSchema: {},
  };
  const plugin: Installation = {
    id: 'a', slug: 'source', package_id: 'b', state: 'enabled', version: 2, grant_revision: 1, catalog_digest: 'digest',
    skills: [], tools: [item, { ...item, name: 'write' }, { ...item, server: 'other' }],
    permissions: { servers: { first: permission, other: permission } }, server_status: { first: 'ok', other: 'needs_review' },
  };
  assert.deepEqual(toolsForTask(plugin), [item]);
});
