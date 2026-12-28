"""Trusted Linux entry point. Only the host creates request.json and invokes this file.

Run with Python -I -S. Never load Python code from the package in this process.
The same launcher is sent to a host-approved LinuxEnvironment as an inert input.
"""
import atexit
import ctypes as C
import errno
import json
import os
from pathlib import Path
import secrets
import signal
import shutil
import subprocess
import sys
import sysconfig
import tempfile


class IsolationUnavailable(Exception):
    """Only fixed, non-sensitive setup categories cross the execution boundary."""


class Comparison(C.Structure):
    _fields_ = [("arg", C.c_uint), ("op", C.c_int), ("a", C.c_uint64), ("b", C.c_uint64)]


def syscall_filter(runtime):
    """Deny networking, host keyrings and high-risk kernel interfaces, including from native code."""
    lib = C.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = C.c_void_p
    ctx = C.c_void_p(lib.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("seccomp_init")
    try:
        for name in ("socket", "keyctl", "add_key", "request_key", "ptrace", "bpf",
                     "perf_event_open", "userfaultfd", "io_uring_setup", "mount", "setns", "unshare"):
            syscall = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
            if syscall < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, syscall, 0):
                raise RuntimeError("seccomp_rule_add")
        # Python and Node may use threads but may not multiply their per-process
        # address-space/CPU limits by spawning processes. clone3's flags are an
        # indirect pointer, so make libc use the filterable legacy clone instead.
        if runtime != "sh":
            for name in (b"fork", b"vfork"):
                nr = lib.seccomp_syscall_resolve_name(name)
                if nr >= 0 and lib.seccomp_rule_add(ctx, 0x50000 | errno.EPERM, nr, 0):
                    raise RuntimeError("fork restriction")
            clone3 = lib.seccomp_syscall_resolve_name(b"clone3")
            clone = lib.seccomp_syscall_resolve_name(b"clone")
            no_thread = Comparison(0, 7, 0x10000, 0)  # SCMP_CMP_MASKED_EQ, CLONE_THREAD
            if clone3 < 0 or clone < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.ENOSYS, clone3, 0):
                raise RuntimeError("clone3 restriction")
            if lib.seccomp_rule_add_array(ctx, 0x50000 | errno.EPERM, clone, 1, C.byref(no_thread)):
                raise RuntimeError("clone restriction")
        fd = os.memfd_create("offline")
        if lib.seccomp_export_bpf(ctx, fd):
            raise RuntimeError("seccomp_export_bpf")
        os.lseek(fd, 0, os.SEEK_SET)
        return fd
    finally:
        lib.seccomp_release(ctx)


def stage(root, request, feed=None):
    # Mirrors the maximum package, selected inputs and dependency tree sizes.
    if len(request["paths"]) > 2000 + 16 + 4096:
        raise ValueError("too many inputs")
    total = 0
    areas = ("plugin", "input", "node_modules", "python")
    created = {root / area for area in areas}
    for folder in created:
        folder.mkdir()
    for index, path in enumerate(request["paths"]):
        parts = path.split("/")
        if parts[0] not in areas or any(
            x in ("", ".", "..") for x in parts
        ):
            raise ValueError("invalid file")
        target = root.joinpath(*parts)
        parent = target.parent
        if parent not in created:
            parent.mkdir(parents=True, exist_ok=True)
            created.add(parent)
        if feed is None:
            source = Path(f"f{index}")
            if source.is_symlink() or not source.is_file():
                raise ValueError("missing input")
            os.link(source, target)
            continue
        header = feed.read(4)
        size = int.from_bytes(header, "little")
        total += size
        if len(header) != 4 or size > 16 * 1024**2 or total > (64 + 8 + 32) * 1024**2:
            raise ValueError("invalid input frame")
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
        with os.fdopen(fd, "wb") as dest:
            while size:
                data = feed.read(min(size, 256 * 1024))
                if not data:
                    raise ValueError("incomplete input")
                dest.write(data)
                size -= len(data)
    # Require the final authorization marker immediately followed by EOF.
    if feed is not None and feed.read(2) != b"\x01":
        raise ValueError("missing authorization or extra input")


