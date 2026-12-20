# The `score` block (docs/plans/archive/model-training-team.md R30, R34, R37; A33, A37; its build notes "The blocks"): the third
# step of a served measure. Given the transcripts the director collected (`transcripts`, a path of the space `measure`),
# the frozen set (`set`, a `validate-evals` job's output) and the base (`base`, its profile), it scores each reply with no
# model, by the profile's `toolCall` and `stop` (R37), and writes the kind's numbers and each item's pass by position.
# What it writes: the transcripts copied to `out/transcripts.jsonl` (the daemon seals them, and the director takes their
# sha256 from the job's outputs); the result `{set: {id, version, sha256, items}, numbers, positions: {passed, assertion,
# tokens, ms}}` — `numbers` named `<kind>.<number>`, `positions` each as long as the set, `tokens` a reply's
# `completionTokens` and `ms` its time. For `defects` (R15), which reads no transcript and no profile: `out/reading.json`,
# `{kind, replies}`, each reply by the set's position read once by the profile (scorer/defects.py `reading_of`: its form,
# its first call's tool, looped, at the cap), and `out/tools.json`, the set job's tool names copied byte for byte. For a
# `function-calling` set, `out/checks.json`, `{"errorTypes": [...]}`, each reply's error type by position, null where it
# passed (scorer/function_calling.py).
#
# It fails, naming a position, when: a line of the transcripts is not the collector's line; a line is of no item of the
# set; two lines are of one item; the transcripts lack an item; the set job left no `tools.json` of tool names; or a
# line's `requestSha256` is not the digest of the
# request built again from the item (blocks/requests.py). An item is named by its position alone (R14 (4)): a line by
# its place among the transcripts' lines, an item by its place in the set, both counted from 1.
#
# The kinds it scores: `behaviour` (scorer/behaviour.py: `pass-pct`, `call.pass-pct`, `no-call.pass-pct` and
# `answer.pass-pct`, the assertion codes 1 `call`, 2 `one-of`, 3 `no-call`, 4 `answer`) and `tool-gate` (scorer/
# toolgate.py: `score`, `looped-pct` and `text-with-call-pct`, the assertion code 0, a set of none) and `function-calling`
# (scorer/function_calling.py, the benchmark's AST checker ported from BFCL: `accuracy`, the assertion code 0);
# `loop-gate` is `measure`'s.
#
# Arguments: `base`, `set`, `transcripts`, each required.

import json
import os

from blocks import Refused
from blocks.evalitems import function_calling_ok, tool_gate_ok
from blocks.profile import read_json, read_profile, read_tool_names, tool_call_of
from blocks.requests import digest, load, request_of
from blocks.rows import decode, lines_of, regular_file, sha256_of
from scorer import behaviour, function_calling, toolgate
from scorer.defects import reading_of
from scorer.items import ItemFault, check_item

BLOCK = "score"
ARGUMENTS = ("base", "set", "transcripts")
BYTES_MOST = 268_435_456
KINDS = ("behaviour", "function-calling", "tool-gate")
_NOT_THIS_BLOCK = ("loop-gate",)
# The block's code for a behaviour item's assertion; 0 is a set of no assertions, which a tool-gate set is.
ASSERTION_CODES = {"call": 1, "one-of": 2, "no-call": 3, "answer": 4}
_NO_ASSERTION = 0
SHA_LENGTH = 64
_HEX = frozenset("0123456789abcdef")


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _line_fault(line):
    """What is not the collector's line in a parsed transcripts line, or None (the build notes' line of a transcripts file)."""
    if not isinstance(line, dict):
        return "it is no object"
    if not isinstance(line.get("item"), str) or not line["item"]:
        return "it names no item"
    digest_text = line.get("requestSha256")
    if not (isinstance(digest_text, str) and len(digest_text) == SHA_LENGTH and set(digest_text) <= _HEX):
        return "it has no requestSha256 of 64 lower-case hex characters"
    answer = line.get("answer")
    if not (isinstance(answer, dict) and isinstance(answer.get("text"), str) and answer.get("toolCalls") == []):
        return "its answer is not a text and no tool calls"
    measurement = line.get("measurement")
    if not (
        isinstance(measurement, dict)
        and isinstance(measurement.get("finishReason"), str)
        and measurement["finishReason"]
        and _whole(measurement.get("promptTokens"))
        and _whole(measurement.get("completionTokens"))
        and _whole(measurement.get("server"))
    ):
        return "its measurement is not a finish reason, tokens and a server"
    if not _whole(line.get("ms")):
        return "its ms is not a whole number"
    if line.get("attempt") not in (1, 2) or isinstance(line.get("attempt"), bool):
        return "its attempt is not 1 or 2"
    return None


