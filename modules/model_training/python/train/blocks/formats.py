# What a file reads as (docs/plans/archive/model-training-team.md R36; its build notes "The intake's proposal"): the readers of
# `inspect` of `input/` and of `leak`, fixed code, never a member's say. A file reads as a list of the closed formats
# `rows`, `tool-gate-set`, `loop-gate-set`, `behaviour-set`, `tools`, `text`, `image` and `other`, by what its bytes
# are and, for lines of JSON, by the form every line has (the Pico V3 forms the build notes give for a row, a
# recorded turn with its reference reply, a decision position and a written item; the readers are read from the
# tools' own data, as step 4's copy of `decision_set.py` and `evals2_run.py` have them).
#
# - bytes that are not UTF-8 are an `image` when they open as one of the usual image files, else `other`; so are
#   bytes holding a NUL, and an empty file;
# - a text that is one JSON list of tools, each an object with a `name` and an `inputSchema` or `parameters`, is `tools`;
# - a text of lines that are each one JSON object reads as each format every line has, and as `other` when it has none
#   — never as `text`, so that a held-out set in a form no reader here knows is not copied to the intake (R36);
# - any other JSON value is `other`; any other UTF-8 text is `text`.

import json

SET_FORMATS = ("tool-gate-set", "loop-gate-set", "behaviour-set")
SET_KIND = {"tool-gate-set": "tool-gate", "loop-gate-set": "loop-gate", "behaviour-set": "behaviour"}

_IMAGE_STARTS = (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a", b"BM")


def is_row(o):
    return isinstance(o.get("messages"), list) and isinstance(o.get("target"), dict)


def is_tool_gate_item(o):
    request = o.get("request")
    return (
        isinstance(o.get("id"), str)
        and isinstance(request, dict)
        and isinstance(request.get("messages"), list)
        and isinstance(o.get("reference"), dict)
    )


def is_loop_gate_position(o):
    return (
        isinstance(o.get("id"), str)
        and isinstance(o.get("group"), str)
        and isinstance(o.get("requestSha256"), str)
        and isinstance(o.get("recorded"), dict)
    )


def is_behaviour_item(o):
    messages = o.get("messages")
    return (
        isinstance(o.get("id"), str)
        and isinstance(messages, list)
        and isinstance(o.get("expect"), dict)
        and all(isinstance(m, dict) and isinstance(m.get("content"), str) for m in messages)
    )


# The format of each reader, in the order a listing names them.
READERS = (
    ("rows", is_row),
    ("tool-gate-set", is_tool_gate_item),
    ("loop-gate-set", is_loop_gate_position),
    ("behaviour-set", is_behaviour_item),
)


def _is_image(data):
    return data.startswith(_IMAGE_STARTS) or (data[:4] == b"RIFF" and data[8:12] == b"WEBP") or data[4:8] == b"ftyp"


def line_count(data):
    """The lines of a UTF-8 text: its newlines, and one more for a last line with none."""
    return data.count(b"\n") + (1 if data and not data.endswith(b"\n") else 0)


def _is_tool(o):
    return isinstance(o, dict) and isinstance(o.get("name"), str) and (
        isinstance(o.get("inputSchema"), dict) or isinstance(o.get("parameters"), dict)
    )


def objects_of(text):
    """The objects of a text of JSON lines (blank lines ignored), or None when any line is not one JSON object."""
    objects = []
    for line in text.split("\n"):
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except ValueError:
            return None
        if not isinstance(value, dict):
            return None
        objects.append(value)
    return objects or None


def reads_as(data):
    """(the formats the bytes read as, in the listing's order; the count of lines): a list that is never empty."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return (["image"] if _is_image(data) else ["other"]), 0
    lines = line_count(data)
    if not data or "\x00" in text:
        return ["other"], lines
    try:
        whole = json.loads(text)
    except ValueError:
        whole = None
        parsed = False
    else:
        parsed = True
    if parsed and isinstance(whole, list):
        return (["tools"] if whole and all(_is_tool(t) for t in whole) else ["other"]), lines
    objects = [whole] if parsed and isinstance(whole, dict) else objects_of(text)
    if objects is None:
        return (["other"] if parsed else ["text"]), lines
    found = [name for name, reader in READERS if all(reader(o) for o in objects)]
    return (found or ["other"]), lines
