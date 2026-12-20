# A tool-gate set scored with no model (docs/plans/archive/model-training-team.md R34, R37; the measures' table: `tool-gate`
# makes `score`, `looped-pct` and `text-with-call-pct`). Made from the Pico V3 pipeline's bench/evals2_score.py
# (`reference_text`, `reference_tools`, `score_item`'s first-tool match and `validFirstToolMatch`, its `rates`' tool-turn
# percentages) and bench/argcheck.py (`validate_call`, `_type_ok`) at its snapshot commit 41155a00, as the Pico V3 tools
# at 5b885f55 carry them, and from parse_tool_summary of data/prod_evalset_v2.py, under Apache-2.0 (the owner, record
# training-engine-from-pico-v3). The arithmetic is unchanged; what changes is where a call comes from, the reply read by
# replies.py by the profile's `toolCall` in place of a captured `toolCalls` list (a call's `arguments` for its `input`).
#
# The figures the Pico V3 gate reproduces (the plan's "figures a block must reproduce"): on the 266 items of its
# selection set, 146 of them tool turns, a score of 80.82 is 118 of those 146, a looped rate of 1.37 is 2 of them, and
# a text-with-call rate of 2.63 is 7 of all 266.
#
# - `score`: of the tool turns, the points whose reply's first call names the tool the reference called first, carries
#   arguments that satisfy that tool's schema as the item gave it, is not looped and did not end at the token cap
#   (`validFirstToolMatchPct`, and R37's rule that a reply that ended at the cap fails whatever else it is);
# - `looped-pct`: of the tool turns, the points whose reply R15's looped rule reads as degenerate;
# - `text-with-call-pct`: of all the items, the points whose reply holds text before its calls and calls (the Pico V3
#   gate's text-then-call count, taken from the parse).
#
# Where it differs from the Pico V3 scorer, each by R37 or by there being no excluded agent here (each recorded as D289's
# readings): a malformed reply is a failure and is counted, never left out of the rates; a reply that ended at the cap
# fails (the Pico V3 first-tool match reads no cap); an answer turn is passed by a reply with text and no call, not
# at the cap (the Pico V3 legacy `agree`, `not got`, would pass a malformed one); the agent
# `maximus` is not left out, the set being the job's own. An item the reference cannot score — an answer turn whose
# reference holds no text, a tool turn whose summary names no tool — is passed by none and counted in no rate but
# `text-with-call-pct`'s. Items are named by position alone, counted from 1.

from __future__ import annotations

import re

from .replies import at_cap, looped, parse_reply

#: https://regex101.com/?regex=%5E%28%5Ba-z_%5D%5Ba-z0-9_%5D%2A%29%28%3F%3A%5C%28%5B%5Cs%5CS%5D%2A%5C%29%29%3F%24&testString=web_search%28query%29%0Aweb_search&flags=i
#: — the head of one entry of a reference's tool summary, "name" or "name(arguments)", as prod_evalset_v2.py reads it.
_SUMMARY_HEAD = re.compile(r"^([a-z_][a-z0-9_]*)(?:\([\s\S]*\))?$", re.I)
_SUMMARY_START = "tools: "
_SUMMARY_JOIN = "; "
_SUMMARY_RESULT = " → "

KINDS = ("tool-turn", "answer-turn")

#: JSON Schema `type` → the Python types that satisfy it (argcheck.py, unchanged).
_TYPES: dict[str, tuple[type, ...]] = {
    "string": (str,),
    "number": (int, float),
    "integer": (int,),
    "boolean": (bool,),
    "array": (list,),
    "object": (dict,),
    "null": (type(None),),
}


def reference_text(item: dict) -> str:
    """The text production emitted on the turn (evals2_score.py `reference_text`, unchanged)."""
    content = (item.get("reference") or {}).get("content") or []
    return " ".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text").strip()


def reference_tools(item: dict) -> list[str]:
    """The tool names production called on the turn, from the reference's summary: none when it names none or does not
    read (prod_evalset_v2.py `parse_tool_summary` with no tool surface to check against, as evals2_score.py calls it)."""
    summary = (item.get("reference") or {}).get("toolSummary") or ""
    if not summary.startswith(_SUMMARY_START):
        return []
    names = []
    for part in summary[len(_SUMMARY_START):].split(_SUMMARY_JOIN):
        head = part.split(_SUMMARY_RESULT)[0].strip()
        found = _SUMMARY_HEAD.match(head)
        if found is None:
            return []
        names.append(found.group(1))
    return names


