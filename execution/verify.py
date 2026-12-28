"""Independently check saved bar outputs and compare tool revisions offline."""
import argparse
import hashlib
import json
import math
from pathlib import Path

from manifest import checked

FILES = ("attempts", "bar.dat", "bar.inp", "bar.msh", "bar.ipynb", "result.json", "solver.log")


def verify(root):
    report = json.loads((root / "report.json").read_text())
    manifest = checked(report["manifest"])
    assert report["lab"] == 200 and report["recovered"] is True
    assert report["retry"]["state"] in ("running", "succeeded")
    assert (root / "attempts").read_text() == "start\n"
    for name in FILES:
        digest = hashlib.sha256((root / name).read_bytes()).hexdigest()
        assert digest == report["artifacts"][name], (root, name)
    result = json.loads((root / "result.json").read_text())
    assert result == report["result"]
    cells = [cell for cell in json.loads((root / "bar.ipynb").read_text())["cells"] if cell["cell_type"] == "code"]
    assert len(cells) == 3 and all(cell["execution_count"] for cell in cells)
    assert all(out["output_type"] != "error" for cell in cells for out in cell["outputs"])
    assert result["nodes"] == 44 and result["elements"] == 10
    exact = 10000 * 1000 / (200000 * 100)
    rows = [line.split() for line in (root / "bar.dat").read_text().splitlines()]
    tip = {r[0]: float(r[1]) for r in rows if len(r) == 4 and r[0].isdigit()}
    assert len(tip) == 4 and tip == result["tip_mm"]
    assert result["analytical_mm"] == exact and sum(tip.values()) / 4 == result["numerical_mm"]
    assert all(math.isclose(value, exact, rel_tol=1e-6) for value in tip.values())
    assert max(abs(value - exact) / exact for value in tip.values()) == result["relative_error"]
    if (root / "publication.json").exists():
        publication = json.loads((root / "publication.json").read_text())
        assert publication["task_id"] == report["task"] and publication["name"] == "result.json"
        assert publication["sha256"] == report["artifacts"]["result.json"]
    print(root, report["task"], result["numerical_mm"], result["relative_error"])
    return manifest["modules"], result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without Python optimization to enable assertions")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("results", nargs="+", type=Path)
    args = parser.parse_args()
    reference = verify(args.results[0])
    for path in args.results[1:]:
        assert verify(path) == reference, "Tool configuration or solver output differs"
