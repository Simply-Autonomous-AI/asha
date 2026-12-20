"""The image_generation pack's three commands: two over its pipeline ladders (docs/plans/archive/text-to-image.md R5,
docs/plans/archive/image-generation.md R10) and one model-free (docs/plans/archive/film-crew.md R17a).

`generate` and `edit` each name a rung of their ladder in the `pipeline` argument; the rung's module, in
pipelines/, loads it and samples. This file holds what every rung shares: the one resident pipeline (`Current`), the
checks before a call runs (the rung, its models, the out folder, an edit's input), and the three files a call writes
directly in `out` — `<name>.png` at the pipeline's own sampled size, `<name>-preview.png` with its long side 512 px, and
`<name>.json`, the call's record — and the last stdout line, `GENERATED <W>x<H> <s>s` or `EDITED <W>x<H> <s>s`. An
`edit` given an `aspect` pads its input to that shape first, centred on its border's colour (film-crew decision 119),
and its record says the aspect.

`crops` names its one rung, `cpu` (the daemon's ladder rule: in an environment where one command has a ladder, every
command has one), loads nothing and leaves the resident pipeline as it is: it cuts each located figure out of one
image (crops.py) and writes `<name>f<i>.jpg` for each and `<name>-crops.json`; its last line is `CROPPED <n>`.
"""

from __future__ import annotations

import os

# The sandbox has no network and the server is launched with PATH, TMPDIR and PYTHONNOUSERSITE only
# (src/daemon/python/server.ts): a from_pretrained that asks the hub first would wait for its socket
# timeout. Set before transformers or huggingface_hub is imported anywhere in the process (R3).
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"

import gc  # noqa: E402
import hashlib  # noqa: E402
import io  # noqa: E402
import json  # noqa: E402
import sys  # noqa: E402
import time  # noqa: E402
from pathlib import Path  # noqa: E402
from types import ModuleType  # noqa: E402
from typing import Any, Callable  # noqa: E402

import crops  # noqa: E402
import pipelines  # noqa: E402

PREVIEW_SIDE = 512
PREVIEW_MAX_BYTES = 1_000_000
#: The most pixels an edit's input reaches a pipeline with (R10): 36 megapixels. A larger one is scaled down to fit, its
#: shape kept, never refused (the owner, 2026-12-07: "it should not have any such limit. Some phones take photos at up
#: to 200 MBs."); a pipeline samples about a megapixel, so nothing it sees is lost. `crops` still refuses one: its boxes
#: are in the image's own pixels.
MAX_INPUT_PIXELS = 36_000_000
#: The most pixels a picture may name and still be decoded: 268,435,456 (16,384 squared), past the largest phone camera's
#: 200 MP. It stands in for Pillow's own decompression-bomb guard (178,956,970 pixels, which would refuse that photo),
#: and past it the picture is refused in plain words: a resource bound, not a size the person picked. A PNG has no
#: reduced decode, so one this large is held whole for a moment before it is scaled: at most 1 GiB (four bytes a pixel)
#: beside the rung's own memory, which its peakGiB does not count.
MAX_DECODE_PIXELS = 268_435_456
#: The formats an edit reads (R10), as Pillow names them.
INPUT_FORMATS = ("PNG", "JPEG")
COMMANDS = ("generate", "edit", "crops")
#: The shapes an edit's input may be padded to (`aspect`, docs/plans/archive/film-crew.md decision 119), as the width and height
#: ratios of the pack's sizes (pipelines/common.py ASPECTS_16: 1248x832 is 3:2), compared in whole numbers.
PAD_SHAPES: dict[str, tuple[int, int]] = {"square": (1, 1), "portrait": (2, 3), "landscape": (3, 2)}
#: The commands that load no model, each with its one rung (module.json's ladders).
MODEL_FREE: dict[str, tuple[str, ...]] = {"crops": ("cpu",)}


class Refused(Exception):
    """A call this command will not run: one line on stderr, exit 2."""


def mps_empty_cache() -> None:
    """Metal's cached allocations returned to the system, after a pipeline is dropped."""
    import torch

    torch.mps.empty_cache()


