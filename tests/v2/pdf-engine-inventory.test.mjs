// Inventory the trusted Poppler image, independent of the source download step.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../deploy/pdf/record-engine-materials.sh', import.meta.url));

test('PDF inventory ignores multi-program headings and fails on incomplete Debian metadata', {
  skip: process.platform !== 'linux',
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ferae-engine-materials-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tool = (name, body) => writeFileSync(join(dir, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  tool('ldd', `
    printf '%s\\n' '/usr/bin/pdfinfo:' '  linux-vdso.so.1 (0x01)' '  libpdf.so => /lib/pdf.so (0x02)' \
      '/usr/bin/pdftotext:' '  /lib/ld.so (0x03)' '/usr/bin/pdftoppm:' '  libpdf.so => /lib/pdf.so (0x02)'
    case "$CONDITION" in
      missing) echo '  libgone.so => not found' ;;
      unowned) echo '  libbad.so => /lib/unowned.so (0x04)' ;;
      tool) exit 42 ;;
    esac`);
  tool('dpkg-query', `
    case "$1" in
      -S)
        case "$2" in
          /usr/lib/pdf.so) echo 'libpdf:amd64: /usr/lib/pdf.so' ;;
          /lib/pdf.so) echo 'diversion by libpdf from: /lib/pdf.so' ;;
          /lib/ld.so) echo 'libloader:amd64: /lib/ld.so' ;;
          *) exit 1 ;;
        esac ;;
      -W)
        if [ "$CONDITION" = query ] && [ "$3" = libpdf ]; then exit 3; fi
        echo "$3=2.0" ;;
      *) exit 2 ;;
    esac`);
  for (const condition of ['ok', 'missing', 'unowned', 'tool', 'query']) {
    await t.test(condition, () => {
      const out = join(dir, condition);
      const { status, stderr } = spawnSync('sh', [script, '--inventory', out], {
        encoding: 'utf8', env: { PATH: dir + ':/usr/bin:/bin', CONDITION: condition },
      });
      if (condition === 'ok') {
        assert.equal(status, 0, stderr);
        assert.equal(stderr, '');
        assert.equal(readFileSync(join(out, 'runtime-packages.txt'), 'utf8'), 'libloader\nlibpdf\npoppler-utils\n');
        assert.equal(readFileSync(join(out, 'source-packages.txt'), 'utf8'), 'libloader=2.0\nlibpdf=2.0\npoppler-utils=2.0\n');
      } else {
        assert.ok(status > 0, 'Incomplete inventory must fail the build');
        assert.equal(existsSync(join(out, 'source-packages.txt')), false);
        if (condition === 'missing') assert.match(stderr, /libgone/);
        if (condition === 'unowned') assert.match(stderr, /unowned/);
      }
    });
  }
});

test('both PDF services install the locked Poppler and fonts from the same signed snapshots', () => {
  const read = name => readFileSync(new URL('../../deploy/pdf/' + name, import.meta.url), 'utf8');
  const lock = JSON.parse(read('engine.lock.json'));
  for (const file of ['Dockerfile', 'Dockerfile.legacy']) {
    const source = read(file);
    const repositories = Array.from(source.matchAll(/'deb \[check-valid-until=no\] (\S+) /g), m => m[1]);
    assert.deepEqual(repositories, lock.repositories, file);
    for (const repository of repositories) assert.ok(repository.endsWith('/' + lock.debian_snapshot), file);
    const packages = source.split('\n').find(line => line.includes('apt-get install ')).trim().split(/\s+/);
    for (const name of ['poppler-utils', 'fonts-noto-core', 'fonts-noto-cjk'])
      assert.ok(packages.includes(name + '=' + lock.packages[name]), file + ': ' + name);
    assert.doesNotMatch(source, /trusted=yes|AllowUnauthenticated|--allow-unauthenticated|Verify-Peer\s+"false"/i);
  }
});
