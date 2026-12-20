# The `influence` block (docs/plans/archive/model-training-team.md R7, R14; its build notes "The blocks"; Answered 46, 72): which
# training rows push the adapted model toward which decision, with no training run — each row's first-order influence
# on a number of the loop gate, for the defect-hunter's ablations. Made from the Pico V3 tools' `row_influence.py` at
# their commit 5b885f55 (tools/, Apache-2.0): influence(row, metric) = -(grad loss(row) · grad metric) over the LoRA
# adapter's weights alone, the base frozen and the adapter's dropout off; the four metrics, each a log probability at
# the decision position averaged over a group's positions — `callAfterV2Text` (P(call) after `v2text`), `callAtStop`
# and `stopAtStop` (P(call), P(stop) where the base stopped) and `callAtCall` (P(call) where the base called); rows
# drawn evenly from the three target shapes (`call`, `text+call`, `text`), seeded; its defaults (12 rows a shape, 8
# positions a group, seed 46, at most 20,480 tokens a sequence); a row's loss the trainer's, on the tokens after its
# prompt. What changes, each the lead's call of 2026-11-29 (Status mt6x):
#
# - **Its inputs are jobs**: `adapter` (a `train` job), `set` (the `import-rows` job it trained on), `positions` (a frozen
#   `loop-gate` set, read as `measure` reads one, its first 8 positions of each group in the set's order — a frozen set
#   has no discovery half), and `base`, the profile whose folder the adapter is loaded on, an argument the director's
#   table gained for it, since row_influence.py loads the base.
# - **A row is rendered and tokenized as `train` does** (blocks/train.py `pair_of`), so its loss is the one trained on;
#   a row or a position over 20,480 tokens is passed over, as the Pico V3 tool passes it, and counted.
# - **The two tokens are the profile's** (`stop`'s first and `toolCall.start`), as `measure`'s.
#
# What it answers: `numbers`, `<metric>.row-<n>` for each row drawn, `n` its place in the set from 1, never its id
# (R14 (4)). It also leaves `out/influence.json`: the metrics' positions, mean values and gradient norms, and each row's
# place, shape, tokens, target tokens, loss, gradient norm, influences and cosines, with the counts passed over.
#
# Arguments: `base`, `adapter`, `set` and `positions`, each required.

import json
import os
import random

from blocks import Refused
from blocks.measure import one_token, read_set, sequences_of
from blocks.parity import OFFLINE
from blocks.profile import read_profile, tool_call_of
from blocks.train import TEMPLATE, pair_of, rows_of

BLOCK = "influence"
SHAPES = ("call", "text+call", "text")
ROWS_PER_SHAPE = 12
POSITIONS_PER_GROUP = 8
MAX_TOKENS = 20_480
SEED = 46
CACHE_LIMIT_BYTES = 8 * 1024**3
# metric -> (the group of positions, which of the two tokens)
METRICS = {
    "callAfterV2Text": ("v2text", "call"),
    "callAtStop": ("stop", "call"),
    "stopAtStop": ("stop", "stop"),
    "callAtCall": ("call", "call"),
}


def target_shape(row):
    """row_influence.py's: `call`, `text+call` or `text`, what the row's target teaches the model to write."""
    content = row["target"]["content"]
    if not isinstance(content, list):
        return "text"
    has_text = any(isinstance(b, dict) and b.get("type") == "text" and (b.get("text") or "").strip() for b in content)
    has_call = any(isinstance(b, dict) and b.get("type") == "toolUse" for b in content)
    if has_call:
        return "text+call" if has_text else "call"
    return "text"


def stratified(rows, per_shape, seed):
    """row_influence.py's: up to `per_shape` rows of each shape, (place from 1, row), seeded per shape."""
    out = []
    for shape in SHAPES:
        pool = [(i, r) for i, r in enumerate(rows, start=1) if target_shape(r) == shape]
        random.Random(f"{seed}:{shape}").shuffle(pool)
        out.extend(sorted(pool[:per_shape], key=lambda p: p[0]))
    return out


def _flat(grads):
    import mlx.core as mx
    import numpy as np
    from mlx.utils import tree_flatten

    items = sorted(tree_flatten(grads), key=lambda kv: kv[0])
    mx.eval([v for _, v in items])
    return np.concatenate([np.array(v.astype(mx.float32), dtype=np.float32).ravel() for _, v in items])


def _check_args(args):
    for name in ("adapter", "set", "positions"):
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} was given")
    adapter = os.path.join(args["adapter"], "adapter")
    for name in ("adapters.safetensors", "adapter_config.json"):
        if not os.path.isfile(os.path.join(adapter, name)):
            raise Refused(f"{BLOCK}: the adapter job left no adapter/{name}")
    return adapter


