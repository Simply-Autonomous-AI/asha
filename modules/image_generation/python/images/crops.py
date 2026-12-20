"""The image_generation pack's crops: each figure the visual critic located in one image, cut from it at full size
and scaled, for the continuity reviewer to compare with a character's sheet (docs/plans/archive/film-crew.md R17, R17a).

Model-free; Pillow only, imported when a function runs. For each figure:

- **the box**: ``<kind> f01 <x0> <y0> <x1> <y1>`` — ``person`` or ``animal``, the still ``f01`` (one image is cut, so
  it is the only still; the form is the video pack's ``strips``', R11b) and the box in the image's 0-1000 coordinates
  (Qwen3-VL's grounding scale, relative to the image whatever its size: the critic looked at the preview, and the same
  box cuts the full-size image), at most ``MAX_FIGURES`` joined by ``; ``;
- **the crop**: the pixels the box covers — its low edges floored and its high edges ceiled, so no part of the box is
  left out — nothing added around it;
- **the scale**: the crop resized so its long side is ``LONG_SIDE`` px, larger or smaller, by Lanczos;
- **the image**: a JPEG of quality ``QUALITY``; one over ``MAX_IMAGE_BYTES`` (the model gateway's per-image bound) is
  refused naming it, never re-encoded smaller.
"""

from __future__ import annotations

import io
import re
from typing import Any

LONG_SIDE = 768
QUALITY = 90
MAX_IMAGE_BYTES = 1_000_000
MAX_FIGURES = 5
SCALE = 1000
#: One located figure. Matches "person f01 360 180 520 430"; rejects "person f02 1 2 3 4" (another still) and
#: "dog f01 1 2 3 4" (each case is in tests/unit/image-generation-engine.test.ts).
FIGURE = re.compile(r"^(person|animal) f01 (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4})$")


def parse_figures(text: str) -> list[dict[str, Any]]:
    """The figures of ``text``, each ``{"kind", "box"}`` (``box`` four ints 0-1000); a ValueError naming what is wrong
    for anything else."""
    parts = text.split("; ")
    if not 1 <= len(parts) <= MAX_FIGURES:
        raise ValueError(f"figures {text!r}: 1 to {MAX_FIGURES} figures joined by '; '")
    figures = []
    for part in parts:
        m = FIGURE.match(part)
        if m is None:
            raise ValueError(f"figure {part!r} is not '<person|animal> f01 <x0> <y0> <x1> <y1>': crops cuts one "
                             "image, its still f01")
        box = [int(v) for v in m.group(2, 3, 4, 5)]
        if any(v > SCALE for v in box) or box[0] >= box[2] or box[1] >= box[3]:
            raise ValueError(f"figure {part!r}: its box must lie in 0 to {SCALE} with x0 < x1 and y0 < y1")
        figures.append({"kind": m.group(1), "box": box})
    return figures


def crop_box(box: list[int], width: int, height: int) -> tuple[int, int, int, int]:
    """The pixels a 0-1000 ``box`` covers in an image of that size, ``(x0, y0, x1, y1)`` with x1 and y1 exclusive: the
    low edges floored, the high edges ceiled, in whole numbers throughout."""
    x0, y0 = box[0] * width // SCALE, box[1] * height // SCALE
    x1, y1 = -(-box[2] * width // SCALE), -(-box[3] * height // SCALE)
    return x0, y0, x1, y1


def scaled_size(width: int, height: int) -> tuple[int, int]:
    """A crop's size once its long side is LONG_SIDE, the other side in proportion and at least 1."""
    if width >= height:
        return LONG_SIDE, max(1, round(height * LONG_SIDE / width))
    return max(1, round(width * LONG_SIDE / height)), LONG_SIDE


def image_names(name: str, count: int) -> list[str]:
    """The files of ``count`` figures: ``<name>f<i>.jpg``."""
    return [f"{name}f{i}.jpg" for i in range(1, count + 1)]


def make(image: Any, figures: list[dict[str, Any]], name: str) -> tuple[list[bytes], list[dict[str, Any]]]:
    """For ``image`` (a PIL image): each figure's JPEG and its manifest entry (its number, kind, box, crop, size and
    file). ValueError naming the file for an image over MAX_IMAGE_BYTES."""
    from PIL import Image

    names = image_names(name, len(figures))
    images, entries = [], []
    for n, (figure, file) in enumerate(zip(figures, names), start=1):
        crop = crop_box(figure["box"], image.width, image.height)
        size = scaled_size(crop[2] - crop[0], crop[3] - crop[1])
        buffer = io.BytesIO()
        image.crop(crop).resize(size, Image.Resampling.LANCZOS).save(buffer, format="JPEG", quality=QUALITY)
        data = buffer.getvalue()
        if len(data) > MAX_IMAGE_BYTES:
            raise ValueError(f"{file} is {len(data):,} bytes, over the {MAX_IMAGE_BYTES:,} a model call takes")
        images.append(data)
        entries.append({"n": n, "kind": figure["kind"], "box": figure["box"], "crop": list(crop), "size": list(size),
                        "image": file})
    return images, entries
