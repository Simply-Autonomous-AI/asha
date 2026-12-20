"""engine.run over the pipeline registry, every rung's load and sample faked (docs/plans/archive/image-generation.md R10, A9).

``python3 -I -B image-generation-engine-run.py <the images folder> <work folder>`` — imports ``engine`` and ``pipelines``
from the images folder and replaces, on every rung module, ``load`` with a recorder returning ``"pipe <rung>"`` (the two
HiDream-O1 rungs share one, as their real ``load`` is one function) and ``generate`` or ``edit`` with a recorder
returning a mid-grey image: 1024 x 768 for a generate, 640 x 480 for an edit. Then runs a script of calls, each in its
own call folder ``<work>/call-<n>`` (the daemon's shape: the edit input under ``in/channel/``, the write path
``out/channel``, which nothing has made yet), through one ``engine.Current`` holding a folder ``/m/<id>`` for every
catalogue entry and an ``empty_cache`` counter, and a clock scripted two ticks a call, 12.34 s apart. Prints one JSON
object: for each call, the line or the refusal, what reached stderr, the files written, the record, the preview's
size, the clock ticks read, and the loads, samples and cache empties so far; then, under ``steps``, one call whose
sample prints a step line and a line printed outside any call, and a sample that fails mid-way, to show each step
line naming its call by its folder's name and none once the call has ended (image-generation R25). All of it runs
under tests/unit/fixtures/py-cover.py's recorder for engine.py and crops.py, whose report is printed under
``coverage`` (the short unit-test review of dbf5dfea, R1-COV-002 and R1-COV-003). Driven by
tests/unit/image-generation-engine.test.ts; Pillow and the standard library only.
"""

from __future__ import annotations

import contextlib
import importlib
import importlib.util
import io
import json
import os
import sys
from pathlib import Path
from typing import Any

from PIL import Image

loads: list[list[Any]] = []
samples: list[list[Any]] = []
caches = [0]


def described(image: Image.Image) -> str:
    return f"{image.width}x{image.height} {image.mode} {image.getpixel((0, 0))}"


def fake_load(name: str) -> Any:
    def load(dirs: dict[str, Path]) -> str:
        loads.append([name, {k: str(v) for k, v in dirs.items()}])
        return f"pipe {name}"

    return load


def fake_generate(name: str) -> Any:
    def generate(pipe: str, prompt: str, aspect: str, seed: int) -> Image.Image:
        samples.append([name, pipe, prompt, aspect, seed])
        return Image.new("RGB", (1024, 768), (128, 128, 128))

    return generate


def fake_edit(name: str) -> Any:
    def edit(pipe: str, image: Image.Image, instruction: str, seed: int) -> Image.Image:
        samples.append([name, pipe, described(image), instruction, seed])
        return Image.new("RGB", (640, 480), (128, 128, 128))

    return edit


