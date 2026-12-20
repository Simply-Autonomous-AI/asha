# The text matcher of `leak`, `screen` and (step 6) `validate-evals` (docs/plans/archive/model-training-team.md R14, R31; its
# build notes "A written item"): R14's three rules, the Pico V3 leak tool's. Made from `suite_text_leak.py` of the
# Pico V3 tools at their commit 5b885f55 (`normalize`, `tokens`, `jaccard`, `match_row`, and its constants 12, 40, 0.85
# and 8), with these changes and no other:
#
# - its two sides are an item and a row (or a text), not a suite case and a row, and what is compared of each is the
#   notes' three things: every user message's text; the conversation's text, every message but the system prompt in
#   order, a tool call as its name and its arguments' JSON and a tool's result as its content; and, for an item of a
#   written set, each string under `expect`'s `equals` or `contains`, by containment alone;
# - the Jaccard test is made in whole numbers (`shared * 100 >= 85 * union`), the same figures without a float's
#   rounding, and a pair whose token sets differ in size by more than the threshold allows is skipped, which can
#   never change an answer (the shared tokens are at most the smaller set, the union at least the larger);
# - what the rules answer is the rule's name, not a case id; no id is ever read or written (R14 (4)).
#
# Normalising is the tool's: lower-case, the runs of `[a-z0-9]` joined by one space. A text in a script that holds none
# of those characters normalises to nothing and never matches; that is the tool's, kept (D282).

import json
import re

MIN_EXACT_CHARS = 12
MIN_CONTAIN_CHARS = 40
JACCARD_PERCENT = 85
MIN_SHARED_TOKENS = 8

WORD_RE = re.compile(r"[a-z0-9]+")


class Prepared:
    """One text, normalised once, with its token set."""

    __slots__ = ("norm", "tokens")

    def __init__(self, text):
        words = WORD_RE.findall((text or "").lower())
        self.norm = " ".join(words)
        self.tokens = frozenset(words)


class Texts:
    """What is compared of one item or row: its user messages, its conversation and its long expected strings."""

    __slots__ = ("users", "conversation", "strings")

    def __init__(self, users, conversation, strings):
        self.users = [Prepared(u) for u in users]
        self.conversation = Prepared(conversation)
        # By containment alone, and only a string whose normal form is at least MIN_CONTAIN_CHARS (the rule's "shorter").
        self.strings = [p.norm for p in (Prepared(s) for s in strings) if len(p.norm) >= MIN_CONTAIN_CHARS]


def rule_between(a, b):
    """The rule by which two prepared texts match, `exact`, `contains` or `jaccard`, or None (R14 (3))."""
    if not a.norm or not b.norm:
        return None
    if a.norm == b.norm and len(b.norm) >= MIN_EXACT_CHARS:
        return "exact"
    if min(len(a.norm), len(b.norm)) >= MIN_CONTAIN_CHARS and (a.norm in b.norm or b.norm in a.norm):
        return "contains"
    small, large = sorted((len(a.tokens), len(b.tokens)))
    if small < MIN_SHARED_TOKENS or small * 100 < JACCARD_PERCENT * large:
        return None
    shared = len(a.tokens & b.tokens)
    union = len(a.tokens) + len(b.tokens) - shared
    if shared >= MIN_SHARED_TOKENS and shared * 100 >= JACCARD_PERCENT * union:
        return "jaccard"
    return None


def rule_of(left, right):
    """The first rule by which two `Texts` match: user messages, then conversations, then `right`'s long strings
    contained in `left`'s conversation. None when none does."""
    for a in left.users:
        for b in right.users:
            found = rule_between(a, b)
            if found is not None:
                return found
    found = rule_between(left.conversation, right.conversation)
    if found is not None:
        return found
    for s in right.strings:
        if s in left.conversation.norm:
            return "contains"
    return None


def _dumps(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


def flatten(content):
    """The text of a message's content: a string; or a list of blocks — a text block's text, a call (`toolUse`) as its
    name and its input's JSON, a result (`toolResult`) as its content."""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if isinstance(block, str):
            parts.append(block)
        elif isinstance(block, dict):
            if isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif block.get("type") == "toolUse":
                parts.append(f"{block.get('name', '')} {_dumps(block.get('input'))}")
            elif block.get("type") == "toolResult":
                parts.append(flatten(block.get("content")))
            elif "json" in block:
                parts.append(_dumps(block["json"]))
    return " ".join(p for p in parts if p)


def _text_blocks(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return " ".join(b["text"] for b in content if isinstance(b, dict) and isinstance(b.get("text"), str))


def _pico_texts(messages, last):
    """The users and the conversation of Pico's messages (content blocks) and, for a row or a tool-gate item, the
    reply that ends it: `last`, a block list, or None."""
    users, parts = [], []
    for message in messages:
        if not isinstance(message, dict):
            continue
        if message.get("role") == "user":
            text = _text_blocks(message.get("content"))
            if text.strip():
                users.append(text)
        parts.append(flatten(message.get("content")))
    if last is not None:
        parts.append(flatten(last))
    return Texts(users, " ".join(p for p in parts if p), [])


def _strings(value, found):
    if isinstance(value, str):
        found.append(value)
    elif isinstance(value, dict):
        for v in value.values():
            _strings(v, found)
    elif isinstance(value, list):
        for v in value:
            _strings(v, found)
    return found


def row_texts(row):
    """A training row of the Pico V3 form: `messages` in content blocks and the `target` that follows them."""
    target = row.get("target")
    return _pico_texts(row.get("messages") or [], target.get("content") if isinstance(target, dict) else None)


def item_texts(item, kind):
    """An item of a frozen set by its kind: a written item (`behaviour`), an item made of a public dataset
    (`function-calling`, the same messages, its expected calls' values the long strings), a recorded turn with its
    reference reply (`tool-gate`), or a decision position (`loop-gate`), which holds no request but its teacher-forced
    answer."""
    if kind in ("behaviour", "function-calling"):
        users, parts = [], []
        for message in item.get("messages") or []:
            if not isinstance(message, dict):
                continue
            content = message.get("content") if isinstance(message.get("content"), str) else ""
            if message.get("role") == "user" and content.strip():
                users.append(content)
            parts.append(content)
            for call in message.get("toolCalls") or []:
                if isinstance(call, dict):
                    parts.append(f"{call.get('name', '')} {_dumps(call.get('arguments'))}")
        expect = item.get("expect") if isinstance(item.get("expect"), dict) else {}
        if kind == "function-calling":
            # An item made of a public dataset expects calls whose every parameter lists its accepted values.
            calls = [c for c in expect.get("calls") or [] if isinstance(c, dict)]
            strings = [s for c in calls for s in _strings(c.get("arguments"), [])]
        else:
            arguments = expect.get("arguments") if isinstance(expect.get("arguments"), dict) else {}
            strings = _strings(arguments.get("equals"), []) + _strings(arguments.get("contains"), [])
        return Texts(users, " ".join(p for p in parts if p), strings)
    if kind == "tool-gate":
        request = item.get("request") if isinstance(item.get("request"), dict) else {}
        reference = item.get("reference") if isinstance(item.get("reference"), dict) else {}
        return _pico_texts(request.get("messages") or [], reference.get("content"))
    answer = item.get("answer") if isinstance(item.get("answer"), str) else ""
    return Texts([answer] if answer.strip() else [], answer, [])
