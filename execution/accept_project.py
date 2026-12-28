"""Run the bar example through the authenticated project API. Use a disposable project."""
import argparse
import base64
import hashlib
from http.cookiejar import MozillaCookieJar
import json
from pathlib import Path
import urllib.parse
import urllib.request
import uuid

from accept import exercise


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("origin")
    parser.add_argument("cookies", type=Path, help="private curl / Netscape cookie jar")
    parser.add_argument("project", type=uuid.UUID)
    parser.add_argument("target")
    parser.add_argument("mode", choices=("workspace", "container", "vm"))
    parser.add_argument("output", type=Path)
    parser.add_argument("--directory", default="")
    parser.add_argument("--id", type=lambda text: str(uuid.UUID(text)))
    parser.add_argument("--config", type=lambda text: str(uuid.UUID(text)))
    parser.add_argument("--release", action="store_true")
    parser.add_argument("--publish", action="store_true", help="share result.json with all project readers")
    args = parser.parse_args()
    url = urllib.parse.urlsplit(args.origin)
    if (not url.hostname or url.username or url.password or url.path or url.query or url.fragment or
            (url.scheme != "https" and not (url.scheme == "http" and url.hostname in ("127.0.0.1", "localhost", "::1")))):
        parser.error("Expected HTTPS origin or a loopback test origin")
    if not args.cookies.is_file() or args.cookies.stat().st_mode & 0o077:
        parser.error("Cookie jar must be a private file with mode 0600 or 0400")
    jar = MozillaCookieJar(str(args.cookies))
    jar.load(ignore_discard=True)
    api = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect())
    prefix = args.origin + "/api/v1"
    with api.open(prefix + "/auth/me", timeout=30) as response:
        session = json.load(response)
    if not session.get("user") or not session.get("csrf_token"):
        raise RuntimeError("An active project session is required")
    root = prefix + f"/projects/{args.project}/execution"
    eid = args.id or str(uuid.uuid4())
    path = "/environments/" + eid

    def request(route, body=None, binary=False):
        query = urllib.request.Request(root + route)
        if body is not None:
            query.add_header("Content-Type", "application/json")
            query.add_header("X-CSRF-Token", session["csrf_token"])
            query.data = json.dumps(body).encode()
        with api.open(query, timeout=300) as result:
            return result.read() if binary else json.load(result)

    def rpc(op, task=None, spec=None, name=None):
        if op == "catalog":
            return request("/catalog")
        if op == "probe":
            return request("/probe", dict(target=args.target, directory=args.directory))
        if op == "attach":
            request("/environments", dict(id=eid, mode=args.mode, target=args.target, directory=args.directory))
        if op in ("apply", "submit"):
            return request(path + "/tasks", dict(spec, id=task))
        if op == "status":
            return request(path + "/tasks/" + task)
        if op == "fetch":
            data = request(path + f"/tasks/{task}/artifacts/{name}", binary=True)
            return dict(content=base64.b64encode(data), sha256=hashlib.sha256(data).hexdigest())
        return request(path + "/actions/" + op, {})

    report = exercise(args, eid, rpc)
    if args.publish:
        task = report["task"]
        published = request(path + f"/tasks/{task}/artifacts/result.json/publish", {})
        assert published["sha256"] == report["artifacts"]["result.json"]
        assert request(f"/published/{task}/result.json", binary=True) == (args.output / "result.json").read_bytes()
        print("Verified project publication", published["sha256"])
        (args.output / "publication.json").write_text(json.dumps(published, indent=2))
    if args.release:
        rpc("release")


if __name__ == "__main__":
    main()
