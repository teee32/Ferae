"""Trusted host-side driver for one user-supplied, dedicated QEMU disk."""
import fcntl
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
from uuid import UUID


def qmp(path, command):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(10)
        sock.connect(str(path))
        with sock.makefile("rb") as reader:
            if "QMP" not in json.loads(reader.readline()):
                raise RuntimeError("Invalid QMP greeting")
            for name in ("qmp_capabilities", command):
                sock.sendall(json.dumps({"execute": name}).encode() + b"\r\n")
                while True:
                    answer = json.loads(reader.readline())
                    if "error" in answer:
                        raise RuntimeError("QMP command failed")
                    if "return" in answer:
                        break
            return answer["return"]


def drive(config, action, eid=None):
    state = Path(config["state"]).resolve()
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    monitor = state / "qmp"
    disk = Path(config["disk"]).resolve()
    binary = config.get("binary", "qemu-system-x86_64")
    if not (shutil.which(binary) and disk.is_file() and os.access(disk, os.R_OK | os.W_OK)):
        raise RuntimeError("Check QEMU and disk permissions")
    if config["accel"] == "kvm" and not os.access("/dev/kvm", os.R_OK | os.W_OK):
        raise RuntimeError("KVM unavailable")
    if action == "probe":
        return
    if action not in ("start", "stop", "release", "status") or str(UUID(eid)) != eid:
        raise ValueError("Invalid controller operation")
    with (state / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        owner = state / "environment"
        if owner.exists() and owner.read_text() != eid:
            raise RuntimeError("VM already reserved for another environment")
        try:
            status = qmp(monitor, "query-status")["status"]
        except (FileNotFoundError, ConnectionRefusedError):
            status = None
        if action == "status":
            print(status or "off")
        elif action == "start":
            owner.write_text(eid)
            if not status:
                monitor.unlink(missing_ok=True)
                subprocess.run([binary, "-daemonize", "-display", "none", "-accel", config["accel"],
                                "-qmp", f"unix:{monitor},server=on,wait=off",
                                "-drive", f"file={disk},if=virtio,format={config['format']}",
                                *config["args"]], check=True)
            elif status == "paused":
                qmp(monitor, "cont")
        elif status and action == "stop":
            qmp(monitor, "stop")
        elif status:
            if status == "paused":
                qmp(monitor, "cont")
            qmp(monitor, "system_powerdown")
            for _ in range(90):
                if not monitor.exists():
                    return
                time.sleep(1)
            raise RuntimeError("Guest did not power off via ACPI. Disk preserved")


if __name__ == "__main__":
    os.umask(0o077)
    drive(json.loads(Path(sys.argv[1]).read_text()), *sys.argv[2:])
