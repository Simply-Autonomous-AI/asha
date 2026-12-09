"""generate rank 8, the top, `hidream-i1-full`: HiDream-I1-Full, the quality tier, 50 steps.

Settings from the owner's generation tool's recipe `text-to-image-hidream-i1-full` (read 2026-11-05): 50 steps at
guidance 5.0 with the shared negative prompt (the only HiDream generate rung whose negative branch runs: diffusers
guides only above 1.0), sizes as I1-Fast's, and the checkpoint's UniPC scheduler swapped for FlowMatchEuler at its own
shift (`common.euler_for_unipc`). The checkpoint is stored F16 and computes in bfloat16, as every rung does
(`common.dtype`: in float16 on MPS it drew an all-black image). The recipe's photoreal suffix is not appended.

Its scheduler comes from `hidream-i1-full-scheduler`, its text parts from I1-Fast's
entries (byte-identical, the tool's tree digests), its VAE from `z-image-turbo-vae` and Llama from
`llama-3.1-8b-instruct`, beside its own transformer and model_index (`hidream-i1-full`).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "hidream-i1-full"
COMMAND = "generate"
MODEL_IDS = ("hidream-i1-full", "hidream-i1-full-scheduler", "hidream-i1-fast-text-encoders", "z-image-turbo-vae",
             "llama-3.1-8b-instruct")
STEPS = 50
GUIDANCE = {"guidance_scale": 5.0}
ASPECTS = common.ASPECTS_16


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    unipc = diffusers.UniPCMultistepScheduler.from_pretrained(dirs["hidream-i1-full-scheduler"] / "scheduler")
    return common.resident(diffusers.HiDreamImagePipeline.from_pretrained(
        dirs["hidream-i1-full"], scheduler=common.euler_for_unipc(unipc), **common.hidream_text_parts(dirs),
        vae=common.flux_vae(dirs), torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt.strip(), negative_prompt=common.NEGATIVE_PROMPT, width=width, height=height,
                num_inference_steps=STEPS, generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
