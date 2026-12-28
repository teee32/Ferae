"""Private Unix socket API. Deploy separately from Fastify and its database."""
import argparse
from collections import defaultdict
import json
import os
from pathlib import Path
import re
import socketserver
import subprocess
import sys
import threading
import time
from uuid import UUID

from manifest import MODES, catalog, checked
from transport import Host, BRIDGE, Relay, ExecutionError, HostUnavailable, require


def uid(value):
    require(str(UUID(value)) == value, "Expected canonical UUID")
    return value


def validate(spec, mode, operation):
    try:
        manifest = checked(spec["manifest"])
    except ValueError as exc:
        raise ExecutionError(str(exc)) from None
    require(manifest["mode"] == mode and spec["kind"] == operation, "Manifest mode or task mismatch")
    if operation == "submit":
        require(isinstance(spec["command"], str) and spec["command"].strip(), "Missing command")
    for name, data in spec.get("files", {}).items():
        require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", name)
                and isinstance(data, str), "Invalid input file")


def resource_limits(options):
    """Limits on a newly created Docker/Podman container, supplied by its owner."""
    limits = options.get("limits", {})
    require(isinstance(limits, dict) and limits.keys() <= {"cpu_cores", "memory_mb", "pids"},
            "Invalid container limits")
    args = []
    for field, flag, low, high, suffix in (("cpu_cores", "--cpus", 1, 65536, ""),
                                           ("memory_mb", "--memory", 16, 2**31 - 1, "m"),
                                           ("pids", "--pids-limit", 16, 2**30, "")):
        if field in limits:
            value = limits[field]
            require(type(value) is int and low <= value <= high, "Invalid container limit")
            args.extend([flag, str(value) + suffix])
    return args


def probe_without_python(host, prefix, base):
    # Container hosts need no system Python. Keep probing other capabilities
    # even when the requested interpreter or version is missing.
    script = """
root=$1
case "$root" in '~') root=$HOME ;; '~/'*) root="$HOME/${root#??}" ;; esac
if mkdir -p -- "$root" 2>/dev/null && tmp=$(mktemp "$root/.ferae-probe-XXXXXXXX" 2>/dev/null); then
    rm -f -- "$tmp" && echo writable
fi
if test -r /dev/kvm && test -w /dev/kvm; then echo kvm; fi
PATH="$HOME/.local/bin:$PATH"
for tool in ccx gmsh jupyter apt-get dpkg-deb virsh qemu-system-x86_64; do
    if command -v "$tool" >/dev/null; then echo "$tool"; fi
done
for runtime in docker podman; do
    if "$runtime" info >/dev/null 2>&1; then echo "$runtime"; fi
done
"""
    fields = host.run(prefix + ["/bin/sh", "-c", script, "probe", base]).splitlines()
    return dict(python=None, venv=False, writable="writable" in fields,
                tools=[f for f in fields if f not in ("docker", "podman", "kvm", "writable")],
                runtimes=[f for f in fields if f in ("docker", "podman")], kvm="kvm" in fields)


