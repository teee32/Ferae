"""Reap orphaned descendants of the killed test worker, even on a host with a non-reaping PID 1."""
import ctypes
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


assert os.geteuid() != 0
assert ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) == 0  # PR_SET_CHILD_SUBREAPER
root = Path(os.environ["TMPDIR"])


def ready():
    for out in root.glob("ferae-plugin-*/stream.out"):
        if out.read_bytes() == b"running\n" and out.with_name("o0").read_bytes() == b"private":
            return True
    return False


with subprocess.Popen(sys.argv[1:], env={**os.environ, "TSX_DISABLE_CACHE": "1"}) as worker:
    # Wait until real plugin and diagnostic bytes are both on disk.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and worker.poll() is None and not ready():
        time.sleep(0.02)
    started = ready()
    worker.kill()
    worker.wait()

# A Python supervisor and its sandbox must terminate well before the 10s job
# timeout. Check adoption and actual exit, not just disappearance of files.
deadline = time.monotonic() + 3
reaped = []
while True:
    try:
        _, status = os.waitpid(-1, 0)
    except ChildProcessError:
        break
    reaped.append(os.waitstatus_to_exitcode(status))
assert started, "the sandbox never produced its readiness marker"
assert worker.returncode == -signal.SIGKILL
assert time.monotonic() < deadline, "plugin supervisor survived worker SIGKILL"
# The supervisor exits with SystemExit(1). A tsx helper can also exit normally.
assert 1 in reaped, (reaped, list(root.iterdir()))
assert not list(root.iterdir()), list(root.iterdir())
