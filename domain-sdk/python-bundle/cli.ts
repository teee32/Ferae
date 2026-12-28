import { runBundleCli } from '../stdio-bundle/offline.js';
import { bundlePython, readPythonLock } from './index.js';

runBundleCli('plugin:wheel', async (path, cache) => bundlePython(await readPythonLock(path), cache));
