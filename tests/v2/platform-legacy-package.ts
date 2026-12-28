import { zipSync } from 'fflate';
import { archivePlugin } from '../../domain-sdk/dev/package.js';

// V1 accepts HTML domain entries, while V2 grants only isolated Workers.
// Keep identical program bytes and provide an inert V1-compatible UI.
export async function legacyPackage() {
  const { files, zip: worker } = await archivePlugin('domain-sdk/examples/isolated-statistics', true);
  const manifest = JSON.parse(files.get('plugin.json')!.toString('utf8'));
  manifest.extensions['vibe-domain'].frontend = 'ui/index.html';
  files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
  files.delete('ui/main.js');
  files.set('ui/index.html', Buffer.from('<!doctype html><title>Statistics</title>'));
  return { worker, zip: zipSync(Object.fromEntries(files), { mtime: new Date(2020, 0, 1) }) };
}
