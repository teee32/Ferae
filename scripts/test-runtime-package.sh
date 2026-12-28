#!/usr/bin/env bash
# Run after npm run build. Leave only the requested, verified archive.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# -eq 1 && "$1" = /*.tar.gz && ! -e "$1" && ! -L "$1" ]] || {
  echo "Use an unused absolute .tar.gz path outside the checkout." >&2
  exit 2
}
out="$1"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
(umask 077 && node scripts/pack-runtime.mjs "$tmp/runtime.tar.gz")
(umask 022 && node scripts/pack-runtime.mjs "$out")
cmp "$out" "$tmp/runtime.tar.gz"
if node scripts/pack-runtime.mjs "$tmp/runtime.tar.gz" >"$tmp/again" 2>&1; then
  echo "A runtime archive was overwritten" >&2
  exit 1
fi
grep -q EEXIST "$tmp/again"
cmp "$out" "$tmp/runtime.tar.gz"
tar -xzf "$out" -C "$tmp"
cmp dist-server/release.json "$tmp/ferae/dist-server/release.json"
if [[ -f LICENSE ]]; then
  cmp LICENSE "$tmp/ferae/LICENSE"
  cmp NOTICE "$tmp/ferae/NOTICE"
fi
cd "$tmp/ferae"
sha256sum --quiet -c SHA256SUMS
for item in server src sdk examples .env .git scripts node_modules data work; do
  test ! -e "$item"
done
test -x dist-server/native/ferae-processing-worker
test -x dist-server/native/ferae-pdf-service
npm ci --omit=dev --ignore-scripts --prefer-offline --no-audit --no-fund
# This public endpoint must also be discoverable before a database is ready.
env -i PATH="$PATH" HOME="$tmp" NODE_ENV=production DATA_DIR="$tmp/data" \
  PUBLIC_ORIGIN=http://localhost:3000 DATABASE_URL=postgresql://127.0.0.1:1/runtime_test \
  node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import release from './dist-server/release.json' with { type: 'json' };
process.env.MASTER_KEY = randomBytes(32).toString('base64');
const { createApp } = await import('./dist-server/app.js');
const app = await createApp({ logger: false });
try {
  const response = await app.inject({ url: '/api/v1/system/capabilities' });
  assert.equal(response.statusCode, 200);
  const meta = response.json();
  assert.equal(meta.scope, 'anonymous');
  assert.equal(meta.product, 'Ferae');
  assert.equal(meta.version, release.version);
  assert.equal(meta.contract_version, release.api_contract.version);
  assert.deepEqual(meta.api_versions, release.api_versions);
  for (const url of ['/', '/api/v1/missing']) {
    const missing = await app.inject({ url });
    assert.equal(missing.statusCode, 404);
    assert.match(missing.headers['content-type'], /application\/json/);
  }
} finally {
  await app.close();
}
NODE
echo "Verified the installed, API-only runtime outside the checkout."
