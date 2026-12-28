#!/usr/bin/env bash
# Same namespace probe as server/tools/sandbox.ts, with stderr visible in Actions.
set -euo pipefail
test "$(readlink -f "$(command -v bwrap)")" = /usr/bin/bwrap
/usr/bin/bwrap --version
probe() {
  /usr/bin/bwrap --unshare-all --die-with-parent --ro-bind / / -- /bin/true
}
if ! probe; then
  # Ubuntu 24.04 restricts unprivileged user namespaces with AppArmor.
  # Permit only the distro bwrap binary on this disposable hosted runner.
  # Keep the system restriction and all other AppArmor profiles in force.
  test "${1:-}" = github-hosted
  test "${GITHUB_ACTIONS:-}" = true
  test "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" = 1
  test "$(stat -c %u:%a /usr/bin/bwrap)" = 0:755
  sudo /usr/sbin/apparmor_parser --add <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>
profile ferae-ci-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
PROFILE
  probe
fi
# The plugin runner also prohibits nested user namespaces.
/usr/bin/bwrap --unshare-all --unshare-user --disable-userns --die-with-parent --ro-bind / / -- /bin/true
