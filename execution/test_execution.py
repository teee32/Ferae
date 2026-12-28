import base64
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock
from uuid import uuid4

from manifest import catalog, checked, compose, suggest, workbench_tools
from service import Executor, probe_without_python, resource_limits, validate
from transport import Host, ExecutionError, HostUnavailable
from worker import verify_container_limits


class ExecutionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.host = Host(dict(access="local"), {})
        self.eid = str(uuid4())
        self.task = str(uuid4())
        self.manifest = dict(schema=1, mode="workspace", modules=[])
        self.spec = dict(kind="submit", manifest=self.manifest, command="echo done >> result")
        self.root = self.base / self.eid

    def worker(self, op, **other):
        return self.host.worker(dict(id=self.eid, base=str(self.base), task=self.task, op=op, **other), [])

    def setup_ready(self):
        self.worker("attach")
        (self.root / ".ready").write_text(json.dumps(self.manifest))

    def wait(self):
        for _ in range(60):
            result = self.worker("status")
            if result["state"] != "running":
                return result
            time.sleep(0.1)
        self.fail("Expected terminal state")

    def test_simultaneous_retry_and_result_integrity(self):
        self.setup_ready()
        with ThreadPoolExecutor(max_workers=6) as pool:
            states = list(pool.map(lambda _: self.worker("submit", spec=self.spec), range(6)))
        self.assertTrue(all(s["state"] in ("running", "succeeded") for s in states))
        self.assertEqual(self.wait()["state"], "succeeded")
        with self.assertRaises(ExecutionError):
            self.worker("submit", spec=dict(self.spec, command="false"))
        self.worker("release")
        self.assertEqual(self.worker("attach")["manifest"], self.manifest)
        result = self.worker("fetch", name="result")
        self.assertEqual(base64.b64decode(result["content"]), b"done\n")
        self.assertEqual(hashlib.sha256(b"done\n").hexdigest(), result["sha256"])
        with self.assertRaises(ExecutionError):
            self.worker("fetch", name="../log")
        self.worker("delete")
        self.assertFalse(self.root.exists())

    def test_invalid_files_and_isolation(self):
        for name in ("/tmp/test", "../x", "sub/path", "a\n"):
            with self.assertRaises(ExecutionError):
                validate(dict(self.spec, files={name: "x"}), "workspace", "submit")
        with self.assertRaises(ExecutionError):
            validate(self.spec, "vm", "submit")
        self.worker("attach")
        with self.assertRaises(ExecutionError):
            self.worker("submit", spec=self.spec)
        self.setup_ready()
        self.worker("submit", spec=dict(self.spec, command="ln -s /etc/hosts link"))
        self.assertNotIn("link", self.wait()["artifacts"])
        with self.assertRaises(ExecutionError):
            self.worker("fetch", name="link")

    def test_cancel_and_busy_fence(self):
        self.setup_ready()
        self.worker("submit", spec=dict(self.spec, command="sleep 30"))
        for action in ("release", "stop", "delete"):
            with self.assertRaises(ExecutionError):
                self.worker(action)
        self.assertEqual(self.worker("cancel")["state"], "cancelled")
        self.assertEqual(self.worker("cancel")["state"], "cancelled")
        self.worker("stop")
        self.assertTrue(self.root.exists())

    def test_cancel_before_submit_and_unmanaged_directory(self):
        self.root.mkdir()
        existing = self.root / "notes.txt"
        existing.write_text("preserve")
        (self.root / "runs").mkdir()
        (self.root / ".ready").write_text(json.dumps(self.manifest))
        with self.assertRaises(ExecutionError):
            self.worker("attach")
        with self.assertRaises(ExecutionError):
            self.worker("delete")
        self.assertEqual(existing.read_text(), "preserve")
        self.eid = str(uuid4())
        self.worker("attach")
        for task in (self.task, "agent-" + self.task):
            self.task = task
            self.assertEqual(self.worker("cancel")["state"], "cancelled")
            self.assertEqual(self.worker("submit", spec=self.spec)["state"], "cancelled")
            self.assertEqual(self.worker("status")["state"], "cancelled")

    def test_failed_verify_never_marks_ready(self):
        self.setup_ready()
        manifest = dict(self.manifest, modules=[
            dict(name="failed", version="1", install="echo installed", verify="false")])
        self.worker("apply", spec=dict(kind="apply", manifest=manifest))
        result = self.wait()
        self.assertEqual(result["state"], "failed")
        self.assertIn("verify failed", result["log"])
        self.assertIsNone(self.worker("attach")["manifest"])

    def test_solver_threads_and_operator_limits(self):
        self.setup_ready()
        names = ["OMP_NUM_THREADS", "OMP_THREAD_LIMIT", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
                 "RAYON_NUM_THREADS", "NUMEXPR_NUM_THREADS", "BLIS_NUM_THREADS"]
        program = "import os; print(','.join(os.getenv(k, '') for k in " + repr(names) + "))"
        spec = dict(kind="program", program="python", args=["-c", program], inputs={}, outputs=[])
        self.worker("submit", spec=spec)
        self.assertEqual(self.wait()["state"], "succeeded")
        path = self.root / "runs" / self.task / "files" / "stdout"
        self.assertEqual(path.read_text().strip().split(","), ["1"] * len(names))
        self.task = str(uuid4())
        with self.assertRaises(ExecutionError):
            self.worker("submit", spec=dict(spec, threads=0))
        self.assertEqual(resource_limits({}), [])
        self.assertEqual(resource_limits({"limits": {"cpu_cores": 1, "memory_mb": 256, "pids": 64}}),
                         ["--cpus", "1", "--memory", "256m", "--pids-limit", "64"])
        for value in (True, 0, 1.5, "2"):
            with self.assertRaises(ExecutionError):
                resource_limits({"limits": {"cpu_cores": value}})

    def test_cgroup_controls_must_be_effective_for_this_process(self):
        membership = self.base / "membership"
        membership.write_text("0::/container\n")
        group = self.base / "container"
        group.mkdir()
        limits = dict(cpu_cores=2, memory_mb=256, pids=64)
        defaults = {"cpu.max": "200000 100000", "memory.max": str(256 * 1024**2),
                    "pids.max": "64", "cgroup.procs": "1\n" + str(os.getpid()) + "\n"}
        for name, value in defaults.items():
            (group / name).write_text(value)
        verify_container_limits(limits, self.base, membership)
        for file, values in (("cpu.max", ("max 100000", "200001 100000", "0 100000")),
                             ("memory.max", ("max", str(256 * 1024**2 + 1))),
                             ("pids.max", ("max", "65")), ("cgroup.procs", ("",))):
            with self.subTest(file=file):
                for value in values:
                    (group / file).write_text(value)
                    with self.assertRaisesRegex(ValueError, "cgroup v2"):
                        verify_container_limits(limits, self.base, membership)
                (group / file).write_text(defaults[file])
        (group / "cpu.max").write_text("50000 50000")
        (group / "memory.max").unlink()
        verify_container_limits({"cpu_cores": 2}, self.base, membership)
        with self.assertRaisesRegex(ValueError, "cgroup v2"):
            verify_container_limits(limits, self.base, membership)
        membership.write_text("0::/../container")
        with self.assertRaisesRegex(ValueError, "cgroup v2"):
            verify_container_limits({"pids": 64}, self.base, membership)

    def test_limit_denial_keeps_recovery_available(self):
        opts = dict(image="ferae-linux:1", limits=dict(memory_mb=256))
        executor = Executor({})
        host = Mock()
        name = "vibe-" + self.eid
        for running in ("false", "true"):
            host.reset_mock()
            host.run.return_value = running
            host.worker.side_effect = ExecutionError("Container limits not verified by cgroup v2")
            with self.assertRaisesRegex(ExecutionError, "cgroup v2"):
                executor.execute(host, opts, "container", dict(op="attach", id=self.eid))
            commands = [call.args[0][1] for call in host.run.call_args_list]
            self.assertEqual(commands, ["container", "start", "stop"] if running == "false" else ["container"])
            self.assertEqual(host.worker.call_args.args[0]["limits"], opts["limits"])
        host.worker.side_effect = None
        host.worker.return_value = {"ok": True}
        for op in ("submit", "lab", "apply", "status", "cancel", "fetch", "stopLab", "stop", "release", "delete"):
            if op == "lab":
                host.worker.side_effect = ExecutionError("No Lab")
                with self.assertRaisesRegex(ExecutionError, "No Lab"):
                    executor.execute(host, opts, "container", dict(id=self.eid, op=op))
                host.worker.side_effect = None
            else:
                executor.execute(host, opts, "container", dict(id=self.eid, op=op))
            request, prefix = host.worker.call_args.args
            self.assertEqual(prefix, ["docker", "exec", "-i", name])
            self.assertEqual("limits" in request, op in ("submit", "apply", "lab"))
        executor.execute(host, {}, "container", dict(id=self.eid, op="submit"))
        self.assertNotIn("limits", host.worker.call_args.args[0])

    def test_input_staging_and_missing_python_probe(self):
        self.setup_ready()
        broken = dict(kind="program", program="python", args=["-c", "print('ok')"],
                      inputs={"x": "not base64"}, outputs=[])
        with self.assertRaises(ExecutionError):
            self.worker("submit", spec=broken)
        self.assertFalse((self.root / "runs" / self.task).exists())
        self.worker("submit", spec=dict(broken, inputs={"x": "eA=="}))
        self.assertEqual(self.wait()["state"], "succeeded")
        prefix = ["env", "-i", "HOME=" + str(self.base), "PATH=/bin:/usr/bin"]
        command = self.base / ".local/bin/ccx"
        command.parent.mkdir(parents=True)
        command.symlink_to("/bin/true")
        probe = probe_without_python(self.host, prefix, "~/research dir")
        self.assertTrue(probe["writable"])
        self.assertIn("ccx", probe["tools"])
        self.assertIn("ccx", self.host.worker(dict(op="probe", base=str(self.base)), prefix)["tools"])
        self.assertIsNone(probe["python"])
        self.assertEqual(list((self.base / "research dir").iterdir()), [])
        self.assertFalse(probe_without_python(self.host, prefix, "/proc")["writable"])

    def test_repeated_stop_and_release_do_not_boot_offline_vm(self):
        disk = self.base / "disk"
        disk.touch()
        state = self.base / "state"
        config = self.base / "qemu.json"
        # No running QMP socket. A boot attempt would reserve the disk and fail.
        config.write_text(json.dumps(dict(state=str(state), disk=str(disk), binary="/bin/false",
                                          format="raw", accel="tcg", args=[])))
        control = [sys.executable, str(Path(__file__).with_name("qemu.py")), str(config)]
        executor = Executor(dict(hosts=dict(guest=dict(access="ssh"))))
        for op in ("stop", "release", "release"):
            self.assertEqual(executor.execute(self.host, dict(control=control, guest="guest"),
                                              "vm", dict(op=op, id=self.eid)), {"ok": True})
        self.assertFalse((state / "environment").exists())
        self.assertTrue(disk.is_file())

    def test_portable_manifest_recipes_and_diff(self):
        data = catalog()
        base = data["template"]
        extra = compose(base, ["pandas", "matplotlib"], "container")
        self.assertEqual(len(base["modules"]), 3)
        self.assertEqual(len(extra["modules"]), 5)
        self.assertEqual(extra["mode"], "container")
        self.assertEqual(compose(extra, ["pandas"]), extra)
        recipe = next(r for r in data["recipes"] if r["id"] == "plot")
        self.assertEqual(set(recipe["example"]["files"]), {"plot.py", "points.csv"})
        with self.assertRaisesRegex(ValueError, "Unknown module"):
            compose(base, ["unknown"])
        for invalid in [dict(base, host="machine"), dict(base, mode="auto"),
                        dict(extra, modules=extra["modules"] * 2),
                        dict(base, modules=[dict(base["modules"][0], install="-----BEGIN PRIVATE KEY-----")])]:
            with self.assertRaises(ValueError):
                checked(invalid)

    def test_agent_suggestions_are_data_and_versions_are_pinned(self):
        base = catalog()["template"]
        entry = dict(tool="matplotlib", verify="render")
        self.assertEqual(workbench_tools(dict(format=1, tools=[entry]), base), ["matplotlib"])
        self.assertEqual(suggest("再加 pandas 和绘图工具"), ["pandas", "matplotlib"])
        for invalid in (dict(entry, install="touch file"), dict(entry, version="0.1"),
                        dict(entry, verify="shell"), dict(entry, tool="unknown", verify="version")):
            with self.assertRaises(ValueError):
                workbench_tools(dict(format=1, tools=[invalid]), base)
        with self.assertRaises(ValueError):
            suggest("run an unknown command")

    def test_pin_validation_and_target_ownership(self):
        private = self.base / "id"
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(private)], check=True)
        known = self.base / "known"
        known.write_text("[localhost]:2022 " + private.with_suffix(".pub").read_text())
        config = dict(access="ssh", host="localhost", user="scientist", port=2022,
                      knownHosts=str(known), credential="ref", fingerprint="SHA256:wrong")
        host = Host(config, {"ref": str(private)})
        with self.assertRaisesRegex(ExecutionError, "fingerprint"):
            host.argv(["true"])
        config["fingerprint"] = subprocess.check_output(["ssh-keygen", "-lf", str(known)]).decode().split()[1]
        argv = host.argv(["echo", "a b"])
        self.assertIn("-oStrictHostKeyChecking=yes", argv)
        self.assertNotIn(private.read_text(), " ".join(argv))
        with socket.socket() as closed:
            closed.bind(("127.0.0.1", 0))
            unavailable = Host(dict(config, host="127.0.0.1", port=closed.getsockname()[1]), {"ref": str(private)})
            with self.assertRaises(HostUnavailable):
                unavailable.run(["true"])
        private.chmod(0o644)
        with self.assertRaisesRegex(ExecutionError, "permissions"):
            host.argv(["true"])
        engine = Executor(dict(hosts=dict(machine=config), targets=dict(test=dict(
            label="bound", host="machine", owner=self.eid, modes={"workspace": {}}))))
        self.assertNotIn("fingerprint", json.dumps(engine.catalog(self.eid)))
        with self.assertRaises(ExecutionError):
            engine.dispatch(dict(op="probe", owner=self.task, target="test"))
        with self.assertRaises(ExecutionError):
            engine.dispatch(dict(op="delete", owner=self.eid, target="test", id=self.eid, mode="workspace"))


if __name__ == "__main__":
    unittest.main()