def crops_script(engine: Any, root: Path, current: Any, loads_before: int, samples_before: int) -> dict[str, Any]:
    """`crops` (docs/plans/archive/film-crew.md R17a), after every other call so their counts stand: each call in its own
    folder ``<work>/crops-<n>``, its image under ``in/channel/``. A 400 x 300 picture, red left of x 200 and blue
    right of it, is cut by two boxes; a 100 x 80 gradient by two more, each JPEG compared with its box's pixels and
    with the box one pixel over; then each refusal, with what the out folder holds after it; then the pure pieces.
    Returns each call's line or refusal, its files, its manifest and each JPEG's size, format, bytes, sha256, mean
    colour, whether its quantisation tables are quality 90's and, for the gradient, its errors."""
    import hashlib

    import numpy as np

    crops = importlib.import_module("crops")
    made = [0]

    def picture(path: Path) -> None:
        pixels = np.zeros((300, 400, 3), np.uint8)
        pixels[:, :200] = (200, 30, 30)
        pixels[:, 200:] = (30, 30, 200)
        Image.fromarray(pixels).save(path, format="PNG")

    def gradient_pixels() -> Any:
        """100 x 80, red rising with x (2.58 a pixel), green with y (3.23 a pixel), blue 60: every pixel its place's."""
        y, x = np.mgrid[0:80, 0:100]
        return np.stack([np.round(x * 255 / 99), np.round(y * 255 / 79), np.full(x.shape, 60)], axis=-1).astype(np.uint8)

    def gradient(path: Path) -> None:
        Image.fromarray(gradient_pixels()).save(path, format="PNG")

    def errors(jpeg: Path, crop: list[int], size: list[int]) -> list[float]:
        """The JPEG's worst channel's mean error against the gradient's pixels in `crop` resized by Lanczos to `size`,
        and against the crop moved one pixel right and one down (the short unit-test review of dbf5dfea,
        R1-SEM-003): its own box's pixels are under JPEG's error, a box one pixel off is a level a pixel off."""
        source = Image.fromarray(gradient_pixels())
        with Image.open(jpeg) as im:
            shown = np.asarray(im.convert("RGB")).astype(np.float64)
        found = []
        for dx, dy in ((0, 0), (1, 0), (0, 1)):
            box = (crop[0] + dx, crop[1] + dy, crop[2] + dx, crop[3] + dy)
            want = np.asarray(source.crop(box).resize(tuple(size), Image.Resampling.LANCZOS)).astype(np.float64)
            found.append(round(float(np.abs(shown - want).mean(axis=(0, 1)).max()), 2))
        return found

    def tables(quality: int) -> Any:
        buf = io.BytesIO()
        Image.new("RGB", (16, 16), (90, 120, 30)).save(buf, format="JPEG", quality=quality)
        with Image.open(io.BytesIO(buf.getvalue())) as im:
            return {k: list(v) for k, v in im.quantization.items()}

    def call(args: dict[str, Any], given: tuple[str, Any] | None = ("p1.png", picture), existing: str | None = None,
             command: str = "crops") -> dict[str, Any]:
        made[0] += 1
        call_dir = root / f"crops-{made[0]}"
        out = call_dir / "out" / "channel"
        full = {k: v for k, v in {"name": "p1", "pipeline": "cpu", **args, "out": str(out)}.items() if v is not None}
        if given is not None:
            (call_dir / "in" / "channel").mkdir(parents=True)
            given[1](call_dir / "in" / "channel" / given[0])
            full["image"] = str(call_dir / "in" / "channel" / given[0])
        if existing is not None:
            out.mkdir(parents=True)
            (out / existing).write_bytes(b"an earlier file")
        used = [0]

        def clock() -> float:
            used[0] += 1
            return 100.0

        result: dict[str, Any] = {}
        try:
            result["line"] = engine.run(command, full, current, call_dir, clock)
        except engine.Refused as refused:
            result["refused"] = str(refused).replace(str(call_dir), "<call>")
        result["files"] = sorted(p.name for p in out.iterdir()) if out.exists() else None
        manifest = out / f"{full['name']}-crops.json"
        if manifest.exists() and existing is None:
            result["manifest"] = json.loads(manifest.read_text())
            result["images"] = {}
            for path in sorted(out.glob("*.jpg")):
                with Image.open(path) as im:
                    mean = np.asarray(im.convert("RGB")).reshape(-1, 3).mean(axis=0)
                    result["images"][path.name] = {
                        "format": im.format, "size": list(im.size), "bytes": path.stat().st_size,
                        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                        "mean": [round(float(v)) for v in mean],
                        "quality90": {k: list(v) for k, v in im.quantization.items()} == tables(90),
                    }
        result["ticks"] = used[0]
        return result

    def rotated_jpeg(path: Path) -> None:
        # Orientation 6: the file's column 0 is the picture's top row (rotate 90 CW to display), so the 32 x 16 file,
        # red left of x 16 and blue right of it, is a 16 x 32 picture red above y 16 and blue below; turned the other
        # way, the blue would be on top (the short unit-test review of dbf5dfea, R1-SEM-003). The edge is on a
        # 16-pixel block's, so the JPEG keeps each half's colour.
        exif = Image.Exif()
        exif[0x0112] = 6
        pixels = np.zeros((16, 32, 3), np.uint8)
        pixels[:, :16] = (200, 30, 30)
        pixels[:, 16:] = (30, 30, 200)
        Image.fromarray(pixels).save(path, format="JPEG", exif=exif, quality=95)

    two = "person f01 100 200 300 800; animal f01 500 0 1000 1000"
    one = "person f01 333 333 667 667"
    out: dict[str, Any] = {
        "two": call({"figures": two}),
        "five": call({"figures": "; ".join(f"person f01 {100 * k} 0 {100 * k + 100} 1000" for k in range(5))}),
        "rotated": call({"figures": "animal f01 0 0 1000 500; person f01 0 500 1000 1000"},
                        given=("photo.jpg", rotated_jpeg)),
        "placed": call({"figures": "person f01 100 250 400 750; animal f01 550 100 950 600", "name": "g1"},
                       given=("g1.png", gradient)),
        "refused six": call({"figures": "; ".join(["person f01 1 2 3 4"] * 6)}),
        "refused another still": call({"figures": "person f02 1 2 3 4"}),
        "refused kind": call({"figures": "dog f01 1 2 3 4"}),
        "refused empty box": call({"figures": "person f01 5 2 5 4"}),
        "refused outside box": call({"figures": "person f01 1 2 1001 4"}),
        "refused gif": call({"figures": one},
                            given=("anim.gif", lambda p: Image.new("RGB", (30, 20)).save(p, format="GIF"))),
        "refused not an image": call({"figures": one}, given=("notes.png", lambda p: p.write_text("text"))),
        # Its boxes are in the image's own pixels, so crops never scales one down: over 36 MP it is refused.
        "refused over 36 MP": call({"figures": one},
                                   given=("huge.png", lambda p: Image.new("1", (6001, 6000), 1).save(p, format="PNG"))),
        "refused existing crop": call({"figures": two}, existing="p1f2.jpg"),
        "refused existing manifest": call({"figures": one}, existing="p1-crops.json"),
        "refused no pipeline": call({"figures": one, "pipeline": None}),
        "refused a model's pipeline": call({"figures": one, "pipeline": "flux-2-klein-4b"}),
        "refused cpu for generate": call({"prompt": "a mug", "aspect": "square", "seed": 1}, given=None,
                                         command="generate"),
    }
    placed = out["placed"]
    placed_out = root / f"crops-{list(out).index('placed') + 1}" / "out" / "channel"  # the calls run in the dict's order
    for figure in placed.get("manifest", {}).get("figures", []):
        jpeg = placed_out / figure["image"]
        placed["images"][figure["image"]]["errors"] = errors(jpeg, figure["crop"], figure["size"])
    saved = crops.MAX_IMAGE_BYTES
    crops.MAX_IMAGE_BYTES = 1000
    try:
        out["refused over the bound"] = call({"figures": two})
    finally:
        crops.MAX_IMAGE_BYTES = saved
    return {"calls": out, "loads": [loads_before, len(loads)], "samples": [samples_before, len(samples)],
            "tables85": tables(85) == tables(90),
            "pure": {"cropBox": [list(crops.crop_box(box, 400, 300)) for box in (
                         [333, 333, 667, 667], [0, 0, 1, 1], [999, 999, 1000, 1000], [0, 0, 1000, 1000])],
                     "scaled": [list(crops.scaled_size(w, h)) for w, h in ((80, 180), (1, 1), (4000, 10), (4000, 1),
                                                                          (768, 768), (2000, 3000))],
                     "names": crops.image_names("p1", 3),
                     "constants": [crops.LONG_SIDE, crops.QUALITY, crops.MAX_IMAGE_BYTES, crops.MAX_FIGURES]}}