class Current:
    """The one pipeline the server holds (R10): at most one rung resident, so a rung's peak is the process's.

    `get(module)` returns the resident pipeline when `module` shares its `load` (HiDream-O1's generate and edit rungs
    do), and otherwise drops the resident one — its last reference deleted, `gc.collect()`, then Metal's cache emptied —
    writes `images server: unloaded <a>, loading <b>` to stderr, and loads `module` from its own folders alone.
    `empty_cache` is injected for the unit tests, which have no torch.
    """

    def __init__(self, dirs: dict[str, Path], empty_cache: Callable[[], None] = mps_empty_cache) -> None:
        self.dirs = dirs
        self._empty_cache = empty_cache
        self._pipe: Any = None
        self._load: Callable[..., Any] | None = None
        self._name = ""

    def missing(self, module: ModuleType) -> list[str]:
        """The catalogue entries `module` loads that this server was not given (a machine skips the rungs it cannot
        hold, so the daemon passes only the fitting rungs' folders, image-generation R6)."""
        return [i for i in module.MODEL_IDS if i not in self.dirs]

    def get(self, module: ModuleType) -> Any:
        if self._pipe is not None and self._load is module.load:
            return self._pipe
        if self._pipe is not None:
            unloaded = self._name
            self.drop()
            print(f"images server: unloaded {unloaded}, loading {module.PIPELINE}", file=sys.stderr, flush=True)
        pipe = module.load({i: self.dirs[i] for i in module.MODEL_IDS})
        self._pipe, self._load, self._name = pipe, module.load, module.PIPELINE
        return pipe

    def drop(self) -> None:
        pipe, self._pipe, self._load, self._name = self._pipe, None, None, ""
        del pipe
        gc.collect()
        self._empty_cache()


def rung(command: str, args: dict[str, Any]) -> ModuleType:
    """The rung module the call's `pipeline` names, refused when it names none, an unknown one, or another command's."""
    if command not in COMMANDS:
        raise Refused(f"unknown command {command}")
    name = args.get("pipeline")
    if not isinstance(name, str):
        raise Refused(f"{command} names no pipeline; its pipelines: {', '.join(pipelines.REGISTRY[command])}")
    module = pipelines.REGISTRY[command].get(name)
    if module is None:
        other = next((c for c in pipelines.REGISTRY if name in pipelines.REGISTRY[c]), None)
        if other is not None:
            raise Refused(f"pipeline {name} is {other}'s, not {command}'s")
        raise Refused(f"unknown pipeline {name} for {command}; its pipelines: {', '.join(pipelines.REGISTRY[command])}")
    return module


def model_free_rung(command: str, args: dict[str, Any]) -> str:
    """The one rung a model-free command names, refused when `pipeline` names none or anything else."""
    rungs = MODEL_FREE[command]
    name = args.get("pipeline")
    if not isinstance(name, str):
        raise Refused(f"{command} names no pipeline; its pipelines: {', '.join(rungs)}")
    if name not in rungs:
        raise Refused(f"unknown pipeline {name} for {command}; its pipelines: {', '.join(rungs)}")
    return name


def scaled_size(width: int, height: int) -> tuple[int, int]:
    """The size a `width` x `height` picture is scaled down to so that it holds at most MAX_INPUT_PIXELS, its shape
    kept: each side times the square root of the share, rounded down, and at least 1."""
    share = (MAX_INPUT_PIXELS / (width * height)) ** 0.5
    return max(1, int(width * share)), max(1, int(height * share))


def read_input(path: Path, command: str = "edit") -> Any:
    """An edit's input as the pipelines take it (R10), and the image `crops` cuts: a PNG or a JPEG, its EXIF orientation
    applied, converted to RGB (an alpha channel dropped). An edit's of more than MAX_INPUT_PIXELS is scaled down to
    them, a JPEG decoded at the smallest of its own reduced sizes that still covers them, and the scaling said on
    stderr; `crops` reads at most MAX_INPUT_PIXELS. Anything else is refused in one line naming `command`."""
    from PIL import Image, ImageOps

    # Pillow's own guard would refuse a 200 MP photo at open: MAX_DECODE_PIXELS, checked below, is this reader's.
    Image.MAX_IMAGE_PIXELS = None
    try:
        image = Image.open(path)
    except OSError as e:
        raise Refused(f"{path} is not a readable image: {e}") from None
    with image:
        if image.format not in INPUT_FORMATS:
            raise Refused(f"{path} is a {image.format} image: {command} reads a PNG or a JPEG")
        width, height = image.size
        if width * height > MAX_DECODE_PIXELS:
            raise Refused(f"{path} is {width}x{height}, {width * height:,} pixels: more than the "
                          f"{MAX_DECODE_PIXELS:,} this server decodes")
        over = width * height > MAX_INPUT_PIXELS
        if over and command != "edit":
            raise Refused(f"{path} is {width}x{height}, {width * height:,} pixels: {command} reads at most "
                          f"{MAX_INPUT_PIXELS:,}")
        target = scaled_size(width, height) if over else (width, height)
        if over and image.format == "JPEG":
            image.draft("RGB", target)
        try:
            image.load()
        except OSError as e:
            raise Refused(f"{path} is not a readable image: {e}") from None
        if over:
            image.thumbnail(target, Image.Resampling.LANCZOS)
            print(f"images server: {path.name} is {width}x{height}, scaled to {image.width}x{image.height} for "
                  f"{command}", file=sys.stderr, flush=True)
        return ImageOps.exif_transpose(image).convert("RGB")


