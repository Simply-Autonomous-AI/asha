"""serve.py's request handler and argv parser in process, on a fake engine.run (docs/plans/archive/text-to-image.md R3, A3;
docs/plans/archive/image-generation.md R10).

``python3 -I -B image-generation-serve.py <serve.py's folder>`` — imports serve.py (and so engine.py and the pipeline
registry) from that folder and replaces ``engine.run`` with a fake that records its command, its args, whether it was
handed the server's one ``engine.Current`` and the call folder, and answers by the call's ``name``: ``refused`` raises
``engine.Refused``, ``boom`` raises ``RuntimeError``, any other returns its command's last line. Then sends each
request in turn as raw HTTP/1.0 through a socket pair to ``serve.Handler``, the server a namespace holding the key
``k`` and that ``Current`` — every refusal first (a missing or wrong key on ``GET /health`` and on ``POST /call``,
an unknown path, a body that is not JSON or has no ``dir``, args that are not an object, a ``dir`` that is not a
string, an unknown command) — and then ``serve.parse`` on six argv lists. Prints ``{"answers": [[status, body]],
"runs": [[command, args, current is the server's, call folder]], "loads": [what Current loaded], "parsed": [...]}``
as one JSON line on stdout. Nothing is loaded and torch is never imported. Driven by
tests/unit/image-generation-pack.test.ts; standard library only.
"""

from __future__ import annotations

import json
import socket
import sys
import types
from typing import Any

KEY = "k"


def main(folder: str) -> int:
    sys.path.insert(0, folder)
    import engine
    import serve

    runs: list[list[Any]] = []
    current = engine.Current({"flux-2-klein-4b": serve.Path("/m/flux")}, empty_cache=lambda: None)

    def run(command: str, args: dict[str, Any], given: Any, call_dir: Any) -> str:
        runs.append([command, args, given is current, str(call_dir)])
        if args.get("name") == "refused":
            raise engine.Refused("/out/channel/b1.png exists: the engine never replaces a file in its call's out folder")
        if args.get("name") == "boom":
            raise RuntimeError("MPS backend out of memory")
        return f"{'GENERATED' if command == 'generate' else 'EDITED'} 1792x2304 12s"

    engine.run = run
    server = types.SimpleNamespace(key=KEY, current=current)

    def ask(raw: bytes) -> list[Any]:
        ours, theirs = socket.socketpair()
        ours.settimeout(10)  # every wait bounded: the handler answers synchronously, so this never elapses
        ours.sendall(raw)
        ours.shutdown(socket.SHUT_WR)
        serve.Handler(theirs, ("", 0), server)
        theirs.close()
        data = b""
        while chunk := ours.recv(65536):
            data += chunk
        ours.close()
        head, _, body = data.partition(b"\r\n\r\n")
        return [int(head.split(b" ")[1]), json.loads(body)]

    def get(path: str, key: str | None = KEY) -> bytes:
        header = "" if key is None else f"X-Asha-Key: {key}\r\n"
        return f"GET {path} HTTP/1.0\r\n{header}\r\n".encode()

    def post_body(body: bytes, key: str | None = KEY, path: str = "/call") -> bytes:
        header = "" if key is None else f"X-Asha-Key: {key}\r\n"
        return f"POST {path} HTTP/1.0\r\n{header}Content-Length: {len(body)}\r\n\r\n".encode() + body

    def post(command: str, args: Any, key: str | None = KEY) -> bytes:
        return post_body(json.dumps({"command": command, "args": args, "dir": "/call"}).encode(), key)

    def generate(name: str) -> dict[str, Any]:
        return {"prompt": "a blue mug", "aspect": "square", "seed": 1, "out": "/call/out/channel", "name": name}

    requests = [
        get("/health", key=None),
        get("/health", key="wrong"),
        get("/health"),
        get("/other"),
        # Each refused before anything runs or loads: a call with no key, then a wrong one, a body that is not JSON,
        # and args that are not an object.
        post("generate", generate("b1"), key=None),
        post("generate", generate("b1"), key="wrong"),
        post_body(json.dumps({"command": "generate", "args": generate("b1"), "dir": "/call"}).encode(),
                  path="/other"),
        post_body(b"not json"),
        post_body(json.dumps({"command": "generate", "args": generate("b1")}).encode()),
        post("generate", [generate("b1")]),
        post_body(json.dumps({"command": "generate", "args": generate("b1"), "dir": 7}).encode()),
        post("look", {}),
        post("generate", generate("b1")),
        post("edit", {"image": "/call/in/channel/b1.png", "instruction": "add steam", "seed": 1,
                      "out": "/call/out/channel", "name": "b1e"}),
        post("generate", generate("refused")),
        post("generate", generate("boom")),
        get("/health"),
    ]
    answers = [ask(raw) for raw in requests]
    parsed = [
        serve.parse(["--key-file", "/k", "--model flux-2-klein-4b=/m/flux"]),  # one argv element, as launchArgsOf
        serve.parse(["--key-file", "/k", "--model", "omnigen-v1=/m/omnigen", "--model", "z-image-turbo-vae=/m/vae"]),
        serve.parse(["--key-file", "/k", "--model", "sdxl=/m/sdxl", "--model", "flux-1-schnell-vae=/m/v"]),
        serve.parse(["--key-file", "/k"]),
        serve.parse(["--model", "omnigen-v1=/m/omnigen"]),
        serve.parse(["--key-file", "/k", "--verbose"]),
    ]
    print(json.dumps({"answers": answers, "runs": runs, "loaded": current._name, "parsed": parsed}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
