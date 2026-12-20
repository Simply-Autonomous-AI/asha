# The `parity` block (docs/plans/archive/model-training-team.md R10; its build notes "The blocks" and "What is copied from the
# Pico V3 tools"; Answered 46, 91 and 92): the base's empty fuse, made and checked. Made from `fuse_identity.py` of the
# Pico V3 pipeline (blocks/fusecheck.py, which names its source): an adapter that changes nothing, fused into the base
# by mlx-lm's own `fuse` command, must give back the base's language model unchanged, by value. The measuring of the
# base is the director's, after it (R10): it starts `quantise` of this job's `fused/`, then the base's readings.
#
# What it does, in order:
#
# 1. reads the base's profile (`bases/<base>.json`): its `tensors`, the fused count (Answered 91), and its
#    `loraTargets`, the module paths of each decoder layer LoRA may adapt;
# 2. makes the empty adapter in `out/adapter/` by mlx-lm's own LoRA initialisation — the base loaded lazily (no weight
#    read), frozen, and every module of both groups made a LoRA layer by `linear_to_lora_layers` over every layer, as
#    the Pico V3 trainer adapts them (`num_layers` -1) at mlx-lm's own defaults (rank 8, scale 20.0, dropout 0.0;
#    `lora_a` drawn from a seed of 0) — its trainable parameters saved as `adapters.safetensors`, beside the
#    `adapter_config.json` mlx-lm's `load_adapters` reads. Every `lora_b` is zero, so the update `scale · B·A` is zero;
#    a target that matches no module of a layer is refused, since it would adapt nothing and fuse cleanly (the Pico V3
#    trainer's defect of 2026-09-19);
# 3. runs `python -m mlx_lm fuse --model <base> --adapter-path out/adapter --save-path out/fused` in this environment,
#    offline, bounded at 6 h, the manifest's bound for a block that loads a model until probe P3 sets it;
# 4. compares `out/fused/` with the base (blocks/fusecheck.py) and refuses unless Answered 91's rule holds for the
#    base's architecture (its config.json `model_type`: what the fuse drops of a `mistral3` base, nothing of a `qwen3`
#    one) and the fused count is the profile's. A base is a sharded checkpoint with its index or one
#    `model.safetensors`, as the Qwen3 base is published.
#
# What it answers: `tensors`, the fused model's count (Answered 46). Its peak is the larger of its own and the fuse's
# (job.py reads both).
#
# Arguments: `base`, the base's profile id, whose folder the daemon hands the job as `--model <base>=<folder>`.

import json
import os
import subprocess
import sys
from pathlib import Path

from blocks import Refused
from blocks.fusecheck import DROPPED_BY_TYPE, INDEX, SINGLE, architecture_of, compare, faults, has_weights, weight_map
from blocks.profile import lora_targets_of, read_profile, tensors_of

BLOCK = "parity"
# mlx-lm's own LoRA defaults (mlx_lm/tuner/lora.py, LoRALinear), and every layer (the Pico V3 trainer's num_layers).
RANK = 8
SCALE = 20.0
LAYERS = -1
SEED = 0
# MLX's buffer cache bounded as every block that loads MLX bounds it (train, measure, influence): job.py counts the bound
# in peakGiB.
CACHE_LIMIT_BYTES = 8 * 1024**3
FUSE_TIMEOUT_S = 6 * 3600
# The lines of the fuse's own standard error a failure quotes.
TAIL = 20


# Hugging Face's libraries told to reach nothing, in this process and the fuse's: every model is a folder.
OFFLINE = {"HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1", "HF_HUB_DISABLE_TELEMETRY": "1"}


def empty_adapter(base_dir, keys, into):
    """mlx-lm's own LoRA initialisation over `keys` in every layer, saved as an adapter whose update is zero."""
    import mlx.core as mx
    from mlx.utils import tree_flatten
    from mlx_lm.tuner.utils import linear_to_lora_layers
    from mlx_lm.utils import load_model

    mx.set_cache_limit(CACHE_LIMIT_BYTES)
    mx.random.seed(SEED)
    model, _config = load_model(Path(base_dir), lazy=True)
    model.freeze()
    parameters = {"rank": RANK, "scale": SCALE, "dropout": 0.0, "keys": keys}
    linear_to_lora_layers(model, LAYERS, parameters)
    for index, layer in enumerate(model.layers):
        made = {name for name, module in layer.named_modules() if hasattr(module, "lora_b")}
        missing = [k for k in keys if k not in made]
        if missing:
            raise Refused(f"{BLOCK}: the loraTargets {', '.join(missing)} match no module of layer {index} of the base")
    weights = dict(tree_flatten(model.trainable_parameters()))
    for name, value in weights.items():
        if name.endswith(".lora_b") and mx.any(value != 0).item():
            raise Refused(f"{BLOCK}: mlx-lm's LoRA initialisation left {name} not zero")
    os.makedirs(into)
    mx.save_safetensors(os.path.join(into, "adapters.safetensors"), weights)
    config = {"fine_tune_type": "lora", "num_layers": LAYERS, "lora_parameters": parameters}
    with open(os.path.join(into, "adapter_config.json"), "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2, sort_keys=True)
        f.write("\n")


def fuse(base_dir, adapter, into, block=BLOCK):
    """mlx-lm's own fuse, as a child process of this environment's interpreter; a failure is refused with its tail.
    `fuse` runs it too, naming itself in a refusal."""
    command = [sys.executable, "-I", "-B", "-m", "mlx_lm", "fuse",
               "--model", base_dir, "--adapter-path", adapter, "--save-path", into]
    try:
        done = subprocess.run(command, capture_output=True, text=True, env={**os.environ, **OFFLINE},
                              timeout=FUSE_TIMEOUT_S, check=False)
    except subprocess.TimeoutExpired:
        raise Refused(f"{block}: mlx_lm fuse did not finish within {FUSE_TIMEOUT_S} s")
    if done.returncode != 0:
        tail = " | ".join(done.stderr.strip().splitlines()[-TAIL:])
        raise Refused(f"{block}: mlx_lm fuse exited {done.returncode}: {tail}")


def run(job):
    base = job.arguments.get("base")
    profile = read_profile(base, BLOCK)
    tensors = tensors_of(profile, base, BLOCK)
    targets = lora_targets_of(profile, base, BLOCK)
    base_dir = job.models.get(base)
    if base_dir is None:
        raise Refused(f"{BLOCK}: the base {base} has no folder among the models given")
    if not has_weights(Path(base_dir)):
        raise Refused(f"{BLOCK}: the base {base}'s folder holds neither {INDEX} nor {SINGLE}")
    dropped = DROPPED_BY_TYPE[architecture_of(base_dir, BLOCK)]
    os.environ.update(OFFLINE)
    adapter = os.path.join(job.out, "adapter")
    fused = os.path.join(job.out, "fused")
    empty_adapter(base_dir, targets["attention"] + targets["mlp"], adapter)
    fuse(base_dir, adapter, fused)
    try:
        drift = compare(Path(base_dir), Path(fused))
        count = len(weight_map(Path(fused)))
    except (OSError, ValueError, KeyError) as error:
        raise Refused(f"{BLOCK}: the fused model could not be compared with the base: {error}")
    found = faults(drift, count, tensors, dropped)
    if found:
        raise Refused(f"{BLOCK}: the empty fuse is not the base: {'; '.join(found)}")
    return {"tensors": count}
