# What `validate-evals` reads of an item of each set kind (docs/plans/archive/model-training-team.md R30, R31; its build notes "A
# written item"): whether a parsed line is an item of its kind, the tools it offers, what its `expect` names, and the
# request a served model would be sent, as the text the base's tokenizer counts. The checks are plain yes or no: the rule
# an item is dropped by is named by the caller, never the fault inside it, because the file for the eval side holds an id
# and a rule and nothing more (R31).
#
# Four kinds:
# - `behaviour`, a written item (the notes' form; keys closed; `source` optional);
# - `function-calling`, an item `adapt-dataset` made of a public dataset: the same messages and tools, and `expect`
#   `{"type": "calls", "calls": [{"tool", "arguments": {<parameter>: [<accepted value>, …]}}]}` (the benchmark's own form
#   of an answer, which names each parameter's accepted values);
# - `tool-gate`, a recorded turn with the reply of record, as the Pico V3 tools read it (blocks/formats.py);
# - `loop-gate`, a decision position (blocks/formats.py), which holds no request.

import json
import re

from blocks.formats import is_loop_gate_position, is_tool_gate_item
from blocks.matcher import flatten

# https://regex101.com/?regex=%5B%61-%7A0-9%5D%5B%61-%7A0-9-%5D%7B0%2C63%7D&testString=checkout-0042 — matched whole, so
# "Checkout-1" and a 65-character id are not ids.
BEHAVIOUR_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
# R31's tool name, `^[a-zA-Z_]\w{0,63}$` as the gateway reads `\w` (ASCII), matched whole: "get_order" and "_x" match,
# "get-order" and "9lives" do not.
TOOL_NAME = re.compile(r"[a-zA-Z_]\w{0,63}", re.ASCII)
LINE_BYTES_MOST = 262_144
# A set of a served kind holds at most this many items (R31).
SERVED_MOST = 2_000
# The token cap of every served kind, and the margin R31 adds for what the chat template does to a request.
CAP_TOKENS = 4_096
MARGIN_TOKENS = 256
MESSAGES_MOST = 64
TOOLS_MOST = 16
ASSERTIONS = ("call", "no-call", "answer")
# The `behaviour` assertion each `expect` type counts as (R30: `one-of` is counted with `call`).
_ASSERTION_OF = {"call": "call", "one-of": "call", "no-call": "no-call", "answer": "answer"}
_ITEM_KEYS = {"id", "system", "tools", "messages", "expect", "source"}
_ITEM_REQUIRED = {"id", "system", "tools", "messages", "expect"}


