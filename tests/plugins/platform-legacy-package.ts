import { zipSync } from 'fflate';
import { archivePlugin } from '../../domain-sdk/dev/package.js';

// Feed the old host its original manifest keys. The two archives share
// identical program bytes, but only one has an inert HTML frontend.
export async function legacyPackage() {
  const { files } = await archivePlugin('domain-sdk/examples/isolated-statistics', true);
  const manifest = JSON.parse(files.get('plugin.json')!.toString('utf8'));
  manifest.extensions = {
    'vibe-domain': manifest.extensions['ferae-domain'],
    'vibe-execution': manifest.extensions['ferae-execution'],
  };
  const pack = () => zipSync(Object.fromEntries(files), { mtime: new Date(2020, 0, 1) });
  files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
  const worker = pack();
  manifest.extensions['vibe-domain'].frontend = 'ui/index.html';
  files.set('plugin.json', Buffer.from(JSON.stringify(manifest)));
  files.delete('ui/main.js');
  files.set('ui/index.html', Buffer.from('<!doctype html><title>Statistics</title>'));
  return { worker, zip: pack() };
}
