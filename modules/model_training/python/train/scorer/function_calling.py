# The `function-calling` measure's `accuracy` (docs/plans/archive/model-training-team.md R16, R30, R37; its measures' row
# `function-calling`; Answered 88): each reply of a set `adapt-dataset` made from the function-calling benchmark, read
# by the base's profile with no model, checked by the benchmark's own AST checker (scorer/ast_checker.py, ported from
# BFCL at gorilla f7cf7359 under Apache-2.0), and the share of the set that passes, in points.
#
# What the checker is given, as the benchmark gives it after decoding a function-calling model's reply: the item's
# tools as the function descriptions, the reply's calls as `[{<name>: <arguments>}]` in their order, and the item's
# expected calls as `[{<name>: {<parameter>: [accepted values]}}]`. The item's category, which the benchmark takes from
# the file name and the dataset does not keep, is read from the item (Answered 88): two or more calls expected is
# "parallel" (the benchmark's `parallel` and `parallel_multiple`, both checked with no order), one call of several
# tools offered "multiple", and one call of one tool "simple".
#
# Each reply's error type — the checker's own (`simple_function_checker:missing_required`, …), `no-call`, `malformed`,
# `at-cap`, or `checker-raised:<exception>` where a reply of an unexpected shape makes the checker raise — is the
# block's to write beside its result (`out/checks.json`).
#
# A reply passes when R37's parse finds one or more calls and nothing it cannot read, the reply did not end at the token
# cap, and the checker finds it valid. A reply with no call, a malformed one and one at the cap fail, and count: none is
# left out. An item a checker of Python types cannot read — a tool whose parameters are not `{properties, required}`,
# or a parameter type the benchmark's Python mapping does not hold (its Java and JavaScript categories) — fails the
# score naming the item and the type: the measure is never taken on part of a set.

from __future__ import annotations

from .ast_checker import PYTHON_NESTED_TYPE_CHECK_LIST, PYTHON_TYPE_MAPPING, ast_checker
from .replies import at_cap, parse_reply


def _category(item: dict) -> str:
    if len(item["expect"]["calls"]) > 1:
        return "parallel"
    return "multiple" if len(item["tools"]) > 1 else "simple"


def readable_fault(item: dict) -> str | None:
    """What of an item's tools a checker of Python types cannot read, or None."""
    for tool in item["tools"]:
        parameters = tool["parameters"]
        properties = parameters.get("properties")
        required = parameters.get("required")
        if not isinstance(properties, dict) or not isinstance(required, list):
            return f"the tool {tool['name']} has no properties and required parameters"
        for name, spec in properties.items():
            kind = spec.get("type") if isinstance(spec, dict) else None
            if not isinstance(kind, str) or kind not in PYTHON_TYPE_MAPPING:
                return f"the parameter {name} of {tool['name']} is of a type the checker does not read: {kind}"
            if kind in PYTHON_NESTED_TYPE_CHECK_LIST:
                inner = spec.get("items")
                inner_kind = inner.get("type") if isinstance(inner, dict) else None
                if not isinstance(inner_kind, str) or inner_kind not in PYTHON_TYPE_MAPPING:
                    return f"the parameter {name} of {tool['name']} holds items of a type the checker does not read: {inner_kind}"
    return None


def check(item: dict, line: dict, tool_call: dict, stop: list[str]) -> dict:
    """One reply: `{"passed", "errorType"}`, the checker's error type when it found the calls invalid, else the reason."""
    parsed = parse_reply(line["answer"]["text"], tool_call, stop)
    if parsed["form"] != "calls":
        return {"passed": False, "errorType": parsed["form"]}
    if at_cap(line):
        return {"passed": False, "errorType": "at-cap"}
    output = [{c["name"]: c["arguments"]} for c in parsed["calls"]]
    expected = [{c["tool"]: c["arguments"]} for c in item["expect"]["calls"]]
    try:
        result = ast_checker(item["tools"], output, expected, _category(item))
    except (AttributeError, KeyError, TypeError) as error:
        # The checker indexes the reply's values by the types it expects (a list of numbers for a list of objects), and
        # a reply of another shape raises there: the reply fails, its error type naming the raise, which `score` writes
        # to out/checks.json by position, never dropped.
        return {"passed": False, "errorType": f"checker-raised:{type(error).__name__}"}
    return {"passed": bool(result["valid"]), "errorType": None if result["valid"] else result["error_type"]}


def _pct(count: int, of: int) -> float:
    return round(100 * count / of, 2)


def score(items: list[dict], lines: list[dict], tool_call: dict, stop: list[str]) -> dict:
    """The set's `accuracy` and each item's pass by position, from one transcripts line an item in order."""
    if len(items) != len(lines):
        raise ValueError(f"{len(items)} items and {len(lines)} replies")
    if not items:
        raise ValueError("the set holds no item, so accuracy has no denominator")
    done = []
    for n, (item, line) in enumerate(zip(items, lines), 1):
        if line["item"] != item["id"]:
            raise ValueError(f"reply {n} is not of item {n}")
        fault = readable_fault(item)
        if fault is not None:
            raise ValueError(f"item {n}: {fault}")
        try:
            done.append(check(item, line, tool_call, stop))
        except ValueError as error:
            raise ValueError(f"item {n}: {error}") from None
    return {
        "numbers": {"accuracy": _pct(sum(d["passed"] for d in done), len(done))},
        "items": [{"position": n, "passed": d["passed"], "errorType": d["errorType"]} for n, d in enumerate(done, 1)],
    }
