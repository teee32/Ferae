"""OpenSSH forced command for the disposable loopback test only."""

import base64
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time


def require(ok):
    if not ok:
        raise SystemExit(1)


directory, worker, environment_id, digest = sys.argv[1:]
root, path = Path(directory), Path(worker)
workspace = root / "project"
require(os.geteuid() != 0)
require(shlex.split(os.environ["SSH_ORIGINAL_COMMAND"]) == ["python3", "-I", "-c", path.read_text()])
raw = sys.stdin.buffer.read(3 * 1024 * 1024)
request = json.loads(raw)
require(request.get("id") == environment_id and request.get("base") == str(workspace))
op = request["op"]
require(op in {"attach", "programs", "submit", "status", "fetch", "cancel"})
if op not in {"attach", "programs"}:
    require(request["task"].startswith("agent-"))
if op == "submit":
    spec = request["spec"]
    require(spec["kind"] == "program" and spec["program"] == "python")
    require(spec["args"] == ["-I", "-S", "solver.py"] and spec["outputs"] == ["model.json"])
    require(set(spec["inputs"]) == {"model.json", "solver.py"})
    require(hashlib.sha256(base64.b64decode(spec["inputs"]["solver.py"], validate=True)).hexdigest() == digest)
if op == "fetch":
    require(request["name"] in {"stdout", "model.json"})

env = {"HOME": str(workspace), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
response = subprocess.run([sys.executable, "-I", path], input=raw, env=env,
                          capture_output=True, timeout=15, check=True)
# Drop the connection *after* the worker accepted the job, before the
# caller saw the receipt. The test stops its own broker + SSH process group.
if op == "submit" and (root / "hold").exists():
    require(json.loads(response.stdout)["state"] in {"running", "succeeded"})
    (root / "accepted").touch()
    deadline = time.monotonic() + 10
    while (root / "hold").exists() and time.monotonic() < deadline:
        time.sleep(0.02)
sys.stdout.buffer.write(response.stdout)
