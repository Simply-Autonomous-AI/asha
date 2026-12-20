# The identity check of a fuse (docs/plans/archive/model-training-team.md R10, R16; Answered 91), shared by `parity` and
# `fuse`: a fused model compared with its base tensor by tensor, by value, and its tensor count with the profile's.
# Made from `fuse_identity.py` of the Pico V3 pipeline at its snapshot commit 41155a00, as the Pico V3 tools at their
# commit 5b885f55 carry it (vendor/pico-v2/v2pipeline/convert/, Apache-2.0): `weight_map`, `categorise`, `Drift` and
# `compare` copied unchanged but for `compare`'s progress argument, which no block passes and which is dropped; its
# `main`, `verdict` and printing are not copied. What is new is `faults`, Answered 91's rule over a `Drift`:
#
# - the tensors missing from the fused model must be exactly the parts MLX's fuse drops of the base's architecture
#   (`DROPPED_BY_TYPE`), no more and no fewer: a Mistral3 base's `vision_tower.*` and `multi_modal_projector.*`, as
#   MLX keeps its language model alone; nothing of a Qwen3 base, which is a language model alone (R11);
# - nothing may be added, and no shared tensor may change shape;
# - for `parity`'s empty fuse, every shared tensor must be equal by value (the `--lr 0` identity); for `fuse`, every
#   shared tensor but the ones the adapter's LoRA modules target (R16: "the identity of an untrained tensor");
# - the fused model's count of tensors must be the profile's `tensors`.
#
# A value that is not a number is a change: `d != 0` holds for NaN, where the tool's `d > 0` did not.
#
# `weight_map` reads a single-file checkpoint too, as `_load_index` of `repair_fused.py` (the same tools, the same
# commits) does: a checkpoint with no `model.safetensors.index.json` and one `model.safetensors`, as the Qwen3 base is
# published, has every tensor in that file; here its names are read from the file's safetensors header, with no
# package.

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from blocks import Refused

CACHE_LIMIT_BYTES = 8 * 1024**3

# The base's parts MLX's fuse drops (Answered 91), as name prefixes, by the base's config.json `model_type`.
DROPPED_BY_TYPE = {"mistral3": ("vision_tower.", "multi_modal_projector."), "qwen3": ()}
INDEX = "model.safetensors.index.json"
SINGLE = "model.safetensors"
# A safetensors file begins with its header's length, 8 bytes little-endian.
HEADER_LENGTH = 8
# At most this many names are written in a fault; the count is always written.
NAMED = 5


def weight_map(model_dir: Path) -> dict[str, str]:
    """Each tensor's file: the index's map, or every name of a single file's header."""
    idx = model_dir / INDEX
    if idx.exists():
        return json.loads(idx.read_text())["weight_map"]
    single = model_dir / SINGLE
    if not single.is_file():
        raise FileNotFoundError(f"{model_dir} holds neither {INDEX} nor {SINGLE}")
    with open(single, "rb") as f:
        header = json.loads(f.read(int.from_bytes(f.read(HEADER_LENGTH), "little")))
    return {name: SINGLE for name in header if name != "__metadata__"}


def has_weights(model_dir: Path) -> bool:
    """Whether `weight_map` finds the folder's tensors: an index, or a single file."""
    return (model_dir / INDEX).is_file() or (model_dir / SINGLE).is_file()


def categorise(name: str) -> str:
    """Which part of the network a tensor belongs to.

    `norm` is the category that matters: LoRA never targets normalisation, so
    a norm that moved was moved by the fuse.
    """
    if "norm" in name:
        return "norm"
    if any(k in name for k in ("q_proj", "k_proj", "v_proj", "o_proj")):
        return "attn-proj"
    if any(k in name for k in ("gate_proj", "up_proj", "down_proj")):
        return "mlp-proj"
    if "embed" in name or "lm_head" in name:
        return "embed/head"
    return "other"


