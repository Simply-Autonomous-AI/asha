"""The Image Generation suite pack's stand-in for the image server (docs/plans/archive/text-to-image.md R9, image-generation R16).

``python -I -B fixture.py generate <prompt> <aspect> <seed> <out> <name> <pipeline>`` and
``python -I -B fixture.py edit <image> <instruction> <seed> <out> <name> <pipeline>``, each then with any of
``--request <text>``, ``--case <case>`` and ``--base <build>`` (image-generation R29), an edit first with
``--aspect <shape>`` (film-crew decision 119) — the argument order is the
commands' schema order (src/daemon/modules/arguments.ts), an optional argument after its option. Standard library
only: it copies ``fixture.png`` (1024x1024) to ``<out>/<name>.png`` and ``fixture-preview.png`` (512x512) to
``<out>/<name>-preview.png``, writes ``<out>/<name>.json`` with exactly the fields the real engine's record holds, in
its order (``modules/image_generation/python/images/engine.py`` ``run``, image-generation R10) — ``pipeline`` the rung
it was given, ``models`` [] (a container environment loads no catalogue model), and ``request``, ``case`` and ``base``
last when given — and prints the real engine's last line, ``GENERATED 1024x1024 0s`` or ``EDITED 1024x1024 0s``.

It runs any of its ladders' four rungs (``module.json``), the crew's below: ``fixture-big`` never fits the ``imagesfx`` container's 1 GiB,
so the daemon refuses it before this script runs (image-generation R5); a pipeline not of the command's ladder is
refused (exit 2), as the engine refuses one. Like the engine, it refuses a name whose file is already in its out
folder (exit 2) — a guard within one call only, since the daemon gives each call a fresh write folder, so never
overwriting an earlier build is the caller's (the director's, R5) — and an edit whose image is not a PNG or a JPEG it
recognises (by its first bytes) is refused (exit 2). The gate's suite runs the whole team on this script, so no gate
run loads an image model (R9, R12).

**The film crew's rungs and crops** (docs/plans/archive/film-crew.md R17a, R24, R52; its decisions 59 and 64). Each ladder
also holds, first and with a benchmark slower than any other, the one rung the crew names — ``hidream-i1-full`` for
``generate`` and ``qwen-image-edit-2511-lightning`` for ``edit``. To the image director it is a rung like any other, as
those two are in the reference's ladders: first, it leaves every path the image suite's scenarios take unchanged, and
is reached only by another model or a faster redo from ``fixture-small``, or with both fixture rungs refused — and
then its copy is still the asked shape's, or the input's, the square for the image team's square builds. On those
rungs the copy holds the film's shape: ``generate``
copies ``fixture-<aspect>.png`` (1248x832 landscape, 832x1248 portrait; ``fixture.png`` square) and its preview, and
``edit`` the one of its input's shape (a PNG's IHDR, a JPEG's frame header). An ``edit`` given ``--aspect`` copies
that shape's image on any rung, as the engine pads its input to the shape before it samples, and its record says the
aspect after its source, as the engine's does. ``python -I -B fixture.py crops <image>
<figures> <out> <name> cpu`` stands in for the pack's model-free ``crops``: it checks the figures as ``crops.py`` does,
copies ``fixture-crop.jpg`` as ``<name>f<i>.jpg`` for each and writes ``<name>-crops.json`` with the manifest the real
command computes for the image's size (``crop_box``, ``scaled_size``), each crop's bytes and sha256 the copy's; its
last line ``CROPPED <n>``. A JPEG's size is its first frame header's, read without its EXIF orientation and without
skipping fill bytes before a marker, which the engine's read applies; the suite's JPEGs carry neither.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import struct
import sys
from typing import Any

CHECKS = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(CHECKS, "fixture.png")
FIXTURE_PREVIEW = os.path.join(CHECKS, "fixture-preview.png")
#: Each command's rungs and their steps, as module.json's ladders declare them (image-generation R16).
LADDERS = {
    "generate": {"hidream-i1-full": 50, "fixture-small": 2, "fixture-default": 4, "fixture-big": 8},
    "edit": {"qwen-image-edit-2511-lightning": 4, "fixture-small": 2, "fixture-default": 4, "fixture-big": 8},
}
#: The rung the film crew names for each command (film-crew R24), whose copies hold the film's shape.
CREW_RUNGS = {"generate": "hidream-i1-full", "edit": "qwen-image-edit-2511-lightning"}
#: The committed image of each shape and its preview.
SHAPES = {"landscape": ("fixture-landscape.png", "fixture-landscape-preview.png"),
          "portrait": ("fixture-portrait.png", "fixture-portrait-preview.png"),
          "square": ("fixture.png", "fixture-preview.png")}
#: crops.py's constants and its figure pattern (modules/image_generation/python/images/crops.py).
LONG_SIDE, MAX_FIGURES, SCALE = 768, 5, 1000
FIGURE = re.compile(r"^(person|animal) f01 (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4})$")
#: A JPEG's frame headers (ITU T.81, B.1.1.3: SOF0 to SOF15 but DHT, JPG and DAC), which carry its size.
JPEG_FRAMES = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
#: The record's optional fields, each from its option, in the schema's order and the engine's (image-generation R29).
OPTIONS = {"--aspect": "aspect", "--request": "request", "--case": "case", "--base": "base",
           "--correction": "correction"}
#: A JPEG's start: the SOI marker and the first segment's marker byte (ITU T.81, B.1.1.3).
JPEG_START = b"\xff\xd8\xff"


class Refused(Exception):
    """A call the fixture refuses, as the engine does: said on stderr, exit 2."""


def png_size(path: str) -> tuple[int, int]:
    """A PNG's width and height from its IHDR chunk, or Refused naming the file."""
    with open(path, "rb") as handle:
        head = handle.read(24)
    if len(head) < 24 or head[:8] != PNG_SIGNATURE or head[12:16] != b"IHDR":
        raise Refused(f"{path} is not a readable image: not a PNG")
    width, height = struct.unpack(">II", head[16:24])
    return width, height