def _check_args(args):
    for name in sorted(args):
        if name not in ARGUMENTS:
            raise Refused(f"{BLOCK}: an argument it does not take: {name}")
    for name in ARGUMENTS:
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} argument")


def _read_set(folder):
    """(`set` of the job's result, the items parsed, the sha256 of set.jsonl) of a `validate-evals` job's output."""
    result = read_json(os.path.join(folder, "result.json"), "the set job's result.json", BLOCK)
    described = result.get("set") if isinstance(result, dict) else None
    if not (
        isinstance(described, dict)
        and isinstance(described.get("id"), str)
        and _whole(described.get("version"))
        and isinstance(described.get("kind"), str)
        and _whole(described.get("items"))
    ):
        raise Refused(f"{BLOCK}: the set job's result.json names no set")
    path = os.path.join(folder, "set.jsonl")
    if not os.path.isfile(path):
        raise Refused(f"{BLOCK}: the set holds no set.jsonl")
    regular_file(path, BLOCK, "the set's set.jsonl")
    with open(path, "rb") as f:
        data = f.read()
    items = []
    for number, line in lines_of(decode(data, BLOCK, "the set's set.jsonl")):
        try:
            item = load(line)
        except ValueError:
            raise Refused(f"{BLOCK}: line {number} of the set is not JSON")
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            raise Refused(f"{BLOCK}: line {number} of the set is no item")
        items.append(item)
    if len(items) != described["items"]:
        raise Refused(f"{BLOCK}: the set holds {len(items)} items, its result says {described['items']}")
    tools = read_tool_names(folder, BLOCK, "the set", "the set's")
    return described, items, sha256_of(data), tools


def _read_transcripts(path):
    """The lines of the transcripts parsed, each checked as the collector's line; the bytes, to copy."""
    size = regular_file(path, BLOCK, "the transcripts")
    if size > BYTES_MOST:
        raise Refused(f"{BLOCK}: the transcripts are {size} bytes, over the {BYTES_MOST} a measurement's may be")
    with open(path, "rb") as f:
        data = f.read()
    lines = []
    for number, text in lines_of(decode(data, BLOCK, "the transcripts")):
        try:
            line = load(text)
        except ValueError:
            raise Refused(f"{BLOCK}: line {number} of the transcripts is not JSON")
        fault = _line_fault(line)
        if fault is not None:
            raise Refused(f"{BLOCK}: line {number} of the transcripts is not a collector's line: {fault}")
        lines.append((number, line))
    return lines, data


def _pair(items, lines):
    """Each item's line, in the set's order; a line of no item, an item twice and an item with none fail naming it."""
    where = {item["id"]: position for position, item in enumerate(items, 1)}
    found = {}
    for number, line in lines:
        position = where.get(line["item"])
        if position is None:
            raise Refused(f"{BLOCK}: line {number} of the transcripts is of no item of the set")
        if position in found:
            raise Refused(f"{BLOCK}: line {number} of the transcripts repeats the item of line {found[position][0]}")
        found[position] = (number, line)
    missing = [position for position in range(1, len(items) + 1) if position not in found]
    if missing:
        more = f", and {len(missing) - 1} more" if len(missing) > 1 else ""
        raise Refused(f"{BLOCK}: the transcripts lack item {missing[0]} of the set{more}")
    return [found[position] for position in range(1, len(items) + 1)]


