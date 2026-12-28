"""Run on the selected Linux account with a JSON request on stdin."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess as sp
import sys
import tempfile
import time


PROGRAMS = {"node": "node", "python": "python3", "ngspice": "ngspice", "jupyterlab": "jupyter-lab",
            "gmsh": "gmsh", "calculix": "ccx"}


def check(value, message):
    if not value:
        raise ValueError(message)


def verify_container_limits(limits, root=Path("/sys/fs/cgroup"), membership=Path("/proc/self/cgroup")):
    """Check only explicitly requested limits, in the worker's actual cgroup."""
    try:
        paths = [line[3:] for line in membership.read_text().splitlines() if line.startswith("0::/")]
        if len(paths) != 1 or ".." in Path(paths[0]).parts:
            raise ValueError()
        group = root / paths[0].lstrip("/")
        with (group / "cgroup.procs").open() as procs:
            if not any(line.strip() == str(os.getpid()) for line in procs):
                raise ValueError()
        if "cpu_cores" in limits:
            quota, period = map(int, (group / "cpu.max").read_text().split())
            if not 0 < quota <= period * limits["cpu_cores"]:
                raise ValueError()
        for key, file, multiplier in (("memory_mb", "memory.max", 1024 ** 2), ("pids", "pids.max", 1)):
            if key in limits and not 0 < int((group / file).read_text()) <= limits[key] * multiplier:
                raise ValueError()
    except (OSError, ValueError):
        # Includes unlimited ("max"), hidden, v1 and missing controllers.
        raise ValueError("Container limits not verified by cgroup v2") from None


def save(path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(path)


def load(path):
    return json.loads(path.read_text())


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] != "Z":
            return Path("/proc/sys/kernel/random/boot_id").read_text().strip() + ":" + fields[19]
    except OSError:
        pass


def current(path):
    info = load(path)
    if info["state"] == "running" and not (info["birth"] and identity(info["pid"]) == info["birth"]):
        info["state"] = "interrupted"
    return info


def terminate(info, force=False):
    if info["state"] != "running":
        return
    pid = info["pid"]
    check(pid > 1 and os.getpgid(pid) == pid, "Invalid process group")
    for sig in ((signal.SIGKILL,) if force else (signal.SIGTERM, signal.SIGKILL)):
        if identity(pid) != info["birth"]:
            return
        os.killpg(pid, sig)
        for _ in range(40):
            time.sleep(.1)
            if identity(pid) != info["birth"]:
                return
    raise ValueError("Process still active")


def spawn(args, log, cwd, env):
    with log.open("wb") as out:
        proc = sp.Popen(args, cwd=cwd, env=env, stdin=sp.DEVNULL, stdout=out,
                        stderr=sp.STDOUT, start_new_session=True)
    return dict(pid=proc.pid, birth=identity(proc.pid), state="running")


def probe(root):
    try:
        root.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=root):
            writable = True
    except OSError:
        writable = False
    runtimes = []
    for name in ("docker", "podman"):
        try:
            if not sp.run([name, "info"], capture_output=True, timeout=8).returncode:
                runtimes.append(name)
        except (OSError, sp.TimeoutExpired):
            pass
    search = f"{Path.home()}/.local/bin:{os.environ['PATH']}"
    return dict(writable=writable, python=platform.python_version(),
                venv=sp.run([sys.executable, "-c", "import venv,ensurepip"], capture_output=True).returncode == 0,
                kvm=os.access("/dev/kvm", os.R_OK | os.W_OK), runtimes=runtimes,
                tools=[n for n in ("ccx", "gmsh", "jupyter", "apt-get", "dpkg-deb", "virsh", "qemu-system-x86_64")
                       if shutil.which(n, path=search)])


def thread_settings(program, requested=1):
    """Cooperative thread counts. These settings do not create an OS sandbox."""
    check(type(requested) is int and 1 <= requested <= 64, "Invalid worker threads")
    threads = str(min(requested, len(os.sched_getaffinity(0))))
    values = dict(OMP_NUM_THREADS=threads, OMP_THREAD_LIMIT=threads,
                  OPENBLAS_NUM_THREADS=threads, MKL_NUM_THREADS=threads,
                  BLIS_NUM_THREADS=threads, NUMEXPR_NUM_THREADS=threads, RAYON_NUM_THREADS=threads)
    if program == "calculix":
        values.update(CCX_NPROC_RESULTS=threads, CCX_NPROC_STIFFNESS=threads, NUMBER_OF_CPUS=threads)
    return values


