# R15's four numbers, with no model (docs/plans/archive/model-training-team.md R15): from a `score` job's transcripts of a
# `tool-gate` or `behaviour` set and the base's `score` job's transcripts of the same set, each reply read by
# replies.py. An item is counted in the first of these that applies, so the four never overlap: `malformed` (R37's
# rule), `looped` (the Pico V3 scorer's rule), `at-cap` (finishReason `length`) and `lost-call` (no call where the
# base's reply called). Each number is in points of the set's items, to two decimal places as the Pico V3 scorer's
# loopedPct. Items are named by position alone, counted from 1.
#
# The table by tool is made from the Pico V3 tools' vfm_compare.py (`compare`, its byBaseTool) at their commit
# 5b885f55, under Apache-2.0 (the owner, record training-engine-from-pico-v3): for each tool the base called first,
# how often the model called it first too (`same`), called nothing (`none`) or called another (`other`); its arithmetic
# is unchanged. What changes: each row is keyed by a tool name of the job's own files alone — its specification's tool
# sets and version 0 of its supplied sets — and every other name under `other` (the enforcement table: no name a
# member wrote reaches the ledger), and its `items`, `textAndCall` and `runaway` are not reported.
#
# The `defects` block (blocks/defects.py) reads no transcript: `score` reads each reply once by the base's profile
# (`reading_of`) and leaves the readings beside its transcripts, and the block tallies two jobs' readings (`tally`).
# `compute` is the two in one, from the transcripts themselves.

from __future__ import annotations

from .replies import at_cap, looped, parse_reply

DEFECTS = ("malformed", "looped", "at-cap", "lost-call")
OTHER = "other"


def reading_of(line: dict, tool_call: dict, stop: list[str]) -> dict:
    """A transcripts line's reply as `defects` needs it, read once by `score` (R15, R37): its form by the profile, the
    tool its first call names (None for no call), whether it loops by the Pico V3 rule and whether it ended at the cap."""
    reply = parse_reply(line["answer"]["text"], tool_call, stop)
    calls = reply["calls"]
    return {
        "form": reply["form"],
        "first": calls[0]["name"] if calls else None,
        "looped": looped(calls),
        "atCap": at_cap(line),
    }


def _defect(model: dict, base: dict) -> str | None:
    if model["form"] == "malformed":
        return "malformed"
    if model["looped"]:
        return "looped"
    if model["atCap"]:
        return "at-cap"
    if model["form"] == "no-call" and base["form"] == "calls":
        return "lost-call"
    return None


def tally(model: list[dict], base: list[dict], known_tools: list[str]) -> dict:
    """The four numbers, the table by tool and each item's defect by position, from the two jobs' readings, which are
    of one set in its order (`reading_of`)."""
    if len(model) != len(base):
        raise ValueError(f"{len(model)} replies and {len(base)} of the base")
    if not model:
        raise ValueError("no replies")
    known = set(known_tools)
    items: list[dict] = []
    by_tool: dict[str, dict[str, int]] = {}
    for n, (reply, base_reply) in enumerate(zip(model, base), 1):
        items.append({"position": n, "defect": _defect(reply, base_reply)})
        tool = base_reply["first"]
        if tool is None:
            continue
        got = reply["first"]
        outcome = "same" if got == tool else "none" if got is None else "other"
        row = by_tool.setdefault(tool if tool in known else OTHER, {"base": 0, "same": 0, "none": 0, "other": 0})
        row["base"] += 1
        row[outcome] += 1
    count = len(items)
    numbers = {f"{d}-pct": round(100 * sum(i["defect"] == d for i in items) / count, 2) for d in DEFECTS}
    ordered = dict(sorted(by_tool.items(), key=lambda kv: -kv[1]["base"]))
    return {"numbers": numbers, "byTool": ordered, "items": items}


def compute(model_lines: list[dict], base_lines: list[dict], tool_call: dict, stop: list[str],
            known_tools: list[str]) -> dict:
    """The four numbers, the table by tool and each item's defect by position, from the two jobs' transcripts."""
    if len(model_lines) != len(base_lines):
        raise ValueError(f"{len(model_lines)} replies and {len(base_lines)} of the base")
    if not model_lines:
        raise ValueError("no replies")
    for n, (line, base_line) in enumerate(zip(model_lines, base_lines), 1):
        if line["item"] != base_line["item"]:
            raise ValueError(f"reply {n} is not of the base's item {n}")
    model = [reading_of(line, tool_call, stop) for line in model_lines]
    base = [reading_of(line, tool_call, stop) for line in base_lines]
    return tally(model, base, known_tools)
