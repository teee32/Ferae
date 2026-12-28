"""Only this process resolves SSH identities. No shell interpolates request data."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import socket
import socketserver
import subprocess as sp
import threading

WORKER = Path(__file__).with_name("worker.py").read_text()


class ExecutionError(Exception):
    pass


class HostUnavailable(ExecutionError):
    """Delivery may have succeeded before the transport failed."""


def require(test, message):
    if not test:
        raise ExecutionError(message)


class Host:
    def __init__(self, config, credentials):
        self.config = config
        self.credentials = credentials

    def argv(self, args):
        if self.config["access"] == "local":
            return args
        c = self.config
        require(c["access"] == "ssh" and re.fullmatch(r"[a-zA-Z0-9_.:-]+", c["host"])
                and not c["host"].startswith("-") and 0 < c["port"] < 65536, "Invalid SSH host")
        key = Path(self.credentials[c["credential"]])
        require(key.is_file() and not key.stat().st_mode & 0o077, "Check SSH credential permissions")
        known = Path(c["knownHosts"])
        # The file is an administrator-provisioned, single public host key.
        line = known.read_text().strip()
        require("\n" not in line and len(line.split()) >= 3, "Provide one pinned known_hosts entry")
        digest = hashlib.sha256(base64.b64decode(line.split()[2], validate=True)).digest()
        require(c["fingerprint"] == "SHA256:" + base64.b64encode(digest).decode().rstrip("="),
                "Host fingerprint mismatch")
        return ["ssh", "-F", "/dev/null", "-T", "-oBatchMode=yes", "-oIdentitiesOnly=yes",
                "-oIdentityAgent=none", "-oForwardAgent=no", "-oStrictHostKeyChecking=yes",
                "-oGlobalKnownHostsFile=/dev/null", "-oUserKnownHostsFile=" + str(known),
                "-oPreferredAuthentications=publickey", "-oConnectTimeout=10", "-oServerAliveInterval=15",
                "-p", str(c["port"]), "-i", str(key), "-l", c["user"], c["host"], shlex.join(args)]

    def run(self, args, data=None, *, optional=False, timeout=60):
        try:
            proc = sp.run(self.argv(args), input=data or b"", capture_output=True, timeout=timeout)
        except FileNotFoundError:
            if optional:
                return None
            raise ExecutionError("Host executable unavailable") from None
        if proc.returncode and self.config["access"] == "ssh" and proc.returncode == 255:
            raise HostUnavailable("SSH failed. Check reachability, host key and credential binding")
        if proc.returncode:
            if optional:
                return None
            raise ExecutionError("Host command failed. Check account, runtime and project directory")
        return proc.stdout.decode().strip()

    def worker(self, req, prefix):
        flags = ["-I", "-S"] if req.get("limits") else ["-I"]
        raw = self.run(prefix + ["python3", *flags, "-c", WORKER], json.dumps(req).encode())
        result = json.loads(raw)
        if "error" in result:
            raise ExecutionError(result["error"])
        return result


# A new encrypted stdio channel per HTTP or WebSocket connection also works
# inside a container without publishing any port on the Docker host.
BRIDGE = """
import socket,sys,threading,os,shutil
s=socket.create_connection(("127.0.0.1",int(sys.argv[1])),10)
s.settimeout(None)
def upload():
    while True:
        data=os.read(0,65536)
        if not data:
            s.shutdown(socket.SHUT_WR)
            return
        s.sendall(data)
threading.Thread(target=upload,daemon=True).start()
shutil.copyfileobj(s.makefile("rb",buffering=0),sys.stdout.buffer)
"""


class Relay(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, argv):
        class Channel(socketserver.BaseRequestHandler):
            def handle(self):
                with sp.Popen(argv, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL, bufsize=0) as p:
                    def send():
                        try:
                            while chunk := self.request.recv(65536):
                                while chunk:
                                    chunk = chunk[p.stdin.write(chunk):]
                        except (OSError, ValueError):
                            pass
                        finally:
                            p.stdin.close()
                    threading.Thread(target=send, daemon=True).start()
                    try:
                        while chunk := p.stdout.read(65536):
                            self.request.sendall(chunk)
                    except OSError:
                        pass
                    finally:
                        p.terminate()
                        try:
                            self.request.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
        super().__init__(("127.0.0.1", 0), Channel)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def close(self):
        self.shutdown()
        self.server_close()
