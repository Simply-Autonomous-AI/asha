# The training rows `import-rows`, `export-rows` and `review-data` read and write (docs/plans/archive/model-training-team.md R13,
# R14, R36; its build notes "The blocks" and "The vocabulary of a change"): one row of the Pico V3 form a line of
# `rows.jsonl`, `{id, systemPrompt?, messages, tools, target: {content, stopReason}, meta?}`, messages and target in
# content blocks (`text`, `toolUse`, `toolResult`). A row is named by its position among the file's lines that are not
# blank, counted from 1, and never by its id (R14 (4)); an id is read only to find the row a change names.

import hashlib
import json
import os
import stat

from blocks import Refused
from blocks.matcher import flatten

SHAPES = ("call", "answer-at-start", "answer-after-result", "text-and-call", "other")
CHUNK = 1 << 20


def text_blocks(content):
    """The blocks of a message's or a target's content that are text with something in it."""
    return [
        b
        for b in content
        if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip()
    ]


def call_blocks(content):
    return [b for b in content if isinstance(b, dict) and b.get("type") == "toolUse"]


def fault_of(row):
    """Why `row`, a parsed line, is not a training row; None when it is one."""
    if not isinstance(row, dict):
        return "not a JSON object"
    if not isinstance(row.get("id"), str) or not row["id"]:
        return "has no id"
    if not isinstance(row.get("messages"), list):
        return "has no messages list"
    if not isinstance(row.get("tools"), list):
        return "has no tools list"
    target = row.get("target")
    if not isinstance(target, dict) or not isinstance(target.get("content"), list):
        return "has no target content list"
    return None


def shape_of(row):
    """The shape of a row's target (the vocabulary of a change): one call and no text is `call`; text and no call is
    `answer-after-result` when the last message holds a tool's result and `answer-at-start` when it does not; text with
    a call is `text-and-call`; anything else — two calls and no text, or a target with nothing in it — is `other`."""
    content = row["target"]["content"]
    texts, calls = text_blocks(content), call_blocks(content)
    if len(calls) == 1 and not texts:
        return "call"
    if texts and not calls:
        last = row["messages"][-1] if row["messages"] else None
        after = (
            isinstance(last, dict)
            and isinstance(last.get("content"), list)
            and any(isinstance(b, dict) and b.get("type") == "toolResult" for b in last["content"])
        )
        return "answer-after-result" if after else "answer-at-start"
    if texts and calls:
        return "text-and-call"
    return "other"


def render_text(row):
    """What a row says, as the text the base's tokenizer counts for `import-rows`' `tokens`: the system prompt, each
    tool's name, description and schema, each message's text, calls and results, then the target's. It is the work the
    `train` job's bound is figured from (R3b); the trainer's own count is `train`'s."""
    parts = []
    system = row.get("systemPrompt")
    if isinstance(system, str) and system:
        parts.append(system)
    for tool in row["tools"]:
        if isinstance(tool, dict):
            schema = json.dumps(tool.get("inputSchema"), sort_keys=True, ensure_ascii=False)
            parts.append(f"{tool.get('name', '')} {tool.get('description', '')} {schema}")
    for message in row["messages"]:
        if isinstance(message, dict):
            parts.append(flatten(message.get("content")))
    parts.append(flatten(row["target"]["content"]))
    return "\n".join(p for p in parts if p)


def line_of(row):
    """A row as its line of `rows.jsonl`: keys in order, text raw, so a digest of the set is one thing."""
    return json.dumps(row, sort_keys=True, ensure_ascii=False)


def decode(data, block, what):
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused(f"{block}: {what} is not UTF-8")


def lines_of(text):
    """(line number, text) of each line that is not blank, the numbers counted from 1 over every line."""
    return [(n, line) for n, line in enumerate(text.split("\n"), start=1) if line.strip()]


def parse_rows(text, block):
    """The rows of a text of JSON lines: [row] in order, each a training row and each id used once. A fault names the
    row by its position among the lines that are not blank, never by its id."""
    rows, first = [], {}
    for position, (_, line) in enumerate(lines_of(text), start=1):
        try:
            row = json.loads(line)
        except ValueError:
            row = None
        fault = fault_of(row)
        if fault is not None:
            raise Refused(f"{block}: row {position} is not a training row: {fault}")
        if row["id"] in first:
            raise Refused(f"{block}: row {position} repeats the id of row {first[row['id']]}")
        first[row["id"]] = position
        rows.append(row)
    return rows


def regular_file(path, block, what):
    """The size of `path`, which must be a regular file and no link."""
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise Refused(f"{block}: {what} is not a regular file")
    return info.st_size


def sha256_of(data):
    return hashlib.sha256(data).hexdigest()


def set_rows(folder, block, what):
    """The rows of a training set version, the output of an `import-rows` job: its `rows.jsonl`."""
    path = os.path.join(folder, "rows.jsonl")
    if not os.path.isfile(path):
        raise Refused(f"{block}: the {what} holds no rows.jsonl")
    regular_file(path, block, f"the {what}'s rows.jsonl")
    with open(path, "rb") as f:
        return parse_rows(decode(f.read(), block, f"the {what}'s rows.jsonl"), block)
