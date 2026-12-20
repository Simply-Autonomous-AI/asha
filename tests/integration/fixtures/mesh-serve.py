"""The mesh environment's host server (docs/plans/archive/nonneural-3d-modeler.md B6, R7).

Launched by the daemon as ``<venv>/Python.app/Python -I -B serve.py --key-file
<path> --model <id>=<folder>…`` inside the App Sandbox bundle: it first runs
its canaries — ``APP_SANDBOX_CONTAINER_ID`` set; listing the real home and
connecting to loopback both refused — and exits 3 with ``not sandboxed`` when
any passes. Then it binds ``$HOME/python.sock`` 0600 (the one place the
sandbox allows a bind) and answers, one request at a time:

- ``GET /health`` → ``200 {"ok": true, "sandboxed": true}``;
- ``POST /call`` ``{"command", "args", "dir"}`` → ``200 {"exit_code", "stdout",
  "stderr"}``, every path under ``dir`` (the call folder) in them shown as the
  agent's ``/channel/…`` (``as_agent_sees``); an unknown command ``400``;
- every request MUST carry ``X-Asha-Key`` equal to the key (compared with
  ``hmac.compare_digest``), else ``401`` and nothing done.

``mesh_gen_splat(image, out)`` refuses an image whose sides are more than
``MAX_ASPECT`` to one, or that Pillow cannot read (``invalid: image: …``,
exit 1), then runs the TripoSplat pipeline (the model loaded
on the first call and kept) and writes ``<out>/mesh.glb`` (an ``out`` that is
not a candidate folder ``…/build-<n>/candidates/<member>/`` is refused, exit 1
``invalid: out: …``, before anything is written) — the model emits 3D
Gaussians (P4), so the generate adds the pack's own deterministic conversion:
the splats' centres voxelized into a density grid weighted by opacity, marching cubes at half the occupied voxels' mean density, the largest
component kept, normals fixed outward, written through trimesh.
"""

from __future__ import annotations

import hmac
import http.server
import json
import os
import socket
import sys
import re
import traceback
import urllib.parse

BOUND = 9  # the loopback port the canary must fail to connect to

#: A build folder's and a member's names (the container scripts' checks/folders.py; this server runs on the host,
#: outside the image those scripts are in, so the two lines are restated here).
BUILD = re.compile(r"^build-[1-9][0-9]*$")
MEMBER = re.compile(r"^[a-z][a-z0-9-]{0,31}$")


def out_refusal(out: str) -> str | None:
    """Why ``out`` is not a candidate folder ``…/build-<n>/candidates/<member>``, or None (R16: a write path is the
    model's argument, and only publish writes the channel root, where reply_with_files returns a file from)."""
    parts = os.path.normpath(out).split(os.sep)
    if len(parts) < 3 or not MEMBER.match(parts[-1]) or parts[-2] != "candidates" or not BUILD.match(parts[-3]):
        return f"{out} is not a candidate folder /channel/build-<n>/candidates/<member>/"
    return None


def as_agent_sees(text: str, call_dir: str) -> str:
    """``text`` with the call folder's ``in/`` and ``out/`` prefixes taken off, so a path in it reads as the agent's
    own ``/channel/…`` (B6: the daemon maps each path argument into ``<dir>/in/`` or ``<dir>/out/``). A refusal
    or an error the agent reads never names the daemon's host folder, which does not exist in its world."""
    if not call_dir:
        return text
    base = os.path.normpath(call_dir)
    for side in ("out", "in"):
        text = text.replace(os.path.join(base, side) + "/", "/").replace(os.path.join(base, side), "/")
    return text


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


class Generator:
    """The mesh-splat generate: the pipeline loaded once, the conversion deterministic."""

    def __init__(self, model_folder: str):
        self.folder = model_folder
        self.pipe = None

    def _load(self):
        if self.pipe is not None:
            return self.pipe
        import sys

        # The pack's pinned copy of the upstream inference code (P4's pin) is vendored beside this
        # script: python/mesh/triposplat/ with triposplat.py and model.py at the pinned commit.
        vendor = os.path.join(os.path.dirname(os.path.abspath(__file__)), "triposplat")
        if vendor not in sys.path:
            sys.path.insert(0, vendor)
        from triposplat import TripoSplatPipeline

        self.pipe = TripoSplatPipeline(
            ckpt_path=os.path.join(self.folder, "diffusion_models", "triposplat_fp16.safetensors"),
            decoder_path=os.path.join(self.folder, "vae", "triposplat_vae_decoder_fp16.safetensors"),
            dinov3_path=os.path.join(self.folder, "clip_vision", "dino_v3_vit_h.safetensors"),
            flux2_vae_encoder_path=os.path.join(self.folder, "vae", "flux2-vae.safetensors"),
            rmbg_path=os.path.join(self.folder, "background_removal", "birefnet.safetensors"),
            device="mps",
        )
        return self.pipe

    def generate(self, image_path: str, out_dir: str) -> str:
        """One generation + conversion; the stdout summary lines, or an exception the caller reports."""
        pipe = self._load()
        gaussian, _prepared = pipe.run(reference_image(image_path), num_gaussians=131072, steps=20)
        return convert_splats_to_glb(gaussian, os.path.join(out_dir, "mesh.glb"))


