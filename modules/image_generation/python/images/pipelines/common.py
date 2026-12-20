"""What the rung modules share (docs/plans/archive/image-generation.md R10): the device, the dtype, the seeded generator, the
sizes, the shared negative prompt and the edit suffix, and the named adaptations more than one rung needs.

Nothing here imports torch, diffusers or transformers at import time: the server imports the registry before any call,
and the unit suite imports it with no torch at all. Each function imports what it touches when it runs.

The settings are the owner's generation tool's (its recipes and engines, read 2026-11-05; never imported, copied here),
with two differences the whole ladder shares: every rung is fully resident on `mps` (the tool offloads every model but
HiDream-O1 to the CPU between steps; the studio holds each rung whole, and the daemon's budget is per rung, R4), and no
rung appends the tool's photoreal style suffix (the writer's caption carries the style, the owner 2026-11-05).
"""

from __future__ import annotations

import sys
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any, Iterator

#: Every rung runs on Apple Silicon's GPU, fully resident (R10: no CPU offload).
DEVICE = "mps"

#: The failure-mode list every classifier-free-guidance recipe of the tool shares as its negative prompt (its
#: z-image, chroma1-hd, qwen-image-2512, hidream-i1-full, longcat, joyai, firered and qwen-edit-2511
#: recipes, read 2026-11-05), amended by the owner on 2026-11-23: a film-crew still lettered its
#: carriage though text and logo led the list, and a reflective surface was named nowhere, so lettering and the
#: reflection branch are now spelled out as plainly as the anatomy classes were.
NEGATIVE_PROMPT = (
    "text, lettering, writing, watermark, signature, logo, caption, label, signage, malformed anatomy, "
    "extra fingers, extra limbs, deformed hands, distorted face, reflection, mirror, glare, glossy, blurry, "
    "low quality, jpeg artifacts, oversaturated"
)

#: The preservation clause the tool's edit recipes append to the instruction (omnigen, longcat,
#: hidream-o1, joyai, qwen-edit-2511 and its lightning twin; firered's is empty), read 2026-11-05.
KEEP_UNCHANGED = "keep all other elements unchanged"

#: The three shapes within a 1024 x 1024 (1,048,576-pixel) budget at a multiple of 16 (VAE factor 8, 2 x 2 patches),
#: so the pipeline samples each as asked: HiDream's, Z-Image's and Chroma's.
ASPECTS_16 = {"square": (1024, 1024), "portrait": (832, 1248), "landscape": (1248, 832)}

#: The same budget at a multiple of 64, the size rule of the tool's FLUX.2 klein recipe.
ASPECTS_64 = {"square": (1024, 1024), "portrait": (832, 1216), "landscape": (1216, 832)}

#: The pixel budget an edit rung that is given a size samples at, as every edit engine of the tool holds it (~1 MP).
EDIT_PIXELS = 1024 * 1024


def dtype() -> Any:
    """bfloat16, the dtype every rung computes in.

    The tool's `compute_dtype` rule (its engines/dtype.py, read 2026-11-05): a 16-bit checkpoint computes in bfloat16
    whatever it was stored as — HiDream-I1-Full is stored F16 and drew an all-black (NaN) image computed in float16 on
    MPS — and only a checkpoint stored mostly in float32 computes in float32. Every rung's pipeline holds a majority
    of 16-bit tensors (each safetensors header read on the studio, 2026-11-05), so every rung is bfloat16.
    """
    import torch

    return torch.bfloat16


def generator(seed: int) -> Any:
    """The sampling generator, seeded on the CPU so a seed draws the same noise on any device (the tool's rule)."""
    import torch

    return torch.Generator("cpu").manual_seed(seed)


def resident(pipe: Any) -> Any:
    """The pipeline moved whole onto the GPU: every component resident, no offload (R10)."""
    return pipe.to(DEVICE)


