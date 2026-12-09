"""generate rank 7, `hidream-o1`: HiDream-O1-Image drawing from a caption, 50 steps at about 4 megapixels
(hidream_o1.py holds the model's loading, its adaptations and its settings)."""

from __future__ import annotations

from typing import Any

from . import hidream_o1

PIPELINE = "hidream-o1"
COMMAND = "generate"
MODEL_IDS = (hidream_o1.MODEL_ID,)
STEPS = hidream_o1.STEPS
GUIDANCE = hidream_o1.GUIDANCE
load = hidream_o1.load


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = hidream_o1.ASPECTS[aspect]
    return hidream_o1.sample(pipe, prompt.strip(), [], width, height, seed)
