"""generate rank 6, `qwen-image-2512`: Qwen-Image 2512, 50 steps at 1328 square.

Settings from the owner's generation tool's recipe `text-to-image-qwen-image-2512` (read 2026-11-05), the card's own:
50 steps at true CFG 4.0 and the shared negative prompt; its card's aspect table gives 1328 x 1328 for 1:1, and
1056 x 1584 / 1584 x 1056 for 2:3 / 3:2, the shapes the other rungs draw portrait and landscape at — all multiples of
16, which the pipeline would otherwise resize with only a warning. Its text encoder, tokenizer, VAE and scheduler are
Qwen-Image-Edit-2511's bytes (the tool's tree digests): it loads `qwen-image-edit-2511-text-encoder` and
`qwen-image-edit-2511-common` beside its own transformer and model_index.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "qwen-image-2512"
COMMAND = "generate"
MODEL_IDS = ("qwen-image-2512", "qwen-image-edit-2511-text-encoder", "qwen-image-edit-2511-common")
STEPS = 50
GUIDANCE = {"true_cfg_scale": 4.0}
ASPECTS = {"square": (1328, 1328), "portrait": (1056, 1584), "landscape": (1584, 1056)}


def qwen_shared_parts(dirs: dict[str, Path], *, tokenizer: bool) -> dict[str, Any]:
    """Qwen-Image-Edit-2511's VAE (AutoencoderKLQwenImage), scheduler (FlowMatchEulerDiscreteScheduler), Qwen2.5-VL text
    encoder and, when asked, its tokenizer (Qwen2Tokenizer) — the parts every Qwen rung loads (the 2511 model_index's
    classes)."""
    import diffusers
    import transformers

    common_dir = dirs["qwen-image-edit-2511-common"]
    parts = {
        "vae": diffusers.AutoencoderKLQwenImage.from_pretrained(common_dir / "vae", torch_dtype=common.dtype()),
        "scheduler": diffusers.FlowMatchEulerDiscreteScheduler.from_pretrained(common_dir / "scheduler"),
        "text_encoder": transformers.Qwen2_5_VLForConditionalGeneration.from_pretrained(
            dirs["qwen-image-edit-2511-text-encoder"] / "text_encoder", torch_dtype=common.dtype()),
    }
    if tokenizer:
        parts["tokenizer"] = transformers.Qwen2Tokenizer.from_pretrained(common_dir / "tokenizer")
    return parts


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.QwenImagePipeline.from_pretrained(
        dirs["qwen-image-2512"], **qwen_shared_parts(dirs, tokenizer=True), torch_dtype=common.dtype()))


def generate(pipe: Any, prompt: str, aspect: str, seed: int) -> Any:
    width, height = ASPECTS[aspect]
    return pipe(prompt=prompt.strip(), negative_prompt=common.NEGATIVE_PROMPT, width=width, height=height,
                num_inference_steps=STEPS, generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
