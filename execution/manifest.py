"""Build and review portable research manifests without access to a host."""
import argparse
import difflib
import json
from pathlib import Path
import re
import sys

EXAMPLES = Path(__file__).with_name("examples")
MODES = ("workspace", "container", "vm")


def checked(manifest):
    if (not isinstance(manifest, dict) or set(manifest) != {"schema", "mode", "modules"}
            or type(manifest["schema"]) is not int or manifest["schema"] != 1
            or manifest["mode"] not in MODES or not isinstance(manifest["modules"], list)
            or len(manifest["modules"]) > 64 or "PRIVATE KEY" in json.dumps(manifest).upper()):
        raise ValueError("Expected a portable schema 1 manifest without credentials or deployment fields")
    names = set()
    for item in manifest["modules"]:
        if (not isinstance(item, dict) or set(item) != {"name", "version", "install", "verify"}
                or not all(isinstance(v, str) and v.strip() and len(v) <= (
                    200 if k in ("name", "version") else 16000) for k, v in item.items())
                or item["name"] in names):
            raise ValueError("Invalid or duplicate module")
        names.add(item["name"])
    return manifest


def catalog():
    base = checked(json.loads((EXAMPLES / "fem.json").read_text()))
    extras = json.loads((EXAMPLES / "analysis.json").read_text())
    for path in sorted((EXAMPLES / "modules").glob("*.json")):
        extras.append(json.loads(path.read_text()))
    all_modules = checked(dict(base, modules=base["modules"] + extras))
    by_name = {m["name"]: m for m in all_modules["modules"]}
    recipes = []
    for path in sorted((EXAMPLES / "recipes").glob("*.json")):
        data = json.loads(path.read_text())
        files = {}
        for name in data["files"]:
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", name):
                raise ValueError("Invalid example file")
            files[name] = (EXAMPLES / name).read_text()
        manifest = checked(dict(base, modules=[by_name[name] for name in data["modules"]]))
        recipes.append(dict(id=path.stem, label=data["label"], exampleLabel=data["exampleLabel"],
                            manifest=manifest, example=dict(command=data["command"], files=files)))
    fem = next(item for item in recipes if item["id"] == "fem")
    if fem["manifest"] != base:
        raise ValueError("Finite element recipe and portable manifest differ")
    return dict(template=base, extras=extras, example=fem["example"], recipes=recipes)


def compose(base, modules, mode=None):
    available = catalog()
    by_name = {m["name"]: m for m in available["template"]["modules"] + available["extras"]}
    entries = checked(base)["modules"].copy()
    for name in modules:
        if name not in by_name:
            raise ValueError("Unknown module: " + name)
        if not any(m["name"] == name for m in entries):
            entries.append(by_name[name])
    return checked(dict(base, mode=mode or base["mode"], modules=entries))


def workbench_tools(plan, manifest):
    # Workbench exports intentions, never shell commands. Only look up approved
    # installation and verification steps from the bound module catalog.
    if (not isinstance(plan, dict) or set(plan) != {"format", "tools"} or type(plan["format"]) is not int
            or plan["format"] != 1 or not isinstance(plan["tools"], list) or not 1 <= len(plan["tools"]) <= 64):
        raise ValueError("Invalid Workbench plan")
    names = []
    data = catalog()
    versions = {m["name"]: m["version"] for m in
                data["template"]["modules"] + data["extras"] + checked(manifest)["modules"]}
    for entry in plan["tools"]:
        if (not isinstance(entry, dict) or set(entry) - {"tool", "version", "verify"}
                or not isinstance(entry.get("tool"), str) or entry["tool"] in names
                or entry.get("verify") != ("render" if entry["tool"] == "matplotlib" else "version")):
            raise ValueError("Expected named tool and verification intent only")
        name = entry["tool"]
        if name not in versions:
            raise ValueError("No approved module for the requested tool")
        if "version" in entry and entry["version"] != versions[name]:
            raise ValueError("Requested version differs from the reviewed module")
        names.append(name)
    return names


def suggest(goal):
    """Match catalog names and hints for review only. Never run the supplied text."""
    available = catalog()
    hints = json.loads((EXAMPLES / "hints.json").read_text())
    names = [m["name"] for m in available["template"]["modules"] + available["extras"]]
    matches = [name for name in names if any(hint.casefold() in goal.casefold()
               for hint in [name, *hints.get(name, [])])]
    if not matches:
        raise ValueError("No matching module in the approved catalog")
    return matches


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    templates = {r["id"]: r["manifest"] for r in catalog()["recipes"]}
    templates["blank"] = dict(schema=1, mode="workspace", modules=[])
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--base", type=Path)
    source.add_argument("--template", choices=templates, default="fem")
    parser.add_argument("--mode", choices=MODES)
    parser.add_argument("--add", nargs="+", default=[])
    parser.add_argument("--workbench", type=Path, help="approved Workbench format 1 plan, or - for stdin")
    parser.add_argument("--suggest", help="match names in a tool request for review, without executing it")
    parser.add_argument("--diff", action="store_true", help="show a unified diff on stderr")
    args = parser.parse_args()
    try:
        base = checked(json.loads(args.base.read_text())) if args.base else templates[args.template]
        names = args.add + (suggest(args.suggest) if args.suggest else [])
        if args.workbench:
            raw = sys.stdin.read() if str(args.workbench) == "-" else args.workbench.read_text()
            names.extend(workbench_tools(json.loads(raw), base))
        result = compose(base, names, args.mode)
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    before = json.dumps(base, ensure_ascii=False, indent=2)
    after = json.dumps(result, ensure_ascii=False, indent=2)
    if args.diff:
        for line in difflib.unified_diff(before.splitlines(), after.splitlines(), "base", "proposed", lineterm=""):
            print(line, file=sys.stderr)
    print(after)


if __name__ == "__main__":
    main()
