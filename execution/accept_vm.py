"""Exercise a dedicated QEMU guest after a successful, disposable VM bar run."""
import argparse
import base64
import hashlib
import json
from pathlib import Path

from service import Executor, uid
from verify import verify


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bindings", type=Path)
    parser.add_argument("owner")
    parser.add_argument("target")
    parser.add_argument("output", type=Path, help="existing accept.py VM results directory")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run without Python optimization to enable assertions")
    verify(args.output)
    report = json.loads((args.output / "report.json").read_text())
    config = json.loads(args.bindings.read_text())
    target = config["targets"][args.target]
    if target["owner"] != args.owner or report["manifest"]["mode"] != "vm" or "vm" not in target["modes"]:
        parser.error("Expected a personal VM target and VM report")
    executor = Executor(config)
    controller = executor.host(target["host"])
    environment = uid(report["environment"])
    task = uid(report["task"])
    control = target["modes"]["vm"]["control"]
    states = []

    def action(op, **fields):
        return executor.dispatch(dict(op=op, owner=args.owner, target=args.target,
                                      id=environment, mode="vm", **fields))

    def check(op, expected):
        action(op)
        actual = controller.run(control + ["status", environment])
        print(op, actual, flush=True)
        assert actual == expected
        states.append(dict(action=op, state=actual))

    def recover():
        assert action("status", task=task)["state"] == "succeeded"
        file = action("fetch", task=task, name="result.json")
        digest = hashlib.sha256(base64.b64decode(file["content"], validate=True)).hexdigest()
        assert digest == file["sha256"] == report["artifacts"]["result.json"]
        return digest

    check("attach", "running")
    recover()
    check("stop", "paused")
    check("stop", "paused")
    check("attach", "running")
    recover()
    check("release", "off")
    check("release", "off")
    check("attach", "running")
    digest = recover()
    check("release", "off")
    evidence = dict(task=task, states=states, sha256=digest)
    (args.output / "power.json").write_text(json.dumps(evidence, indent=2))


if __name__ == "__main__":
    main()
