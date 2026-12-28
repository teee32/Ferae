"""Run against a disposable deployment. Keep evidence local and never print Lab URLs."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import socket
import time
import urllib.request
import uuid

from verify import FILES, verify


def call(path, request):
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(300)
        conn.connect(str(path))
        conn.sendall(json.dumps(request).encode() + b"\n")
        result = json.load(conn.makefile("rb"))
        if "error" in result:
            raise RuntimeError(result["error"])
        return result


def test(args, disconnect=None):
    eid = args.id or str(uuid.uuid4())

    def rpc(op, **extra):
        return call(args.socket, dict(op=op, owner=args.owner, target=args.target,
                                      id=eid, mode=args.mode, **extra))

    report = exercise(args, eid, rpc, disconnect)
    if args.release:
        rpc("release")
    return report


def exercise(args, eid, rpc, disconnect=None):
    if not __debug__:
        raise RuntimeError("Run without Python optimization to enable assertions")
    dest = args.output
    dest.mkdir(parents=True, exist_ok=True)
    print("environment", eid, flush=True)

    def wait(task):
        last = None
        for _ in range(600):
            info = rpc("status", task=task)
            if info["log"] != last:
                last = info["log"]
                (dest / (task + ".log")).write_text(last)
                print(task, info["state"], last[-120:], flush=True)
            if info["state"] != "running":
                assert info["state"] == "succeeded", info["state"]
                return info
            time.sleep(4)
        raise TimeoutError(task)

    catalog = rpc("catalog")
    manifest = dict(catalog["template"], mode=args.mode)
    report = dict(environment=eid, manifest=manifest, probe=rpc("probe"))
    print(report["probe"], flush=True)
    assert not report["probe"]["missing"][args.mode]
    attached = rpc("attach")
    config = args.config
    report["installed"] = attached["manifest"] != manifest
    if report["installed"]:
        config = config or str(uuid.uuid4())
        rpc("apply", task=config, spec=dict(kind="apply", manifest=manifest))
    if config:
        wait(config)
    report["config"] = config
    lab = rpc("lab")
    for _ in range(90):
        try:
            with urllib.request.urlopen(lab["url"], timeout=45) as response:
                assert response.status == 200 and b"JupyterLab" in response.read()
            break
        except OSError:
            time.sleep(3)
    else:
        raise TimeoutError("Lab")
    print("Lab HTTP 200", flush=True)
    report["lab"] = 200
    task = str(uuid.uuid4())
    report["task"] = task
    spec = dict(catalog["example"], kind="submit", manifest=manifest)
    spec["command"] = "echo start >> attempts; sleep 12; python bar.py"
    print(task, rpc("submit", task=task, spec=spec), flush=True)
    # Every call creates a fresh Unix socket and (for remote hosts) OpenSSH session.
    if disconnect:
        report["disconnect"] = disconnect(rpc, task)
    else:
        time.sleep(2)
    report["retry"] = rpc("submit", task=task, spec=spec)
    info = wait(task)
    report["artifacts"] = {}
    for name in FILES:
        file = rpc("fetch", task=task, name=name)
        data = base64.b64decode(file["content"])
        assert hashlib.sha256(data).hexdigest() == file["sha256"]
        report["artifacts"][name] = file["sha256"]
        (dest / name).write_bytes(data)
    report["result"] = json.loads((dest / "result.json").read_text())
    rpc("stopLab")
    if args.release:
        rpc("release")
    rpc("attach")
    assert rpc("status", task=task)["state"] == info["state"]
    assert rpc("fetch", task=task, name="result.json")["sha256"] == report["artifacts"]["result.json"]
    report["recovered"] = True
    (dest / "report.json").write_text(json.dumps(report, indent=2, ensure_ascii=False))
    verify(dest)
    print(report["result"])
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ("socket", "owner", "target", "mode"):
        parser.add_argument(name)
    parser.add_argument("output", type=Path)
    parser.add_argument("--id")
    parser.add_argument("--config")
    parser.add_argument("--release", action="store_true")
    test(parser.parse_args())
