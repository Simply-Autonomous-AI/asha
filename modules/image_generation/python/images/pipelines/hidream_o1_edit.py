"""edit rank 3, `hidream-o1`: HiDream-O1-Image editing by an instruction, 50 steps; it re-renders the whole frame
(hidream_o1.py holds the model's loading, its adaptations and its settings). The owner's generation tool's recipe
`image-to-image-hidream-o1` (read 2026-11-05) appends "keep all other elements unchanged" to the instruction, and so
does this rung."""

from __future__ import annotations

from typing import Any

from . import common, hidream_o1

PIPELINE = "hidream-o1"
COMMAND = "edit"
MODEL_IDS = (hidream_o1.MODEL_ID,)
STEPS = hidream_o1.STEPS
GUIDANCE = hidream_o1.GUIDANCE
load = hidream_o1.load


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    return hidream_o1.edit_with_reference_file(pipe, image, common.with_suffix(instruction, common.KEEP_UNCHANGED),
                                               seed)
