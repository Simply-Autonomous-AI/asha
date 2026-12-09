"""edit rank 4, `joyai-image-edit`: JoyAI-Image-Edit, 40 steps.

Settings from the owner's generation tool's recipe `image-to-image-joyai` (read 2026-11-05): 40 steps at guidance 4.0,
the shared negative prompt and the "keep all other elements unchanged" suffix. No size is passed: the pipeline picks
its nearest bucket to the input's shape. One catalogue entry holds the whole pipeline.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "joyai-image-edit"
COMMAND = "edit"
MODEL_IDS = ("joyai-image-edit",)
STEPS = 40
GUIDANCE = {"guidance_scale": 4.0}


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.JoyImageEditPipeline.from_pretrained(dirs["joyai-image-edit"],
                                                                          torch_dtype=common.dtype()))


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    return pipe(image=image, prompt=common.with_suffix(instruction, common.KEEP_UNCHANGED),
                negative_prompt=common.NEGATIVE_PROMPT, num_inference_steps=STEPS,
                generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
