"""HiDream-O1-Image, a rung of both ladders (`hidream-o1`: generate rank 7, edit rank 3; docs/plans/archive/text-to-image.md R4,
docs/plans/archive/image-generation.md R10).

The model is HiDream-ai/HiDream-O1-Image, a pixel-space generator built on Qwen3-VL: text, reference images and the
image being generated are tokens in one sequence. Its only inference path is `generate_image` in HiDream's own
repository, whose seven files are vendored unedited under vendor/hidream_o1/ and loaded here by path. That code was
written for CUDA and transformers 4.57; every change it needs to run on Apple Silicon with transformers 5 is made from
outside, in this file, one named function per change, each saying the symptom it prevents (text-to-image R4) — moved
here from engine.py unchanged.

Settings: the full model's published ones (upstream inference.py; the owner's generation tool's recipes
`text-to-image-hidream-o1` and `image-to-image-hidream-o1`, read 2026-11-05): 50 steps, guidance 5.0, shift 3.0, the
default scheduler. `generate_image` snaps every requested size to its nearest ~4 MP preset; an edit asks for the
input's own size, so the preset keeps its shape. Its one catalogue entry is `hidream-o1-image`. The two rung modules,
hidream_o1_generate.py and hidream_o1_edit.py, share `load`, so the server keeps the model resident between a
generate and an edit on it.
"""

from __future__ import annotations

import importlib
import importlib.util
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable

from . import common

MODEL_ID = "hidream-o1-image"
STEPS = 50
GUIDANCE = {"guidance_scale": 5.0, "shift": 3.0}
#: The size asked for each aspect; generate_image snaps it to its nearest ~4 MP preset (vendored utils.py).
ASPECTS = {"square": (1024, 1024), "portrait": (832, 1216), "landscape": (1216, 832)}
VENDOR = Path(__file__).resolve().parent.parent / "vendor" / "hidream_o1" / "models"
PACKAGE = "hidream_o1_models"

Loaded = tuple[Any, Any, Callable[..., Any]]


# --- The adaptations (R4): each rebinds in the vendored modules' own namespaces, never in transformers'. ---


def give_default_rope(qvl: Any) -> None:
    """Without it the load fails `KeyError: 'default'`, then `AttributeError: compute_default_rope_parameters`.

    The vendored qwen3_vl_transformers.py looks up `ROPE_INIT_FUNCTIONS["default"]`, an entry transformers 5
    removed. The module gets its own copy of the table with "default" added (transformers' own Qwen3-VL
    function), and the vendored rotary class gets the same function as the static method transformers 5's
    weight initialisation calls on it.
    """
    from transformers.modeling_rope_utils import ROPE_INIT_FUNCTIONS
    from transformers.models.qwen3_vl.modeling_qwen3_vl import Qwen3VLTextRotaryEmbedding

    default = Qwen3VLTextRotaryEmbedding.compute_default_rope_parameters
    if "default" not in qvl.ROPE_INIT_FUNCTIONS:
        qvl.ROPE_INIT_FUNCTIONS = {**ROPE_INIT_FUNCTIONS, "default": default}
    cls = qvl.Qwen3VLTextRotaryEmbedding
    if not hasattr(cls, "compute_default_rope_parameters"):
        cls.compute_default_rope_parameters = staticmethod(default)


def adapt_causal_mask(qvl: Any) -> None:
    """Without it the first forward fails `TypeError: create_causal_mask() got an unexpected keyword 'input_embeds'`.

    transformers 5 renamed the argument `inputs_embeds` and dropped `cache_position`; the generation forward
    passes a ready 4-D mask with use_cache off, which transformers 5 returns unchanged.
    """
    real = qvl.create_causal_mask
    if getattr(real, "asha_adapted", False):
        return

    def create_causal_mask(**kw: Any) -> Any:
        if "input_embeds" in kw:
            kw["inputs_embeds"] = kw.pop("input_embeds")
        kw.pop("cache_position", None)
        return real(**kw)

    create_causal_mask.asha_adapted = True  # type: ignore[attr-defined]
    qvl.create_causal_mask = create_causal_mask