def jpeg_size(path: str) -> tuple[int, int]:
    """A JPEG's width and height from its first frame header, walking its marker segments; Refused when none is
    found."""
    with open(path, "rb") as handle:
        data = handle.read()
    at = 2
    while at + 9 <= len(data) and data[at] == 0xFF:
        marker, length = data[at + 1], struct.unpack(">H", data[at + 2:at + 4])[0]
        if marker in JPEG_FRAMES:
            height, width = struct.unpack(">HH", data[at + 5:at + 9])
            return width, height
        at += 2 + length
    raise Refused(f"{path} is not a readable image: no JPEG frame header")


def image_size(path: str) -> tuple[int, int]:
    """An input's width and height: a PNG's, else a JPEG's (check_input passed it first)."""
    with open(path, "rb") as handle:
        head = handle.read(3)
    return jpeg_size(path) if head == JPEG_START else png_size(path)


def shape_of(width: int, height: int) -> str:
    return "landscape" if width > height else "portrait" if width < height else "square"


def channel_path(path: str) -> str:
    """An input's channel path for a record, as engine.py's `source_of` gives it: the daemon copies `/channel/<p>` to
    `<call>/in/channel/<p>`; a path given otherwise, as given."""
    at = path.rfind("/in/channel/")
    return path if at == -1 else path[at + len("/in"):]


def parse_figures(text: str) -> list[dict]:
    """crops.py's `parse_figures`, refusing as the engine does."""
    parts = text.split("; ")
    if not 1 <= len(parts) <= MAX_FIGURES:
        raise Refused(f"figures {text!r}: 1 to {MAX_FIGURES} figures joined by '; '")
    figures = []
    for part in parts:
        m = FIGURE.match(part)
        if m is None:
            raise Refused(f"figure {part!r} is not '<person|animal> f01 <x0> <y0> <x1> <y1>': crops cuts one "
                          "image, its still f01")
        box = [int(v) for v in m.group(2, 3, 4, 5)]
        if any(v > SCALE for v in box) or box[0] >= box[2] or box[1] >= box[3]:
            raise Refused(f"figure {part!r}: its box must lie in 0 to {SCALE} with x0 < x1 and y0 < y1")
        figures.append({"kind": m.group(1), "box": box})
    return figures


