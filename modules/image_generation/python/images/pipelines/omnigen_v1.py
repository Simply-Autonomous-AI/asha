"""edit rank 1, `omnigen-v1`: OmniGen v1, the one editor for small memory, 50 steps.

One unified transformer reads interleaved text and image tokens, with no text encoder: one catalogue entry holds the
whole pipeline. Settings from the owner's generation tool's recipe `image-to-image-omnigen` (read 2026-11-05), the
card's image-to-image values: 50 steps, guidance 2.5 (the text) and image guidance 1.6 (the input), the "keep all other
elements unchanged" suffix, no negative prompt (the pipeline has none). The instruction must mark where the image goes
(`with_image_placeholder`). The recipe asks for 1024 x 1024; here the output keeps the input's shape at that pixel
count, multiples of 16, so a portrait stays a portrait.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from . import common

PIPELINE = "omnigen-v1"
COMMAND = "edit"
MODEL_IDS = ("omnigen-v1",)
STEPS = 50
GUIDANCE = {"guidance_scale": 2.5, "img_guidance_scale": 1.6}
#: What `OmniGenPipeline.check_inputs` looks for, verbatim, for the first image.
IMAGE_PLACEHOLDER = "<img><|image_1|></img>"


def with_image_placeholder(text: str) -> str:
    """Without it the pipeline refuses the prompt — "doesn't have enough placeholders for the input images" — after the
    model is resident. The placeholder is put first; a prompt that already places it is left as written, since a
    second one would be a second image (the tool's omnigen engine)."""
    text = text.strip()
    if IMAGE_PLACEHOLDER in text:
        return text
    return f"{IMAGE_PLACEHOLDER} {text}" if text else IMAGE_PLACEHOLDER


def load(dirs: dict[str, Path]) -> Any:
    import diffusers

    return common.resident(diffusers.OmniGenPipeline.from_pretrained(dirs["omnigen-v1"], torch_dtype=common.dtype()))


def edit(pipe: Any, image: Any, instruction: str, seed: int) -> Any:
    width, height = common.fit_to_megapixels(image.width, image.height, common.EDIT_PIXELS)
    return pipe(prompt=[with_image_placeholder(common.with_suffix(instruction, common.KEEP_UNCHANGED))],
                input_images=[[image]], width=width, height=height, num_inference_steps=STEPS,
                generator=common.generator(seed),
                callback_on_step_end=common.on_step_end, **GUIDANCE).images[0]