#: EXIF's Orientation tag, and the values that turn the stored pixels a quarter turn (their sides swap upright).
ORIENTATION = 0x0112
QUARTER_TURNS = (5, 6, 7, 8)


def reference_image(path: str):
    """The image at ``path`` as it is shown, its EXIF orientation applied (``ImageOps.exif_transpose``): a phone's
    JPEG stores its pixels sideways and says so in its Orientation tag, and the pipeline reads the stored pixels
    alone, so without this the model saw the object on its side (code review R11-RELIABILITY-006)."""
    from PIL import Image, ImageOps

    with Image.open(path) as image:
        upright = ImageOps.exif_transpose(image)
        upright.load()
        return upright


def density_grid(xyz, opacity, res: int, pad: int):
    """The splats' density grid over the cube [-0.5, 0.5]³ (P4): ``res`` cells a side plus ``pad`` each way, each
    centre's cell given its opacity and its 26 neighbours that opacity halved per axis stepped (a face neighbour
    0.5, an edge 0.25, a corner 0.125). The weight is the opacity alone: the splat's extent was read and clipped
    to at least one cell, which every neighbour already is, so it never changed the grid (the code review cr3 R3
    found it dead and it is gone; P4's measured conversion is unchanged)."""
    import numpy as np

    lo, hi = -0.5, 0.5
    cell = (hi - lo) / res
    grid = np.zeros((res + 2 * pad, res + 2 * pad, res + 2 * pad), dtype=np.float32)
    indices = np.clip(((xyz - lo) / cell).astype(int), 0, res - 1) + pad
    for dx, dy, dz in [(a, b, c) for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1)]:
        weight = {0: 1.0, 1: 0.5, 2: 0.25, 3: 0.125}[abs(dx) + abs(dy) + abs(dz)]
        np.add.at(
            grid,
            (indices[:, 0] + dx, indices[:, 1] + dy, indices[:, 2] + dz),
            (opacity * weight).astype(np.float32),
        )
    return grid


#: The reference image's sides at most this many to one: the pipeline scales the shorter side to 1,024 pixels,
#: so a thin image would be scaled to an unbounded width (a 4,096×2 PNG to 2,097,152×1,024, 8 GiB in RGBA).
MAX_ASPECT = 16


def image_refusal(path: str) -> str | None:
    """Why the image at ``path`` is not one the generate may scale, or None: one Pillow cannot identify, or
    sides more than ``MAX_ASPECT`` to one, measured upright — its EXIF orientation applied, as ``reference_image``
    gives it to the model. Reads the header only, never the pixels."""
    from PIL import Image

    try:
        with Image.open(path) as image:
            width, height = image.size
            if image.getexif().get(ORIENTATION) in QUARTER_TURNS:
                width, height = height, width
    except Exception as error:  # an unreadable upload is the caller's refusal, named, never a crash
        return f"{path} is not an image the server reads: {type(error).__name__}"
    if max(width, height) > MAX_ASPECT * max(1, min(width, height)):
        return f"{path} is {width}×{height}, its sides more than {MAX_ASPECT} to 1"
    return None


def convert_splats_to_glb(gaussian, glb_path: str) -> str:
    """The deterministic splat-to-mesh conversion (P4): density grid, marching cubes, largest component."""
    import numpy as np
    import trimesh
    from skimage import measure

    xyz = gaussian.get_xyz.detach().float().cpu().numpy()
    opacity = gaussian.get_opacity.detach().float().cpu().numpy()[:, 0]

    res, pad, lo = 192, 4, -0.5
    cell = 1.0 / res
    grid = density_grid(xyz, opacity, res=res, pad=pad)
    occupied = grid[grid > 0]
    threshold = float(occupied.mean() * 0.5)
    verts, faces, _normals, _values = measure.marching_cubes(
        (grid > threshold).astype(np.float32), level=0.5, spacing=(cell, cell, cell)
    )
    verts = verts + (lo - pad * cell)
    mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    components = mesh.split(only_watertight=False)
    components.sort(key=lambda m: -len(m.faces))
    mesh = components[0]
    mesh.merge_vertices()
    trimesh.repair.fill_holes(mesh)
    trimesh.repair.fix_normals(mesh)
    mesh.export(glb_path)
    return f"mesh.glb: {len(mesh.faces)} triangles from {len(xyz)} splats"