def environment(root):
    tools = root / ".tools"
    lib = tools / "usr/lib" / (platform.machine() + "-linux-gnu")
    return dict(os.environ, TOOLS=str(tools), VIRTUAL_ENV=str(root / ".venv"),
                PATH=f"{root}/.venv/bin:{tools}/usr/bin:{Path.home()}/.local/bin:{os.environ['PATH']}",
                LD_LIBRARY_PATH=f"{lib}:{lib}/blas:{lib}/lapack:" + os.getenv("LD_LIBRARY_PATH", "/usr/lib"),
                PYTHONNOUSERSITE="1", PYTHONUNBUFFERED="1", **thread_settings(None))


# Run the supervisor in a separate session. The submit SSH channel can exit immediately.
SUPERVISOR = r"""
import json, os, subprocess, sys, traceback
from pathlib import Path
job = Path.cwd()
root = job.parents[1]
spec = json.loads(Path("input.json").read_text())
def atomic(path, value):
    tmp = path.with_suffix(".next")
    tmp.write_text(json.dumps(value))
    tmp.replace(path)
code = 1
try:
    if spec["kind"] == "apply":
        ready = root / ".ready"
        ready.unlink(missing_ok=True)
        if not (root / ".venv/bin/python").exists():
            subprocess.run([sys.executable, "-m", "venv", str(root / ".venv")], check=True)
        for step in ("install", "verify"):
            for module in spec["manifest"]["modules"]:
                print(step, module["name"], module["version"], flush=True)
                subprocess.run(["/bin/sh", "-ec", module[step]], cwd=root, check=True,
                               env=dict(os.environ, VERSION=module["version"]))
                print("ok", step, module["name"], flush=True)
        atomic(ready, spec["manifest"])
        code = 0
    elif spec["kind"] == "program":
        with open("files/stdout", "xb") as stdout:
            code = subprocess.call([spec["executable"], *spec["args"]], cwd="files", stdout=stdout)
        for name in ["stdout", *spec["outputs"]]:
            file = Path("files") / name
            if file.is_symlink() or not file.is_file() or file.stat().st_size > 8388608:
                code = 1
    else:
        code = subprocess.call(["/bin/sh", "-ec", spec["command"]], cwd="files")
except Exception:
    traceback.print_exc()
atomic(Path("exit.json"), code)
"""


def status(job):
    if (job / "exit.json").exists():
        code = load(job / "exit.json")
        return dict(state="succeeded" if code == 0 else "failed", code=code)
    if (job / "cancelled").exists():
        return dict(state="cancelled")
    if not (job / "process.json").exists():
        return dict(state="interrupted")
    return dict(state=current(job / "process.json")["state"])