def _dumps(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


def is_tool(tool):
    """A tool of an item: `name`, `description` (optional) and `parameters`."""
    return (
        isinstance(tool, dict)
        and set(tool) <= {"name", "description", "parameters"}
        and isinstance(tool.get("name"), str)
        and isinstance(tool.get("description", ""), str)
        and isinstance(tool.get("parameters"), dict)
    )


def tool_names_ok(value):
    """Whether `value` is a `tools.json` (R15, R14): `{"tools": [...]}`, tool names sorted by code point, each once. It
    is what `validate-evals` leaves of a set's tool names for `defects`' table by tool, and `score` copies."""
    if not isinstance(value, dict) or set(value) != {"tools"} or not isinstance(value["tools"], list):
        return False
    names = value["tools"]
    if not all(isinstance(n, str) and TOOL_NAME.fullmatch(n) for n in names):
        return False
    return names == sorted(set(names))


def tool_set_of(tools):
    """The id a `{"toolSet": <id>}` names, or None when `tools` is anything else."""
    if isinstance(tools, dict) and set(tools) == {"toolSet"} and isinstance(tools["toolSet"], str) and tools["toolSet"]:
        return tools["toolSet"]
    return None


def _calls_ok(calls):
    return isinstance(calls, list) and all(
        isinstance(c, dict)
        and set(c) == {"id", "name", "arguments"}
        and isinstance(c["id"], str)
        and isinstance(c["name"], str)
        and isinstance(c["arguments"], dict)
        for c in calls
    )


def _message_ok(message):
    if not isinstance(message, dict):
        return False
    role = message.get("role")
    if role == "user":
        return set(message) == {"role", "content"} and isinstance(message["content"], str)
    if role == "tool":
        return (
            set(message) == {"role", "toolCallId", "content"}
            and isinstance(message["toolCallId"], str)
            and isinstance(message["content"], str)
        )
    if role == "assistant":
        return (
            {"role", "content"} <= set(message) <= {"role", "content", "toolCalls"}
            and isinstance(message["content"], str)
            and _calls_ok(message.get("toolCalls", []))
        )
    return False


def _messages_ok(messages, last):
    """1 to 64 messages, each of its role's form, ending with a message of the role `last`."""
    return (
        isinstance(messages, list)
        and 1 <= len(messages) <= MESSAGES_MOST
        and all(_message_ok(m) for m in messages)
        and messages[-1]["role"] == last
    )


def _is_texts(value):
    return isinstance(value, dict) and all(isinstance(v, str) for v in value.values())


def _expect_ok(expect):
    """`expect`: one assertion about the next reply (R30)."""
    if not isinstance(expect, dict):
        return False
    kind = expect.get("type")
    if kind == "call":
        arguments = expect.get("arguments")
        return (
            set(expect) <= {"type", "tool", "arguments"}
            and isinstance(expect.get("tool"), str)
            and (
                arguments is None
                or (
                    isinstance(arguments, dict)
                    and set(arguments) <= {"equals", "contains"}
                    and isinstance(arguments.get("equals", {}), dict)
                    and _is_texts(arguments.get("contains", {}))
                )
            )
        )
    if kind == "one-of":
        tools = expect.get("tools")
        return (
            set(expect) == {"type", "tools"}
            and isinstance(tools, list)
            and bool(tools)
            and all(isinstance(t, str) for t in tools)
        )
    return kind in ("no-call", "answer") and set(expect) == {"type"}


def _source_ok(source):
    return (
        isinstance(source, dict)
        and set(source) == {"by", "target", "revises"}
        and isinstance(source["by"], str)
        and isinstance(source["target"], str)
        and (source["revises"] is None or isinstance(source["revises"], str))
    )


def behaviour_ok(item):
    """A written item (R30), its `tools` a list of tools or one `{"toolSet": <id>}`, which the caller expands."""
    if not (_ITEM_REQUIRED <= set(item) <= _ITEM_KEYS):
        return False
    tools = item["tools"]
    expect = item["expect"]
    return (
        isinstance(item["id"], str)
        and BEHAVIOUR_ID.fullmatch(item["id"]) is not None
        and isinstance(item["system"], str)
        and (tool_set_of(tools) is not None or (isinstance(tools, list) and all(is_tool(t) for t in tools)))
        and _expect_ok(expect)
        and _messages_ok(item["messages"], "tool" if expect.get("type") == "answer" else "user")
        and ("source" not in item or _source_ok(item["source"]))
    )


def function_calling_ok(item):
    """An item `adapt-dataset` made: the keys closed, the tools inline, one or more calls expected."""
    if set(item) != {"id", "tools", "messages", "expect"}:
        return False
    expect = item["expect"]
    tools = item["tools"]
    return (
        isinstance(item["id"], str)
        and bool(item["id"])
        and isinstance(tools, list)
        and bool(tools)
        and all(is_tool(t) for t in tools)
        and isinstance(expect, dict)
        and set(expect) == {"type", "calls"}
        and expect["type"] == "calls"
        and isinstance(expect["calls"], list)
        and bool(expect["calls"])
        and all(
            isinstance(c, dict)
            and set(c) == {"tool", "arguments"}
            and isinstance(c["tool"], str)
            and isinstance(c["arguments"], dict)
            for c in expect["calls"]
        )
        and _messages_ok(item["messages"], "user")
    )


def tool_gate_ok(item):
    """A recorded turn with its reply of record (blocks/formats.py), its offered tools, when it has any, named."""
    if not is_tool_gate_item(item):
        return False
    request = item["request"]
    tools = request.get("tools")
    prompt = request.get("systemPrompt")
    return (
        all(isinstance(m, dict) for m in request["messages"])
        and (prompt is None or isinstance(prompt, str))
        and (tools is None or (isinstance(tools, list) and all(isinstance(t, dict) and isinstance(t.get("name"), str) for t in tools)))
    )


_OK = {
    "behaviour": behaviour_ok,
    "function-calling": function_calling_ok,
    "tool-gate": tool_gate_ok,
    "loop-gate": is_loop_gate_position,
}


def schema_ok(kind, item):
    """Whether `item`, a parsed line, is an item of `kind`: an object of that kind's form with a string `id`."""
    return isinstance(item, dict) and isinstance(item.get("id"), str) and _OK[kind](item)


def tools_of(kind, item):
    """The tools an item offers: its `tools`, or a recorded turn's request's; none for a position."""
    if kind in ("behaviour", "function-calling"):
        return item["tools"]
    if kind == "tool-gate":
        return item["request"].get("tools") or []
    return []


def names_of(kind, item):
    """Each tool name `expect` names, with the parameters it names of that tool: [(tool, [argument names])]."""
    expect = item["expect"]
    if kind == "function-calling":
        return [(c["tool"], list(c["arguments"])) for c in expect["calls"]]
    if expect["type"] == "call":
        arguments = expect.get("arguments") or {}
        return [(expect["tool"], list(arguments.get("equals", {})) + list(arguments.get("contains", {})))]
    if expect["type"] == "one-of":
        return [(t, []) for t in expect["tools"]]
    return []


def expect_faults(kind, item):
    """(`expect-tool` when `expect` names a tool the item does not offer, `expect-argument` when it names an argument that
    tool's parameters do not have); None when it names neither."""
    offered = {t["name"]: t for t in item["tools"]}
    named = names_of(kind, item)
    if any(tool not in offered for tool, _ in named):
        return "expect-tool"
    for tool, arguments in named:
        properties = offered[tool]["parameters"].get("properties")
        known = properties if isinstance(properties, dict) else {}
        if any(a not in known for a in arguments):
            return "expect-argument"
    return None


def assertion_of(item):
    """The assertion group (`call`, `no-call` or `answer`) a behaviour item counts under."""
    return _ASSERTION_OF[item["expect"]["type"]]


def _tool_text(name, description, schema):
    return f"{name} {description} {_dumps(schema)}"


def request_text(kind, item):
    """What the item sends a model, as one text for the tokenizer: the system prompt, each tool's name, description and
    schema, each message's text and calls (the plain rendering of `import-rows`' `tokens`, not the chat template: the
    256 tokens R31 adds are the margin for what the template adds)."""
    parts = []
    if kind == "tool-gate":
        request = item["request"]
        parts.append(request.get("systemPrompt") or "")
        for tool in tools_of(kind, item):
            parts.append(_tool_text(tool["name"], tool.get("description", ""), tool.get("inputSchema")))
        parts.extend(flatten(m.get("content")) for m in request["messages"])
    else:
        parts.append(item.get("system") or "")
        for tool in item["tools"]:
            parts.append(_tool_text(tool["name"], tool.get("description", ""), tool["parameters"]))
        for message in item["messages"]:
            parts.append(message["content"])
            parts.extend(f"{c['name']} {_dumps(c['arguments'])}" for c in message.get("toolCalls", []))
    return "\n".join(p for p in parts if p)


def canonical_line(item):
    """An item as a line of a frozen set when it had to be rewritten (a `toolSet` expanded): keys sorted, text raw."""
    return _dumps(item)
