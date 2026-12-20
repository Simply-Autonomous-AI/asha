# The `train` block (docs/plans/archive/model-training-team.md R13, R16, R3b; its build notes "The blocks" and "The vocabulary of
# a change"; Answered 46, 63): one LoRA adapter trained on a training-set version by a recipe, with mlx-lm 0.29.1's own
# trainer in this process. Made from the Pico V3 pipeline's `train/lora.py` at its snapshot commit 41155a00, as the Pico
# V3 tools at their commit 5b885f55 carry it (vendor/pico-v2/v2pipeline/train/, Apache-2.0): its rendering of a row
# (D-014: the prompt is the served chat template's render of the request with its generation prompt, the target the byte
# suffix of the render with the target turn appended, a row whose render is no such extension refused); its
# `tokenize_pair` (prompt and completion tokenized apart, the end-of-sequence token made the last; the offset, the loss
# mask's boundary, the prompt's length); its `_Pair` and `RenderedDataset` for mlx-lm's `CacheDataset`; its schedule
# (cosine decay in optimizer steps, a 3 % warmup from `lr / (warmup + 1)`); its defaults that a recipe does not name
# (batch 1, AdamW, a save every 25 steps, gradient checkpointing, LoRA over every layer); and its `seed_all` (numpy's
# and MLX's generators both). What changes, each the lead's call of 2026-11-29 (Status mt6w):
#
# - **The recipe is the director's file** (images/model-training-director/src/vocabulary.ts `Trained`): `recipe` with
#   the eight fields of the vocabulary — `learningRate`, `rank`, `alpha` (the scale is alpha / rank), `dropout`,
#   `epochs`, `stopAfter` (the most steps it trains; the steps are otherwise `epochs` times the rows), `maxSeqTokens`
#   and `gradAccum` — `weights`, one of `attention`, `mlp` and `attention+mlp`, the profile's `loraTargets` of those
#   groups, and `seed`, optional, 42 when absent (the Pico V3 default). Every field is required and checked.
# - **A row is the set's own** (blocks/rows.py, the Pico V3 canonical form): its request made the gateway's shapes as
#   `score`'s requests are (blocks/requests.py `tool_gate_request`), then the chat template's (`tool_calls` with
#   `function.arguments` a JSON string, `tool_call_id`), as llama.cpp's server hands a template an OpenAI request.
# - **A row over `maxSeqTokens` fails the job,** naming its position: mlx-lm would cut it, and a cut target is a row
#   the set does not hold.
# - **No validation set.** The trainer reads one batch of the training rows at its first and last step, which it does
#   whatever it is given; nothing is held out of the set, since the measures are the run's.
# - **Its output** is `out/adapter/`: `adapters.safetensors` and `adapter_config.json` as `parity` writes one (and
#   `fuse`, `measure`, `delta` and `influence` read), and each checkpoint as mlx-lm names it, `NNNNNNN_adapters.safetensors`;
#   the trainer's own report in `out/train.log`, with whatever MLX writes to the process's two descriptors meanwhile.
# - **An attempt after the first starts again** from the base: the steps are seeded, so it trains what the first would
#   have; a resumed count of steps is debt D292.
# - **MLX's buffer cache is bounded at 8 GiB,** the record's limit (the notes' table; `measure` and `influence` set the
#   same), read back from MLX and written as `train.log`'s first line. Unbounded, it took the studio's free memory from
#   274 GiB to 12 GiB on P3's run of 2026-12-01 (Status mtP3).
#
# What it answers: `tokens`, every token of the set's sequences as this trainer tokenizes them, and `checkpoints`, the
# count it saved.
#
# Arguments: `base` (its profile and folder), `set` (an `import-rows` job's output, its `rows.jsonl`) and `recipe` (the
# director's file), each required.

import contextlib
import json
import math
import os
import shutil
import sys

from blocks import Refused
from blocks.parity import OFFLINE
from blocks.profile import lora_targets_of, read_json, read_profile
from blocks.requests import _blocks, tool_gate_request
from blocks.rows import decode, lines_of, parse_rows

