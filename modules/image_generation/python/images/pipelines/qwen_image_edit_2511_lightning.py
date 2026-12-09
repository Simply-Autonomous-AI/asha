"""edit rank 6 and the ladder's default, `qwen-image-edit-2511-lightning`: Qwen-Image-Edit 2511 with lightx2v's
4-step distillation LoRA, the best at keeping the rest of the picture.

Settings from the owner's generation tool's recipe `image-to-image-qwen-edit-2511-lightning` (read 2026-11-05), the
most-evidenced recipe of the tool: 4 steps at true CFG 1.0, the LoRA at 0.6 (both chosen over nine real jobs), the
shared negative prompt and the "keep all other elements unchanged" suffix; the scheduler's own shift (the recipe sets
none). The 2511 pipeline's three entries (qwen_image_edit_2511.py) and the LoRA's file
(`qwen-image-edit-2511-lightning`), loaded under one adapter name and set to its weight.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common
from .qwen_image_edit_2511 import qwen_edit_pipeline

PIPELINE = "qwen-image-edit-2511-lightning"
COMMAND = "edit"
MODEL_IDS = ("qwen-image-edit-2511", "qwen-image-edit-2511-text-encoder", "qwen-image-edit-2511-common",
             "qwen-image-edit-2511-lightning")
STEPS = 4
GUIDANCE = {"true_cfg_scale": 1.0, "lora_scale": 0.6}
LORA_FILE = "Qwen-Image-Edit-2511-Lightning-4steps-V1.0-bf16.safetensors"
#: The one name the adapter is loaded under, so `set_adapters` can address it (the tool's qwen engine).
ADAPTER = "distill"


def load(dirs: dict[str, Path]) -> Any:
    """The 2511 pipeline with the LoRA loaded under its adapter name and set to its weight, then moved to the GPU, as
    the tool's qwen engine orders it (the adapter loaded before the pipeline is placed)."""
    pipe = qwen_edit_pipeline(dirs, "qwen-image-edit-2511", dirs["qwen-image-edit-2511-text-encoder"])
    pipe.load_lora_weights(str(dirs["qwen-image-edit-2511-lightning"]), weight_name=LORA_FILE, adapter_name=ADAPTER)
    pipe.set_adapters([ADAPTER], adapter_weights=[GUIDANCE["lora_scale"]])
    return common.resident(pipe)


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    return pipe(image=image, prompt=common.with_suffix(instruction, common.KEEP_UNCHANGED),
                negative_prompt=common.NEGATIVE_PROMPT, true_cfg_scale=GUIDANCE["true_cfg_scale"],
                num_inference_steps=STEPS, generator=common.generator(seed),
                callback_on_step_end=common.on_step_end).images[0]