#: The call the server is sampling for, by its call folder's name (engine.run sets it): each step line names it, so the
#: daemon credits the line to that call and to no other — not to the next call when one that timed out is still
#: sampling (docs/plans/archive/image-generation.md R25). None outside a call (a direct run): the line names no call.
CALL: ContextVar[str | None] = ContextVar("CALL", default=None)


@contextmanager
def for_call(tag: str | None) -> Iterator[None]:
    """`CALL` set to `tag` for the one call inside, and put back afterwards, on failure too."""
    token = CALL.set(tag)
    try:
        yield
    finally:
        CALL.reset(token)


def print_step(step: int, total: int) -> None:
    """One sampling step finished, on stderr as `images server: step <step>/<total> call <call>` (or without ` call …`
    outside a call), flushed at once: the daemon turns each into its call's `tool_progress` (R25)."""
    tag = CALL.get()
    named = "" if tag is None else f" call {tag}"
    print(f"images server: step {step}/{total}{named}", file=sys.stderr, flush=True)


def on_step_end(pipe: Any, i: int, t: Any, callback_kwargs: dict[str, Any]) -> dict[str, Any]:
    """A diffusers pipeline's `callback_on_step_end` (R25): after step `i` (from 0) it prints step `i + 1` of the
    pipeline's own timestep count, `pipe.num_timesteps` (`len(timesteps)`, which every ladder pipeline sets before its
    loop), and returns the pipeline's tensors unchanged, as diffusers requires of the callback (each pipeline reads
    `latents` and the rest back out of what it returns)."""
    print_step(i + 1, pipe.num_timesteps)
    return callback_kwargs


def with_suffix(text: str, suffix: str) -> str:
    """`text, suffix` — the tool's `with_suffix`: an empty suffix adds nothing, never a trailing comma."""
    head, tail = text.strip(), suffix.strip()
    if not tail:
        return head
    return f"{head}, {tail}" if head else tail


def fit_to_megapixels(width: int, height: int, pixels: int, multiple: int = 16) -> tuple[int, int]:
    """The size nearest `width` x `height` with about `pixels` pixels, its shape kept, each side a multiple of
    `multiple` and at least one multiple (the tool's `fit_to_megapixels`). A non-positive side is refused."""
    if width <= 0 or height <= 0:
        raise ValueError(f"cannot scale a {width}x{height} image")
    scale = (pixels / (width * height)) ** 0.5
    return (max(multiple, round(width * scale / multiple) * multiple),
            max(multiple, round(height * scale / multiple) * multiple))


# --- The adaptations more than one rung needs (R10): each a named function saying the symptom it prevents. ---


def right_padded_tokenizer(llama_dir: Path) -> Any:
    """Without it the Llama encoder reads different token positions than HiDream was trained on.

    asha loads Llama 3.1 from the ungated `unsloth/Llama-3.1-8B-Instruct` (the plan's question 1), whose weights are
    Meta's byte for byte but whose tokenizer_config.json sets `padding_side: left` where Meta's leaves the default,
    right. HiDream's pipelines pad the prompt to 128 tokens and consume every position's hidden state, so a left-padded
    prompt moves the text. Loaded with `padding_side="right"`, the ids and attention masks equal Meta's exactly
    (compared by image-generation's P1, 2026-11-05).
    """
    import transformers

    return transformers.AutoTokenizer.from_pretrained(llama_dir, padding_side="right")


def llama_encoder(llama_dir: Path) -> Any:
    """HiDream's fourth text encoder, Llama 3.1 8B, with its hidden states and attentions returned.

    `output_hidden_states=True` is required: HiDream stacks the encoder's 32 intermediate layers, not its output (the
    tool's hidream engine; the official diffusers example passes the same).
    """
    import transformers

    return transformers.LlamaForCausalLM.from_pretrained(
        llama_dir, output_hidden_states=True, output_attentions=True, torch_dtype=dtype())


