"""The suite pack's `ladder` host server (docs/plans/resource-scheduler.md step 6, its last rule; Answered 28): the
server of the suite pack's one laddered command, ``rung``, whose call runs beside the GPU job. The standard library
alone; it loads no model.

Launched by the daemon as ``<venv>/Python-<key>.app/Python -I -B serve.py --key-file <path>`` inside the App Sandbox
bundle (src/daemon/python/server.ts ``launchArgsOf``), with no ``--model``: no rung names a catalogue entry, and any
``--model`` is refused, exit 2. It first runs the canaries the image server runs — ``APP_SANDBOX_CONTAINER_ID`` set;
listing the real home and connecting to loopback both refused — and exits 3 with ``not sandboxed`` when any passes.
Then it binds ``$HOME/python.sock`` 0600 and answers one request at a time:

- ``GET /health`` → ``200 {"ok": true, "sandboxed": true}``;
- ``POST /call {"command": "rung", "args": {"size"}, "dir"}`` → ``200 {"exit_code": 0, "stdout": <one JSON line>,
  "stderr": ""}``, the line ``{"pid", "rung", "steps"}``: its pid, the rung called and that rung's steps (the
  manifest's ladder: small 1, large 2); a size not on the ladder, another command or another body ``400``;
- every request carries ``X-Asha-Key`` equal to the key (``hmac.compare_digest``), else ``401``.

The daemon has raised the environment's holder to the rung's peak before the call is posted (R11). The daemon's idle
stop ends the server.
"""

from __future__ import annotations

import hmac
import http.server
import json
import os
import socket
import socketserver
import sys
import urllib.parse
from pathlib import Path
from typing import Any

COMMANDS = ("rung",)
# The ladder's rungs and each one's steps, as module.json's `rung` command declares them.
RUNGS = {"small": 1, "large": 2}
BOUND = 9  # the loopback port the canary must fail to connect to


def not_sandboxed() -> str | None:
    """Why the environment is not the sandbox, or None when every canary holds (the image server's three)."""
    if os.environ.get("APP_SANDBOX_CONTAINER_ID") is None:
        return "APP_SANDBOX_CONTAINER_ID is not set"
    import pwd

    home = pwd.getpwuid(os.getuid()).pw_dir
    try:
        os.listdir(home)
    except PermissionError:
        pass
    else:
        return f"os.listdir({home}) did not raise PermissionError"
    try:
        socket.create_connection(("127.0.0.1", BOUND), 1)
    except PermissionError:
        pass
    except OSError:
        return "the loopback connect raised an unexpected OSError, not PermissionError"
    else:
        return "the loopback connect did not raise PermissionError"
    return None


class Handler(http.server.BaseHTTPRequestHandler):
    """One request at a time; the key checked before anything else."""

    server_version = "asha-suite-ladder/0.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - the stdlib's signature
        pass  # the daemon relays stderr as module.stderr; access lines are noise

    def log_error(self, format: str, *args: Any) -> None:  # noqa: A002 - the stdlib's signature
        """The stdlib's own error lines on stderr, which the daemon relays (never swallowed, PRINCIPLES §11)."""
        sys.stderr.write(f"ladder server: {format % args}\n")

    def _key_ok(self) -> bool:
        return hmac.compare_digest(self.headers.get("X-Asha-Key", ""), self.server.key)  # type: ignore[attr-defined]

    def do_GET(self) -> None:  # noqa: N802 - the stdlib's name
        if not self._key_ok():
            self._answer(401, {"error": "bad key"})
        elif urllib.parse.urlparse(self.path).path != "/health":
            self._answer(404, {"error": "not found"})
        else:
            self._answer(200, {"ok": True, "sandboxed": True})

    def do_POST(self) -> None:  # noqa: N802 - the stdlib's name
        if not self._key_ok():
            self._answer(401, {"error": "bad key"})
            return
        if urllib.parse.urlparse(self.path).path != "/call":
            self._answer(404, {"error": "not found"})
            return
        try:
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
            command, args = body["command"], body["args"]
            if not isinstance(args, dict):
                raise TypeError("args")
        except (ValueError, KeyError, TypeError):
            self._answer(400, {"error": "the body must be {command, args, dir}"})
            return
        if command not in COMMANDS:
            self._answer(400, {"error": f"unknown command {command!r}"})
            return
        size = args.get("size")
        if not isinstance(size, str) or size not in RUNGS:
            self._answer(400, {"error": f"size must be one of the ladder's rungs, small or large, not {size!r}"})
            return
        line = json.dumps({"pid": os.getpid(), "rung": size, "steps": RUNGS[size]}, sort_keys=True)
        self._answer(200, {"exit_code": 0, "stdout": line + "\n", "stderr": ""})

    def _answer(self, status: int, body: dict[str, Any]) -> None:
        blob = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)


def parse(argv: list[str]) -> str | tuple[str]:
    """(key file,) from the daemon's argv, or why it is wrong: no --model, since the environment serves none."""
    key_file, args = None, list(argv)
    while args:
        flag = args.pop(0)
        if flag == "--key-file" and args:
            key_file = args.pop(0)
        elif flag.startswith("--model"):
            return f"{flag}: the ladder environment serves no model"
        else:
            return f"unknown argument {flag}"
    if key_file is None:
        return "usage: serve.py --key-file <path>"
    return (key_file,)


def main(argv: list[str]) -> int:
    why = not_sandboxed()
    if why is not None:
        print(f"not sandboxed: {why}", file=sys.stderr)
        return 3
    parsed = parse(argv)
    if isinstance(parsed, str):
        print(parsed, file=sys.stderr)
        return 2
    key = Path(parsed[0]).read_text(encoding="utf-8").strip()
    socket_path = os.path.join(os.environ.get("HOME", ""), "python.sock")
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    root = socketserver.UnixStreamServer(socket_path, Handler)
    root.key = key  # type: ignore[attr-defined]
    os.chmod(socket_path, 0o600)
    print(f"serving on {socket_path}", flush=True)
    try:
        root.serve_forever()
    finally:
        root.server_close()
        if os.path.exists(socket_path):
            os.unlink(socket_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
