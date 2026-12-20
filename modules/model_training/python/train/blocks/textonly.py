# A fused Mistral3 model made an honest text-only one (docs/plans/archive/model-training-team.md R16; its build notes "What is
# copied from the Pico V3 tools", `fuse`). Made from `textonly_fused.py` of the Pico V3 pipeline at its snapshot commit
# 41155a00, as the Pico V3 tools at their commit 5b885f55 carry it (vendor/pico-v2/v2pipeline/convert/, Apache-2.0):
# `CARRY`, `VISION_ONLY`, `PREFIX`, `tensor_sha`, `strip_prefix` and `text_only_config` copied unchanged; its `main`
# made `text_only`, with these changes and no other:
#
# - the files it carries (the tokenizer and generation files) are taken from the base's folder, not the fuse's: a LoRA
#   changes no tokenizer, and mlx-lm's save writes them again through transformers, whose bytes are not the base's;
# - what it raised as `SystemExit` is the block's refusal; it prints nothing.
#
# Why it exists, in the tool's words: MLX's fuse drops the vision tower but leaves the config declaring
# `Mistral3ForConditionalGeneration` with `vision_config: null`; the weights are text-only and the config says
# vision-language, which vLLM and transformers refuse. Tensors are renamed (`language_model.model.x` -> `model.x`) and
# rewritten byte-identically, verified per tensor; the config is flattened and declares `Ministral3ForCausalLM`.

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

from blocks import Refused

#: Copied through unchanged: the tokenizer and generation surfaces.
CARRY = ("tokenizer.json", "tokenizer_config.json", "chat_template.jinja",
         "generation_config.json", "special_tokens_map.json", "tokenizer.model")

#: Config keys that exist only to describe a vision stack this model does not have.
VISION_ONLY = ("vision_config", "image_token_index", "multimodal_projector_bias",
               "projector_hidden_act", "spatial_merge_size", "vision_feature_layer")

PREFIX = "language_model."


def tensor_sha(t) -> str:
    """sha256 of a tensor's raw bytes, for ANY dtype.

    Going through `.numpy()` raised `TypeError: Got unsupported ScalarType
    BFloat16` -- numpy has no bfloat16, and these weights are bfloat16. Viewing the
    flattened tensor as uint8 reinterprets the same memory without converting it,
    so the comparison stays a byte comparison. Casting to float32 instead would
    have "worked" and quietly compared something other than what gets written.
    """
    import torch

    flat = t.detach().cpu().contiguous().reshape(-1)
    return hashlib.sha256(flat.view(torch.uint8).numpy().tobytes()).hexdigest()


def strip_prefix(name: str) -> str:
    """`language_model.model.layers.0.x` -> `model.layers.0.x`.

    Only the leading wrapper prefix goes. A tensor that does not carry it is
    returned unchanged rather than silently mangled -- if the layout is not what
    this script expects, the caller should find out from the verification step, not
    from a model that loads and produces noise.
    """
    return name[len(PREFIX):] if name.startswith(PREFIX) else name


def text_only_config(cfg: dict) -> dict:
    """Flatten `text_config` to the top level and declare a causal LM.

    `text_config` holds the real hyperparameters; the outer object is the
    multimodal wrapper. Flattening is what makes the config match the renamed
    tensors.
    """
    tc = dict(cfg.get("text_config") or {})
    if not tc:
        raise Refused("fuse: the fused config has no text_config to flatten")
    out = {k: v for k, v in cfg.items() if k not in VISION_ONLY and k != "text_config"}
    # The nested model_type is the authoritative one: the wrapper says `mistral3`,
    # the text half says `ministral3`, and the text half is what remains.
    model_type = tc.pop("model_type", None) or out.get("model_type")
    out.update(tc)
    out["model_type"] = model_type
    out["architectures"] = ["Ministral3ForCausalLM"]
    return out


def text_only(src: Path, out: Path, base: Path) -> int:
    """`src`, a fuse's output, written text-only to `out`, which must not exist, carrying the base's files; the count of
    tensors verified byte-identical."""
    if out.exists():
        raise Refused(f"fuse: {out} exists; refusing to write over it")
    from safetensors.torch import load_file, save_file

    src_cfg = json.loads((src / "config.json").read_text())
    idx = json.loads((src / "model.safetensors.index.json").read_text())
    out.mkdir(parents=True)

    new_map: dict[str, str] = {}
    checked = 0
    for shard in sorted(set(idx["weight_map"].values())):
        tens = load_file(str(src / shard))
        out_t = {}
        for k, v in tens.items():
            nk = strip_prefix(k)
            out_t[nk] = v
            new_map[nk] = shard
        save_file(out_t, str(out / shard), metadata={"format": "pt"})
        # VERIFY THE BYTES, not the shapes. A rename must not alter a value, and
        # "it loaded" is not evidence of that.
        back = load_file(str(out / shard))
        for k, v in tens.items():
            nk = strip_prefix(k)
            if tensor_sha(v) != tensor_sha(back[nk]):
                raise Refused(f"fuse: {k} -> {nk} changed bytes")
            checked += 1
        del tens, back

    (out / "model.safetensors.index.json").write_text(json.dumps(
        {"metadata": idx.get("metadata", {}), "weight_map": new_map}, indent=2) + "\n")
    (out / "config.json").write_text(json.dumps(text_only_config(src_cfg), indent=2) + "\n")
    for f in CARRY:
        if (base / f).is_file():
            shutil.copy2(base / f, out / f)
    return checked