class Handler(http.server.BaseHTTPRequestHandler):
    """One request at a time; the key checked before anything else (B6)."""

    server_version = "asha-mesh/0.1"

    def log_message(self, format: str, *args) -> None:  # noqa: A002 - the stdlib's signature
        pass  # the daemon relays stderr as module.stderr; access lines are noise

    def _key_ok(self) -> bool:
        given = self.headers.get("X-Asha-Key", "")
        return hmac.compare_digest(given, self.server.key)  # type: ignore[attr-defined]

    def do_GET(self) -> None:  # noqa: N802 - the stdlib's name
        if not self._key_ok():
            self._answer(401, {"error": "bad key"})
            return
        if urllib.parse.urlparse(self.path).path != "/health":
            self._answer(404, {"error": "not found"})
            return
        self._answer(200, {"ok": True, "sandboxed": True})

    def do_POST(self) -> None:  # noqa: N802 - the stdlib's name
        if not self._key_ok():
            self._answer(401, {"error": "bad key"})
            return
        length = int(self.headers.get("content-length", 0))
        try:
            body = json.loads(self.rfile.read(length))
            command = body["command"]
            args = body["args"]
        except (ValueError, KeyError, TypeError):
            self._answer(400, {"error": "the body must be {command, args}"})
            return
        if command != "mesh_gen_splat":
            self._answer(400, {"error": f"unknown command {command!r}"})
            return
        call_dir = str(body.get("dir") or "")
        image, out = args.get("image", ""), args.get("out", "")
        if not image or not out:
            self._answer(400, {"error": "mesh_gen_splat needs image and out"})
            return
        refused = out_refusal(out)
        if refused is not None:
            self._answer(200, {"exit_code": 1, "stdout": as_agent_sees(f"invalid: out: {refused}\n", call_dir), "stderr": ""})
            return
        refused = image_refusal(image)
        if refused is not None:
            self._answer(200, {"exit_code": 1, "stdout": as_agent_sees(f"invalid: image: {refused}\n", call_dir), "stderr": ""})
            return
        try:
            os.makedirs(out, exist_ok=True)
            lines = self.server.generate(image, out)  # type: ignore[attr-defined]
            self._answer(200, {"exit_code": 0, "stdout": as_agent_sees(lines + "\n", call_dir), "stderr": ""})
        except Exception as error:  # the modeler fixes and reruns: the failure is its candidate's
            # The traceback to this server's own stderr, which the daemon logs line by line (`module.stderr`), so an
            # out-of-memory, a missing weight or a broken import is recorded; and the one-line cause as the result's
            # stdout too, whose last line is the member's `FAILED:` answer (R14) — empty until code review cr3 round 6.
            traceback.print_exc(file=sys.stderr)
            line = as_agent_sees(f"{type(error).__name__}: {error}", call_dir)
            self._answer(200, {"exit_code": 1, "stdout": line + "\n", "stderr": line})

    def _answer(self, status: int, body: dict) -> None:
        blob = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)


def main(argv: list[str]) -> int:
    why = not_sandboxed()
    if why is not None:
        print(f"not sandboxed: {why}", file=sys.stderr)
        return 3
    key_file = None
    models: dict[str, str] = {}
    args = list(argv)
    while args:
        flag = args.pop(0)
        if flag == "--key-file":
            key_file = args.pop(0)
        elif flag.startswith("--model "):
            # One argv element "--model id=folder" — B7's launch passes each model as one element.
            name, _, folder = flag[len("--model ") :].partition("=")
            models[name] = folder
        elif flag == "--model":
            spec = args.pop(0) if args else ""
            name, _, folder = spec.partition("=")
            models[name] = folder
        else:
            print(f"unknown argument {flag}", file=sys.stderr)
            return 2
    if key_file is None or not models:
        print("usage: serve.py --key-file <path> --model <id>=<folder> …", file=sys.stderr)
        return 2
    with open(key_file, "r", encoding="utf-8") as handle:
        key = handle.read().strip()

    socket_path = os.path.join(os.environ.get("HOME", ""), "python.sock")
    if os.path.exists(socket_path):
        os.unlink(socket_path)

    import socketserver

    class UnixServer(socketserver.UnixStreamServer):
        daemon_threads = True

    generator = Generator(models[next(iter(sorted(models)))])
    root = UnixServer(socket_path, Handler)
    root.key = key  # type: ignore[attr-defined]
    root.generate = generator.generate  # type: ignore[attr-defined]
    os.chmod(socket_path, 0o600)
    print(f"serving on {socket_path} for {', '.join(sorted(models))}", flush=True)
    try:
        root.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        root.server_close()
        if os.path.exists(socket_path):
            os.unlink(socket_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