def artifact(directory, name):
    check(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", name), "Invalid artifact")
    check(directory.resolve() == directory, "Invalid directory")
    fd = os.open(directory / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        check(stat.S_ISREG(os.fstat(fd).st_mode), "Invalid file")
        data = f.read(8 * 1024**2 + 1)
    check(len(data) <= 8 * 1024**2, "Artifact exceeds 8 MiB")
    return dict(content=base64.b64encode(data).decode(), sha256=hashlib.sha256(data).hexdigest())


def main(req):
    os.umask(0o077)
    op = req["op"]
    if req.get("limits"):
        verify_container_limits(req["limits"])
    base = Path(req["base"]).expanduser().absolute()
    if op == "probe":
        return probe(base)
    root = base / req["id"]
    check(not root.is_symlink(), "Invalid project directory")
    if op == "attach":
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if op == "delete" and not root.exists():
        return dict(ok=True)
    check(root.is_dir(), "Attach environment first")
    root = root.resolve()
    with (root / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        marker = root / ".vibe-environment"
        if op == "attach" and not marker.exists():
            check(not any(p.name != ".lock" for p in root.iterdir()),
                  "Refusing to adopt an unmanaged project directory")
            marker.write_text(req["id"])
        check(not marker.is_symlink() and marker.is_file() and marker.read_text() == req["id"],
              "Unmanaged project directory")
        runs = root / "runs"
        runs.mkdir(exist_ok=True)
        lab = root / ".lab"
        env = environment(root)
        ready = root / ".ready"
        if op == "programs":
            return dict(programs=[name for name, command in PROGRAMS.items()
                                  if shutil.which(command, path=env["PATH"])])
        if op == "attach":
            return dict(manifest=load(ready) if ready.exists() else None)
        if op in ("status", "cancel", "submit", "apply", "fetch"):
            job = runs / req["task"]
            files = job / "files"
            # A cancellation can arrive before a timed-out dispatch. Tombstone the
            # run under the same lock so a late submit cannot launch a process.
            if op == "cancel" and not job.exists():
                job.mkdir()
                (job / "cancelled").touch()
            if (job / "cancelled").exists() and not (job / "input.json").exists():
                check(op != "fetch", "Task has not succeeded")
                return dict(state="cancelled", artifacts=[], log="")
            if op in ("submit", "apply"):
                spec = req["spec"]
                if job.exists():
                    saved = load(job / "input.json")
                    if saved["kind"] == "program":
                        saved.pop("executable")
                        saved.pop("manifest")
                    check(saved == spec, "Task ID conflict")
                    return status(job)
                for other in runs.iterdir():
                    if status(other)["state"] == "running":
                        check(op != "apply" and load(other / "input.json")["kind"] != "apply", "Configuration busy")
                if spec["kind"] == "program":
                    check(spec["program"] in PROGRAMS, "program_denied")
                    env.update(thread_settings(spec["program"], spec.get("threads", 1)))
                    spec["executable"] = shutil.which(PROGRAMS[spec["program"]], path=env["PATH"])
                    check(spec["executable"], "program_unavailable")
                    spec["manifest"] = load(ready) if ready.exists() else None
                elif op == "submit":
                    check(ready.exists() and load(ready) == spec["manifest"], "Apply this revision first")
                else:
                    check(not lab.exists() or current(lab)["state"] != "running", "Stop Lab first")
                    ready.unlink(missing_ok=True)
                # Do not leave a partially received input under the permanent ID.
                staging = Path(tempfile.mkdtemp(dir=root, prefix=".receiving-"))
                try:
                    (staging / "files").mkdir()
                    save(staging / "input.json", spec)
                    for name, data in spec.get("inputs", {}).items():
                        (staging / "files" / name).write_bytes(base64.b64decode(data, validate=True))
                    for name, data in spec.get("files", {}).items():
                        (staging / "files" / name).write_text(data)
                    staging.rename(job)
                finally:
                    if staging.exists():
                        shutil.rmtree(staging)
                save(job / "process.json", spawn([sys.executable, "-I", "-u", "-c", SUPERVISOR],
                                                  job / "log", job, env))
                return dict(state="running")
            check(job.is_dir(), "Task not found")
            if op == "cancel" and status(job)["state"] == "running":
                terminate(current(job / "process.json"), force=True)
                (job / "cancelled").touch()
            result = status(job)
            saved = load(job / "input.json")
            if saved["kind"] == "program":
                result["outputs"] = ["stdout", *saved["outputs"]]
                if op == "fetch":
                    check(req["name"] in result["outputs"], "Undeclared output")
            if op == "fetch":
                check(result["state"] == "succeeded", "Task has not succeeded")
                return artifact(files, req["name"])
            if not (job / "log").is_file():
                return dict(result, log="Submission interrupted before launch", artifacts=[])
            with (job / "log").open("rb") as f:
                f.seek(max(0, os.fstat(f.fileno()).st_size - 32768))
                result["log"] = f.read(32768).decode(errors="replace")
            result["artifacts"] = sorted(p.name for p in files.iterdir()
                                         if p.is_file() and not p.is_symlink()
                                         and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", p.name))[:256]
            return result
        if op == "lab":
            check(ready.exists(), "Apply configuration first")
            check((root / ".venv/bin/jupyter-lab").is_file(), "Install JupyterLab first")
            if lab.exists() and current(lab)["state"] == "running":
                return load(lab)
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                port = s.getsockname()[1]
            token = secrets.token_urlsafe(32)
            info = spawn([str(root / ".venv/bin/jupyter"), "lab", "--no-browser",
                          "--ip=127.0.0.1", f"--port={port}", "--ServerApp.port_retries=0"],
                         Path(os.devnull), root, dict(env, JUPYTER_TOKEN=token))
            info.update(port=port, token=token)
            save(lab, info)
            return info
        if op in ("stop", "release", "delete", "stopLab"):
            if op != "stopLab":
                check(all(status(j)["state"] != "running" for j in runs.iterdir()), "Cancel active tasks first")
            if lab.exists():
                terminate(current(lab))
                lab.unlink()
            if op == "delete":
                shutil.rmtree(root)
            return dict(ok=True)
        raise ValueError("Unknown operation")


if __name__ == "__main__":
    try:
        print(json.dumps(main(json.load(sys.stdin))))
    except ValueError as exc:
        print(json.dumps({"error": str(exc)}))