def run(job):
    args = job.arguments
    base = args.get("base")
    profile = read_profile(base, BLOCK)
    tool_call, stop = tool_call_of(profile, base, BLOCK)
    if not stop:
        raise Refused(f"{BLOCK}: the profile of {base} names no stop string")
    adapter = _check_args(args)
    rows = rows_of(args["set"], BLOCK)
    _, positions, _ = read_set(args["positions"], BLOCK)
    base_dir = job.models.get(base)
    if base_dir is None:
        raise Refused(f"{BLOCK}: the base {base} has no folder among the models given")
    template_path = os.path.join(base_dir, TEMPLATE)
    if not os.path.isfile(template_path):
        raise Refused(f"{BLOCK}: the base {base}'s folder holds no {TEMPLATE}")
    with open(template_path, encoding="utf-8") as f:
        template = f.read()
    os.environ.update(OFFLINE)
    return _influence(base, base_dir, adapter, template, rows, positions, tool_call["start"], stop[0], job.out)


def _influence(base, base_dir, adapter, template, rows, positions, call_text, stop_text, out):
    import mlx.core as mx
    import mlx.nn as nn
    import numpy as np
    from mlx_lm import load
    from mlx_lm.tuner.trainer import grad_checkpoint

    mx.set_cache_limit(CACHE_LIMIT_BYTES)
    model, tokenizer = load(base_dir, adapter_path=adapter)
    hf = getattr(tokenizer, "_tokenizer", tokenizer)
    ids_of = {"call": one_token(hf, call_text, "toolCall start", base, BLOCK),
              "stop": one_token(hf, stop_text, "stop string", base, BLOCK)}
    text = getattr(model, "language_model", model)
    body = text.model
    tied = not hasattr(text, "lm_head")

    def head(hidden):
        return body.embed_tokens.as_linear(hidden) if tied else text.lm_head(hidden)

    model.freeze()
    adapted = 0
    for _, module in model.named_modules():
        if hasattr(module, "lora_a") and hasattr(module, "lora_b"):
            module.unfreeze(keys=["lora_a", "lora_b"])
            module.dropout = nn.Identity()
            adapted += 1
    if not adapted:
        raise Refused(f"{BLOCK}: the adapter adapts no module of {base}")
    grad_checkpoint(body.layers[0])
    model.train()

    def row_loss(tokens, offset):
        hidden = body(mx.array([tokens[:-1]]))[0, offset - 1 :, :].astype(mx.float32)
        return nn.losses.cross_entropy(head(hidden), mx.array(tokens[offset:]), reduction="mean")

    def log_prob(ids, token):
        logits = head(body(mx.array([ids]))[0, -1, :].astype(mx.float32))
        return (logits - mx.logsumexp(logits))[token]

    grad_row = nn.value_and_grad(model, row_loss)
    grad_metric = nn.value_and_grad(model, log_prob)

    sequences = sequences_of(hf, template, positions, BLOCK, most=None)
    metrics, meta, passed = {}, {}, {"positions": 0, "rows": 0}
    for metric, (group, which) in METRICS.items():
        total, values = None, []
        for (g, *_), ids in zip(positions, sequences):
            if g != group or len(values) >= POSITIONS_PER_GROUP:
                continue
            if len(ids) > MAX_TOKENS:
                passed["positions"] += 1
                continue
            value, grads = grad_metric(ids, ids_of[which])
            vec = _flat(grads)
            total = vec if total is None else total + vec
            values.append(float(value.item()))
            mx.clear_cache()
        if values:
            metrics[metric] = total / len(values)
            meta[metric] = {"positions": len(values), "meanValue": sum(values) / len(values),
                            "gradNorm": float(np.linalg.norm(metrics[metric]))}
    if not metrics:
        raise Refused(f"{BLOCK}: no position of the set is within {MAX_TOKENS:,} tokens")
    records, numbers, kept = [], {}, {}
    for place, row in stratified(rows, ROWS_PER_SHAPE * 3, SEED):
        shape = target_shape(row)
        if kept.get(shape, 0) >= ROWS_PER_SHAPE:
            continue
        tokens, offset = pair_of(hf, template, row, place, None, BLOCK)
        if len(tokens) > MAX_TOKENS:
            passed["rows"] += 1
            continue
        kept[shape] = kept.get(shape, 0) + 1
        loss, grads = grad_row(tokens, offset)
        vec = _flat(grads)
        norm = float(np.linalg.norm(vec))
        influence = {m: float(-(vec @ g)) for m, g in metrics.items()}
        records.append({
            "row": place, "shape": shape, "tokens": len(tokens), "targetTokens": len(tokens) - offset,
            "loss": float(loss.item()), "gradNorm": norm, "influence": influence,
            "cosine": {m: (influence[m] / (norm * float(np.linalg.norm(g))) if norm else 0.0) for m, g in metrics.items()},
        })
        numbers.update({f"{m}.row-{place}": v for m, v in influence.items()})
        mx.clear_cache()
    if not numbers:
        raise Refused(f"{BLOCK}: no row of the set is within {MAX_TOKENS:,} tokens")
    with open(os.path.join(out, "influence.json"), "w", encoding="utf-8") as f:
        json.dump({"metrics": meta, "rows": records, "passedOver": passed, "rowsPerShape": ROWS_PER_SHAPE,
                   "positionsPerGroup": POSITIONS_PER_GROUP, "seed": SEED}, f, indent=2, sort_keys=True)
        f.write("\n")
    return {"numbers": numbers}
