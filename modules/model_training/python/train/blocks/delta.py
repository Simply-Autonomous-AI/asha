# The `delta` block (docs/plans/archive/model-training-team.md, its build notes "The blocks" and "What is copied from the Pico
# V3 tools"): where and how much an adapter wrote, by layer, read from the adapter file alone, with no model loaded and
# no GPU. Made from `adapter_delta.py` of the Pico V3 tools at their commit 5b885f55 (`_header`, `_to_f32`,
# `read_tensor`, `load_adapter`, `factor`, `frob`, `inner`, `module_stats` and `analyse`, and its constants `KEY` and
# `DTYPES`), with these changes and no other:
#
# - its one adapter is the `train` job's, `adapter/adapters.safetensors` of that job's output, and its `--scale` is
#   that adapter's own, `lora_parameters.scale` of `adapter/adapter_config.json` beside it (mlx-lm applies that scale
#   to every module's change), never a figure given;
# - it has no `--base-dir` or `--relative`, which read the base's weights (the block loads no model), so
#   `decision_direction` and `base_norms` are not copied, and no module has `decisionShare` or `relative`;
# - the tool's report is written to `out/delta.json`, `sources` the adapter's path under the job's folder and `scale`
#   the scale it was read at, and its main figures are the result's `numbers`;
# - what it raised as an error, or could not read, is the job's refusal, and a factor holding a value that is not
#   finite is refused by its module.
#
# What it answers: `numbers` — `delta.modules`, the modules the adapter trained; `delta.total`, the size (Frobenius
# norm) of its whole change; `delta.layer.<n>`, each layer's; and `delta.<projection>`, each attention projection's.
#
# Arguments: `adapter`, the `train` job's output, required.

import json
import math
import os
import re
import struct
from pathlib import Path

import numpy as np

from blocks import Refused

KEY = re.compile(r"layers\.(\d+)\.self_attn\.(q_proj|k_proj|v_proj|o_proj)\.lora_(a|b)$")
DTYPES = {"F32": np.float32, "F16": np.float16, "BF16": np.uint16, "F64": np.float64}
ADAPTER = "adapter/adapters.safetensors"
CONFIG = "adapter/adapter_config.json"


def _header(path: Path) -> tuple[dict, int]:
    with open(path, "rb") as fh:
        n = struct.unpack("<Q", fh.read(8))[0]
        return json.loads(fh.read(n)), 8 + n


def _to_f32(raw: np.ndarray, dtype: str) -> np.ndarray:
    if dtype == "BF16":
        # bfloat16 is the top 16 bits of an IEEE float32.
        return (raw.astype(np.uint32) << 16).view(np.float32)
    return raw.astype(np.float32)


def read_tensor(path: Path, name: str, rows: list[int] | None = None) -> np.ndarray:
    """One tensor from a safetensors file as float32; `rows` reads only those
    rows of a 2-D tensor (the LM head is 131072 x 4096 — two rows are enough)."""
    header, base = _header(path)
    meta = header[name]
    shape, dtype = meta["shape"], meta["dtype"]
    start, _end = meta["data_offsets"]
    mm = np.memmap(path, dtype=DTYPES[dtype], mode="r", offset=base + start,
                   shape=tuple(shape))
    if rows is not None:
        return _to_f32(np.stack([np.array(mm[r]) for r in rows]), dtype)
    return _to_f32(np.array(mm), dtype)


def load_adapter(path: Path, scale: float = 1.0) -> dict[tuple[int, str], tuple]:
    """{(layer, proj): (A [in, r], B [r, out], scale)} from an mlx-lm adapter."""
    header, _ = _header(path)
    found: dict[tuple[int, str], dict] = {}
    for name in header:
        m = KEY.search(name)
        if m:
            found.setdefault((int(m.group(1)), m.group(2)), {})[m.group(3)] = name
    out = {}
    for key, parts in sorted(found.items()):
        if set(parts) != {"a", "b"}:
            raise ValueError(f"{path}: {key} has lora_{'/'.join(parts)} only")
        out[key] = (read_tensor(path, parts["a"]).astype(np.float64),
                    read_tensor(path, parts["b"]).astype(np.float64), scale)
    if not out:
        raise ValueError(f"{path}: no self_attn lora_a/lora_b tensors found")
    return out


def factor(a: np.ndarray, b: np.ndarray, scale: float):
    """dW = (A B).T * scale, as Qb (core) Qa.T with an r x r core."""
    qa, ra = np.linalg.qr(a)            # a  [in, r]  = qa [in, r]  ra [r, r]
    qb, rb = np.linalg.qr(b.T)          # b.T [out, r] = qb [out, r] rb [r, r]
    core = scale * (rb @ ra.T)          # dW = qb core qa.T   [out, in]
    return qb, core, qa


def frob(a: np.ndarray, b: np.ndarray, scale: float) -> float:
    return float(abs(scale) * np.sqrt(max(0.0, np.trace((a.T @ a) @ (b @ b.T)))))


def inner(x: tuple, y: tuple) -> float:
    """<dW_x, dW_y>_F for two modules of the same shape, on the factors."""
    (a1, b1, s1), (a2, b2, s2) = x, y
    return float(s1 * s2 * np.trace((a1.T @ a2) @ (b2 @ b1.T)))


