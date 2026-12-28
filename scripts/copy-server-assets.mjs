import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
// A recursive copy only overlays files. Leftover SQL from another checkout
// would otherwise execute even when it is absent from the release manifest.
await rm('dist-server/migrations', { recursive: true, force: true });
await cp('server/migrations', 'dist-server/migrations', { recursive: true });
await mkdir('dist-server/platform/execution', { recursive: true });
await cp('server/platform/execution/runner.py', 'dist-server/platform/execution/runner.py');
await mkdir('dist-server/research', { recursive: true });
await mkdir('dist-server/engineering', { recursive: true });
await cp('server/engineering/beam.py', 'dist-server/engineering/beam.py');
await copyFile('server/research/cover-render-worker.mjs', 'dist-server/research/cover-render-worker.mjs');
await copyFile('docs/openapi.json', 'dist-server/openapi.json');