class Executor:
    def __init__(self, config):
        self.config = config
        self.locks = defaultdict(threading.Lock)
        self.relays = {}

    def host(self, ref):
        return Host(self.config["hosts"][ref], self.config.get("credentials", {}))

    def catalog(self, owner):
        targets = [dict(ref=ref, label=t["label"], access=self.config["hosts"][t["host"]]["access"])
                   for ref, t in self.config["targets"].items() if owner == t["owner"]]
        return dict(targets=targets, **catalog())

    def dispatch(self, request):
        owner = uid(request["owner"])
        op = request["op"]
        if op == "catalog":
            return self.catalog(owner)
        target = self.config["targets"].get(request["target"])
        require(target and target["owner"] == owner, "Target not granted")
        host = self.host(target["host"])
        directory = request.get("directory") or ""
        require(len(directory) < 512 and (not directory or directory.startswith(("/", "~/")))
                and ".." not in Path(directory).parts and not any(ord(c) < 32 for c in directory),
                "Use an absolute path or ~/directory")
        if op == "probe":
            return self.probe(host, target, directory)
        eid = uid(request["id"])
        mode = request["mode"]
        require(mode in MODES and mode in target["modes"], "Runtime not granted")
        spec = request.get("spec")
        if op in ("apply", "submit"):
            validate(spec, mode, op)
        if op == "delete":
            require(request.get("confirm") == eid, "Confirm environment ID")
        payload = dict(op=op, id=eid, spec=spec, name=request.get("name"))
        if request.get("agent"):
            require(op in ("programs", "run", "status", "cancel", "fetch"), "Invalid delegated operation")
            if op != "programs":
                run = request["task"]
                uid(run[:36])
                require(re.fullmatch(r"(?:-[0-9]{1,10}-[0-9]{1,10})?", run[36:]), "Invalid run ID")
                payload["task"] = "agent-" + run
            if op == "run":
                require(isinstance(spec["args"], list) and all(isinstance(a, str) and chr(0) not in a
                        for a in spec["args"]), "Invalid arguments")
                for name in [*spec["inputs"], *spec["outputs"]]:
                    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,90}", name)
                            and name != "stdout", "Invalid run filename")
                payload["spec"] = dict(kind="program", program=spec["program"], args=spec["args"],
                                       inputs=spec["inputs"], outputs=spec["outputs"])
                threads = spec.get("threads", 1)
                limit = target["modes"][mode].get("max_threads", 1)
                require(type(threads) is int and type(limit) is int
                        and 1 <= threads <= 64 and 1 <= limit <= 64, "Invalid worker threads")
                # A delegated tool cannot raise an operator's node limit. Default
                # one-thread submissions retain their original persisted identity.
                if min(threads, limit) > 1:
                    payload["spec"]["threads"] = min(threads, limit)
                payload["op"] = "submit"
        elif op in ("apply", "submit", "status", "cancel", "fetch"):
            payload["task"] = uid(request["task"])
        with self.locks[eid]:
            options = dict(target["modes"][mode])
            if directory and mode == "workspace":
                options["base"] = directory
            return self.execute(host, options, mode, payload)

    def account(self, host, options):
        if host.config["access"] == "ssh":
            return []
        # Keep local commands separate from any credential-bearing service account.
        account = options.get("account")
        require(account and account != "root", "Dedicated local account required")
        if account == "self":
            require(os.geteuid() != 0 and len(self.config["targets"]) == 1
                    and not self.config.get("credentials")
                    and all(h["access"] == "local" for h in self.config["hosts"].values()),
                    "Self mode requires a dedicated non-root executor without SSH credentials")
            prefix, home = [], str(Path.home())
        else:
            prefix, home = ["runuser", "-u", account, "--"], options["home"]
        path = "/usr/local/bin:/usr/bin:/bin"
        if account == "self":
            path = str(Path(sys.executable).parent) + ":" + path
        return prefix + ["env", "-i", "HOME=" + home, "PATH=" + path, "LANG=C.UTF-8"]

    def probe(self, host, target, directory):
        modes = target["modes"]
        workspace = modes.get("workspace", {})
        base = (directory or workspace.get("base", "~")) if "workspace" in modes else "~"
        prefix = self.account(host, workspace) if "workspace" in modes else []
        has_python = host.run(prefix + ["python3", "-I", "-c",
            "import sys; print(sys.version_info[:2]); sys.exit(sys.version_info < (3, 9))"], optional=True)
        if has_python:
            info = host.worker(dict(op="probe", base=base), prefix)
        else:
            info = probe_without_python(host, prefix, base)
        missing = {key: [] if key in modes else ["未绑定该运行方式"] for key in MODES}
        for field, message in (("python", "需要 Python 3.9 或更高版本"), ("venv", "缺少 venv / ensurepip"),
                               ("writable", "项目目录不可写")):
            if not info[field]:
                missing["workspace"].append(message)
        if "container" in modes:
            options = modes["container"]
            engine = options.get("engine", "docker")
            if host.run([engine, "info"], optional=True) is None:
                missing["container"].append("容器引擎不可用或无访问权限")
            elif host.run([engine, "image", "inspect", options["image"]], optional=True) is None:
                missing["container"].append("请先在主机上构建或拉取基础镜像")
            elif engine not in info["runtimes"]:
                info["runtimes"].append(engine)
        if "vm" in modes and host.run(modes["vm"]["control"] + ["probe"], optional=True) is None:
            missing["vm"].append("虚拟机控制器或指定实例不可用")
        info["missing"] = missing
        return info

    def execute(self, host, opts, mode, payload):
        op, eid = payload["op"], payload["id"]
        name = "vibe-" + eid
        prefix = []
        payload["base"] = opts.get("base", "~/vibe")
        if mode == "container":
            engine = opts.get("engine", "docker")
            payload["base"] = "/project"
            # Capabilities, new work and attachment require verified limits.
            # Status, artifact collection, cancellation and cleanup stay available.
            if op in ("attach", "programs", "submit", "apply", "lab") and "limits" in opts:
                resource_limits(opts)  # validate settings, including on a reused container
                payload["limits"] = opts["limits"]
            if op in ("attach", "stop", "release", "delete"):
                running = host.run([engine, "container", "inspect", "--format", "{{.State.Running}}", name], optional=True)
                if running != "true" and op in ("stop", "release"):
                    # Verify daemon availability before treating a missing container as released.
                    if running is None:
                        host.run([engine, "info"])
                    elif op == "release":
                        host.run([engine, "rm", name])
                    return dict(ok=True)
                if running is None:
                    host.run([engine, "create", "--name", name, "--cap-drop=ALL",
                              "--security-opt=no-new-privileges", *resource_limits(opts),
                              "-v", name + ":/project", opts["image"]])
                if running != "true":
                    host.run([engine, "start", name])
            prefix = [engine, "exec", "-i", name]
        elif mode == "vm":
            controller = host
            host = self.host(opts["guest"])
            require(host.config["access"] == "ssh", "Guest SSH binding required")
            if op in ("stop", "release"):
                # A duplicate request must not boot an already released VM or
                # attempt a new SSH connection to an already paused guest.
                state = controller.run(opts["control"] + ["status", eid], optional=True)
                if state == "off" or (state == "paused" and op == "stop"):
                    if relay := self.relays.pop(eid, None):
                        relay.close()
                    return dict(ok=True)
            if op in ("attach", "delete", "release"):
                controller.run(opts["control"] + ["start", eid], timeout=120)
                for attempt in range(30):
                    try:
                        host.run(["true"])
                        break
                    except ExecutionError:
                        if attempt == 29:
                            raise
                        time.sleep(2)
        else:
            prefix = self.account(host, opts)
        try:
            result = host.worker(payload, prefix)
        except ExecutionError as error:
            if (mode == "container" and op == "attach" and running != "true"
                    and str(error) == "Container limits not verified by cgroup v2"):
                # Only undo this attach's own start. Keep the volume and any
                # previously running environment available for recovery.
                host.run([engine, "stop", name])
            raise
        if op == "programs":
            return dict(programs=result["programs"], connection=host.config["access"] if mode != "vm"
                        else controller.config["access"], runtime=mode, id=eid)
        if op == "lab" and eid in self.relays:
            relay = self.relays[eid]
            if relay.session == result.get("token"):
                return dict(url=f"http://127.0.0.1:{relay.server_address[1]}/lab?token=" + relay.session)
        if op in ("stopLab", "stop", "release", "delete", "lab"):
            if relay := self.relays.pop(eid, None):
                relay.close()
        if op == "lab":
            port = result["port"]
            require(type(port) is int and 0 < port <= 65535 and
                    re.fullmatch(r"[A-Za-z0-9_-]{43}", result["token"]), "Invalid Lab session")
            if prefix or host.config["access"] != "local":
                relay = Relay(host.argv(prefix + ["python3", "-I", "-u", "-c", BRIDGE, str(port)]))
                relay.session = result["token"]
                self.relays[eid] = relay
                port = relay.server_address[1]
            return dict(url=f"http://127.0.0.1:{port}/lab?token=" + result["token"])
        if op in ("stop", "release", "delete"):
            if mode == "container":
                host.run([engine, "stop", name])
                if op != "stop":
                    host.run([engine, "rm", name])
                if op == "delete":
                    host.run([engine, "volume", "rm", name])
            if mode == "vm":
                controller.run(opts["control"] + ["stop" if op == "stop" else "release", eid], timeout=120)
        return result


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(30)
        try:
            raw = self.rfile.readline(3 * 1024**2)
            require(raw.endswith(b"\n") and b"PRIVATE KEY" not in raw, "Invalid request or inline key")
            request = json.loads(raw)
            require("PRIVATE KEY" not in json.dumps(request).upper(), "Inline key rejected")
            response = self.server.executor.dispatch(request)
        except HostUnavailable as exc:
            response = dict(error=str(exc), unavailable=True)
        except ExecutionError as exc:
            response = dict(error=str(exc))
        except subprocess.TimeoutExpired:
            response = dict(error="Host command timed out. Query by task ID before retrying", unavailable=True)
        except Exception:
            response = dict(error="Invalid binding, request or host response")
        try:
            self.wfile.write(json.dumps(response, ensure_ascii=False).encode() + b"\n")
        except (BrokenPipeError, ConnectionResetError):
            # The owner can reconcile a lost response by the same task ID.
            pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("config", type=Path)
    parser.add_argument("socket", type=Path)
    args = parser.parse_args()
    os.umask(0o007)
    if args.socket.is_socket():
        args.socket.unlink()
    with Server(str(args.socket), Handler) as server:
        server.executor = Executor(json.loads(args.config.read_text()))
        server.serve_forever()