def fp32_rope_on_mps(qvl: Any) -> None:
    """Without it the output is noise: tiles in the 32-pixel patch grid.

    The rotary forward means to compute in float32 and disables autocast for device type "cpu" when it runs on
    MPS, leaving the pipeline's MPS bfloat16 autocast on; positions in the thousands times theta 5e6 in bf16
    scramble the angles. The forward is wrapped to turn the MPS autocast off around it.
    """
    import torch

    cls = qvl.Qwen3VLTextRotaryEmbedding
    original = cls.forward
    if getattr(original, "asha_adapted", False):
        return

    def forward(self: Any, x: Any, position_ids: Any) -> Any:
        if x.device.type == "mps":
            with torch.autocast(device_type="mps", enabled=False):
                return original(self, x, position_ids)
        return original(self, x, position_ids)

    forward.asha_adapted = True  # type: ignore[attr-defined]
    cls.forward = forward


def unipc_step_on_cpu(unipc: Any) -> None:
    """Without it the sample never converges on MPS: clean per-step predictions, a tiled final image.

    A 0-d CPU tensor that is a view at a nonzero offset is read at offset 0 when it meets an MPS tensor, so
    every step used sigmas[0]. The scheduler's step is a few elementwise operations on one latent; it runs on
    the CPU and its result goes back to the sample's device.
    """
    cls = unipc.FlowUniPCMultistepScheduler
    original = cls.step
    if getattr(original, "asha_adapted", False):
        return

    def step(self: Any, model_output: Any, timestep: Any, sample: Any, *args: Any, return_dict: bool = True,
             **kwargs: Any) -> Any:
        if sample.device.type != "mps":
            return original(self, model_output, timestep, sample, *args, return_dict=return_dict, **kwargs)
        device = sample.device
        out = original(self, model_output.cpu(), timestep, sample.cpu(), *args, return_dict=return_dict, **kwargs)
        if return_dict:
            out.prev_sample = out.prev_sample.to(device)
            return out
        return (out[0].to(device), *out[1:])

    step.asha_adapted = True  # type: ignore[attr-defined]
    cls.step = step


def add_special_tokens(tokenizer: Any) -> None:
    """Without it the first prompt fails `AttributeError` naming one of the five tokens generate_image reads."""
    tokenizer.boi_token = "<|boi_token|>"
    tokenizer.bor_token = "<|bor_token|>"
    tokenizer.eor_token = "<|eor_token|>"
    tokenizer.bot_token = "<|bot_token|>"
    tokenizer.tms_token = "<|tms_token|>"


def refuse_partial_load(info: dict[str, Any]) -> None:
    """Without it a key transformers 5 renamed on load is a randomly initialised slot, and the model draws noise."""
    bad = {k: sorted(info.get(k) or []) for k in ("missing_keys", "unexpected_keys", "mismatched_keys")}
    bad = {k: v for k, v in bad.items() if v}
    if bad:
        detail = "; ".join(f"{k}: {len(v)}, e.g. {v[:3]}" for k, v in bad.items())
        raise RuntimeError(f"HiDream-O1 did not load cleanly into the vendored model: {detail}")


def realias_rope(model: Any) -> int:
    """Without it the move to the device fails `NotImplementedError: Cannot copy out of meta tensor`.

    transformers 5 builds on the meta device and fills parameters and buffers; the vendored rotary classes keep
    `original_inv_freq` as a plain attribute, which stays on meta. It is pointed back at `inv_freq`, as in 4.57.
    """
    n = 0
    for m in model.modules():
        if hasattr(m, "original_inv_freq") and hasattr(m, "inv_freq"):
            m.original_inv_freq = m.inv_freq
            n += 1
    return n


def restore_vision_rope(model: Any) -> int:
    """Without it the vision tower has no positional signal and every edit reads a wrong reference image.

    The vision rotary `inv_freq` is a non-persistent buffer transformers 5 recomputes only for its own classes;
    it is left at zeros. Recomputed with the vendored __init__'s formula (theta 10000).
    """
    import torch

    n = 0
    for m in model.modules():
        if type(m).__name__ == "Qwen3VLVisionRotaryEmbedding":
            dim = m.inv_freq.numel() * 2
            fresh = 1.0 / (10000.0 ** (torch.arange(0, dim, 2, dtype=torch.float) / dim))
            with torch.no_grad():
                m.inv_freq.copy_(fresh.to(m.inv_freq.device, m.inv_freq.dtype))
            n += 1
    return n


