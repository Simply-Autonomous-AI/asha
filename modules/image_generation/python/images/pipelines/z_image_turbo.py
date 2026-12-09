"""generate rank 2, `z-image-turbo`: Z-Image-Turbo, distilled, 9 steps.

Settings from the owner's generation tool's recipe `text-to-image-z-image-turbo` (read 2026-11-05), the card's own:
9 steps at guidance 0.0 ("Guidance should be 0 for the Turbo models"), so no negative prompt — the classifier-free
branch never runs. Three catalogue entries: the transformer, scheduler and model_index (`z-image-turbo`), the Qwen3
text encoder and its tokenizer (`z-image-turbo-text-encoder`, shared with Z-Image) and the FLUX.1 VAE
(`z-image-turbo-vae`); the classes are the checkpoint's model_index.json's.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "z-image-turbo"
COMMAND = "generate"
MODEL_IDS = ("z-image-turbo", "z-image-turbo-text-encoder", "z-image-turbo-vae")
STEPS = 9
GUIDANCE = {"guidance_scale": 0.0}
ASPECTS = common.ASPECTS_16


def zimage_text_parts(dirs: dict[str, Path]) -> dict[str, Any]:
    """Z-Image's text encoder (Qwen3Model) and tokenizer (Qwen2Tokenizer), from Turbo's repository: both Z-Image
    rungs load these bytes (the tool's tree digests)."""
    import transformers

    text = dirs["z-image-turbo-text-encoder"]
    return {"text_encoder": transformers.Qwen3Model.from_pretrained(text / "text_encoder", torch_dtype=common.dtype()),
            "tokenizer": transformers.Qwen2Tokenizer.from_pretrained(text / "tokenizer")}


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.ZImagePipeline.from_pretrained(
        dirs["z-image-turbo"], **zimage_text_parts(dirs), vae=common.flux_vae(dirs), torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt=prompt.strip(), width=width, height=height, num_inference_steps=STEPS,
                generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
