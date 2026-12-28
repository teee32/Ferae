import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

// Only reviewed host resources are embedded. No input from an installed plugin
// is read or executed by the build.
await build({
  entryPoints: ['src/index.ts'], outfile: 'dist/index.js',
  bundle: true, platform: 'browser', format: 'esm', target: 'es2023',
  packages: 'external',
  plugins: [{
    name: 'ferae-host-assets',
    setup(builder) {
      builder.onLoad({ filter: /\.(css|js)$/ }, async ({ path }) => {
        if (!['renderer.js', 'renderer.css', 'worker.js'].includes(basename(path))) {
          throw new Error('Unexpected host asset');
        }
        const contents = await readFile(path, 'utf8');
        if (/<\/(?:script|style)\b/i.test(contents)) throw new Error('Invalid host asset');
        return { contents, loader: 'text' };
      });
    },
  }],
});
