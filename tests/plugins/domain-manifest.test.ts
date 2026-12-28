import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPackage, pluginSchema } from '../../server/plugins/adapters.js';

const domain = {
  schema_version: 1, api_versions: [1], inputs: ['text/csv'], outputs: ['image/svg+xml'],
  tools: [{ name: 'plot', required: true }], capabilities: [], frontend: 'ui/index.html',
};
function inspect(changes: object, key = 'ferae-domain') {
  const manifest = { $schema: pluginSchema, name: 'plots', extensions: { [key]: { ...domain, ...changes } } };
  return inspectPackage(new Map([
    ['plugin.json', Buffer.from(JSON.stringify(manifest))], ['ui/index.html', Buffer.from('<main>Plots</main>')],
  ]));
}
test('domain packages use the existing Agent Plugins identity and reviewed file tree', () => {
  assert.deepEqual(inspect({}).domain, domain);
  assert.equal(inspect({ frontend: undefined }).name, 'plots');
  assert.throws(() => inspect({ api_versions: [2] }), /api_versions/);
  assert.throws(() => inspect({ schema_version: 2 }), /schema_version/);
  assert.throws(() => inspect({ tools: [...domain.tools, ...domain.tools] }), /duplicate/);
  assert.throws(() => inspect({ tools: [{ name: 'plot', required: 'no' }] }), /tools.0.required/);
  assert.throws(() => inspect({ frontend: '../secret.html' }), /frontend/);
  assert.throws(() => inspect({ frontend: 'missing.html' }), /missing.html/);
  assert.throws(() => inspect({ command: 'sh' }), /ferae-domain/);
  assert.deepEqual(inspect({}, 'vibe-domain'), inspect({}));
  assert.throws(() => inspect({ command: 'sh' }, 'vibe-domain'), /vibe-domain/);
});
