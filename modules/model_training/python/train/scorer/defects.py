# R15's four numbers, with no model (docs/plans/model-training-team.md R15): from a `score` job's transcripts of a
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

from __future__ import annotations

from .replies import at_cap, looped, parse_reply

DEFECTS = ("malformed", "looped", "at-cap", "lost-call")
OTHER = "other"


def _defect(model: dict, base: dict, line: dict) -> str | None:
    if model["form"] == "malformed":
        return "malformed"
    if looped(model["calls"]):
        return "looped"
    if at_cap(line):
        return "at-cap"
    if model["form"] == "no-call" and base["form"] == "calls":
        return "lost-call"
    return None


def compute(model_lines: list[dict], base_lines: list[dict], tool_call: dict, stop: list[str],
            known_tools: list[str]) -> dict:
    """The four numbers, the table by tool and each item's defect by position."""
    if len(model_lines) != len(base_lines):
        raise ValueError(f"{len(model_lines)} replies and {len(base_lines)} of the base")
    if not model_lines:
        raise ValueError("no replies")
    known = set(known_tools)
    items: list[dict] = []
    by_tool: dict[str, dict[str, int]] = {}
    for n, (line, base_line) in enumerate(zip(model_lines, base_lines), 1):
        if line["item"] != base_line["item"]:
            raise ValueError(f"reply {n} is not of the base's item {n}")
        model = parse_reply(line["answer"]["text"], tool_call, stop)
        base = parse_reply(base_line["answer"]["text"], tool_call, stop)
        items.append({"position": n, "defect": _defect(model, base, line)})
        if not base["calls"]:
            continue
        tool = base["calls"][0]["name"]
        got = model["calls"][0]["name"] if model["calls"] else None
        outcome = "same" if got == tool else "none" if got is None else "other"
        row = by_tool.setdefault(tool if tool in known else OTHER, {"base": 0, "same": 0, "none": 0, "other": 0})
        row["base"] += 1
        row[outcome] += 1
    count = len(items)
    numbers = {f"{d}-pct": round(100 * sum(i["defect"] == d for i in items) / count, 2) for d in DEFECTS}
    ordered = dict(sorted(by_tool.items(), key=lambda kv: -kv[1]["base"]))
    return {"numbers": numbers, "byTool": ordered, "items": items}
