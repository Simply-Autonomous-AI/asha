# The `fuse` block (docs/plans/archive/model-training-team.md R16; its build notes "The blocks" and "What is copied from the
# Pico V3 tools"; Answered 46 and 91): a trained adapter fused into the base, checked, and written as the safetensors a
# release ships. `mlx_lm fuse` does the fusing, as `parity` runs it (blocks/parity.py); the identity check is
# blocks/fusecheck.py's, always run; the packaging is the base's architecture's.
#
# What it does, in order:
#
# 1. reads the base's profile (its `tensors` and `loraTargets`) and the `train` job's adapter
#    (`adapter/adapters.safetensors` and `adapter/adapter_config.json`); every module the adapter trains must be one of
#    the profile's targets, and a tensor the adapter trains is the `.weight` of a module it holds `lora_a` and `lora_b`
#    for;
# 2. runs `mlx_lm fuse` into `out/.fused-mlx/`;
# 3. refuses unless Answered 91's rule holds (R16): the fused count the profile's, the tensors missing exactly the
#    vision tower's and the projector's, nothing added, no shape changed, and every tensor the adapter does not train
#    equal to the base's by value;
# 4. packages it in `out/fused/` by the base's architecture, read from its `config.json`, and removes `out/.fused-mlx/`:
#    a `mistral3` base is made text-only (blocks/textonly.py, byte-verified, the base's tokenizer files carried); a
#    `qwen3` base (R11's second) is written as the base is published (blocks/asbase.py, after `repair_fused.py` of the
#    same tools: the base's own copies of what a LoRA does not change). A base of another architecture is refused: no
#    packaging is built for it;
# 5. reads the chat template it wrote, `out/fused/chat_template.jinja`, and answers its sha256 as UTF-8 bytes, which
#    the director compares with the profile's (R16).
#
# What it answers: `tensors`, the fused count, and `chatTemplateSha256` (Answered 46).
#
# Arguments: `base`, the base's profile id, whose folder the daemon hands the job as `--model <base>=<folder>`;
# `adapter`, the `train` job's output.

import hashlib
import json
import os
import re
import shutil
from pathlib import Path

from blocks import Refused
from blocks.asbase import as_base
from blocks.fusecheck import DROPPED_BY_TYPE, compare, faults, weight_map
from blocks.parity import OFFLINE, fuse
from blocks.profile import lora_targets_of, read_profile, tensors_of
from blocks.textonly import text_only

BLOCK = "fuse"
ADAPTER = "adapter/adapters.safetensors"
CONFIG = "adapter/adapter_config.json"
TEMPLATE = "chat_template.jinja"
# https://regex101.com/?regex=%5E%28.%2A%5C.layers%5C.%5Cd%2B%5C.%28.%2B%29%29%5C.lora_%28a%7Cb%29%24&testString=language_model.model.layers.3.self_attn.q_proj.lora_a
# — an adapter tensor: its module's path (group 1), the path within its layer (group 2) and its half; it matches
# "language_model.model.layers.3.self_attn.q_proj.lora_a" with "self_attn.q_proj" as group 2.
LORA = re.compile(r"^(.*\.layers\.\d+\.(.+))\.lora_(a|b)$")
# The architectures a fuse is packaged for, by the base's config.json `model_type`, each with its packaging.
PACKAGED = {"mistral3": text_only, "qwen3": as_base}


def adapter_header(path):
    """The adapter file's tensor names, from its safetensors header; a file it cannot read is refused."""
    try:
        with open(path, "rb") as f:
            size = int.from_bytes(f.read(8), "little")
            header = json.loads(f.read(size))
    except (OSError, ValueError) as error:
        raise Refused(f"{BLOCK}: the adapter file could not be read: {error}")
    return sorted(k for k in header if k != "__metadata__")


def trained_of(names, targets, base):
    """The base tensors the adapter trains: each module's `.weight` it holds both halves of, every module a target."""
    halves = {}
    for name in names:
        m = LORA.match(name)
        if m is None:
            raise Refused(f"{BLOCK}: the adapter holds {name}, which is no LoRA tensor of a layer")
        if m.group(2) not in targets:
            raise Refused(f"{BLOCK}: the adapter trains {m.group(2)}, which is not among the loraTargets of {base}")
        halves.setdefault(m.group(1), set()).add(m.group(3))
    broken = sorted(module for module, h in halves.items() if h != {"a", "b"})
    if broken:
        raise Refused(f"{BLOCK}: the adapter holds one half of {broken[0]} alone")
    if not halves:
        raise Refused(f"{BLOCK}: the adapter holds no LoRA tensor")
    return {f"{module}.weight" for module in halves}


def run(job):
    base = job.arguments.get("base")
    profile = read_profile(base, BLOCK)
    tensors = tensors_of(profile, base, BLOCK)
    groups = lora_targets_of(profile, base, BLOCK)
    base_dir = job.models.get(base)
    if base_dir is None:
        raise Refused(f"{BLOCK}: the base {base} has no folder among the models given")
    try:
        with open(os.path.join(base_dir, "config.json"), encoding="utf-8") as f:
            model_type = json.load(f).get("model_type")
    except (OSError, ValueError, AttributeError):
        raise Refused(f"{BLOCK}: the base {base}'s config.json could not be read")
    if model_type not in PACKAGED:
        raise Refused(f"{BLOCK}: no packaging of a fuse is built for a {model_type} base")
    folder = job.arguments.get("adapter")
    if not isinstance(folder, str):
        raise Refused(f"{BLOCK}: no adapter argument")
    for name in (ADAPTER, CONFIG):
        if not os.path.isfile(os.path.join(folder, name)):
            raise Refused(f"{BLOCK}: the adapter job left no {name}")
    trained = trained_of(adapter_header(os.path.join(folder, ADAPTER)), groups["attention"] + groups["mlp"], base)
    os.environ.update(OFFLINE)
    staging = os.path.join(job.out, ".fused-mlx")
    fuse(base_dir, os.path.join(folder, "adapter"), staging, BLOCK)
    try:
        drift = compare(Path(base_dir), Path(staging))
        count = len(weight_map(Path(staging)))
    except (OSError, ValueError, KeyError) as error:
        raise Refused(f"{BLOCK}: the fused model could not be compared with the base: {error}")
    found = faults(drift, count, tensors, DROPPED_BY_TYPE[model_type], trained=lambda name: name in trained)
    if found:
        raise Refused(f"{BLOCK}: the fused model breaks the identity of what the adapter does not train: "
                      f"{'; '.join(found)}")
    fused = Path(job.out) / "fused"
    PACKAGED[model_type](Path(staging), fused, Path(base_dir))
    shutil.rmtree(staging)
    template = fused / TEMPLATE
    if not template.is_file():
        raise Refused(f"{BLOCK}: the fused model has no {TEMPLATE}, and the base's folder none to carry")
    return {"tensors": count, "chatTemplateSha256": hashlib.sha256(template.read_bytes()).hexdigest()}