BLOCK = "train"
FIELDS = ("learningRate", "rank", "alpha", "dropout", "epochs", "stopAfter", "maxSeqTokens", "gradAccum")
WHOLE = ("rank", "epochs", "stopAfter", "maxSeqTokens", "gradAccum")
WEIGHTS = ("attention", "mlp", "attention+mlp")
SEED = 42
BATCH = 1
SAVE_EVERY = 25
REPORT_EVERY = 10
WARMUP_RATIO = 0.03
TEMPLATE = "chat_template.jinja"
LOG = "train.log"
CACHE_LIMIT_BYTES = 8 * 1024**3


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def recipe_of(path):
    """(recipe fields, weights, seed) of the director's recipe file, each field checked."""
    raw = read_json(path, "the recipe", BLOCK)
    if not isinstance(raw, dict) or not isinstance(raw.get("recipe"), dict):
        raise Refused(f"{BLOCK}: the recipe is not {{recipe, weights}}")
    recipe = raw["recipe"]
    for field in FIELDS:
        value = recipe.get(field)
        if field in WHOLE:
            if not _whole(value):
                raise Refused(f"{BLOCK}: the recipe's {field} is not a whole number of at least 1")
        elif not (isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)):
            raise Refused(f"{BLOCK}: the recipe's {field} is not a number")
    if not 0 < recipe["learningRate"]:
        raise Refused(f"{BLOCK}: the recipe's learningRate is not above 0")
    if not 0 <= recipe["dropout"] < 1:
        raise Refused(f"{BLOCK}: the recipe's dropout is not at least 0 and under 1")
    if not 0 < recipe["alpha"]:
        raise Refused(f"{BLOCK}: the recipe's alpha is not above 0")
    if raw.get("weights") not in WEIGHTS:
        raise Refused(f"{BLOCK}: the recipe's weights are none of {', '.join(WEIGHTS)}")
    seed = raw.get("seed", SEED)
    if not (isinstance(seed, int) and not isinstance(seed, bool) and seed >= 0):
        raise Refused(f"{BLOCK}: the recipe's seed is not a whole number")
    return recipe, raw["weights"], seed


def keys_of(targets, weights):
    return [*(targets["attention"] if "attention" in weights else []), *(targets["mlp"] if "mlp" in weights else [])]


def rows_of(folder, block=BLOCK):
    path = os.path.join(folder, "rows.jsonl")
    if not os.path.isfile(path):
        raise Refused(f"{block}: the set job left no rows.jsonl")
    with open(path, "rb") as f:
        rows = parse_rows(decode(f.read(), block, "the set's rows.jsonl"), block)
    if not rows:
        raise Refused(f"{block}: the set holds no row")
    return rows


def _template_message(message):
    """A gateway message as a chat template reads an OpenAI one."""
    out = {"role": message["role"], "content": message["content"]}
    if "toolCalls" in message:
        out["tool_calls"] = [
            {
                "id": c["id"],
                "type": "function",
                "function": {"name": c["name"], "arguments": json.dumps(c["arguments"], ensure_ascii=False)},
            }
            for c in message["toolCalls"]
        ]
    if "toolCallId" in message:
        out["tool_call_id"] = message["toolCallId"]
    return out


def conversation_of(row, number, block=BLOCK):
    """(messages, tools, target message) of a row, in the shapes a chat template reads."""
    try:
        request = tool_gate_request(
            {"systemPrompt": row.get("systemPrompt", ""), "messages": row["messages"], "tools": row["tools"]}
        )
        (target,) = _blocks("assistant", row["target"]["content"])
    except (ValueError, KeyError, TypeError):
        raise Refused(f"{block}: row {number} is no request and target a chat template renders")
    messages = [_template_message(m) for m in request["messages"]]
    return messages, request.get("tools"), _template_message(target)


def pair_of(hf, template, row, number, most, block=BLOCK):
    """mlx-lm's (tokens, offset) of a row: lora.py's `render_example` and `tokenize_pair`."""
    messages, tools, target = conversation_of(row, number, block)
    prompt = hf.apply_chat_template(
        messages, tools=tools, chat_template=template, tokenize=False, add_generation_prompt=True
    )
    full = hf.apply_chat_template(
        [*messages, target], tools=tools, chat_template=template, tokenize=False, add_generation_prompt=False
    )
    if not full.startswith(prompt):
        raise Refused(f"{block}: row {number}'s render is not its prompt's extension, so its target cannot be masked")
    p_ids = hf.encode(prompt, add_special_tokens=False)
    ids = p_ids + hf.encode(full[len(prompt) :], add_special_tokens=False)
    eos = hf.eos_token_id
    if eos is not None and ids[-1] != eos:
        if len(ids) >= 2 and ids[-2] == eos:
            ids = ids[:-1]
        else:
            ids.append(eos)
    if most is not None and len(ids) > most:
        raise Refused(f"{block}: row {number} is {len(ids)} tokens, over the recipe's maxSeqTokens of {most}")
    return ids, len(p_ids)


class _Pair(tuple):
    """(tokens, offset) whose len() is the token count, so CacheDataset sorts batches by length (lora.py)."""

    def __len__(self):
        return len(self[0])


class RenderedDataset:
    """mlx-lm's dataset over pre-tokenized (tokens, offset) pairs (lora.py)."""

    def __init__(self, pairs):
        self._pairs = [_Pair(p) for p in pairs]

    def process(self, d):
        return tuple(d)

    def __getitem__(self, idx):
        return self._pairs[idx]

    def __len__(self):
        return len(self._pairs)


def schedule_of(learning_rate, iters, grad_accum):
    """lora.py's cosine schedule in optimizer steps, its warmup 3 % of them from lr / (warmup + 1)."""
    steps = max(1, math.ceil(iters / grad_accum))
    warmup = max(1, round(WARMUP_RATIO * steps))
    return {
        "name": "cosine_decay",
        "warmup": warmup,
        "warmup_init": learning_rate / (warmup + 1),
        "arguments": [learning_rate, steps, 0.0],
    }


