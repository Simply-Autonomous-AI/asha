"""generate rank 3 and the ladder's default, `hidream-i1-fast`: HiDream-I1-Fast, distilled, 16 steps (the owner's
direction of 2026-11-05: the team draws with the HiDream Fast workflow, as the owner's generation tool runs it).

diffusers' `HiDreamImagePipeline` over four catalogue entries: the transformer, scheduler and model_index
(`hidream-i1-fast`, MIT); its two CLIP and T5 encoders and their tokenizers (`hidream-i1-fast-text-encoders`); the
FLUX.1 VAE (`z-image-turbo-vae`); and Llama 3.1 8B, the fourth text encoder, which the HiDream repository does not
ship (`llama-3.1-8b-instruct`, under the Llama 3.1 Community License) — passed to `from_pretrained` as objects, Llama's
tokenizer right-padded (`common.right_padded_tokenizer`).

Settings from the tool's recipe `text-to-image-hidream-i1-fast` (read 2026-11-05): 16 steps at guidance 1.0 — the
distilled model runs without classifier-free guidance, so it takes no negative prompt — and sizes within the model's
1,048,576-pixel budget at multiples of 16, which diffusers returns unchanged. The recipe's photoreal style suffix is
not appended: the writer's caption carries the style.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "hidream-i1-fast"
COMMAND = "generate"
MODEL_IDS = ("hidream-i1-fast", "hidream-i1-fast-text-encoders", "z-image-turbo-vae", "llama-3.1-8b-instruct")
STEPS = 16
GUIDANCE = {"guidance_scale": 1.0}
ASPECTS = common.ASPECTS_16


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.HiDreamImagePipeline.from_pretrained(
        dirs["hidream-i1-fast"], **common.hidream_text_parts(dirs), vae=common.flux_vae(dirs),
        torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt.strip(), width=width, height=height, num_inference_steps=STEPS,
                generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
