# The request a measurement call sent for an item, built again from the frozen item, and its digest (docs/plans/model-
# training-team.md R34, R37; its build notes "one line of a transcripts file"). `score` checks every transcripts line's
# `requestSha256` against the digest it builds here, so that what was scored is what was asked.
#
# The digest is the sha256 of `maxTokens`, `messages` and `tools` in Python's `json.dumps(obj, sort_keys=True,
# separators=(',', ':'), ensure_ascii=False)` encoded UTF-8 — images/model-training-director/src/collect.ts `canonical`
# writes the same bytes: keys sorted by code point at every depth, no white space, a non-integral number as `repr` writes
# it (`5e-05`) and an integral one as an `int`, so an item is read with `parse_float` turning an integral float into an
# `int`; a number that is not finite and a lone surrogate are refused (Answered 42), and never in the failure's text.
#
# What the request is, by the set's kind: a written item (`behaviour`) is what `collect.ts` `requestOf` sends — its system
# prompt as the first message, its messages as they are, its tools in the gateway's `{type: "function", function}` shape
# (no `tools` key when it offers none), `maxTokens` the kind's cap; a `function-calling` item the same with no system
# message, since it has no system prompt. A tool-gate item's own `request`, the Pico V3
# tools' canonical `ModelRequest` (templates/canonical.py at 41155a00: `systemPrompt`, messages of `text`, `toolUse` and
# `toolResult` blocks, tools of `inputSchema`), is sent in the gateway's shapes (Answered 89; collect.ts `toolGateItem`):
# the system prompt, when not empty, the first message; a user message's `toolResult` blocks each a `tool` message, then
# its `text` blocks one user message joined by a line break; an assistant message's text joined so and its `toolUse`
# blocks its `toolCalls`; a tool's `inputSchema` its parameters. Its other keys (`maxTokens`, `temperature`) are not sent.

import hashlib
import json
import math

from blocks.evalitems import CAP_TOKENS


def _not_json(constant):
    raise ValueError(f"{constant} is not JSON")


def _number(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("a number is not finite")
    return int(value) if value.is_integer() else value


def load(text):
    """One JSON line as `score` reads an item: an integral number an `int`, a constant that is not JSON refused."""
    return json.loads(text, parse_float=_number, parse_constant=_not_json)


def _text(holder, key):
    """Whether `holder[key]` is a string, or absent (never null: collect.ts reads it so)."""
    return key not in holder or isinstance(holder[key], str)


def _blocks(role, blocks):
    """One canonical message's gateway messages, as collect.ts `messagesOf` makes them."""
    texts, results, calls = [], [], []
    for block in blocks:
        if not isinstance(block, dict):
            raise ValueError("a content block is no object")
        kind, use = block.get("type"), block.get("toolUseId")
        if kind == "text" and isinstance(block.get("text"), str):
            texts.append(block["text"])
        elif role == "user" and kind == "toolResult" and isinstance(use, str) and isinstance(block.get("content"), str):
            results.append({"role": "tool", "toolCallId": use, "content": block["content"]})
        elif (role == "assistant" and kind == "toolUse" and isinstance(use, str) and isinstance(block.get("name"), str)
              and isinstance(block.get("input"), dict)):
            calls.append({"id": use, "name": block["name"], "arguments": block["input"]})
        else:
            raise ValueError(f"a content block is not one a {role} message carries")
    if role == "assistant":
        message = {"role": "assistant", "content": "\n".join(texts)}
        if calls:
            message["toolCalls"] = calls
        return [message]
    if role != "user":
        raise ValueError("a message is neither user nor assistant")
    if not blocks:
        raise ValueError("a user message holds no block")
    return results + ([{"role": "user", "content": "\n".join(texts)}] if texts else [])


def _tool(tool):
    if not (isinstance(tool, dict) and isinstance(tool.get("name"), str) and _text(tool, "description")
            and ("inputSchema" not in tool or isinstance(tool["inputSchema"], dict))):
        raise ValueError("a tool is no name, description and inputSchema")
    function = {"name": tool["name"], "description": tool.get("description", ""),
                "parameters": tool.get("inputSchema", {})}
    return {"type": "function", "function": function}


def tool_gate_request(request):
    """A tool-gate item's canonical request in the gateway's shapes (Answered 89), as collect.ts `toolGateItem` and
    `requestOf` make it; a shape it cannot carry is a ValueError."""
    if not (isinstance(request, dict) and isinstance(request.get("messages"), list)
            and _text(request, "systemPrompt")):
        raise ValueError("the request is no systemPrompt and messages")
    prompt = request.get("systemPrompt")
    messages = [{"role": "system", "content": prompt}] if prompt else []
    for message in request["messages"]:
        if not (isinstance(message, dict) and isinstance(message.get("content"), list)):
            raise ValueError("a message is no role and content blocks")
        messages.extend(_blocks(message.get("role"), message["content"]))
    tools = request.get("tools")
    if tools is not None and not isinstance(tools, list):
        raise ValueError("the tools are no list")
    out = {"maxTokens": CAP_TOKENS, "messages": messages}
    if tools:
        out["tools"] = [_tool(t) for t in tools]
    return out


def request_of(kind, item):
    if kind == "tool-gate":
        return tool_gate_request(item["request"])
    # A function-calling item has no system prompt: the benchmark sends a function-calling model the question and the
    # functions alone (Answered 88).
    system = [] if kind == "function-calling" else [{"role": "system", "content": item["system"]}]
    request = {
        "maxTokens": CAP_TOKENS,
        "messages": [*system, *item["messages"]],
    }
    if item["tools"]:
        request["tools"] = [{"type": "function", "function": tool} for tool in item["tools"]]
    return request


def digest(request):
    """The sha256 of the request's digest JSON; a lone surrogate is a ValueError. A number that is not finite never gets
    here: `load` refuses it."""
    try:
        text = json.dumps(request, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return hashlib.sha256(text.encode("utf-8")).hexdigest()
    except UnicodeEncodeError:
        raise ValueError("a string holds a lone surrogate")
