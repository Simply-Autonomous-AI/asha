# A measured reply read by the base's profile, with no model (docs/plans/archive/model-training-team.md R37, "Who parses, and
# what malformed means"; R15's looped rule). Used by the `score` block for every served kind and by `defects`.
#
# The looped rule — 200 calls or more, or one identical call 8 times, or one tool name 24 times — is copied from the
# Pico V3 pipeline's bench/evals2_score.py (LOOP_CALL_THRESHOLD, LOOP_REPEAT_THRESHOLD, LOOP_NAME_REPEAT_THRESHOLD,
# max_identical_repeat, max_name_repeat) at its snapshot commit 41155a00, as the Pico V3 tools at 5b885f55 carry it,
# under Apache-2.0 (the owner, record training-engine-from-pico-v3); its arithmetic is unchanged, a call's arguments
# read from the parse below instead of a captured `input`. The parse is new: R37 fixes it, and the tool-call start and
# format are the profile's (the build notes' "A base's profile").

from __future__ import annotations

import json
import re
from collections import Counter

#: A response with at least this many tool calls is a degenerate repeat (evals2_score.py, unchanged).
LOOP_CALL_THRESHOLD = 200
#: A response repeating one identical (name, arguments) call this many times is degenerate (evals2_score.py).
LOOP_REPEAT_THRESHOLD = 8
#: A response calling one tool name this many times is degenerate, whatever the arguments (evals2_score.py).
LOOP_NAME_REPEAT_THRESHOLD = 24

#: A tool name, as R37 and the written item's schema say it.
TOOL_NAME = re.compile(r"[a-zA-Z_]\w{0,63}", re.ASCII)
_ARGS = "[ARGS]"
_FORMATS = ("name[ARGS]json", "tagged-json")


class ParseFault(Exception):
    """What makes a reply malformed: its message says where."""


def _not_json(constant: str) -> None:
    raise ValueError(f"{constant} is not JSON")


_DECODER = json.JSONDecoder(parse_constant=_not_json)


def _object_at(text: str, at: int) -> tuple[dict, int]:
    """The one JSON object that begins at `at`, and the index after it."""
    try:
        value, end = _DECODER.raw_decode(text, at)
    except ValueError as error:
        raise ParseFault(f"no JSON object at {at}: {error}") from error
    if not isinstance(value, dict):
        raise ParseFault(f"the JSON at {at} is no object")
    return value, end


def _skip_space(text: str, at: int) -> int:
    while at < len(text) and text[at].isspace():
        at += 1
    return at


def _name_args_call(text: str, at: int) -> tuple[dict, int]:
    """One call of `name[ARGS]json` from just after its start: a tool name, `[ARGS]`, one JSON object."""
    name = TOOL_NAME.match(text, at)
    if name is None:
        raise ParseFault(f"no tool name at {at}")
    at = name.end()
    if not text.startswith(_ARGS, at):
        raise ParseFault(f"no {_ARGS} after the tool name at {at}")
    arguments, at = _object_at(text, at + len(_ARGS))
    return {"name": name.group(0), "arguments": arguments}, at


def _tagged_call(text: str, at: int, end: str) -> tuple[dict, int]:
    """One call of `tagged-json` from just after its start: one JSON object {name, arguments}, then the profile's end."""
    value, at = _object_at(text, _skip_space(text, at))
    if set(value) != {"name", "arguments"}:
        raise ParseFault(f"the call's keys are {sorted(value)}, not arguments and name")
    name, arguments = value["name"], value["arguments"]
    if not isinstance(name, str) or TOOL_NAME.fullmatch(name) is None:
        raise ParseFault(f"the call's name {json.dumps(name)} is no tool name")
    if not isinstance(arguments, dict):
        raise ParseFault("the call's arguments are no object")
    at = _skip_space(text, at)
    if not text.startswith(end, at):
        raise ParseFault(f"no {end} after the call at {at}")
    return {"name": name, "arguments": arguments}, at + len(end)


def _rest_is_stop(rest: str, stop: list[str]) -> bool:
    """Whether what follows the last call is white space and the profile's stop strings alone."""
    rest = rest.strip()
    while rest:
        found = next((s for s in stop if s and rest.startswith(s)), None)
        if found is None:
            return False
        rest = rest[len(found):].strip()
    return True


def parse_reply(text: str, tool_call: dict, stop: list[str]) -> dict:
    """A reply by R37: `{"form": "malformed" | "no-call" | "calls", "text", "calls"}`, each call `{name, arguments}`.

    The text before the first occurrence of the profile's `start` is the reply's text. A reply with no `start` has no
    call; one that holds it is malformed unless what follows is one or more calls in the profile's format, nothing
    after the last but white space and the stop strings. White space may stand between two calls.
    """
    start, form = tool_call["start"], tool_call["format"]
    if form not in _FORMATS:
        raise ValueError(f"toolCall.format {form!r} is not one of the scorer's, {' or '.join(_FORMATS)}")
    first = text.find(start)
    if first < 0:
        return {"form": "no-call", "text": text, "calls": []}
    calls: list[dict] = []
    at = first
    try:
        while True:
            after = at + len(start)
            call, at = _name_args_call(text, after) if form == "name[ARGS]json" else _tagged_call(
                text, after, tool_call["end"])
            calls.append(call)
            nxt = _skip_space(text, at)
            if not text.startswith(start, nxt):
                break
            at = nxt
        if not _rest_is_stop(text[at:], stop):
            raise ParseFault(f"text after the last call at {at}")
    except ParseFault:
        return {"form": "malformed", "text": text[:first], "calls": []}
    return {"form": "calls", "text": text[:first], "calls": calls}


def max_name_repeat(calls: list[dict]) -> int:
    """How many times the most-repeated tool name appears, arguments ignored (evals2_score.py, unchanged)."""
    if not calls:
        return 0
    return Counter(c.get("name") for c in calls).most_common(1)[0][1]


def max_identical_repeat(calls: list[dict]) -> int:
    """How many times the most-repeated (name, arguments) signature appears (evals2_score.py; `arguments` for `input`)."""
    if not calls:
        return 0
    counts = Counter((c.get("name"), json.dumps(c.get("arguments"), sort_keys=True)) for c in calls)
    return counts.most_common(1)[0][1]


def looped(calls: list[dict]) -> bool:
    """R15's looped rule, the Pico V3 scorer's: any one of its three readings means degenerate."""
    return (len(calls) >= LOOP_CALL_THRESHOLD
            or max_identical_repeat(calls) >= LOOP_REPEAT_THRESHOLD
            or max_name_repeat(calls) >= LOOP_NAME_REPEAT_THRESHOLD)


def at_cap(line: dict) -> bool:
    """Whether a transcripts line's reply ended at the token cap: its finishReason is `length` (R15, R37)."""
    return line["measurement"]["finishReason"] == "length"
