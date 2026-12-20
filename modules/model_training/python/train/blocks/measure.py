# The `measure` block (docs/plans/archive/model-training-team.md R10, R16; its build notes "The measures" and "The blocks";
# Answered 46): an `mlx` measure, the `loop-gate` kind's, taken white-box on the base and on the model a reading names —
# the base with an adapter, or a fused model — at each decision position of a frozen set. Made from the Pico V3 tools at
# their commit 5b885f55 (tools/, Apache-2.0): `mlx_margin_probe.py`'s position pass (the recorded request rendered by
# the served chat template with its generation prompt, the position's answer text appended as tokens, one forward pass,
# and P(stop) and P(call) read at the last position, the head carried in float32, MLX's cache bounded at 8 GB and
# emptied after each pass, a sequence over 24,000 tokens never truncated); `decision_set_report.py`'s `score` (a group's
# measure and its sign: `stop` P(stop), higher better; `call` P(call), higher better; `v2text` P(call), lower better; a
# position in the bar when the sign times the model's reading less the base's is at least -0.02); and `ladder_gate.py`'s
# tolerance, 0.02. What changes, each the lead's call of 2026-11-29 (Status mt6v):
#
# - **Both readings in one job.** The director passes no reading of the base (`measure`'s arguments are the base, the
#   set and one of an adapter and a fused model), so the block reads the base first and then the model, the base alone
#   when neither is given — iteration 0, whose numbers are then a share of 100 and a gap of 0 by construction.
# - **A position carries its request.** A frozen `loop-gate` line is a decision position (blocks/formats.py: `id`,
#   `group`, `requestSha256`, `recorded`); the Pico V3 set keeps each request in a file of its own beside the manifest
#   (`decision_set.py materialize`), which a frozen set, one `set.jsonl`, cannot hold. So a position this block measures
#   also holds `request`, the recorded request (`messages`, and `tools` in the gateway's `{type: "function", function}`
#   shape, optional), and, for `stop` and `v2text`, `answer`, the text forced before the decision. `requestSha256` is
#   the recording's digest of its own bytes, which a parsed line cannot reproduce: provenance, not checked here.
# - **Every position or none.** The Pico V3 probe skipped an over-long position and recorded it; a share over fewer
#   positions is another gate (`ladder_gate.py`'s own words), so here it fails the job, naming the position.
# - **The two tokens are the profile's:** P(stop) is of the profile's first `stop` string, P(call) of its `toolCall`
#   `start`, each one token of the tokenizer or the job fails (the Pico V3 tools' 2 and 9 are the Ministral base's).
# - **The template is the base's `chat_template.jinja`,** the one `fuse` carries and `quantise` reads back.
#
# What it answers: `set` ({id, version, sha256, items}, as `score`), `numbers` — for each group the set holds,
# `loop-gate.<group>.share`, the points of its positions in the bar, and `loop-gate.<group>.mean-gap`, the mean of the sign
# times the model's reading less the base's — and `positions` as long as the set: `passed` 1 in the bar and 0 not,
# `assertion` the group's code (1 `stop`, 2 `call`, 3 `v2text`), `tokens` the sequence's length and `ms` the model's pass.
# It also leaves `out/readings.jsonl`, a line a position, `{position, group, base: {pStop, pCall}, model: {...}}`, by
# its place in the set from 1 and with no id (R14 (4)).
#
# It fails, naming a position and never an id: a set that is not a `loop-gate` set (a served kind is `score`'s); a line
# that is no position this block measures (an unknown group, no request, no answer where its group needs one); and a
# sequence over 24,000 tokens.
#
# Arguments: `base` and `set`, required; at most one of `adapter` (a `train` job's output, its `adapter/`) and `fused`
# (a `fuse` job's, its `fused/`).

import json
import os
import time

from blocks import Refused
from blocks.parity import OFFLINE
from blocks.profile import read_json, read_profile, tool_call_of
from blocks.rows import decode, lines_of, regular_file, sha256_of

