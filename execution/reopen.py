"""On a disposable SSH workspace, reopen an accepted Notebook through a fresh Lab tunnel.

Run this on the executor host with Python 3.11+ and websocket-client 1.9.2.
Only use an otherwise idle test environment with no running Lab session.
The script stops the Lab server when done. It does not modify the Notebook.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import time
import urllib.error
import urllib.parse
import urllib.request
from uuid import UUID, uuid4

import websocket

from accept import call
from verify import verify


class LocalOnly(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def exercise(args):
    if not __debug__:
        raise RuntimeError("Run without optimization")
    verify(args.results)
    row = json.loads((args.results / "report.json").read_text())
    task = str(UUID(row["task"]))
    cfg = dict(id=str(UUID(row["environment"])), owner=str(args.owner), target=args.target,
               mode=row["manifest"]["mode"], directory=args.directory)
    assert cfg["mode"] == "workspace"

    def request(op, **fields):
        return call(args.socket, dict(cfg, op=op, **fields))

    assert request("attach")["manifest"] == row["manifest"]
    assert request("status", task=task)["state"] == "succeeded"
    assert request("fetch", task=task, name="result.json")["sha256"] == row["artifacts"]["result.json"]
    info = dict(task=task, environment=cfg["id"], originalResultSha256=row["artifacts"]["result.json"])
    url = urllib.parse.urlsplit(request("lab")["url"])
    assert url.scheme == "http" and url.hostname == "127.0.0.1" and not url.username and url.port
    origin = f"http://127.0.0.1:{url.port}"
    header = {"Authorization": "token " + urllib.parse.parse_qs(url.query)["token"][0]}
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}), LocalOnly())

    def api(path, method="GET", body=None, auth=True):
        data = None if body is None else json.dumps(body).encode()
        headers = {"Content-Type": "application/json"}
        if auth:
            headers.update(header)
        req = urllib.request.Request(origin + "/api/" + path, headers=headers, data=data, method=method)
        with client.open(req, timeout=180) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None

    kernel = None
    channel = None
    try:
        notebook = f"contents/runs/{task}/files/bar.ipynb"
        for _ in range(90):
            try:
                status, file = api(notebook)
                assert status == 200 and file["type"] == "notebook"
                break
            except urllib.error.HTTPError:
                raise
            except OSError:
                time.sleep(3)
        else:
            raise TimeoutError("Notebook not ready")
        cells = [c for c in file["content"]["cells"] if c["cell_type"] == "code"]
        assert len(cells) == 3 and all(c["execution_count"] for c in cells)
        assert [c["source"] for c in cells] == ["".join(c["source"]) for c in json.loads(
            (args.results / "bar.ipynb").read_text())["cells"] if c["cell_type"] == "code"]
        info.update(notebookHttp=status, executedCells=len(cells))
        try:
            api(notebook, auth=False)
        except urllib.error.HTTPError as exc:
            assert exc.code in (401, 403)
            info["anonymousHttp"] = exc.code
        else:
            raise AssertionError("Unauthenticated Notebook access")
        print("Recovered three cells and checked anonymous denial", flush=True)
        status, result = api("kernels", "POST", {"name": "python3"})
        assert status == 201
        kernel = str(UUID(result["id"]))
        info["kernelHttp"] = status
        session = uuid4().hex
        path = f"ws://127.0.0.1:{url.port}/api/kernels/{kernel}/channels?session_id={session}"
        channel = websocket.create_connection(path, header=header, origin=origin, timeout=360,
                                              http_no_proxy=["127.0.0.1"])
        message = uuid4().hex
        code = ("import hashlib, pathlib, json\n"
                f"r = pathlib.Path('runs/{task}/files/result.json').read_bytes()\n"
                "print(hashlib.sha256(r).hexdigest(), json.loads(r)['numerical_mm'])")
        channel.send(json.dumps(dict(
            header=dict(msg_id=message, session=session, date=datetime.now(timezone.utc).isoformat(),
                        username="review", msg_type="execute_request", version="5.3"),
            parent_header={}, metadata={}, channel="shell", buffers=[],
            content=dict(code=code, silent=False, store_history=False, user_expressions={},
                         allow_stdin=False, stop_on_error=True))))
        output, ok = "", False
        for _ in range(60):
            answer = json.loads(channel.recv())
            if answer.get("parent_header", {}).get("msg_id") != message:
                continue
            event = answer["header"]["msg_type"]
            if event == "stream":
                output += answer["content"]["text"]
            elif event == "execute_reply":
                ok = answer["content"]["status"] == "ok"
            elif event == "error":
                raise AssertionError("Kernel returned an error")
            if ok and output.strip():
                break
        sha, value = output.strip().split()
        assert ok and sha == hashlib.sha256((args.results / "result.json").read_bytes()).hexdigest()
        assert float(value) == row["result"]["numerical_mm"]
        info.update(websocketExecution="ok", kernelSha256=sha, numerical_mm=float(value))
    finally:
        try:
            if channel:
                channel.close(timeout=5)
            if kernel:
                status, _ = api("kernels/" + kernel, "DELETE")
                assert status == 204
                info["kernelStoppedHttp"] = status
        finally:
            request("stopLab")
    assert request("status", task=task)["state"] == "succeeded"
    info["labStopped"] = True
    args.output.write_text(json.dumps(info, indent=2) + "\n")
    print("WebSocket execution, hash comparison and Lab shutdown passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("socket")
    parser.add_argument("owner", type=UUID)
    parser.add_argument("target")
    parser.add_argument("results", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--directory", default="")
    args = parser.parse_args()
    try:
        exercise(args)
    except Exception as error:
        # Never copy WebSocket headers, bearer tokens or Lab URLs to logs.
        print("Check failed:", type(error).__name__, flush=True)
        import traceback
        for frame in traceback.extract_tb(error.__traceback__):
            if frame.filename == __file__:
                print(frame.name, frame.lineno)
        raise SystemExit(1) from None