def refuse_meta_tensors(model: Any) -> None:
    """Without it a tensor never materialised fails later, far from its cause; here it is named at load."""
    import torch

    left = [f"{name}.{attr}" for name, m in model.named_modules() for attr, v in vars(m).items()
            if isinstance(v, torch.Tensor) and v.is_meta]
    left += [n for n, t in [*model.named_parameters(), *model.named_buffers()] if t.is_meta]
    if left:
        raise RuntimeError(f"HiDream-O1 loaded with {len(left)} tensor(s) still on the meta device: {left[:5]}")


class NoFlashAttention:
    """Without it every forward asks for flash-attn, which needs CUDA: generate_image hard-codes
    `use_flash_attn: True` (vendored pipeline.py line 341). The model's own standard attention path instead."""

    def __init__(self, model: Any) -> None:
        self._model = model

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        kwargs["use_flash_attn"] = False
        return self._model(*args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._model, name)


# --- Loading and running. ---


def vendored() -> Any:
    """The vendored `models` package, loaded by path under a private name, with the module-level adaptations."""
    if PACKAGE in sys.modules:
        return sys.modules[PACKAGE]
    spec = importlib.util.spec_from_file_location(PACKAGE, VENDOR / "__init__.py",
                                                  submodule_search_locations=[str(VENDOR)])
    if spec is None or spec.loader is None:
        raise RuntimeError(f"could not load the vendored HiDream-O1 package from {VENDOR}")
    pkg = importlib.util.module_from_spec(spec)
    sys.modules[PACKAGE] = pkg
    spec.loader.exec_module(pkg)
    importlib.import_module(f"{PACKAGE}.pipeline")
    qvl = importlib.import_module(f"{PACKAGE}.qwen3_vl_transformers")
    give_default_rope(qvl)
    adapt_causal_mask(qvl)
    fp32_rope_on_mps(qvl)
    unipc_step_on_cpu(importlib.import_module(f"{PACKAGE}.fm_solvers_unipc"))
    return pkg


def load(dirs: dict[str, Path], device: str = "mps") -> Loaded:
    """(model, processor, generate_image), the model in bfloat16 on `device`, every load-time adaptation applied."""
    import torch
    from transformers import AutoProcessor

    model_dir = dirs[MODEL_ID]
    pkg = vendored()
    processor = AutoProcessor.from_pretrained(model_dir)
    add_special_tokens(processor.tokenizer if hasattr(processor, "tokenizer") else processor)
    model, info = pkg.qwen3_vl_transformers.Qwen3VLForConditionalGeneration.from_pretrained(
        model_dir, torch_dtype=torch.bfloat16, output_loading_info=True)
    refuse_partial_load(info)
    realias_rope(model)
    restore_vision_rope(model)
    refuse_meta_tensors(model)
    return model.to(device).eval(), processor, pkg.pipeline.generate_image


def on_step(step_idx: int, total: int, preview: Callable[[], Any]) -> None:
    """`generate_image`'s step callback (the vendored pipeline.py calls `callback(step_idx, len(timesteps), preview)`
    after each step, from 0): prints step `step_idx + 1` of `total` (docs/plans/archive/image-generation.md R25); the preview,
    a decode of the step's prediction, is never asked for."""
    common.print_step(step_idx + 1, total)


def sample(loaded: Loaded, text: str, refs: list[str], width: int, height: int, seed: int) -> Any:
    """One `generate_image` call at the published settings, the model wrapped in `NoFlashAttention`, each step printed
    by `on_step`."""
    model, processor, generate_image = loaded
    return generate_image(model=NoFlashAttention(model), processor=processor, prompt=text, ref_image_paths=refs,
                          height=height, width=width, num_inference_steps=STEPS,
                          guidance_scale=GUIDANCE["guidance_scale"], shift=GUIDANCE["shift"], timesteps_list=None,
                          scheduler_name="default", seed=seed, callback=on_step)


def edit_with_reference_file(loaded: Loaded, image: Any, instruction: str, seed: int) -> Any:
    """Without it the edit has no reference image: `generate_image` reads references from file paths only
    (`ref_image_paths`), never an image object. The input, already upright and RGB, is written to a PNG in a temporary
    folder for the one call, and the size asked for is its own."""
    with tempfile.TemporaryDirectory(prefix="o1-") as folder:
        ref = Path(folder) / "reference.png"
        image.save(ref, format="PNG")
        return sample(loaded, instruction.strip(), [str(ref)], image.width, image.height, seed)