def steps_of(recipe, rows):
    return min(recipe["epochs"] * math.ceil(rows / BATCH), recipe["stopAfter"])


@contextlib.contextmanager
def _into(log):
    """The trainer's report, its progress bars and MLX's own lines (a deprecation MLX writes to file descriptor 2 at
    the trainer's start, seen on the studio 2026-11-29) all into `log`: Python's streams and the two descriptors."""
    sys.stdout.flush()
    sys.stderr.flush()
    saved = [os.dup(1), os.dup(2)]
    try:
        os.dup2(log.fileno(), 1)
        os.dup2(log.fileno(), 2)
        with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            yield
    finally:
        log.flush()
        os.dup2(saved[0], 1)
        os.dup2(saved[1], 2)
        for fd in saved:
            os.close(fd)


def run(job):
    args = job.arguments
    base = args.get("base")
    profile = read_profile(base, BLOCK)
    targets = lora_targets_of(profile, base, BLOCK)
    for name in ("set", "recipe"):
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} was given")
    recipe, weights, seed = recipe_of(args["recipe"])
    rows = rows_of(args["set"])
    base_dir = job.models.get(base)
    if base_dir is None:
        raise Refused(f"{BLOCK}: the base {base} has no folder among the models given")
    template_path = os.path.join(base_dir, TEMPLATE)
    if not os.path.isfile(template_path):
        raise Refused(f"{BLOCK}: the base {base}'s folder holds no {TEMPLATE}")
    with open(template_path, encoding="utf-8") as f:
        template = f.read()
    adapter = os.path.join(job.out, "adapter")
    if os.path.exists(adapter):
        shutil.rmtree(adapter)  # an earlier attempt's: this one trains again from the base
    os.makedirs(adapter)
    os.environ.update(OFFLINE)
    return _train(base_dir, template, rows, recipe, keys_of(targets, weights), seed, adapter, job.out)


def _train(base_dir, template, rows, recipe, keys, seed, adapter, out):
    import mlx.core as mx
    import mlx.optimizers as optim
    import numpy as np
    from mlx_lm import load
    from mlx_lm.tuner.datasets import CacheDataset
    from mlx_lm.tuner.trainer import TrainingArgs, train
    from mlx_lm.tuner.utils import build_schedule, linear_to_lora_layers

    mx.set_cache_limit(CACHE_LIMIT_BYTES)
    # set_cache_limit answers the limit it replaces: set twice, it answers the limit in force.
    limit = mx.set_cache_limit(CACHE_LIMIT_BYTES)
    np.random.seed(seed)
    mx.random.seed(seed)
    model, tokenizer = load(base_dir)
    hf = getattr(tokenizer, "_tokenizer", tokenizer)
    pairs = [pair_of(hf, template, row, n, recipe["maxSeqTokens"]) for n, row in enumerate(rows, start=1)]
    model.freeze()
    parameters = {
        "rank": recipe["rank"],
        "scale": recipe["alpha"] / recipe["rank"],
        "dropout": recipe["dropout"],
        "keys": keys,
    }
    linear_to_lora_layers(model, -1, parameters)
    with open(os.path.join(adapter, "adapter_config.json"), "w", encoding="utf-8") as f:
        json.dump({"fine_tune_type": "lora", "num_layers": -1, "lora_parameters": parameters}, f, indent=2)
    iters = steps_of(recipe, len(rows))
    optimizer = optim.AdamW(learning_rate=build_schedule(schedule_of(recipe["learningRate"], iters, recipe["gradAccum"])))
    dataset = CacheDataset(RenderedDataset(pairs))
    training = TrainingArgs(
        batch_size=BATCH,
        iters=iters,
        val_batches=1,
        steps_per_report=REPORT_EVERY,
        steps_per_eval=iters + 1,
        steps_per_save=SAVE_EVERY,
        max_seq_length=recipe["maxSeqTokens"],
        adapter_file=os.path.join(adapter, "adapters.safetensors"),
        grad_checkpoint=True,
        grad_accumulation_steps=recipe["gradAccum"],
    )
    with open(os.path.join(out, LOG), "w", encoding="utf-8") as log:
        log.write(f"MLX cache limit {limit} bytes\n")
        log.flush()
        with _into(log):
            train(model=model, optimizer=optimizer, train_dataset=dataset, val_dataset=dataset, args=training)
    saved = [n for n in os.listdir(adapter) if n.endswith("_adapters.safetensors")]
    # The steps trained, and whether stopAfter cut them short, so the director's ask gives what each iteration
    # trained rather than its recipe: once stopAfter binds, epochs changes nothing (Status mtE).
    return {
        "tokens": sum(len(ids) for ids, _ in pairs),
        "checkpoints": len(saved),
        "steps": iters,
        "stopAfterBound": recipe["epochs"] * math.ceil(len(rows) / BATCH) > recipe["stopAfter"],
    }
