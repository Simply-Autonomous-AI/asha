"""generate rank 4, `z-image`: Z-Image, the undistilled base, 50 steps.

Settings from the owner's generation tool's recipe `text-to-image-z-image` (read 2026-11-05), the card's own: 50
steps at guidance 4.0, `cfg_normalization` left at diffusers 0.40.0's default (False, the card's value), and the
shared negative prompt (the negative branch runs at 4.0). Its text encoder and tokenizer are Turbo's bytes and its VAE
the FLUX.1 VAE (the tool's tree digests), so it loads `z-image-turbo-text-encoder` and `z-image-turbo-vae` beside its
own transformer, scheduler and model_index.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common
from .z_image_turbo import zimage_text_parts

PIPELINE = "z-image"
COMMAND = "generate"
MODEL_IDS = ("z-image", "z-image-turbo-text-encoder", "z-image-turbo-vae")
STEPS = 50
GUIDANCE = {"guidance_scale": 4.0}
ASPECTS = common.ASPECTS_16


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.ZImagePipeline.from_pretrained(
        dirs["z-image"], **zimage_text_parts(dirs), vae=common.flux_vae(dirs), torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt=prompt.strip(), negative_prompt=common.NEGATIVE_PROMPT, width=width, height=height,
                num_inference_steps=STEPS, generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
