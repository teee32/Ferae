#!/usr/bin/env bash
# Both the previous SDK and the native worker are built from the same
# published revision. Only read Git objects that are present in this clone.
set -euo pipefail
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1

build_worker() {
  local revision="$1" target="$2"
  [[ "$revision" =~ ^[0-9a-f]{40}$ ]]
  git merge-base --is-ancestor "$revision" HEAD
  mkdir "$target"
  git archive "$revision" Cargo.toml Cargo.lock rust-toolchain.toml crates | tar -xf - -C "$target"
  (cd "$target" && cargo build --locked --release -p vibe-processing-worker --target-dir target)
}

release=$(node --input-type=module -e "import { previousRelease } from './scripts/fixtures/previous-release.mjs'; console.log(previousRelease)")
build_worker "$release" "$root/release"
args=(--released-worker "$root/release/target/release/vibe-processing-worker")
# Additional archived worker predating single-file promotion, where retained.
if [[ -f archive/integration/worker-revision ]]; then
  build_worker "$(cat archive/integration/worker-revision)" "$root/archive"
  args+=(--previous-worker "$root/archive/target/release/vibe-processing-worker")
fi
npm run test:integration -- --full --document-tools "${args[@]}"
