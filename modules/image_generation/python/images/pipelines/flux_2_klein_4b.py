"""generate rank 1, `flux-2-klein-4b`: FLUX.2 [klein] 4B, the fastest and smallest rung.

Settings from the owner's generation tool's recipe `text-to-image-flux-2-klein` (read 2026-11-05), which takes them
from the model card's own example: 4 steps at guidance 1.0 (the model is distilled), sizes multiples of 64. No
negative prompt: `Flux2KleinPipeline` takes none, only negative embeddings. One catalogue entry holds the whole
pipeline.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "flux-2-klein-4b"
COMMAND = "generate"
MODEL_IDS = ("flux-2-klein-4b",)
STEPS = 4
GUIDANCE = {"guidance_scale": 1.0}
ASPECTS = common.ASPECTS_64


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.Flux2KleinPipeline.from_pretrained(dirs["flux-2-klein-4b"],
                                                                      torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt=prompt.strip(), width=width, height=height, num_inference_steps=STEPS,
                generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
