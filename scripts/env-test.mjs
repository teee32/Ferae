import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Create fixtures under the physical temporary root on macOS. Path checks
// in the bundlers deliberately reject every symbolic link in their input.
if (process.platform === 'darwin' || process.platform === 'linux') {
  const dir = realpathSync(tmpdir());
  // Reserve space for a private mkdtemp directory and its Unix socket name.
  process.env.TMPDIR = Buffer.byteLength(dir) > 60 ? realpathSync('/tmp') : dir;
}
process.env.NODE_ENV ??= 'test';