def sandbox(root, request, binaries, filter_fd, status_fd):
    cmd = [
        "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
        "--assert-userns-disabled", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
        "--clearenv", "--json-status-fd", str(status_fd), "--seccomp", str(filter_fd),
        "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
        "--symlink", "usr/lib64", "/lib64", "--ro-bind-try", "/usr/lib64", "/usr/lib64",
        "--proc", "/proc", "--remount-ro", "/proc", "--size", str(16 * 1024**2), "--tmpfs", "/tmp",
        "--dir", "/output", "--hostname", "plugin",
    ]
    # No host /, /etc, /home, /run, devices, /usr/local tree, or engine socket.
    libraries = "/usr/lib/" + sysconfig.get_config_var("MULTIARCH")
    cmd.extend(["--ro-bind", libraries, libraries])
    for device in ("/dev/null", "/dev/zero", "/dev/random", "/dev/urandom"):
        cmd.extend(["--dev-bind", device, device])
    for area in ("plugin", "input", "node_modules", "python"):
        cmd.extend(["--ro-bind", str(root / area), "/" + area])
    # Old installed programs read the same two fixed sandbox paths by alias.
    env = dict(PATH="/usr/bin:/bin", HOME="/tmp", TMPDIR="/tmp", LANG="C.UTF-8", LC_ALL="C.UTF-8",
               FERAE_INPUT_DIR="/input", FERAE_OUTPUT_DIR="/output", PLUGIN_ROOT="/plugin",
               VIBE_INPUT_DIR="/input", VIBE_OUTPUT_DIR="/output")
    runtime = request["runtime"]
    if runtime == "python":
        library = sysconfig.get_path("stdlib")
        cmd.extend(["--ro-bind", library, library])
        env["PYTHONPATH"] = f"/python:/plugin/{Path(request['entry']).parent}:/plugin"
        target = ["/usr/bin/python3", "-s", "-B", "-S", "-P", "/plugin/" + request["entry"]]
        required = ["python3"]
    elif runtime == "node":
        target = ["/usr/bin/node", "--max-old-space-size=192", "--disable-wasm-trap-handler",
                  "/plugin/" + request["entry"]]
        required = ["node"]
    elif runtime == "sh":
        target = ["/usr/bin/sh", "/plugin/" + request["entry"]]
        required = ["sh", *request["cli"]]
    elif runtime == "cli" and request["entry"] in request["cli"]:
        required = [request["entry"]]
        target = ["/usr/bin/" + request["entry"]]
    else:
        raise ValueError("unsupported runtime")
    for name in ("prlimit", *required):
        if name not in binaries or not os.access(binaries[name], os.X_OK):
            raise IsolationUnavailable("program")
        cmd.extend(["--ro-bind", binaries[name], "/usr/bin/" + name])
    for key, value in env.items():
        cmd.extend(["--setenv", key, value])
    # Expose only individual existing files. A writable host directory would
    # allow arbitrary file counts, symlink swaps and persistent hidden outputs.
    for i, name in enumerate(request["outputs"]):
        if name in ("", ".", "..") or "/" in name:
            raise ValueError("invalid output")
        cmd.extend(["--bind", str(Path(f"o{i}").absolute()), "/output/" + name])
    memory = {"node": 2048, "python": 512, "sh": 64, "cli": 128}[runtime] * 1024**2
    processes = 12 if runtime == "sh" else 32
    cpu = max(1, (request["timeout_ms"] + 999) // 1000)
    cmd.extend(["--remount-ro", "/", "--chdir", "/plugin", "--", "/usr/bin/prlimit",
                f"--cpu={cpu}", f"--as={memory}", f"--nproc={processes}", "--nofile=64", "--core=0",
                f"--fsize={request['output_bytes']}", "--", *target, *request["args"]])
    return cmd


def guard_local_worker(parent):
    # The local worker owns the outer directory and normally removes it after
    # collecting the receipt. If it dies, clean only our own private stage.
    def discard_stage():
        directory = Path.cwd()
        info = os.stat(".")
        if not directory.name.startswith("ferae-plugin-") or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            return
        for name in ("request.json", "receipt.json", "stream.out", "stream.err", *(f"o{i}" for i in range(8))):
            Path(name).unlink(missing_ok=True)
        directory.rmdir()

    def stop_local(*_):
        # A multithreaded worker can reparent us more than once as each
        # thread exits. A second signal must not interrupt child reaping or
        # temporary-directory cleanup. Ordinary cancellation is also final.
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        atexit.register(discard_stage)
        raise SystemExit(1)

    signal.signal(signal.SIGTERM, stop_local)
    if C.CDLL(None).prctl(1, signal.SIGTERM, 0, 0, 0):  # PR_SET_PDEATHSIG
        raise IsolationUnavailable("supervisor")
    # The worker may have died before prctl. Never authorize that launch.
    if os.getppid() != parent:
        stop_local()


def run(request, local):
    if os.geteuid() == 0:
        raise IsolationUnavailable("identity")
    if sys.platform != "linux" or sys.version_info < (3, 11):
        raise IsolationUnavailable("platform")
    if not os.access("/usr/bin/bwrap", os.X_OK):
        raise IsolationUnavailable("bubblewrap")
    programs = ["prlimit", "python3", "sh", *request["cli"]]
    binaries = {name: os.path.realpath("/usr/bin/" + name) for name in programs}
    node = sys.argv[1] if local else shutil.which("node", path="/usr/local/bin:/usr/bin")
    if node:
        binaries["node"] = os.path.realpath(node)
    available = [name for name, path in binaries.items() if os.access(path, os.X_OK)]
    if "sh" in available and not set(request["cli"]).issubset(available):
        available.remove("sh")
    sentinel = secrets.token_bytes(32)
    outputs = [Path(f"o{i}") for i in range(len(request["outputs"]))]
    for file in outputs:
        with file.open("xb") as dest:
            dest.write(sentinel)
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as folder, tempfile.TemporaryFile(dir=folder) as status:
        root = Path(folder)
        if local:
            with os.fdopen(3, "rb") as feed:
                stage(root, request, feed)
        else:
            stage(root, request)
        try:
            fd = syscall_filter(request["runtime"])
        except (OSError, RuntimeError, AttributeError) as failure:
            raise IsolationUnavailable("seccomp") from failure
        try:
            cmd = sandbox(root, request, binaries, fd, status.fileno())
            with open("stream.out", "xb") as stdout, open("stream.err", "xb") as stderr:
                interactive = request["stdio"]
                proc = subprocess.run(
                    cmd, env={"PATH": "/usr/bin:/bin"}, pass_fds=(fd, status.fileno()),
                    stdin=None if interactive else subprocess.DEVNULL, stdout=None if interactive else stdout,
                    stderr=stderr, timeout=request["timeout_ms"] / 1000,
                )
        finally:
            os.close(fd)
        status.seek(0)
        # Bubblewrap writes exit-code only after pre-exec setup succeeded.
        # Classify setup failures before any third-party output is accepted.
        if not any("exit-code" in json.loads(line) for line in status):
            with open("stream.err", "rb") as stream:
                diagnostic = stream.read(512).lower()
            if b"unknown option" in diagnostic or b"unrecognized option" in diagnostic:
                raise IsolationUnavailable("bubblewrap")
            if b"namespace" in diagnostic or b"uid map" in diagnostic or b"gid map" in diagnostic:
                raise IsolationUnavailable("namespace")
            raise IsolationUnavailable("mount")
        if Path("stream.out").stat().st_size + Path("stream.err").stat().st_size > request["stream_bytes"]:
            return {"error": "stream_limit"}
        if not proc.returncode and request["runtime"] != "cli":
            if sum(f.stat().st_size for f in outputs) > request["output_bytes"]:
                return {"error": "output_limit"}
            for file in outputs:
                with file.open("rb") as output:
                    if output.read(len(sentinel)) == sentinel:
                        return {"error": "missing_output"}
        return {"exit_code": proc.returncode, "programs": available}


if __name__ == "__main__":
    # Linux environments may launch us through their own project venv. Use
    # the same system interpreter whose stdlib and binary the sandbox binds.
    system = "/usr/bin/python3"
    if os.path.exists(system) and not os.path.samefile(sys.executable, system):
        os.execve(system, [system, "-I", "-B", "-S", __file__, *sys.argv[1:]],
                  {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
    os.umask(0o077)

    def terminate(_signal, _frame):
        raise SystemExit(1)

    signal.signal(signal.SIGTERM, terminate)
    request = {}
    try:
        local = len(sys.argv) == 4 and sys.argv[2] == "--local-feed"
        if local:
            guard_local_worker(int(sys.argv[3]))
        elif len(sys.argv) != 1:
            raise IsolationUnavailable("supervisor")
        request = json.loads(Path("request.json").read_bytes())
        if not os.path.exists(system):
            raise IsolationUnavailable("platform")
        # Reap the descendant namespace init even on hosts whose PID 1 does
        # not collect orphaned children. This supervisor is single-purpose.
        if C.CDLL(None).prctl(36, 1, 0, 0, 0):  # PR_SET_CHILD_SUBREAPER
            raise IsolationUnavailable("supervisor")
        result = run(request, local)
    except IsolationUnavailable as failure:
        result = {"error": "sandbox_unavailable", "reason": str(failure)}
    except subprocess.TimeoutExpired:
        result = {"error": "timeout"}
    except Exception:
        # The caller never receives launch arguments, host paths or environment.
        result = {"error": "sandbox_unavailable"}
    finally:
        try:
            while True:
                os.waitpid(-1, 0)
        except ChildProcessError:
            pass
    # LinuxEnvironment requires declared files to collect a receipt. Never
    # transfer setup diagnostics, partial files, or a CLI output sentinel.
    discard = ["stream.out", "stream.err"] if "error" in result else []
    if result.get("exit_code") != 0 or request.get("runtime") == "cli":
        discard.extend(f"o{i}" for i in range(len(request.get("outputs", []))))
    for name in discard:
        os.close(os.open(name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600))
    with open("receipt.json", "x", encoding="utf-8") as receipt:
        json.dump(result, receipt)
