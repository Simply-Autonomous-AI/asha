# The `defects` block (docs/plans/archive/model-training-team.md R15; A15; its build notes "The blocks"): R15's four numbers,
# with no model, from two `score` jobs of one set — the reading's (`score`) and the base's first (`base`), each a job
# argument, the daemon's copy of that job's output. It reads no transcript and no profile: `score` read each reply once
# by the base's profile and left the readings (`reading.json`, `{kind, replies}`, scorer/defects.py `reading_of`) and the
# set's tool names (`tools.json`, `validate-evals`', copied), and this block tallies them (scorer/defects.py `tally`).
#
# What it answers: `set`, the two jobs' one set `{id, version, sha256, items}`; `numbers`, `defects.<number>` of R15's
# four, in points of the set's items to two places; `byTool`, the table by tool — for each tool the base's reply called
# first, `{base, same, none, other}` — keyed by a tool name of the score job's `tools.json` or `other`; `positions`
# `{defect}`, each item's code by position: 0 for none, 1 `malformed`, 2 `looped`, 3 `at-cap`, 4 `lost-call` (R7,
# Answered 69). An item is named by its position alone, counted from 1.
#
# It fails when: a job is no `score` job; the two are not of one set (its id, version, sha256 and count); a set is of a
# kind it does not cover (R15: `tool-gate` and `behaviour`); a job left no `reading.json`, or one that is not as long
# as its set or holds a reply that is not a reading (named by position); or the score job left no `tools.json` of tool
# names.
#
# Arguments: `score`, `base`, each required.

import json
import os

from blocks import Refused
from blocks.evalitems import TOOL_NAME
from blocks.profile import read_json, read_tool_names
from blocks.rows import regular_file
from scorer.defects import DEFECTS, tally

BLOCK = "defects"
ARGUMENTS = ("score", "base")
KINDS = ("behaviour", "tool-gate")
FORMS = ("malformed", "no-call", "calls")
CODES = {defect: code for code, defect in enumerate(DEFECTS, 1)}
_NONE = 0
_SET_KEYS = {"id", "version", "sha256", "items"}
_READING_KEYS = {"form", "first", "looped", "atCap"}


def _check_args(args):
    for name in sorted(args):
        if name not in ARGUMENTS:
            raise Refused(f"{BLOCK}: an argument it does not take: {name}")
    for name in ARGUMENTS:
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} argument")


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _set_of(folder, name):
    """The set a `score` job's result names."""
    result = read_json(os.path.join(folder, "result.json"), f"the {name} job's result.json", BLOCK)
    if not isinstance(result, dict) or result.get("block") != "score":
        raise Refused(f"{BLOCK}: the {name} job is no score job")
    described = result.get("set")
    if not (
        isinstance(described, dict)
        and set(described) == _SET_KEYS
        and isinstance(described["id"], str)
        and _whole(described["version"])
        and isinstance(described["sha256"], str)
        and _whole(described["items"])
    ):
        raise Refused(f"{BLOCK}: the {name} job's result.json names no set")
    return described


def _reading_ok(reply):
    if not isinstance(reply, dict) or set(reply) != _READING_KEYS or reply["form"] not in FORMS:
        return False
    if not isinstance(reply["looped"], bool) or not isinstance(reply["atCap"], bool):
        return False
    first = reply["first"]
    if reply["form"] != "calls":
        return first is None
    return isinstance(first, str) and TOOL_NAME.fullmatch(first) is not None


def _reading_of(folder, name, items):
    """(kind, replies) of a `score` job's `reading.json`, one reading for each of its set's `items`."""
    path = os.path.join(folder, "reading.json")
    if not os.path.lexists(path):
        raise Refused(f"{BLOCK}: the {name} job's output holds no reading.json")
    regular_file(path, BLOCK, f"the {name} job's reading.json")
    try:
        with open(path, encoding="utf-8") as f:
            reading = json.load(f)
    except ValueError:
        raise Refused(f"{BLOCK}: the {name} job's reading.json could not be read as JSON")
    if not (
        isinstance(reading, dict)
        and set(reading) == {"kind", "replies"}
        and isinstance(reading["kind"], str)
        and isinstance(reading["replies"], list)
    ):
        raise Refused(f"{BLOCK}: the {name} job's reading.json is not a kind and replies")
    replies = reading["replies"]
    if len(replies) != items:
        raise Refused(f"{BLOCK}: the {name} job's reading.json holds {len(replies)} replies, its set {items}")
    for position, reply in enumerate(replies, 1):
        if not _reading_ok(reply):
            raise Refused(f"{BLOCK}: reply {position} of the {name} job's reading.json is not a reading")
    return reading["kind"], replies


def run(job):
    args = job.arguments
    _check_args(args)
    model_set = _set_of(args["score"], "score")
    base_set = _set_of(args["base"], "base")
    if model_set != base_set:
        raise Refused(f"{BLOCK}: the score and base jobs are not of one set")
    kind, model = _reading_of(args["score"], "score", model_set["items"])
    if kind not in KINDS:
        raise Refused(f"{BLOCK}: a {kind} set is no set defects covers")
    _, base = _reading_of(args["base"], "base", base_set["items"])
    known = json.loads(read_tool_names(args["score"], BLOCK, "the score job's output", "the score job's"))["tools"]
    try:
        done = tally(model, base, known)
    except ValueError as error:
        raise Refused(f"{BLOCK}: {error}")
    return {
        "set": model_set,
        "numbers": {f"defects.{name}": value for name, value in done["numbers"].items()},
        "byTool": done["byTool"],
        "positions": {"defect": [CODES.get(i["defect"], _NONE) for i in done["items"]]},
    }