def _check_requests(kind, items, paired):
    for position, (item, (number, line)) in enumerate(zip(items, paired), 1):
        try:
            wanted = digest(request_of(kind, item))
        except ValueError:
            raise Refused(f"{BLOCK}: item {position} of the set cannot be digested")
        if line["requestSha256"] != wanted:
            raise Refused(f"{BLOCK}: line {number} of the transcripts has not the digest of item {position}'s request")


def _check_items(kind, items):
    for position, item in enumerate(items, 1):
        if kind == "behaviour":
            try:
                check_item(item, position)
            except ItemFault:
                raise Refused(f"{BLOCK}: item {position} of the set is not an item of the behaviour schema")
        elif kind == "function-calling":
            if not function_calling_ok(item):
                raise Refused(f"{BLOCK}: item {position} of the set is not a function-calling item")
            fault = function_calling.readable_fault(item)
            if fault is not None:
                raise Refused(f"{BLOCK}: item {position} of the set: {fault}")
        elif not tool_gate_ok(item):
            raise Refused(f"{BLOCK}: item {position} of the set is not a tool-gate item")


def _scored(kind, items, lines, tool_call, stop):
    """(numbers, passed, assertion) of the set, the numbers named by the kind."""
    try:
        if kind == "behaviour":
            done = behaviour.score(items, lines, tool_call, stop)
            codes = [ASSERTION_CODES[i["assertion"]] for i in done["items"]]
        elif kind == "function-calling":
            done = function_calling.score(items, lines, tool_call, stop)
            codes = [_NO_ASSERTION] * len(items)
        else:
            done = toolgate.score(items, lines, tool_call, stop)
            codes = [_NO_ASSERTION] * len(items)
    except ValueError as error:
        raise Refused(f"{BLOCK}: {error}")
    return (
        {f"{kind}.{name}": value for name, value in done["numbers"].items()},
        [int(i["passed"]) for i in done["items"]],
        codes,
        [i.get("errorType") for i in done["items"]],
    )


def run(job):
    args = job.arguments
    _check_args(args)
    described, items, sha256, tools = _read_set(args["set"])
    kind = described["kind"]
    if kind in _NOT_THIS_BLOCK:
        raise Refused(f"{BLOCK}: a {kind} set is measured by the block measure")
    if kind not in KINDS:
        raise Refused(f"{BLOCK}: a {kind} set is no set it scores")
    tool_call, stop = tool_call_of(read_profile(args["base"], BLOCK), args["base"], BLOCK)
    _check_items(kind, items)
    lines, data = _read_transcripts(args["transcripts"])
    paired = _pair(items, lines)
    _check_requests(kind, items, paired)
    ordered = [line for _, line in paired]
    numbers, passed, assertion, error_types = _scored(kind, items, ordered, tool_call, stop)
    with open(os.path.join(job.out, "transcripts.jsonl"), "wb") as f:
        f.write(data)
    reading = {"kind": kind, "replies": [reading_of(line, tool_call, stop) for line in ordered]}
    with open(os.path.join(job.out, "reading.json"), "w", encoding="utf-8") as f:
        json.dump(reading, f, sort_keys=True)
        f.write("\n")
    with open(os.path.join(job.out, "tools.json"), "wb") as f:
        f.write(tools)
    if kind == "function-calling":
        with open(os.path.join(job.out, "checks.json"), "w", encoding="utf-8") as f:
            json.dump({"errorTypes": error_types}, f, sort_keys=True)
            f.write("\n")
    return {
        "set": {"id": described["id"], "version": described["version"], "sha256": sha256, "items": len(items)},
        "numbers": numbers,
        "positions": {
            "passed": passed,
            "assertion": assertion,
            "tokens": [line["measurement"]["completionTokens"] for line in ordered],
            "ms": [line["ms"] for line in ordered],
        },
    }