def crops(argv: list[str]) -> str:
    """crops' stand-in: the real manifest for the image's size, each crop a copy of fixture-crop.jpg."""
    if len(argv) != 6:
        raise Refused("usage: fixture.py crops <image> <figures> <out> <name> cpu")
    _, image, text, out, name, pipeline = argv
    if pipeline != "cpu":
        raise Refused(f"unknown pipeline {pipeline} for crops; its pipelines: cpu")
    figures = parse_figures(text)
    files = [os.path.join(out, f"{name}-crops.json")] + [os.path.join(out, f"{name}f{i}.jpg")
                                                         for i in range(1, len(figures) + 1)]
    for path in files:
        if os.path.exists(path):
            raise Refused(f"{path} exists: the stand-in never replaces a file in its call's out folder")
    check_input(image, "crops")
    width, height = image_size(image)
    crop = os.path.join(CHECKS, "fixture-crop.jpg")
    with open(crop, "rb") as handle:
        data = handle.read()
    entries = []
    for n, (figure, file) in enumerate(zip(figures, files[1:]), start=1):
        b = figure["box"]
        x0, y0 = b[0] * width // SCALE, b[1] * height // SCALE
        x1, y1 = -(-b[2] * width // SCALE), -(-b[3] * height // SCALE)
        w, h = x1 - x0, y1 - y0
        size = [LONG_SIDE, max(1, round(h * LONG_SIDE / w))] if w >= h else [max(1, round(w * LONG_SIDE / h)),
                                                                             LONG_SIDE]
        shutil.copyfile(crop, file)
        entries.append({"n": n, "kind": figure["kind"], "box": b, "crop": [x0, y0, x1, y1], "size": size,
                        "image": os.path.basename(file), "bytes": len(data),
                        "sha256": hashlib.sha256(data).hexdigest()})
    manifest = {"image": channel_path(image), "width": width, "height": height, "figures": entries}
    with open(files[0], "w", encoding="utf-8") as handle:
        handle.write(json.dumps(manifest, indent=2) + "\n")
    return f"CROPPED {len(entries)}"


def check_input(path: str, verb: str = "edit") -> None:
    """An edit's or a crop's input: a PNG with its IHDR or a JPEG by its first three bytes (R10), else Refused naming
    the file and the command that reads it."""
    try:
        with open(path, "rb") as handle:
            head = handle.read(24)
    except OSError as e:
        raise Refused(f"{path} is not a readable image: {e}") from None
    if head.startswith(JPEG_START):
        return
    if head.startswith(PNG_SIGNATURE) and head[12:16] == b"IHDR":
        return
    raise Refused(f"{path} is not a readable image: {verb} reads a PNG or a JPEG")


def options(argv: list[str]) -> dict[str, Any]:
    """The optional arguments after the seven positional ones: ``--<option> <value>`` pairs, each option at most once
    and in the schema's order, else Refused."""
    if len(argv) % 2 != 0:
        raise Refused(f"an option without its value: {' '.join(argv)}")
    pairs = [(argv[i], argv[i + 1]) for i in range(0, len(argv), 2)]
    order = list(OPTIONS)
    if any(option not in OPTIONS for option, _ in pairs):
        named = ", ".join(option for option, _ in pairs)
        raise Refused(f"unknown option among {named}; the options: {', '.join(order)}")
    ranks = [order.index(option) for option, _ in pairs]
    if ranks != sorted(set(ranks)):
        raise Refused(f"the options are out of the schema's order or given twice: {', '.join(o for o, _ in pairs)}")
    given: dict[str, Any] = {OPTIONS[option]: value for option, value in pairs}
    if "correction" in given:
        # A correction's facts are written as the object they are, as the engine writes them (R37 (c)).
        try:
            given["correction"] = json.loads(given["correction"])
        except ValueError:
            given["correction"] = None
        if not isinstance(given["correction"], dict):
            raise Refused(f"--correction {dict(pairs)['--correction']}: not one JSON object")
    return given


def run(argv: list[str]) -> str:
    if argv[:1] == ["crops"]:
        return crops(argv)
    if len(argv) < 7 or argv[0] not in LADDERS:
        raise Refused("usage: fixture.py generate <prompt> <aspect> <seed> <out> <name> <pipeline> | "
                      "edit <image> <instruction> <seed> <out> <name> <pipeline>, "
                      "then [--aspect <shape>] (an edit) [--request <text>] [--case <case>] [--base <build>] "
                      "[--correction <json>] | "
                      "crops <image> <figures> <out> <name> cpu")
    command, first, second, seed_text, out, name, pipeline = argv[:7]
    given = options(argv[7:])
    aspect = given.pop("aspect", None)
    if aspect is not None and (command != "edit" or aspect not in SHAPES):
        raise Refused(f"--aspect {aspect}: only an edit takes it, one of {', '.join(SHAPES)}")
    steps = LADDERS[command].get(pipeline)
    if steps is None:
        raise Refused(f"unknown pipeline {pipeline} for {command}; its pipelines: {', '.join(LADDERS[command])}")
    seed = int(seed_text)
    files = [os.path.join(out, f"{name}{suffix}") for suffix in (".png", "-preview.png", ".json")]
    for path in files:
        if os.path.exists(path):
            raise Refused(f"{path} exists: the stand-in never replaces a file in its call's out folder; "
                          "a fresh name for each build is the caller's to choose")
    if command == "edit":
        check_input(first)
    image, preview = FIXTURE, FIXTURE_PREVIEW
    if aspect is not None:
        image, preview = (os.path.join(CHECKS, f) for f in SHAPES[aspect])
    elif pipeline == CREW_RUNGS[command]:
        shape = second if command == "generate" else shape_of(*image_size(first))
        image, preview = (os.path.join(CHECKS, f) for f in SHAPES[shape])
    width, height = png_size(image)
    shutil.copyfile(image, files[0])
    shutil.copyfile(preview, files[1])
    with open(image, "rb") as handle:
        digest = hashlib.sha256(handle.read()).hexdigest()
    context = {"prompt": first, "aspect": second} if command == "generate" else {"instruction": second, "source": first}
    if aspect is not None:
        context["aspect"] = aspect
    record = {
        "command": command,
        "pipeline": pipeline,
        "models": [],
        **context,
        "seed": seed,
        "steps": steps,
        "guidance": {},
        "sampled": {"width": width, "height": height},
        "duration_s": 0.0,
        "image_sha256": digest,
        **given,
    }
    with open(files[2], "w", encoding="utf-8") as handle:
        handle.write(json.dumps(record, indent=2) + "\n")
    verb = "GENERATED" if command == "generate" else "EDITED"
    return f"{verb} {width}x{height} 0s"


def main(argv: list[str]) -> int:
    try:
        print(run(argv), flush=True)
    except Refused as e:
        print(str(e), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
