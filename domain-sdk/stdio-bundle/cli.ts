import { bundleStdio, readStdioLock } from './index.js';
import { runBundleCli } from './offline.js';

runBundleCli('plugin:bundle', async (path, cache) => bundleStdio(await readStdioLock(path), cache));