def hidream_text_parts(dirs: dict[str, Path]) -> dict[str, Any]:
    """The eight text parts every HiDream rung shares: the two CLIP and the T5 encoders and their tokenizers from
    `hidream-i1-fast-text-encoders` (byte-identical in I1-Fast and I1-Full, the tool's tree digests), and Llama
    from `llama-3.1-8b-instruct`, right-padded. The classes are the HiDream checkpoints' model_index.json's."""
    import transformers

    text = dirs["hidream-i1-fast-text-encoders"]
    llama = dirs["llama-3.1-8b-instruct"]
    return {
        "text_encoder": transformers.CLIPTextModelWithProjection.from_pretrained(
            text / "text_encoder", torch_dtype=dtype()),
        "text_encoder_2": transformers.CLIPTextModelWithProjection.from_pretrained(
            text / "text_encoder_2", torch_dtype=dtype()),
        "text_encoder_3": transformers.T5EncoderModel.from_pretrained(text / "text_encoder_3", torch_dtype=dtype()),
        "tokenizer": transformers.CLIPTokenizer.from_pretrained(text / "tokenizer"),
        "tokenizer_2": transformers.CLIPTokenizer.from_pretrained(text / "tokenizer_2"),
        "tokenizer_3": transformers.T5Tokenizer.from_pretrained(text / "tokenizer_3"),
        "text_encoder_4": llama_encoder(llama),
        "tokenizer_4": right_padded_tokenizer(llama),
    }


def flux_vae(dirs: dict[str, Path]) -> Any:
    """The FLUX.1 VAE, from `z-image-turbo-vae`: byte-identical to Black Forest Labs' own and served by every rung that
    loads it (image-generation R7), its config differing in metadata keys only (P1, 2026-11-05)."""
    import diffusers

    return diffusers.AutoencoderKL.from_pretrained(dirs["z-image-turbo-vae"] / "vae", torch_dtype=dtype())


def euler_for_unipc(scheduler: Any) -> Any:
    """Without it HiDream-I1-Full draws visibly grainy images on Metal.

    The checkpoint ships `UniPCMultistepScheduler`; the tool measured (2026-09-20, same prompt, seed, shift and size)
    UniPC grainy and FlowMatchEuler clean, every other cause eliminated. The swap carries the schedule shift across
    the rename — UniPC calls it `flow_shift`, FlowMatchEuler `shift` — so the schedule stays shifted (the tool's
    scheduler_choice.py); a scheduler without either is refused, never given a guessed shift.
    """
    import diffusers

    config = scheduler.config
    shift = config.get("flow_shift")
    if shift is None:
        raise RuntimeError(f"{type(scheduler).__name__} names no flow_shift to carry to FlowMatchEuler")
    return diffusers.FlowMatchEulerDiscreteScheduler(
        num_train_timesteps=int(config["num_train_timesteps"]), shift=float(shift))


class Float64AsFloat32:
    """A `torch` stand-in in which `float64` is `float32` and every other name is torch's own (LongCat's shim)."""

    def __init__(self, real: Any) -> None:
        self._real = real

    def __getattr__(self, name: str) -> Any:
        if name == "float64":
            return self._real.float32
        return getattr(self._real, name)


@contextmanager
def float64_as_float32(module: Any) -> Iterator[None]:
    """Without it LongCat-Image-Edit fails on MPS, which has no float64.

    diffusers' `pipeline_longcat_image_edit.py` casts one position-id tensor to float64 (`image_latents_ids … dtype=
    torch.float64`), the only float64 in the file. Position ids are small integers, exact in float32 below 2**24, so
    for exactly one call the pipeline module's `torch` is swapped for a stand-in whose float64 is float32, and put back
    afterwards, on failure too (the tool's longcat engine).
    """
    real = module.torch
    module.torch = Float64AsFloat32(real)
    try:
        yield
    finally:
        module.torch = real
