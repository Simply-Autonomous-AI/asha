"""edit rank 7, the top, `qwen-image-edit-2511`: Qwen-Image-Edit 2511, the quality baseline, 50 steps.

Settings from the owner's generation tool's recipe `image-to-image-qwen-edit-2511` (read 2026-11-05): 50 steps at true
CFG 4.0, the shared negative prompt and the "keep all other elements unchanged" suffix. The pipeline takes no size: it
renormalises to about 1 MP at the input's shape. diffusers' `QwenImageEditPlusPipeline` over three entries: its VAE,
scheduler, tokenizer and model_index (`qwen-image-edit-2511-common`, also FireRed's and Qwen-Image 2512's), its
Qwen2.5-VL text encoder (`qwen-image-edit-2511-text-encoder`) and its transformer and processor
(`qwen-image-edit-2511`).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "qwen-image-edit-2511"
COMMAND = "edit"
MODEL_IDS = ("qwen-image-edit-2511", "qwen-image-edit-2511-text-encoder", "qwen-image-edit-2511-common")
STEPS = 50
GUIDANCE = {"true_cfg_scale": 4.0}


def qwen_edit_pipeline(dirs: dict[str, Path], own: str, text_encoder: Path) -> Any:
    """`QwenImageEditPlusPipeline` from the 2511 common entry, with the transformer and processor of the entry `own`
    and the Qwen2.5-VL text encoder in `text_encoder` (the 2511 model_index's classes), not yet moved to the GPU."""
    import diffusers
    import transformers

    return diffusers.QwenImageEditPlusPipeline.from_pretrained(
        dirs["qwen-image-edit-2511-common"],
        transformer=diffusers.QwenImageTransformer2DModel.from_pretrained(dirs[own] / "transformer",
                                                                          torch_dtype=common.dtype()),
        text_encoder=transformers.Qwen2_5_VLForConditionalGeneration.from_pretrained(
            text_encoder / "text_encoder", torch_dtype=common.dtype()),
        processor=transformers.Qwen2VLProcessor.from_pretrained(dirs[own] / "processor"),
        torch_dtype=common.dtype())


def load(dirs: dict[str, Path]) -> Any:
    return common.resident(qwen_edit_pipeline(dirs, "qwen-image-edit-2511", dirs["qwen-image-edit-2511-text-encoder"]))


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    return pipe(image=image, prompt=common.with_suffix(instruction, common.KEEP_UNCHANGED),
                negative_prompt=common.NEGATIVE_PROMPT, num_inference_steps=STEPS,
                generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
