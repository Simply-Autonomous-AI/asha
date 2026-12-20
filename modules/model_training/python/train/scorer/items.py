# A written item of a frozen behaviour set, checked against the build notes' schema (docs/plans/archive/model-training-team.md
# R30; its build notes "A written item"; `source`, which the eval-writer's items carry, is optional, as in
# `validate-evals`). New code. A draft's `{"toolSet": …}` is not accepted here: `validate-evals` writes the tools out,
# and the scorer is given frozen items alone. The window (R31) is `validate-evals`' to check, by the base's tokenizer.

from __future__ import annotations

import json
import re

from .replies import TOOL_NAME

ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}", re.ASCII)
LINE_BYTES = 262_144
MOST_TOOLS = 16
MOST_MESSAGES = 64
ASSERTIONS = ("call", "one-of", "no-call", "answer")

_REQUIRED = {"id", "system", "tools", "messages", "expect"}
_EXPECT_KEYS = {
    "call": ({"type", "tool"}, {"arguments"}),
    "one-of": ({"type", "tools"}, set()),
    "no-call": ({"type"}, set()),
    "answer": ({"type"}, set()),
}
_MESSAGE_KEYS = {
    "user": ({"role", "content"}, set()),
    "assistant": ({"role", "content"}, {"toolCalls"}),
    "tool": ({"role", "toolCallId", "content"}, set()),
}


class ItemFault(Exception):
    """An item that is not one of the schema: its message names the item and what is wrong."""


def _closed(value: object, required: set[str], optional: set[str], where: str) -> dict:
    if not isinstance(value, dict):
        raise ValueError(f"{where} is no object")
    stray = sorted(set(value) - required - optional)
    if stray:
        raise ValueError(f"{where} holds the key {stray[0]}")
    missing = sorted(required - set(value))
    if missing:
        raise ValueError(f"{where} has no {missing[0]}")
    return value


def _tool(tool: object, n: int) -> None:
    t = _closed(tool, {"name", "description", "parameters"}, set(), f"tool {n}")
    if not isinstance(t["name"], str) or TOOL_NAME.fullmatch(t["name"]) is None:
        raise ValueError(f"tool {n}'s name {json.dumps(t['name'])} does not match ^[a-zA-Z_]\\w{{0,63}}$")
    if not isinstance(t["description"], str) or not isinstance(t["parameters"], dict):
        raise ValueError(f"tool {n} needs a text description and an object of parameters")


def _message(message: object, n: int) -> str:
    role = message.get("role") if isinstance(message, dict) else None
    if role not in _MESSAGE_KEYS:
        raise ValueError(f"message {n}'s role {json.dumps(role)} is none of user, assistant, tool")
    required, optional = _MESSAGE_KEYS[role]
    m = _closed(message, required, optional, f"message {n}")
    if not isinstance(m["content"], str):
        raise ValueError(f"message {n}'s content is no text")
    for call in m.get("toolCalls", []):
        c = _closed(call, {"id", "name", "arguments"}, set(), f"message {n}'s call")
        if not isinstance(c["name"], str) or TOOL_NAME.fullmatch(c["name"]) is None or not isinstance(
                c["arguments"], dict):
            raise ValueError(f"message {n} holds a call with no tool name or no object of arguments")
    return role


def _expect(expect: object) -> str:
    kind = expect.get("type") if isinstance(expect, dict) else None
    if kind not in _EXPECT_KEYS:
        raise ValueError(f"expect.type {kind} is none of {', '.join(ASSERTIONS)}")
    required, optional = _EXPECT_KEYS[kind]
    e = _closed(expect, required, optional, "expect")
    if kind == "call":
        if not isinstance(e["tool"], str):
            raise ValueError("expect.tool is no text")
        args = _closed(e.get("arguments", {}), set(), {"equals", "contains"}, "expect.arguments")
        if not isinstance(args.get("equals", {}), dict):
            raise ValueError("expect.arguments.equals is no object")
        contains = args.get("contains", {})
        if not isinstance(contains, dict) or not all(isinstance(v, str) for v in contains.values()):
            raise ValueError("expect.arguments.contains is no object of texts")
    if kind == "one-of" and (not isinstance(e["tools"], list) or not e["tools"]
                             or not all(isinstance(t, str) for t in e["tools"])):
        raise ValueError("expect.tools is no list of tool names")
    return kind


def _check(item: object) -> None:
    it = _closed(item, _REQUIRED, {"source"}, "the item")
    if not isinstance(it["id"], str) or ID.fullmatch(it["id"]) is None:
        raise ValueError(f"its id does not match ^{ID.pattern}$")
    size = len(json.dumps(it, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
    if size > LINE_BYTES:
        raise ValueError(f"its line is {size} bytes, more than {LINE_BYTES:,}")
    if not isinstance(it["system"], str):
        raise ValueError("its system prompt is no text")
    tools = it["tools"]
    if not isinstance(tools, list):
        raise ValueError("its tools are no list (a tool set by name is a draft's alone)")
    if len(tools) > MOST_TOOLS:
        raise ValueError(f"it offers {len(tools)} tools, more than {MOST_TOOLS}")
    for n, tool in enumerate(tools, 1):
        _tool(tool, n)
    messages = it["messages"]
    if not isinstance(messages, list) or not 1 <= len(messages) <= MOST_MESSAGES:
        count = len(messages) if isinstance(messages, list) else "no list of"
        raise ValueError(f"it holds {count} messages, not 1 to {MOST_MESSAGES}")
    last = [_message(m, n) for n, m in enumerate(messages, 1)][-1]
    kind = _expect(it["expect"])
    if kind == "answer" and last != "tool":
        raise ValueError(f"an answer item's last message is a tool's result, not {last}")
    if kind != "answer" and last != "user":
        raise ValueError(f"a {kind} item's last message is a user's, not {last}")
    if "source" in it:
        _closed(it["source"], {"by", "target", "revises"}, set(), "its source")


def check_item(item: object, position: int) -> None:
    """Refuse an item that is not of the schema, naming it by its position in its set, counted from 1, never its id."""
    try:
        _check(item)
    except ValueError as error:
        raise ItemFault(f"item {position}: {error}") from None