def pad_aspect(args: dict[str, Any]) -> str | None:
    """An edit's `aspect`, the shape its input is padded to before the pipeline runs; None when the call gives none.
    One of PAD_SHAPES' or refused, before anything loads."""
    aspect = args.get("aspect")
    if aspect is None:
        return None
    if aspect not in PAD_SHAPES:
        raise Refused(f"aspect {aspect} is none of {', '.join(PAD_SHAPES)}: an edit pads its input to one of them")
    return str(aspect)


def border_colour(image: Any) -> tuple[int, ...]:
    """The median of each channel over the image's outermost row and column of pixels on every side: the plain
    background a sheet image is drawn on (film-crew R11's `plain light grey background`)."""
    from PIL import Image, ImageStat

    width, height = image.size
    ring = Image.new("L", image.size, 255)
    if width > 2 and height > 2:
        ring.paste(0, (1, 1, width - 1, height - 1))
    return tuple(int(v) for v in ImageStat.Stat(image, ring).median)


def padded(image: Any, aspect: str) -> Any:
    """`image` centred on a canvas of `aspect`'s shape (docs/plans/archive/film-crew.md decision 119), widened at both sides or
    heightened at top and bottom, never cut or scaled, the canvas its border's colour. An edit samples at its input's
    shape, so a character's portrait sheet image edited into a landscape frame of the film is first pillarboxed, its
    whole figure kept. An image already of that shape is returned as it is."""
    from PIL import Image

    across, down = PAD_SHAPES[aspect]
    width, height = image.size
    if width * down == height * across:
        return image
    if width * down < height * across:
        size = (-(-height * across // down), height)
    else:
        size = (width, -(-width * down // across))
    canvas = Image.new("RGB", size, border_colour(image))
    canvas.paste(image, ((size[0] - width) // 2, (size[1] - height) // 2))
    return canvas


def source_of(image: Path, call_dir: Path | None) -> str:
    """The edit input's channel path for the record: the daemon copies `/channel/<p>` to `<call>/in/channel/<p>`, so
    the path under `in/` is the channel's. Without a call folder (a direct run) the path is recorded as given."""
    if call_dir is None:
        return str(image)
    try:
        return "/" + image.relative_to(call_dir / "in").as_posix()
    except ValueError:
        raise Refused(f"{image} is not in the call's in/ folder {call_dir / 'in'}") from None


def absent(out: Path, names: list[str]) -> list[Path]:
    """The files `names` in `out`, made first if it does not exist; refused if any of them exists (R5)."""
    out.mkdir(parents=True, exist_ok=True)
    files = [out / n for n in names]
    for f in files:
        if f.exists():
            raise Refused(f"{f} exists: the engine never replaces a file in its call's out folder; "
                          "a fresh name for each build is the caller's to choose")
    return files


def outputs(out: Path, name: str) -> tuple[Path, Path, Path]:
    """The three files a call writes in `out`, made first if it does not exist, refused if any file exists (R5).

    The daemon makes only the call folder's ``out/``, not the write path under it (``out/channel``), so the engine
    makes it before it samples. The refusal guards only this call's own folder, which the daemon makes fresh and
    empty for each call: it never sees the channel's earlier builds, so not overwriting one of those is the caller's
    job — the director's first free ``b<n>`` (docs/plans/archive/text-to-image.md R5).
    """
    image, preview, record = absent(out, [f"{name}.png", f"{name}-preview.png", f"{name}.json"])
    return image, preview, record


def crops_call(args: dict[str, Any], call_dir: Path | None) -> int:
    """`crops` (film-crew R17a): each located figure cut from `image` at its full size, written as `<name>f<i>.jpg`
    with `<name>-crops.json` — the image's channel path and size, and each figure's number, kind, box, crop, size,
    file, bytes and sha256. Every refusal — the rung, the figures, the image, an existing output, a crop over the
    gateway's bound — comes before a file is written. Returns the figures cut."""
    model_free_rung("crops", args)
    name = str(args["name"])
    try:
        figures = crops.parse_figures(str(args["figures"]))
    except ValueError as e:
        raise Refused(str(e)) from None
    manifest_path, *files = absent(Path(args["out"]), [f"{name}-crops.json", *crops.image_names(name, len(figures))])
    source = Path(args["image"])
    image = read_input(source, "crops")
    try:
        images, entries = crops.make(image, figures, name)
    except ValueError as e:
        raise Refused(str(e)) from None
    for file, data, entry in zip(files, images, entries):
        file.write_bytes(data)
        entry["bytes"], entry["sha256"] = len(data), hashlib.sha256(data).hexdigest()
    manifest = {"image": source_of(source, call_dir), "width": image.width, "height": image.height,
                "figures": entries}
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return len(entries)


# What the director passes for the record alone, each optional, written last when given (image-generation R29): the
# user's request as one line, the analyst's case and a redo's base build — so a later analyst reads what was asked —
# and a correction's own facts (R37 (c) as amended 2026-12-07), one JSON object written as the object it is, so the
# team's notes can be drawn from the records later.
REQUEST_FIELDS = ("request", "case", "base")
CORRECTION_FIELD = "correction"


def record_fields(args: dict[str, Any]) -> dict[str, Any]:
    """The record-alone fields given, in their order: the text ones as given, the correction as its JSON object.
    A correction that is not one JSON object is refused before anything loads (Refused)."""
    fields: dict[str, Any] = {key: str(args[key]) for key in REQUEST_FIELDS if key in args}
    if CORRECTION_FIELD in args:
        text = str(args[CORRECTION_FIELD])
        try:
            value = json.loads(text)
        except ValueError:
            value = None
        if not isinstance(value, dict):
            raise Refused(f"correction {text[:80]}: not one JSON object")
        fields[CORRECTION_FIELD] = value
    return fields


def run(command: str, args: dict[str, Any], current: Current, call_dir: Path | None = None,
        clock: Callable[[], float] = time.monotonic) -> str:
    """Run `generate` or `edit` on the rung `args["pipeline"]` names, write its three files, and return the last
    stdout line; or run `crops`, which loads nothing.

    Every refusal comes before anything loads: the rung, its models, the out folder and an edit's input. `clock` times
    the call, the load included, for the record's `duration_s` and the last line; the unit tests pass a scripted one.
    """
    started = clock()
    if command in MODEL_FREE:
        return f"CROPPED {crops_call(args, call_dir)}"
    module = rung(command, args)
    aspect = pad_aspect(args) if command == "edit" else None
    missing = current.missing(module)
    if missing:
        raise Refused(f"pipeline {module.PIPELINE}'s models were not given to this server: {', '.join(missing)}")
    image_path, preview_path, record_path = outputs(Path(args["out"]), str(args["name"]))
    asked = record_fields(args)
    seed = int(args["seed"])
    # Each step line names the call by its folder's name (pipelines/common.py CALL; image-generation R25).
    with pipelines.common.for_call(None if call_dir is None else call_dir.name):
        if command == "generate":
            text, aspect = str(args["prompt"]), str(args["aspect"])
            image = module.generate(current.get(module), text, aspect, seed)
            context: dict[str, Any] = {"prompt": text, "aspect": aspect}
        else:
            source = Path(args["image"])
            context = {"instruction": str(args["instruction"]), "source": source_of(source, call_dir)}
            given = read_input(source)
            if aspect is not None:
                context["aspect"] = aspect
                given = padded(given, aspect)
            image = module.edit(current.get(module), given, context["instruction"], seed)
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    png = buf.getvalue()
    image_path.write_bytes(png)
    preview = image.copy()
    preview.thumbnail((PREVIEW_SIDE, PREVIEW_SIDE))
    pbuf = io.BytesIO()
    preview.save(pbuf, format="PNG", optimize=True)
    if len(pbuf.getvalue()) >= PREVIEW_MAX_BYTES:
        raise RuntimeError(f"the preview is {len(pbuf.getvalue())} bytes, over {PREVIEW_MAX_BYTES}")
    preview_path.write_bytes(pbuf.getvalue())
    duration = round(clock() - started, 1)
    record = {"command": command, "pipeline": module.PIPELINE,
              "models": [{"id": i, "revision": pipelines.REVISIONS[i]} for i in module.MODEL_IDS], **context,
              "seed": seed, "steps": module.STEPS, "guidance": module.GUIDANCE,
              "sampled": {"width": image.width, "height": image.height}, "duration_s": duration,
              "image_sha256": hashlib.sha256(png).hexdigest(),
              **asked}
    record_path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    verb = "GENERATED" if command == "generate" else "EDITED"
    return f"{verb} {image.width}x{image.height} {duration:.0f}s"
