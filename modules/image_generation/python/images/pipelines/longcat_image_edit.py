"""edit rank 2, `longcat-image-edit`: LongCat-Image-Edit, 50 steps.

Settings from the owner's generation tool's recipe `image-to-image-longcat` (read 2026-11-05): 50 steps at guidance
4.5, the shared negative prompt and the "keep all other elements unchanged" suffix. The pipeline takes no size: it
renormalises to about 1 MP at the input's shape. diffusers' file casts one tensor to float64, which MPS lacks, so each
call runs under `common.float64_as_float32`. diffusers 0.40.0's `LongCatImageEditPipeline.__call__` takes no step
callback (no `callback_on_step_end`, alone of the ladders' pipelines), so this rung prints no `images server: step`
lines and its call shows its estimate and elapsed time alone (image-generation R25). Its scheduler
(`longcat-image-edit-scheduler`) and the FLUX.1 VAE (`z-image-turbo-vae`) are separate entries beside its transformer,
Qwen2.5-VL text encoder, tokenizer, text processor and model_index.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

from . import common

PIPELINE = "longcat-image-edit"
COMMAND = "edit"
MODEL_IDS = ("longcat-image-edit", "longcat-image-edit-scheduler", "z-image-turbo-vae")
STEPS = 50
GUIDANCE = {"guidance_scale": 4.5}


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    scheduler = diffusers.FlowMatchEulerDiscreteScheduler.from_pretrained(
        dirs["longcat-image-edit-scheduler"] / "scheduler")
    return common.resident(diffusers.LongCatImageEditPipeline.from_pretrained(
        dirs["longcat-image-edit"], scheduler=scheduler, vae=common.flux_vae(dirs), torch_dtype=common.dtype()))


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    with common.float64_as_float32(sys.modules[type(pipe).__module__]):
        return pipe(image=image, prompt=common.with_suffix(instruction, common.KEEP_UNCHANGED),
                    negative_prompt=common.NEGATIVE_PROMPT, num_inference_steps=STEPS,
                    generator=common.generator(seed), **GUIDANCE).images[0]