BLOCK = "measure"
KIND = "loop-gate"
GROUPS = ("stop", "call", "v2text")
# decision_set_report.py's MEASURE: the reading of each group and its sign (+1 higher is better, -1 lower).
MEASURE = {"stop": ("pStop", 1), "call": ("pCall", 1), "v2text": ("pCall", -1)}
CODES = {"stop": 1, "call": 2, "v2text": 3}
NEEDS_ANSWER = ("stop", "v2text")
TOLERANCE = 0.02
MAX_TOKENS = 24_000
CACHE_LIMIT_BYTES = 8 * 1024**3
TEMPLATE = "chat_template.jinja"
POINTS = 100


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def read_set(folder, block=BLOCK):
    """(`set` of the job's result, the positions parsed, the sha256 of set.jsonl) of a `validate-evals` job's output."""
    result = read_json(os.path.join(folder, "result.json"), "the set job's result.json", block)
    described = result.get("set") if isinstance(result, dict) else None
    if not (
        isinstance(described, dict)
        and isinstance(described.get("id"), str)
        and _whole(described.get("version"))
        and isinstance(described.get("kind"), str)
        and _whole(described.get("items"))
    ):
        raise Refused(f"{block}: the set job's result.json names no set")
    if described["kind"] != KIND:
        raise Refused(f"{block}: a {described['kind']} set is not measured by this block; it measures a {KIND} set")
    path = os.path.join(folder, "set.jsonl")
    if not os.path.isfile(path):
        raise Refused(f"{block}: the set holds no set.jsonl")
    regular_file(path, block, "the set's set.jsonl")
    with open(path, "rb") as f:
        data = f.read()
    positions = []
    for number, line in lines_of(decode(data, block, "the set's set.jsonl")):
        try:
            item = json.loads(line)
        except ValueError:
            raise Refused(f"{block}: line {number} of the set is not JSON")
        positions.append(_position(item, number, block))
    if len(positions) != described["items"]:
        raise Refused(f"{block}: the set holds {len(positions)} positions, its result says {described['items']}")
    if not positions:
        raise Refused(f"{block}: the set holds no position")
    return described, positions, sha256_of(data)


def _position(item, number, block=BLOCK):
    """(group, messages, tools, answer) of a parsed line, or the job fails naming its place."""
    if not isinstance(item, dict) or item.get("group") not in GROUPS:
        raise Refused(f"{block}: position {number} is of no group of {', '.join(GROUPS)}")
    group, request = item["group"], item.get("request")
    if not (isinstance(request, dict) and isinstance(request.get("messages"), list) and request["messages"]):
        raise Refused(f"{block}: position {number} holds no request with messages")
    tools = request.get("tools")
    if tools is not None and not isinstance(tools, list):
        raise Refused(f"{block}: the request of position {number} has tools that are not a list")
    answer = item.get("answer")
    if group in NEEDS_ANSWER and not (isinstance(answer, str) and answer):
        raise Refused(f"{block}: position {number} of group {group} holds no answer to force")
    if group not in NEEDS_ANSWER and answer is not None:
        raise Refused(f"{block}: position {number} of group call holds an answer; a call is read at the reply's start")
    return group, request["messages"], tools or None, answer


def one_token(hf, text, what, base, block=BLOCK):
    ids = hf.encode(text, add_special_tokens=False)
    if len(ids) != 1:
        raise Refused(f"{block}: the {what} {text!r} of {base} is {len(ids)} tokens of its tokenizer, not one")
    return ids[0]


class Reader:
    """A loaded model's P(stop) and P(call) at the last place of a sequence, the head carried in float32."""

    def __init__(self, model):
        import mlx.core as mx

        self.mx = mx
        text = getattr(model, "language_model", model)
        self.body = text.model
        head = text.lm_head.weight if hasattr(text, "lm_head") else text.model.embed_tokens.weight
        self.head = head.astype(mx.float32)

    def read(self, ids, stop_id, call_id):
        mx = self.mx
        hidden = self.body(mx.array([ids]))[0, -1, :].astype(mx.float32)
        logits = self.head @ hidden
        probs = mx.softmax(logits - logits.max())
        pair = probs[mx.array([stop_id, call_id])]
        mx.eval(pair)
        stop, call = pair.tolist()
        mx.clear_cache()
        return {"pStop": float(stop), "pCall": float(call)}


def _load(path, adapter=None):
    from mlx_lm import load

    model, tokenizer = load(path, adapter_path=adapter)
    model.eval()
    return model, getattr(tokenizer, "_tokenizer", tokenizer)


def sequences_of(hf, template, positions, block=BLOCK, most=MAX_TOKENS):
    """Each position's token ids: its request rendered with the generation prompt, then its answer's tokens; refused
    over `most` tokens, unbounded when `most` is None."""
    out = []
    for number, (_, messages, tools, answer) in enumerate(positions, start=1):
        text = hf.apply_chat_template(
            messages, tools=tools, chat_template=template, tokenize=False, add_generation_prompt=True
        )
        ids = hf.encode(text, add_special_tokens=False)
        if answer is not None:
            ids = ids + hf.encode(answer, add_special_tokens=False)
        if most is not None and len(ids) > most:
            raise Refused(f"{block}: position {number} is {len(ids)} tokens, over the {most:,} a pass may take")
        out.append(ids)
    return out


