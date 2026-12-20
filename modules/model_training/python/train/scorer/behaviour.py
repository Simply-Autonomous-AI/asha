# A behaviour set scored with no model (docs/plans/archive/model-training-team.md R30): each item's one assertion about the
# model's next reply, and R30's three rules that fail any item — a reply that does not parse (R37), one looped by R15's
# rule, one that ended at the token cap. New code; the reply is read by replies.py. The numbers are in points of the
# items each counts, to one decimal place: `pass-pct`, `call.pass-pct` (`call` and `one-of`), `no-call.pass-pct` and
# `answer.pass-pct`. An item is named by its position alone, counted from 1.

from __future__ import annotations

from .items import check_item
from .replies import at_cap, looped, parse_reply


def _same(a: object, b: object) -> bool:
    """Deep equality of two JSON values, true never equal to 1 nor a text to a number."""
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return a == b
    if isinstance(a, dict) and isinstance(b, dict):
        return a.keys() == b.keys() and all(_same(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_same(x, y) for x, y in zip(a, b))
    return type(a) is type(b) and a == b


def _holds(expect: dict, parsed: dict) -> bool:
    """Whether the reply, parsed and neither looped nor capped, is what the item's assertion says."""
    calls, kind = parsed["calls"], expect["type"]
    if kind in ("no-call", "answer"):
        return parsed["form"] == "no-call" and parsed["text"].strip() != ""
    if not calls:
        return False
    first = calls[0]
    if kind == "one-of":
        return first["name"] in expect["tools"]
    if first["name"] != expect["tool"]:
        return False
    wanted = expect.get("arguments", {})
    given = first["arguments"]
    equals = all(k in given and _same(given[k], v) for k, v in wanted.get("equals", {}).items())
    contains = all(isinstance(given.get(k), str) and v in given[k] for k, v in wanted.get("contains", {}).items())
    return equals and contains


def passes(item: dict, line: dict, tool_call: dict, stop: list[str]) -> bool:
    """Whether one item passes on one transcripts line (R30): its reply parses, is not looped, did not end at the cap,
    and its assertion holds."""
    parsed = parse_reply(line["answer"]["text"], tool_call, stop)
    if looped(parsed["calls"]) or at_cap(line):
        return False
    # A malformed reply holds no call and is no `no-call`, so no assertion holds of it.
    return _holds(item["expect"], parsed)


def _pct(passed: int, counted: int) -> float | None:
    return round(100 * passed / counted, 1) if counted else None


def score(items: list[dict], lines: list[dict], tool_call: dict, stop: list[str]) -> dict:
    """A frozen behaviour set's numbers and each item's pass by position, from one transcripts line an item in order."""
    if len(items) != len(lines):
        raise ValueError(f"{len(items)} items and {len(lines)} replies")
    for n, (item, line) in enumerate(zip(items, lines), 1):
        check_item(item, n)
        if line["item"] != item["id"]:
            raise ValueError(f"reply {n} is not of item {n}")
    scored = [{"position": n, "assertion": item["expect"]["type"], "passed": passes(item, line, tool_call, stop)}
              for n, (item, line) in enumerate(zip(items, lines), 1)]

    def counted(kinds: tuple[str, ...]) -> float | None:
        rows = [s for s in scored if s["assertion"] in kinds]
        return _pct(sum(s["passed"] for s in rows), len(rows))

    numbers = {
        "pass-pct": counted(("call", "one-of", "no-call", "answer")),
        "call.pass-pct": counted(("call", "one-of")),
        "no-call.pass-pct": counted(("no-call",)),
        "answer.pass-pct": counted(("answer",)),
    }
    return {"numbers": {k: v for k, v in numbers.items() if v is not None}, "items": scored}