def module_stats(a, b, scale, direction: np.ndarray | None) -> dict:
    qb, core, _qa = factor(a, b, scale)
    sv = np.linalg.svd(core, compute_uv=False)
    energy = float((sv ** 2).sum())
    stats = {
        "frob": float(np.sqrt(energy)),
        "singular": [round(float(s), 6) for s in sv],
        # how many directions carry the change: 1.0 = one direction, r = evenly spread
        "effectiveRank": round(float(energy ** 2 / (sv ** 4).sum()), 3) if energy else 0.0,
    }
    if direction is not None and qb.shape[0] == direction.shape[0]:
        # share of dW's OUTPUT energy along the unit direction: |d.T dW|^2 / |dW|^2
        row = (direction @ qb) @ core
        share = float((row ** 2).sum() / energy) if energy else 0.0
        stats["decisionShare"] = share
        stats["decisionVsChance"] = round(share * direction.shape[0], 3)
    return stats


def analyse(adapters: dict[str, dict], direction=None, wnorms=None) -> dict:
    report = {"adapters": {}, "pairs": {}}
    for label, mods in adapters.items():
        per, total = {}, 0.0
        for (layer, proj), (a, b, scale) in mods.items():
            stats = module_stats(a, b, scale, direction if proj == "o_proj" else None)
            if wnorms and (layer, proj) in wnorms:
                stats["relative"] = stats["frob"] / wnorms[(layer, proj)]
            per[f"{layer}.{proj}"] = stats
            total += stats["frob"] ** 2
        by_layer = {}
        for name, stats in per.items():
            layer = name.split(".")[0]
            by_layer[layer] = by_layer.get(layer, 0.0) + stats["frob"] ** 2
        by_proj = {}
        for name, stats in per.items():
            proj = name.split(".")[1]
            by_proj[proj] = by_proj.get(proj, 0.0) + stats["frob"] ** 2
        report["adapters"][label] = {
            "modules": len(per),
            "totalFrob": float(np.sqrt(total)),
            "byLayer": {k: float(np.sqrt(v)) for k, v in sorted(by_layer.items(), key=lambda kv: int(kv[0]))},
            "byProjection": {k: float(np.sqrt(v)) for k, v in sorted(by_proj.items())},
            "perModule": per,
        }
    labels = list(adapters)
    for i, x in enumerate(labels):
        for y in labels[i + 1:]:
            common = sorted(set(adapters[x]) & set(adapters[y]))
            num = nx = ny = 0.0
            per = {}
            for key in common:
                ip = inner(adapters[x][key], adapters[y][key])
                fx = frob(*adapters[x][key]); fy = frob(*adapters[y][key])
                per[f"{key[0]}.{key[1]}"] = round(ip / (fx * fy), 4) if fx and fy else 0.0
                num += ip; nx += fx ** 2; ny += fy ** 2
            report["pairs"][f"{x}|{y}"] = {
                "cosine": round(num / np.sqrt(nx * ny), 4) if nx and ny else 0.0,
                # |dW_x - dW_y| relative to |dW_x|: what x wrote that y did not
                "differenceOverX": round(float(np.sqrt(max(0.0, nx + ny - 2 * num)) / np.sqrt(nx)), 4) if nx else 0.0,
                "perModule": per,
            }
    return report


def scale_of(folder):
    """The adapter's own `lora_parameters.scale`: a number above 0, never a boolean."""
    refusal = Refused(f"delta: the adapter job's {CONFIG} holds no lora_parameters.scale that is a positive number")
    try:
        with open(os.path.join(folder, CONFIG), encoding="utf-8") as f:
            config = json.load(f)
    except (OSError, ValueError):
        raise refusal
    parameters = config.get("lora_parameters") if isinstance(config, dict) else None
    scale = parameters.get("scale") if isinstance(parameters, dict) else None
    if isinstance(scale, bool) or not isinstance(scale, (int, float)) or not math.isfinite(scale) or scale <= 0:
        raise refusal
    return float(scale)


def dtypes_of(path):
    """Each tensor's dtype in the file's header; a file it cannot read is refused."""
    try:
        header, _ = _header(path)
    except (OSError, ValueError, struct.error) as error:
        raise Refused(f"delta: the adapter file could not be read: {error}")
    for name, meta in header.items():
        if KEY.search(name) and meta.get("dtype") not in DTYPES:
            raise Refused(f"delta: the adapter holds a tensor of dtype {meta.get('dtype')}, which it does not read")


def run(job):
    folder = job.arguments.get("adapter")
    if not isinstance(folder, str):
        raise Refused("delta: no adapter argument")
    path = Path(folder) / ADAPTER
    if not path.is_file():
        raise Refused(f"delta: the adapter job left no {ADAPTER}")
    scale = scale_of(folder)
    dtypes_of(path)
    try:
        modules = load_adapter(path, scale)
    except (OSError, ValueError, struct.error) as error:
        raise Refused(f"delta: {error}")
    for (layer, proj), (a, b, _scale) in modules.items():
        if not (np.isfinite(a).all() and np.isfinite(b).all()):
            raise Refused(f"delta: the adapter holds a value that is not finite, in {layer}.{proj}")
    report = analyse({"adapter": modules})
    report["tool"] = "adapter_delta.py"
    report["sources"] = {"adapter": os.path.relpath(path, job.dir)}
    report["baseDir"] = None
    report["scale"] = scale
    temporary = os.path.join(job.out, "delta.json.partial")
    with open(temporary, "w", encoding="utf-8") as f:
        f.write(json.dumps(report, indent=2) + "\n")
    os.replace(temporary, os.path.join(job.out, "delta.json"))
    entry = report["adapters"]["adapter"]
    numbers = {"delta.modules": entry["modules"], "delta.total": entry["totalFrob"]}
    numbers.update({f"delta.layer.{layer}": size for layer, size in entry["byLayer"].items()})
    numbers.update({f"delta.{proj}": size for proj, size in entry["byProjection"].items()})
    return {"numbers": numbers}