def _readings(model, sequences, stop_id, call_id):
    reader = Reader(model)
    readings, ms = [], []
    for ids in sequences:
        started = time.monotonic()
        readings.append(reader.read(ids, stop_id, call_id))
        ms.append(round((time.monotonic() - started) * 1000))
    return readings, ms


def numbers_of(groups, base, model):
    """decision_set_report.py's `score` per group, as the measure's numbers, and each position's pass."""
    passed, numbers = [], {}
    gaps_by = {g: [] for g in GROUPS}
    for group, b, m in zip(groups, base, model):
        key, sign = MEASURE[group]
        gap = sign * (m[key] - b[key])
        gaps_by[group].append(gap)
        passed.append(1 if gap >= -TOLERANCE else 0)
    for group in GROUPS:
        gaps = gaps_by[group]
        if not gaps:
            continue
        inside = sum(1 for g in gaps if g >= -TOLERANCE)
        numbers[f"{KIND}.{group}.share"] = POINTS * inside / len(gaps)
        numbers[f"{KIND}.{group}.mean-gap"] = sum(gaps) / len(gaps)
    return numbers, passed


def _model_source(args):
    given = [name for name in ("adapter", "fused") if name in args]
    if len(given) > 1:
        raise Refused(f"{BLOCK}: at most one of adapter and fused may be given")
    if not given:
        return None, None
    if given[0] == "adapter":
        adapter = os.path.join(args["adapter"], "adapter")
        for name in ("adapters.safetensors", "adapter_config.json"):
            if not os.path.isfile(os.path.join(adapter, name)):
                raise Refused(f"{BLOCK}: the adapter job left no adapter/{name}")
        return None, adapter
    fused = os.path.join(args["fused"], "fused")
    if not os.path.isfile(os.path.join(fused, "model.safetensors.index.json")):
        raise Refused(f"{BLOCK}: the fused job left no fused/ model")
    return fused, None


def run(job):
    args = job.arguments
    base = args.get("base")
    profile = read_profile(base, BLOCK)
    tool_call, stop = tool_call_of(profile, base, BLOCK)
    if not stop:
        raise Refused(f"{BLOCK}: the profile of {base} names no stop string")
    if "set" not in args:
        raise Refused(f"{BLOCK}: no set was given")
    described, positions, sha256 = read_set(args["set"])
    fused, adapter = _model_source(args)
    base_dir = job.models.get(base)
    if base_dir is None:
        raise Refused(f"{BLOCK}: the base {base} has no folder among the models given")
    template_path = os.path.join(base_dir, TEMPLATE)
    if not os.path.isfile(template_path):
        raise Refused(f"{BLOCK}: the base {base}'s folder holds no {TEMPLATE}")
    with open(template_path, encoding="utf-8") as f:
        template = f.read()
    os.environ.update(OFFLINE)
    import mlx.core as mx

    mx.set_cache_limit(CACHE_LIMIT_BYTES)
    model, hf = _load(base_dir)
    stop_id = one_token(hf, stop[0], "stop string", base)
    call_id = one_token(hf, tool_call["start"], "toolCall start", base)
    sequences = sequences_of(hf, template, positions)
    base_readings, base_ms = _readings(model, sequences, stop_id, call_id)
    if fused is None and adapter is None:
        model_readings, ms = base_readings, base_ms
    else:
        del model
        mx.clear_cache()
        model, _ = _load(fused, None) if fused is not None else _load(base_dir, adapter)
        model_readings, ms = _readings(model, sequences, stop_id, call_id)
    groups = [p[0] for p in positions]
    numbers, passed = numbers_of(groups, base_readings, model_readings)
    with open(os.path.join(job.out, "readings.jsonl"), "w", encoding="utf-8", newline="") as f:
        for number, (group, b, m) in enumerate(zip(groups, base_readings, model_readings), start=1):
            f.write(json.dumps({"position": number, "group": group, "base": b, "model": m}, sort_keys=True) + "\n")
    return {
        "set": {"id": described["id"], "version": described["version"], "sha256": sha256, "items": len(positions)},
        "numbers": numbers,
        "positions": {
            "passed": passed,
            "assertion": [CODES[g] for g in groups],
            "tokens": [len(ids) for ids in sequences],
            "ms": ms,
        },
    }