@dataclass
class Drift:
    missing_from_fused: list = field(default_factory=list)
    added_in_fused: list = field(default_factory=list)
    shape_mismatches: list = field(default_factory=list)
    by_category: dict = field(default_factory=dict)   # cat -> [(name, maxdiff)]

    def changed(self, category: str) -> list:
        return [(n, d) for n, d in self.by_category.get(category, []) if d > 0]

    @property
    def norms_changed(self) -> list:
        return self.changed("norm")

    def is_identity(self) -> bool:
        """True when NOTHING moved — the claim `--lr 0` must satisfy."""
        if self.missing_from_fused or self.added_in_fused or self.shape_mismatches:
            return False
        return all(d == 0 for vals in self.by_category.values() for _, d in vals)


def compare(base_dir: Path, fused_dir: Path) -> Drift:
    """Tensor-by-tensor comparison. Needs mlx: safetensors' numpy backend
    cannot read bfloat16, which is what this base is stored in."""
    import mlx.core as mx

    # Bounded as every block that loads MLX bounds it: job.py counts the bound in peakGiB.
    mx.set_cache_limit(CACHE_LIMIT_BYTES)
    bi, fi = weight_map(base_dir), weight_map(fused_dir)
    drift = Drift(missing_from_fused=sorted(set(bi) - set(fi)),
                  added_in_fused=sorted(set(fi) - set(bi)))
    cache: dict = {}

    def shard(d: Path, f: str):
        k = str(d / f)
        if k not in cache:
            cache[k] = mx.load(k)
        return cache[k]

    shared = sorted(set(bi) & set(fi))
    for name in shared:
        b = shard(base_dir, bi[name])[name].astype(mx.float32)
        f = shard(fused_dir, fi[name])[name].astype(mx.float32)
        if b.shape != f.shape:
            drift.shape_mismatches.append((name, -1.0))
            continue
        d = float(mx.max(mx.abs(f - b)).item())
        drift.by_category.setdefault(categorise(name), []).append((name, d))
    return drift


def _names(names):
    shown = ", ".join(names[:NAMED])
    return shown if len(names) <= NAMED else f"{shown} and {len(names) - NAMED} more"


def faults(drift: Drift, fused_count: int, tensors: int, dropped: tuple, trained=lambda name: False) -> list[str]:
    """Each way the fuse broke Answered 91's rule, in a fixed order; empty when it holds. `dropped` is the prefixes of
    the parts the fuse drops of the base's architecture (`DROPPED_BY_TYPE`); `trained(name)` says whether a tensor is
    one the adapter may move."""
    found = []
    if fused_count != tensors:
        found.append(f"the fused model holds {fused_count} tensors, the profile {tensors}")
    lost = [n for n in drift.missing_from_fused if not (dropped and n.startswith(dropped))]
    if lost:
        found.append(f"{len(lost)} tensor(s) of the base missing from the fused model: {_names(lost)}")
    if drift.added_in_fused:
        found.append(f"{len(drift.added_in_fused)} tensor(s) not in the base: {_names(drift.added_in_fused)}")
    vision = sorted(_kept_of(drift, dropped))
    if vision:
        found.append(f"{len(vision)} vision tensor(s) kept: {_names(vision)}")
    if drift.shape_mismatches:
        found.append(f"{len(drift.shape_mismatches)} tensor(s) changed shape: "
                     f"{_names([n for n, _ in drift.shape_mismatches])}")
    for category in sorted(drift.by_category):
        moved = [n for n, d in drift.by_category[category] if d != 0 and not trained(n)]
        if moved:
            found.append(f"{len(moved)} {category} tensor(s) moved: {_names(moved)}")
    return found


def _kept_of(drift: Drift, dropped: tuple) -> list[str]:
    """The tensors of a part the fuse must drop that it kept: present in both models."""
    if not dropped:
        return []
    return [n for vals in drift.by_category.values() for n, _ in vals if n.startswith(dropped)] + [
        n for n, _ in drift.shape_mismatches if n.startswith(dropped)]


def architecture_of(base_dir, block: str) -> str:
    """The base's config.json `model_type`, one `DROPPED_BY_TYPE` knows; refused, naming it, otherwise."""
    try:
        with open(Path(base_dir) / "config.json", encoding="utf-8") as f:
            model_type = json.load(f).get("model_type")
    except (OSError, ValueError, AttributeError):
        raise Refused(f"{block}: the base's config.json could not be read")
    if model_type not in DROPPED_BY_TYPE:
        raise Refused(f"{block}: no identity rule of a fuse is known for a {model_type} base")
    return model_type
