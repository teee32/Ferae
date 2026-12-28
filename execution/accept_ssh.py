"""Interrupt a real in-flight OpenSSH call on a disposable executor, then recover.

Run on the Linux executor machine. The selected target must be an authorized
SSH workspace. This procedure never stops the host's sshd or another executor.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

from accept import test


class DisposableService:
    def __init__(self, config, endpoint):
        self.config, self.endpoint = config, endpoint
        self.service = None

    def start(self):
        self.endpoint.unlink(missing_ok=True)
        self.service = subprocess.Popen(
            [sys.executable, Path(__file__).with_name("service.py"), self.config, self.endpoint],
            stdin=subprocess.DEVNULL, start_new_session=True)
        for _ in range(300):
            if self.service.poll() is not None:
                raise RuntimeError("Disposable executor exited before listening")
            if self.endpoint.is_socket():
                return
            time.sleep(0.05)
        raise TimeoutError("Executor did not start")

    def stop(self):
        if self.service and self.service.poll() is None:
            # start_new_session puts only our ephemeral executor and its local
            # OpenSSH clients in this process group. Never target the guest.
            os.killpg(self.service.pid, signal.SIGKILL)
            self.service.wait(timeout=10)

    def ssh_active(self):
        # /proc/PID/task/TID/children is optional on Linux. Ask procps for
        # direct children only, without reading command lines or credentials.
        children = subprocess.run(["ps", "--ppid", str(self.service.pid), "-o", "comm="],
                                  text=True, capture_output=True, check=False)
        return "ssh" in children.stdout.split()

    def disconnect(self, rpc, task):
        before = rpc("status", task=task)["state"]
        assert before == "running"
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(rpc, "status", task=task)
            deadline = time.monotonic() + 15
            while not self.ssh_active():
                if pending.done() or time.monotonic() > deadline:
                    raise RuntimeError("No in-flight SSH client observed")
                time.sleep(.005)
            self.stop()
            try:
                pending.result(timeout=10)
            except (OSError, json.JSONDecodeError):
                pass
            else:
                raise RuntimeError("Status call completed before simulated outage")
        self.start()
        after = rpc("status", task=task)["state"]
        assert after == "running"
        print("Interrupted SSH and restarted disposable service", task, before, after, flush=True)
        return dict(before=before, ssh_interrupted=True, service_restarted=True, after=after)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bindings", type=Path)
    parser.add_argument("owner")
    parser.add_argument("target")
    parser.add_argument("output", type=Path)
    parser.add_argument("--id")
    parser.add_argument("--config")
    args = parser.parse_args()
    config = json.loads(args.bindings.read_text())
    target = config["targets"][args.target]
    if target["owner"] != args.owner or config["hosts"][target["host"]]["access"] != "ssh":
        parser.error("Expected a personal SSH binding")
    args.mode, args.release = "workspace", True
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output) as temp:
        args.socket = Path(temp) / "executor.sock"
        executor = DisposableService(args.bindings, args.socket)
        try:
            executor.start()
            test(args, executor.disconnect)
        finally:
            executor.stop()


if __name__ == "__main__":
    main()
