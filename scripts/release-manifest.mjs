import { verifyRelease } from './release.mjs';
const release = await verifyRelease(process.cwd());
console.log(JSON.stringify(release, null, 2));
