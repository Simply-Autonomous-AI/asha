"""edit rank 5, `firered-image-edit-1-1`: FireRed-Image-Edit 1.1, 40 steps.

A Qwen-Image-Edit-2511 derivative: diffusers' `QwenImageEditPlusPipeline` over 2511's VAE, scheduler, tokenizer and
model_index (`qwen-image-edit-2511-common`, byte-identical, the tool's tree digests) and its own transformer,
Qwen2.5-VL text encoder and processor (`firered-image-edit-1-1`). Settings from the owner's generation tool's recipe
`image-to-image-firered-edit-1-1` (read 2026-11-05): 40 steps at true CFG 4.0 and the shared negative prompt; its
prompt suffix is empty, so the instruction is passed as written.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common
from .qwen_image_edit_2511 import qwen_edit_pipeline

PIPELINE = "firered-image-edit-1-1"
COMMAND = "edit"
MODEL_IDS = ("firered-image-edit-1-1", "qwen-image-edit-2511-common")
STEPS = 40
GUIDANCE = {"true_cfg_scale": 4.0}


def load(dirs: dict[str, Path]) -> Any:
    return common.resident(qwen_edit_pipeline(dirs, "firered-image-edit-1-1", dirs["firered-image-edit-1-1"]))


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    return pipe(image=image, prompt=instruction.strip(), negative_prompt=common.NEGATIVE_PROMPT,
                num_inference_steps=STEPS, generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
