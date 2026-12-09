"""generate rank 5, `chroma1-hd`: Chroma1-HD, 40 steps.

Settings from the owner's generation tool's recipe `text-to-image-chroma1-hd` (read 2026-11-05), the card's own: 40
steps at guidance 3.0, sizes multiples of 16, and the shared negative prompt (the negative branch runs at 3.0). Its
VAE is the FLUX.1 VAE byte for byte, so it loads `z-image-turbo-vae` beside its own transformer, T5 text encoder,
tokenizer, scheduler and model_index.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "chroma1-hd"
COMMAND = "generate"
MODEL_IDS = ("chroma1-hd", "z-image-turbo-vae")
STEPS = 40
GUIDANCE = {"guidance_scale": 3.0}
ASPECTS = common.ASPECTS_16


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.ChromaPipeline.from_pretrained(
        dirs["chroma1-hd"], vae=common.flux_vae(dirs), torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt=prompt.strip(), negative_prompt=common.NEGATIVE_PROMPT, width=width, height=height,
                num_inference_steps=STEPS, generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
