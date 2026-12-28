import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Trusted test paths only. Linux uses the same binaries and prlimit as
// the isolated service. The service never reads test environment variables.
const roots = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'] : ['/usr/bin'];
const names = { info: 'pdfinfo', text: 'pdftotext', image: 'pdftoppm' };
const dir = roots.find(root => Object.values(names).every(file => existsSync(join(root, file))));
export const poppler = dir && Object.fromEntries(Object.entries(names).map(([key, file]) => [key, join(dir, file)]));