def schema_map(item: dict) -> dict[str, dict]:
    """Tool name → its declared `inputSchema`, from the item's own request (argcheck.py, unchanged)."""
    tools = (item.get("request") or {}).get("tools") or []
    return {t["name"]: (t.get("inputSchema") or {}) for t in tools if isinstance(t, dict) and t.get("name")}


def _type_ok(value: object, declared: object) -> bool:
    if declared is None:
        return True
    names = declared if isinstance(declared, list) else [declared]
    for name in names:
        allowed = _TYPES.get(name)
        if allowed is None:
            # An unknown `type` keyword is a defect in the item's schema, not in the model's output (argcheck.py).
            raise ValueError("a tool's schema holds a type that is not a JSON Schema type")
        # A bool is an int in Python and no number in JSON (argcheck.py).
        if name in ("integer", "number") and isinstance(value, bool):
            continue
        if isinstance(value, allowed):
            return True
    return False


def validate_call(name: str, args: dict, schemas: dict[str, dict]) -> bool:
    """Whether a call satisfies its tool's schema as the item gave it (argcheck.py `validate_call`, its reason dropped:
    no reason reaches a result)."""
    if name not in schemas:
        return False
    schema = schemas[name]
    props = schema.get("properties") or {}
    for key in schema.get("required") or []:
        if key not in args:
            return False
        value = args[key]
        # A required key whose value is null or an empty string is present and of no use (argcheck.py).
        if value is None or (isinstance(value, str) and not value.strip()):
            return False
    for key, value in args.items():
        spec = props.get(key)
        if spec is None:
            if schema.get("additionalProperties") is False:
                return False
            continue
        if not _type_ok(value, spec.get("type")):
            return False
        choices = spec.get("enum")
        if choices is not None and value not in choices:
            return False
    return True


def _item(item: dict, line: dict, tool_call: dict, stop: list[str]) -> dict:
    """One item's facts: its population (`tool`, `answer` or `unscorable`), whether it passed, and the reply's reading."""
    parsed = parse_reply(line["answer"]["text"], tool_call, stop)
    calls = parsed["calls"]
    text_with_call = bool(parsed["text"].strip()) and bool(calls)
    if item["kind"] == "answer-turn":
        # The reference called no tool: the model passes by also answering in text with no call.
        if not reference_text(item):
            return {"population": "unscorable", "passed": False, "looped": False, "textWithCall": text_with_call}
        return {
            "population": "answer",
            "passed": parsed["form"] == "no-call" and bool(parsed["text"].strip()) and not at_cap(line),
            "looped": False,
            "textWithCall": text_with_call,
        }
    wanted = reference_tools(item)
    if not wanted:
        return {"population": "unscorable", "passed": False, "looped": False, "textWithCall": text_with_call}
    is_looped = looped(calls)
    matched = bool(calls) and calls[0]["name"] == wanted[0]
    valid = bool(calls) and validate_call(calls[0]["name"], calls[0]["arguments"], schema_map(item))
    return {
        "population": "tool",
        "passed": matched and valid and not is_looped and not at_cap(line),
        "looped": is_looped,
        "textWithCall": text_with_call,
    }


def _pct(count: int, of: int) -> float:
    return round(100 * count / of, 2)


def score(items: list[dict], lines: list[dict], tool_call: dict, stop: list[str]) -> dict:
    """The set's three numbers and each item's pass by position, from one transcripts line an item in order."""
    if len(items) != len(lines):
        raise ValueError(f"{len(items)} items and {len(lines)} replies")
    facts = []
    for n, (item, line) in enumerate(zip(items, lines), 1):
        if item.get("kind") not in KINDS:
            raise ValueError(f"item {n} is neither a tool turn nor an answer turn")
        if line["item"] != item["id"]:
            raise ValueError(f"reply {n} is not of item {n}")
        try:
            facts.append(_item(item, line, tool_call, stop))
        except ValueError as error:
            raise ValueError(f"item {n}: {error}") from None
    tool = [f for f in facts if f["population"] == "tool"]
    if not tool:
        raise ValueError("the set holds no tool turn the reference can score, so score and looped-pct have no denominator")
    numbers = {
        "score": _pct(sum(f["passed"] for f in tool), len(tool)),
        "looped-pct": _pct(sum(f["looped"] for f in tool), len(tool)),
        "text-with-call-pct": _pct(sum(f["textWithCall"] for f in facts), len(facts)),
    }
    return {"numbers": numbers, "items": [{"position": n, "passed": f["passed"]} for n, f in enumerate(facts, 1)]}
