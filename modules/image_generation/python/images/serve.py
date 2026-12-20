"""The image_generation pack's `images` host server (docs/plans/archive/text-to-image.md R3, R5; docs/plans/archive/image-generation.md R10).

Launched by the daemon as ``<venv>/Python.app/Python -I -B serve.py --key-file <path> --model <id>=<folder> …``
inside the App Sandbox bundle (src/daemon/python/server.ts ``launchArgsOf``), one ``--model`` for each catalogue entry
of the rungs this machine can hold — any subset of the registry's (pipelines/__init__.py ``MODEL_IDS``); a call for a
rung whose entries it was not given is refused, exit 2. It first runs its canaries — ``APP_SANDBOX_CONTAINER_ID`` set;
listing the real home and connecting to loopback both refused — and exits 3 with ``not sandboxed`` when any passes.
Then it binds ``$HOME/python.sock`` 0600 and answers one request at a time:

- ``GET /health`` → ``200 {"ok": true, "sandboxed": true}``, before any model is loaded (the start's 60,000 ms bound
  covers the health poll only);
- ``POST /call {"command", "args", "dir"}`` → ``200 {"exit_code", "stdout", "stderr"}`` for ``generate``,
  ``edit`` and the model-free ``crops`` (docs/plans/archive/film-crew.md R17a), each naming its rung in
  ``args["pipeline"]``; any other command ``400``. The daemon has already mapped every
  path argument into the call folder ``dir`` (``in/`` for a read, ``out/`` for a write) and copies ``out/`` back to the
  channel afterwards. While a call samples, every rung but LongCat-Image-Edit's prints ``images server: step <i>/<n>``
  on stderr after each step (pipelines/common.py ``print_step``), which the daemon turns into the call's
  ``tool_progress`` (docs/plans/archive/image-generation.md R25). Every call that reaches the engine ends with
  ``images server: ru_maxrss <bytes>`` on stderr;
- every request carries ``X-Asha-Key`` equal to the key (``hmac.compare_digest``), else ``401``.

A rung loads on the first call that names it and stays until a call names a rung with another load: one pipeline is
resident at a time (engine.py ``Current``). The daemon's idle stop ends the server.
"""

from __future__ import annotations

import hmac
import http.server
import json
import os
import resource
import socket
import socketserver
import sys
import traceback
import urllib.parse
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
import engine  # noqa: E402  (sets the offline variables before anything imports transformers)
import pipelines  # noqa: E402

#: Every catalogue entry (pipelines.MODEL_IDS: those a rung loads and the unladdered): the `--model` ids the daemon may
#: pass, any subset of them.
MODEL_IDS = pipelines.MODEL_IDS
COMMANDS = engine.COMMANDS
BOUND = 9  # the loopback port the canary must fail to connect to


def not_sandboxed() -> str | None:
    """Why the environment is not the sandbox, or None when every canary holds."""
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


def print_maxrss() -> None:
    """The process's peak resident set so far, on stderr after every call that reached the engine — `images server:
    ru_maxrss <bytes>` (macOS counts it in bytes) — which the daemon relays as module.stderr. Recorded beside the
    measured footprint, never budgeted by: RSS leaves out Metal's buffers (docs/plans/archive/image-generation.md R11, P2)."""
    print(f"images server: ru_maxrss {resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}", file=sys.stderr, flush=True)


class Handler(http.server.BaseHTTPRequestHandler):
    """One request at a time; the key checked before anything else."""

    server_version = "asha-images/0.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - the stdlib's signature
        pass  # the daemon relays stderr as module.stderr; access lines are noise

    def log_error(self, format: str, *args: Any) -> None:  # noqa: A002 - the stdlib's signature
        """The stdlib's own error lines (a malformed request, a timed-out read) on stderr, which the daemon relays.

        BaseHTTPRequestHandler.log_error calls log_message, which is silenced above, so without this every such error
        was swallowed (the code review of text-to-image step 4, R1-DESIGN-013; PRINCIPLES §11).
        """
        sys.stderr.write(f"images server: {format % args}\n")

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
            command, args, call_dir = body["command"], body["args"], body["dir"]
        except (ValueError, KeyError, TypeError):
            self._answer(400, {"error": "the body must be {command, args, dir}"})
            return
        if command not in COMMANDS:
            self._answer(400, {"error": f"unknown command {command!r}"})
            return
        if not isinstance(args, dict):
            self._answer(400, {"error": "args must be an object"})
            return
        if not isinstance(call_dir, str):
            self._answer(400, {"error": "dir must be a string"})
            return
        try:
            line = engine.run(command, args, self.server.current, Path(call_dir))  # type: ignore[attr-defined]
            self._answer(200, {"exit_code": 0, "stdout": line + "\n", "stderr": ""})
        except engine.Refused as refused:
            self._answer(200, {"exit_code": 2, "stdout": "", "stderr": f"{refused}\n"})
        except Exception as error:  # the caller sees the failure as the command's; the trace goes to stderr
            traceback.print_exc(file=sys.stderr)
            self._answer(200, {"exit_code": 1, "stdout": "", "stderr": f"{type(error).__name__}: {error}\n"})
        finally:
            print_maxrss()

    def _answer(self, status: int, body: dict[str, Any]) -> None:
        blob = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)


def parse(argv: list[str]) -> tuple[str, dict[str, str]] | str:
    """(key file, {model id: folder}) from the daemon's argv, or why it is wrong: at least one model, each an entry
    some rung loads."""
    key_file, models, args = None, {}, list(argv)
    while args:
        flag = args.pop(0)
        if flag == "--key-file" and args:
            key_file = args.pop(0)
        elif flag.startswith("--model "):  # one argv element "--model id=folder", as launchArgsOf passes it
            name, _, folder = flag[len("--model "):].partition("=")
            models[name] = folder
        elif flag == "--model" and args:
            name, _, folder = args.pop(0).partition("=")
            models[name] = folder
        else:
            return f"unknown argument {flag}"
    unknown = sorted(m for m in models if m not in MODEL_IDS)
    if unknown:
        return f"unknown model {', '.join(unknown)}: no rung loads it"
    if key_file is None or not models:
        return "usage: serve.py --key-file <path> --model <id>=<folder> ..., each id one of " + ", ".join(MODEL_IDS)
    return key_file, models


def main(argv: list[str]) -> int:
    why = not_sandboxed()
    if why is not None:
        print(f"not sandboxed: {why}", file=sys.stderr)
        return 3
    parsed = parse(argv)
    if isinstance(parsed, str):
        print(parsed, file=sys.stderr)
        return 2
    key_file, models = parsed
    key = Path(key_file).read_text(encoding="utf-8").strip()
    socket_path = os.path.join(os.environ.get("HOME", ""), "python.sock")
    if os.path.exists(socket_path):
        os.unlink(socket_path)
    root = socketserver.UnixStreamServer(socket_path, Handler)
    root.key = key  # type: ignore[attr-defined]
    root.current = engine.Current({m: Path(folder) for m, folder in models.items()})  # type: ignore[attr-defined]
    os.chmod(socket_path, 0o600)
    print(f"serving on {socket_path} for {', '.join(sorted(models))}", flush=True)
    try:
        root.serve_forever()
    finally:
        root.server_close()
        if os.path.exists(socket_path):
            os.unlink(socket_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