def body(folder: str, work: str) -> dict[str, Any]:
    sys.path.insert(0, folder)
    engine = importlib.import_module("engine")
    pipelines = importlib.import_module("pipelines")
    o1 = fake_load("hidream-o1")
    for command, rungs in pipelines.LADDERS.items():
        for m in rungs:
            m.load = o1 if m.PIPELINE == "hidream-o1" else fake_load(m.PIPELINE)
            if command == "generate":
                m.generate = fake_generate(m.PIPELINE)
            else:
                m.edit = fake_edit(m.PIPELINE)

    def empty_cache() -> None:
        caches[0] += 1

    everything = engine.Current({i: Path(f"/m/{i}") for i in pipelines.MODEL_IDS}, empty_cache)
    flux_only = engine.Current({"flux-2-klein-4b": Path("/m/flux-2-klein-4b")}, empty_cache)
    root = Path(work)
    made = [0]

    def call(command: str, args: dict[str, Any], current: Any = everything, given: tuple[str, Any] | None = None,
             outside: bool = False, existing: str | None = None) -> dict[str, Any]:
        """One call in a fresh call folder: `given` an input (name, writer) under in/channel/ — or, `outside`, in the
        call folder itself — and `existing` a file already in out/channel."""
        made[0] += 1
        call_dir = root / f"call-{made[0]}"
        out = call_dir / "out" / "channel"
        full = {**args, "out": str(out), "name": args.get("name", "b1")}
        if given is not None:
            where = call_dir if outside else call_dir / "in" / "channel"
            where.mkdir(parents=True)
            given[1](where / given[0])
            full["image"] = str(where / given[0])
        if existing is not None:
            out.mkdir(parents=True)
            (out / existing).write_bytes(b"an earlier file")
        ticks = iter([100.0, 112.34])
        used = [0]

        def clock() -> float:
            used[0] += 1
            return next(ticks)

        err = io.StringIO()
        result: dict[str, Any] = {}
        with contextlib.redirect_stderr(err):
            try:
                result["line"] = engine.run(command, full, current, call_dir, clock)
            except engine.Refused as refused:
                result["refused"] = str(refused).replace(str(call_dir), "<call>")
        name = full["name"]
        result["stderr"] = err.getvalue()
        result["files"] = sorted(p.name for p in out.iterdir()) if out.exists() else None
        record = out / f"{name}.json"
        result["record"] = json.loads(record.read_text()) if record.exists() and existing is None else None
        preview = out / f"{name}-preview.png"
        if preview.exists():
            with Image.open(preview) as im:
                result["preview"] = [im.width, im.height, preview.stat().st_size < 1_000_000]
        result["png"] = str(out / f"{name}.png") if (out / f"{name}.png").exists() and existing is None else None
        result["ticks"] = used[0]
        result["loads"] = len(loads)
        result["samples"] = len(samples)
        result["caches"] = caches[0]
        return result

    def png(size: tuple[int, int], mode: str = "RGB", colour: Any = (10, 20, 30)) -> Any:
        return lambda path: Image.new(mode, size, colour).save(path, format="PNG")

    def rotated_jpeg(path: Path) -> None:
        exif = Image.Exif()
        exif[0x0112] = 6  # Orientation: rotate 90 CW to display
        Image.new("RGB", (40, 20), (200, 30, 30)).save(path, format="JPEG", exif=exif, quality=95)

    def truncated_png(path: Path) -> None:
        buf = io.BytesIO()
        Image.effect_noise((64, 64), 40).save(buf, format="PNG")
        path.write_bytes(buf.getvalue()[:200])

    gen = {"prompt": "a blue mug", "aspect": "square", "seed": 7}
    edit = {"instruction": "add steam", "seed": 7}
    out: dict[str, Any] = {}
    out["generate flux"] = call("generate", {**gen, "pipeline": "flux-2-klein-4b"})
    out["generate i1-fast"] = call("generate", {**gen, "aspect": "portrait", "pipeline": "hidream-i1-fast"})
    out["generate o1"] = call("generate", {**gen, "pipeline": "hidream-o1"})
    out["edit o1 rgba png"] = call("edit", {**edit, "pipeline": "hidream-o1"},
                                   given=("b3.png", png((300, 200), "RGBA", (10, 20, 30, 0))))
    out["edit lightning rotated jpeg"] = call("edit", {**edit, "pipeline": "qwen-image-edit-2511-lightning"},
                                              given=("photo.jpg", rotated_jpeg))
    out["edit lightning 36 MP"] = call("edit", {**edit, "pipeline": "qwen-image-edit-2511-lightning"},
                                       given=("big.png", png((6000, 6000), "1", 1)))
    out["refused no pipeline"] = call("generate", gen)
    out["refused unknown"] = call("generate", {**gen, "pipeline": "sdxl"})
    out["refused edit's pipeline"] = call("generate", {**gen, "pipeline": "omnigen-v1"})
    out["refused generate's pipeline"] = call("edit", {**edit, "pipeline": "flux-2-klein-4b"},
                                              given=("b3.png", png((30, 20))))
    out["refused models not given"] = call("generate", {**gen, "pipeline": "z-image-turbo"}, current=flux_only)
    out["subset flux"] = call("generate", {**gen, "pipeline": "flux-2-klein-4b"}, current=flux_only)
    out["refused gif"] = call("edit", {**edit, "pipeline": "omnigen-v1"},
                              given=("anim.gif", lambda p: Image.new("RGB", (30, 20)).save(p, format="GIF")))
    out["refused webp"] = call("edit", {**edit, "pipeline": "omnigen-v1"},
                               given=("pic.webp", lambda p: Image.new("RGB", (30, 20)).save(p, format="WEBP")))
    # The decode bound, lowered for this one call to 36,000,000 so that its picture stays small.
    saved_decode = engine.MAX_DECODE_PIXELS
    engine.MAX_DECODE_PIXELS = 36_000_000
    try:
        out["refused over the decode bound"] = call("edit", {**edit, "pipeline": "omnigen-v1"},
                                                    given=("huge.png", png((6001, 6000), "1", 1)))
    finally:
        engine.MAX_DECODE_PIXELS = saved_decode
    out["refused not an image"] = call("edit", {**edit, "pipeline": "omnigen-v1"},
                                       given=("notes.png", lambda p: p.write_text("text, not a PNG")))
    out["refused truncated"] = call("edit", {**edit, "pipeline": "omnigen-v1"}, given=("cut.png", truncated_png))
    out["refused outside in"] = call("edit", {**edit, "pipeline": "omnigen-v1"}, given=("b3.png", png((30, 20))),
                                     outside=True)
    out["refused existing"] = call("generate", {**gen, "pipeline": "flux-2-klein-4b"}, existing="b1.json")
    out["refused unknown command"] = call("look", {"pipeline": "flux-2-klein-4b"})
    # The loads and samples of the script above, before the step scenario's own.
    script_loads, script_samples = list(loads), list(samples)

    # R25: a step line printed while a call samples names the call by its folder's name; outside a call, none.
    common = importlib.import_module("pipelines.common")
    flux = pipelines.REGISTRY["generate"]["flux-2-klein-4b"]
    plain = flux.generate

    def stepping(pipe: str, prompt: str, aspect: str, seed: int) -> Image.Image:
        common.print_step(1, 2)
        return plain(pipe, prompt, aspect, seed)

    def failing(pipe: str, prompt: str, aspect: str, seed: int) -> Image.Image:
        common.print_step(1, 2)
        raise RuntimeError("the sample failed")

    flux.generate = stepping
    steps: dict[str, Any] = {"call": call("generate", {**gen, "pipeline": "flux-2-klein-4b"})["stderr"]}
    flux.generate = failing
    failed = io.StringIO()
    with contextlib.redirect_stderr(failed), contextlib.suppress(RuntimeError):
        engine.run("generate", {**gen, "pipeline": "flux-2-klein-4b", "out": str(root / "failed" / "out"),
                                "name": "b1"}, everything, root / "failed")
    outside = io.StringIO()
    with contextlib.redirect_stderr(outside):
        common.print_step(2, 2)
    steps["failed"] = failed.getvalue()
    steps["after"] = outside.getvalue()
    steps["call_folder"] = f"call-{made[0]}"

    # R29: the request, the case, a redo's base and a correction's facts (R37 (c)), given, are the record's last fields; after the step scenario, so
    # the counts and call folders above are unchanged.
    flux.generate = plain
    out["generate with request"] = call("generate", {**gen, "pipeline": "flux-2-klein-4b",
                                                     "request": "draw the first mug again, but on a marble table",
                                                     "case": "redo-generate", "base": "b1"})
    out["edit with request"] = call("edit", {**edit, "pipeline": "hidream-o1", "request": "make the glaze red",
                                             "case": "edit-build",
                                             "correction": '{"k":1,"of":"b1","approach":"edit","rung":"better"}'},
                                    given=("b1.png", png((30, 20))))

    # docs/plans/archive/film-crew.md decision 119: an edit given `aspect` pads its input to that shape — centred, widened or
    # heightened, on the median colour of its outermost ring of pixels — before the rung samples; an input already of
    # the shape reaches the rung as it is; a shape none of the three is refused before anything loads. After R29's
    # calls, so every count and call folder above is unchanged. Each image the rung is given is kept whole.
    lightning = pipelines.REGISTRY["edit"]["qwen-image-edit-2511-lightning"]
    plain_edit = lightning.edit
    given_images: list[Any] = []

    def keeping(pipe: str, image: Image.Image, instruction: str, seed: int) -> Image.Image:
        given_images.append(image.copy())
        return plain_edit(pipe, image, instruction, seed)

    def framed(size: tuple[int, int], border: Any, inner: Any, odd: bool = False) -> Any:
        """A PNG of `size`: a two-pixel frame of `border` around `inner`, and with `odd` one black pixel at (0, 0) of
        the ring, which a mean would carry into the canvas and the median does not."""
        def write(path: Path) -> None:
            image = Image.new("RGB", size, border)
            image.paste(inner, (2, 2, size[0] - 2, size[1] - 2))
            if odd:
                image.putpixel((0, 0), (0, 0, 0))
            image.save(path, format="PNG")
        return write

    lightning.edit = keeping
    pad = {**edit, "pipeline": "qwen-image-edit-2511-lightning"}
    out["edit padded to landscape"] = call("edit", {**pad, "aspect": "landscape"},
                                           given=("c1v1f.png", framed((20, 30), (200, 200, 200), (200, 30, 30), True)))
    out["edit padded to portrait"] = call("edit", {**pad, "aspect": "portrait"},
                                          given=("l1v1b.png", framed((30, 15), (90, 120, 30), (10, 20, 200))))
    out["edit already landscape"] = call("edit", {**pad, "aspect": "landscape"}, given=("l1v2b.png", png((30, 20))))
    out["refused unknown aspect"] = call("edit", {**pad, "aspect": "wide"}, given=("b3.png", png((30, 20))))
    lightning.edit = plain_edit

    def shown(image: Image.Image) -> list[Any]:
        """The size, the canvas's colour at two corners, and the box of every pixel not the canvas's colour."""
        from PIL import ImageChops

        corner = image.getpixel((0, 0))
        box = ImageChops.difference(image, Image.new("RGB", image.size, corner)).getbbox()
        return [image.width, image.height, list(corner), list(image.getpixel((image.width - 1, image.height - 1))),
                None if box is None else list(box)]

    cropped = crops_script(engine, root, everything, len(loads), len(samples))
    # Last, after the crops script, so every count and call folder above is unchanged.
    # 2026-12-07 (the owner: "it should not have any such limit. Some phones take photos at up to 200 MBs."): an edit's
    # input over 36 MP is scaled down to fit and sampled, never refused; a JPEG is decoded reduced first. The second
    # call's bound is lowered to 200 pixels so that its rotated 40x20 JPEG is the one scaled, to 20x10, then turned.
    out["edit lightning over 36 MP scaled"] = call("edit", {**edit, "pipeline": "qwen-image-edit-2511-lightning"},
                                                   given=("huge.png", png((6001, 6000), "1", 1)))
    saved_input = engine.MAX_INPUT_PIXELS
    engine.MAX_INPUT_PIXELS = 200
    try:
        out["edit lightning jpeg scaled"] = call("edit", {**edit, "pipeline": "qwen-image-edit-2511-lightning"},
                                                 given=("photo.jpg", rotated_jpeg))
    finally:
        engine.MAX_INPUT_PIXELS = saved_input

    # The JPEG's reduced decode: each draft asked for, and the size the image had once it was asked.
    from PIL import JpegImagePlugin
    drafts: list[list[Any]] = []
    original_draft = JpegImagePlugin.JpegImageFile.draft

    def recording_draft(self: Any, mode: Any, size: Any) -> Any:
        done = original_draft(self, mode, size)
        drafts.append([mode, list(size), list(self.size)])
        return done

    JpegImagePlugin.JpegImageFile.draft = recording_draft  # type: ignore[method-assign]
    rotated_jpeg(root / "drafted.jpg")
    saved_input = engine.MAX_INPUT_PIXELS
    engine.MAX_INPUT_PIXELS = 200
    try:
        drafted = engine.read_input(root / "drafted.jpg")
    finally:
        engine.MAX_INPUT_PIXELS = saved_input
        JpegImagePlugin.JpegImageFile.draft = original_draft  # type: ignore[method-assign]

    # The decode bound at its own figure, read from a PNG's header alone (nothing is decoded): 16,384 squared passes it
    # and Pillow's guard (here crops' own 36 MP refuses it), one more column is refused by it.
    def header_png(path: Path, width: int, height: int) -> None:
        import struct
        import zlib

        def chunk(kind: bytes, data: bytes) -> bytes:
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

        path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
                         + chunk(b"IDAT", zlib.compress(b"\0")) + chunk(b"IEND", b""))

    bound: list[Any] = [engine.MAX_DECODE_PIXELS]
    for width in (16_384, 16_385):
        header_png(root / f"wide{width}.png", width, 16_384)
        try:
            engine.read_input(root / f"wide{width}.png", "crops")
            bound.append("read")
        except engine.Refused as refused:
            bound.append(str(refused).replace(str(root), "<root>"))
    bound.append(Image.MAX_IMAGE_PIXELS)

    scaled_samples = samples[-2:]
    return {"calls": out, "loads": script_loads, "samples": script_samples, "steps": steps,
            "padding": [shown(image) for image in given_images], "crops": cropped,
            "scaled": {"samples": scaled_samples, "loads": len(loads), "drafts": drafts,
                       "drafted": [drafted.width, drafted.height]},
            "decode_bound": bound}


def main(folder: str, work: str) -> None:
    """body under py-cover's recorder for engine.py and crops.py (imported inside it, so their module lines count),
    the report printed beside its results."""
    spec = importlib.util.spec_from_file_location("py_cover", Path(__file__).with_name("py-cover.py"))
    cover = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cover)
    measured = {name: os.path.join(folder, f"{name}.py") for name in ("engine", "crops")}
    data = {path: os.path.join(work, f"{name}.cover") for name, path in measured.items()}
    with cover.recording(data):
        out = body(folder, work)
    out["coverage"] = {name: cover.report(data[path], path) for name, path in measured.items()}
    print(json.dumps(out))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
