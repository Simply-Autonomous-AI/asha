# The `validate-evals` block (docs/plans/archive/model-training-team.md R14, R20, R28, R30, R31, R36; its build notes "A written
# item" and "The blocks"; Answered 50, 54, 68, 70): a draft of items, a supplied set, or the items `adapt-dataset` made,
# validated and frozen as one set. It loads no model; the base's tokenizer is read, with no weights, to count a request's
# tokens. An item that breaks a rule is dropped, and the block names each one's id and rule in the file for the eval side
# (`dropped.txt` in the folder `dropped`, a write path of the space `eval`: a line `<id> <rule>`, an item with no
# readable id named `#<position>`), and its result holds the count by rule and never an id. A set that cannot be made fails the job, naming the figure.
#
# What it validates, from the specification (`spec`, `spec.json`) and the set's id (`set`) and `version`:
# - an id in `evals.supplied`, version 0: the set as the job gave it, in its kind's own form (`behaviour`, `tool-gate`,
#   `loop-gate`); items made by `adapt-dataset` (`adapted`), version 0: the kind `function-calling`;
# - an id in `evals.update` (with `revises`, version 0's job, which it is compared with only to count), version 1: the
#   supplied set's kind; an id in `evals.write`, or `gap-<n>`, version 1: kind `behaviour`, with its `mix` and `minItems`.
#
# The rules, applied in this order, each to the items the earlier ones left, an item dropped by the first it meets:
# `refused-<reason>` (the reviewer's refusals, `refusals`, lines `<id> <reason>`), `schema`, `expect-tool`,
# `expect-argument`, `duplicate-id` (the second and later of an id), `duplicate` (an item of the draft that matches an
# earlier one by R14's three rules, blocks/matcher.py), `frozen-duplicate` (that matches an item of a set already frozen,
# `frozen`, but not of version 0 of the set an update revises), `leak` (that matches a training row, `train`),
# `tool-count` (more than 16 tools), `tool-name` (a tool named other than `^[a-zA-Z_]\w{0,63}$`), `window` (its request's
# tokens, and 4,096, the token cap of a served kind, and 256, exceed the `serve.contextSize` of the chat entry the base's
# profile `servedAs` names). A `loop-gate` position holds no request and is a recorded decision, not text another item
# could repeat, so only `refused-<reason>`, `schema` and `duplicate-id` reach it.
#
# It fails, rather than drops, on: more than 2,000 items in a draft of a served kind; for a written set, a share of an
# assertion (`call`, which counts `one-of`, `no-call`, `answer`) more than 5 points from the specification's `mix`, then
# fewer items than `minItems`; for an update, more changed, added and removed items than `maxChangedPct` of version 0's;
# and an item of `input/` that is not the one its listing gave (`input changed: <path>`, as `import-rows`).
#
# It also leaves `out/tools.json`, `{"tools": [...]}`, the tool names of the job's own files that this set offers, for
# `defects`' table by tool (R15, R14: no name a member wrote reaches the ledger): a supplied set's (and a public
# dataset's) the tools its kept items offer; a written or gap set's the tools of its target's tool set file, none when
# the intake fills that slot, never a tool an item of the eval-writer's offers inline; an update's version 0's, copied
# from the job it revises. Each name matches the tool-name rule; they are sorted, each once.
#
# Readings, each the applying agent's (D288, D289): the request is counted as a plain rendering, not through the chat
# template; `{"toolSet": <id>}` is read from the file the specification names, beside the specification; the update's
# count is made on the items that survive the rules.
#
# Arguments: `spec`, `set`, `version`, `base`, `dropped` (required); `draft` (with `sha256` or `place`, as `import-rows`
# reads `rows`) or `adapted`, exactly one; `refusals`; `frozen`, the `validate-evals` jobs; `revises`; `train`; `measure`,
# the write path of a served set's copy for the director's measures, `set.jsonl` in it as in the frozen set's output.
# Each write path is a folder, the block's file inside it: the daemon's collect copies a write path only as a folder
# (resource-scheduler R29; the studio's twin run of 2026-11-30 was refused one written as a file).

import json
import os
import re

from blocks import Refused
from blocks.evalitems import (
    ASSERTIONS,
    CAP_TOKENS,
    LINE_BYTES_MOST,
    MARGIN_TOKENS,
    SERVED_MOST,
    TOOL_NAME,
    TOOLS_MOST,
    assertion_of,
    canonical_line,
    expect_faults,
    is_tool,
    request_text,
    schema_ok,
    tool_set_of,
    tools_of,
)
from blocks.matcher import item_texts, rule_of
from blocks.profile import SEGMENT, catalogue_path, read_json, read_profile, read_tool_names
from blocks.rows import decode, lines_of
from blocks.sets import frozen_of, rows_of
from blocks.source import source_text
from blocks.tokens import Tokenizer

BLOCK = "validate-evals"
ARGUMENTS = (
    "spec",
    "set",
    "version",
    "draft",
    "sha256",
    "adapted",
    "refusals",
    "frozen",
    "revises",
    "train",
    "base",
    "dropped",
    "measure",
    "place",
)
REASONS = ("wrong-expectation", "ambiguous", "not-the-workflow", "duplicate", "unanswerable")
MIX_POINTS = 5
SERVED = ("behaviour", "function-calling", "tool-gate")
WRITTEN_VERSION = 1
# https://regex101.com/?regex=gap-%5B1-9%5D%5Cd*&testString=gap-1%0Agap-12%0Agap-0 — matched whole, as the director's.
GAP = re.compile(r"gap-[1-9]\d*")
GAP_MIN_ITEMS = 30
GAP_MIX = {"call": 60, "no-call": 20, "answer": 20}


class Plan:
    """What the specification says of the set: how it is made, its kind and the bounds it must meet."""

    def __init__(self, mode, kind, target=None, slot=None, mix=None, min_items=None, max_changed=None):
        self.mode = mode
        self.kind = kind
        self.target = target
        self.slot = slot
        self.mix = mix
        self.min_items = min_items
        self.max_changed = max_changed


class Entry:
    """One line of the draft: its text, what it parsed to, and the rule that dropped it, once one has."""

    __slots__ = ("position", "line", "item", "rule", "texts", "expanded")

    def __init__(self, position, line):
        self.position = position
        self.line = line
        self.item = None
        self.rule = None
        self.texts = None
        self.expanded = None

    @property
    def id(self):
        item = self.item
        return item["id"] if isinstance(item, dict) and isinstance(item.get("id"), str) else None

    @property
    def label(self):
        return self.id if self.id else f"#{self.position}"


def _entries(value, name):
    if not isinstance(value, list) or not all(isinstance(e, dict) for e in value):
        raise Refused(f"{BLOCK}: the specification's evals.{name} is not a list of entries")
    return value


def _field(entry, name, what):
    if name not in entry:
        raise Refused(f"{BLOCK}: {what} has no {name}")
    return entry[name]


def _described(folder, name):
    """(id, version, kind) of the set a `validate-evals` job's `result.json` names."""
    result = read_json(os.path.join(folder, "result.json"), f"the {name} job's result.json", BLOCK)
    try:
        described = result["set"]
        return described["id"], described["version"], described["kind"]
    except (KeyError, TypeError):
        raise Refused(f"{BLOCK}: the {name} job's result.json names no set")


def _gap_plan(evals, writes, set_id):
    """The plan of a set written for a gap (R32): `evals.gap`, or without one the first written set's own."""
    gap = evals.get("gap")
    if gap is not None and not isinstance(gap, dict):
        raise Refused(f"{BLOCK}: the specification's evals.gap is not an object")
    if gap is None:
        if not writes:
            raise Refused(f"{BLOCK}: {set_id} is a gap set and the specification names no gap and no set to write")
        gap = {"target": writes[0]["id"]}
    target = gap.get("target")
    if target is None:
        return Plan(
            "gap",
            "behaviour",
            set_id,
            gap.get("toolSet"),
            gap.get("mix") or GAP_MIX,
            gap.get("minItems", GAP_MIN_ITEMS),
        )
    written = next((w for w in writes if w.get("id") == target), None)
    if written is None:
        raise Refused(f"{BLOCK}: the gap names {target}, which is no set the specification writes")
    return Plan(
        "gap",
        "behaviour",
        target,
        written.get("toolSet"),
        gap.get("mix") or written.get("mix"),
        gap.get("minItems", GAP_MIN_ITEMS),
    )


def _plan(spec, args):
    """How set `args['set']` is made, from the specification (and, for an update, version 0's job)."""
    evals = spec.get("evals")
    if not isinstance(evals, dict):
        raise Refused(f"{BLOCK}: the specification has no evals")
    set_id = args["set"]
    supplied = _entries(evals.get("supplied", []), "supplied")
    writes = _entries(evals.get("write", []), "write")
    updates = _entries(evals.get("update", []), "update")
    if "adapted" in args:
        return Plan("public", "function-calling")
    if "revises" in args:
        update = next((u for u in updates if u.get("set") == set_id), None)
        if update is None:
            raise Refused(f"{BLOCK}: {set_id} is no update of the specification")
        base = next((s for s in supplied if s.get("id") == set_id), None)
        if base is None:
            raise Refused(f"{BLOCK}: the update of {set_id} revises a set the specification does not supply")
        return Plan("update", _field(base, "kind", f"the supplied set {set_id}"), max_changed=update.get("maxChangedPct"))
    written = next((w for w in writes if w.get("id") == set_id), None)
    if written is not None:
        return Plan(
            "write",
            "behaviour",
            set_id,
            written.get("toolSet"),
            _field(written, "mix", f"the set {set_id}"),
            _field(written, "minItems", f"the set {set_id}"),
        )
    if GAP.fullmatch(set_id):
        return _gap_plan(evals, writes, set_id)
    base = next((s for s in supplied if s.get("id") == set_id), None)
    if base is None:
        raise Refused(f"{BLOCK}: {set_id} is no set of the specification")
    return Plan("supplied", _field(base, "kind", f"the supplied set {set_id}"))


def _check_names(args):
    for name in sorted(args):
        if name not in ARGUMENTS:
            raise Refused(f"{BLOCK}: an argument it does not take: {name}")
    for name in ("spec", "set", "version", "base", "dropped"):
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} argument")
    if not isinstance(args["set"], str) or not isinstance(args["version"], int) or isinstance(args["version"], bool):
        raise Refused(f"{BLOCK}: set is the set's id and version a whole number")
    if ("draft" in args) == ("adapted" in args):
        raise Refused(f"{BLOCK}: given both draft and adapted, or neither; it validates exactly one")
    if ("sha256" in args or "place" in args) and "draft" not in args:
        raise Refused(f"{BLOCK}: sha256 and place are given with a draft")
    if "adapted" in args and ("revises" in args or "refusals" in args):
        raise Refused(f"{BLOCK}: adapted items are given neither revises nor refusals")


def _check_plan(args, plan):
    """What the arguments say of the set against what the specification says of it."""
    if "refusals" in args and plan.mode not in ("write", "gap", "update"):
        raise Refused(f"{BLOCK}: refusals are given for a set the team writes, and {args['set']} is not one")
    want = WRITTEN_VERSION if plan.mode in ("write", "gap", "update") else 0
    if args["version"] != want:
        raise Refused(f"{BLOCK}: {args['set']} is made as version {want}, not {args['version']}")
    if plan.mode == "update" and _described(args["revises"], "revises")[2] != plan.kind:
        raise Refused(f"{BLOCK}: the update of {args['set']} revises a set that is not of the kind {plan.kind}")
    if "measure" in args and plan.kind not in SERVED:
        raise Refused(f"{BLOCK}: a {plan.kind} set is not served, so it has no copy for the measures")


def _tool_set(spec_path, plan, cache):
    """The tools of the file the specification names for target `plan.target`, read once (R31's `{"toolSet": <id>}`)."""
    if "tools" in cache:
        return cache["tools"]
    slot = plan.slot
    if not isinstance(slot, str) or slot == "intake":
        raise Refused(
            f"{BLOCK}: the tool set {plan.target} is not a file of the job folder (the specification gives {slot!r}), so no item can name it"
        )
    parts = slot.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise Refused(f"{BLOCK}: the tool set {plan.target} is {slot}, which is not a path inside the job folder")
    path = os.path.join(os.path.dirname(spec_path), *parts)
    if not os.path.isfile(path):
        raise Refused(f"{BLOCK}: the tool set {plan.target} is {slot}, which is not beside the specification")
    tools = read_json(path, f"the tool set {slot}", BLOCK)
    if not isinstance(tools, list) or not tools or not all(is_tool(t) for t in tools):
        raise Refused(f"{BLOCK}: the tool set {slot} is not a list of tools as an item carries them")
    cache["tools"] = tools
    return tools


def _parse(entries):
    """Reads each line; an oversize line or one that is not JSON has no item."""
    for e in entries:
        if len(e.line.encode("utf-8")) > LINE_BYTES_MOST:
            continue
        try:
            e.item = json.loads(e.line)
        except ValueError:
            e.item = None


def _refusals(path, entries):
    """`{id: reason}` of the reviewer's file, each id one of the draft's and each reason one of the closed list."""
    with open(path, "rb") as f:
        text = decode(f.read(), BLOCK, "the refusals")
    ids = {e.id for e in entries if e.id is not None}
    refused = {}
    for number, line in lines_of(text):
        item_id, _, reason = line.strip().partition(" ")
        if reason.strip() not in REASONS:
            raise Refused(f"{BLOCK}: refusals line {number} is not an id and one of {', '.join(REASONS)}")
        if item_id not in ids:
            raise Refused(f"{BLOCK}: refusals line {number} names no item of the draft")
        if item_id in refused:
            raise Refused(f"{BLOCK}: refusals line {number} repeats an id")
        refused[item_id] = reason.strip()
    return refused


def _pass(entries, judge):
    """The entries `judge` leaves, each it answers a rule for marked as dropped by it."""
    left = []
    for e in entries:
        rule = judge(e)
        if rule is None:
            left.append(e)
        else:
            e.rule = rule
    return left


def _schema(plan, spec_path, cache):
    def judge(e):
        item = e.item
        if not schema_ok(plan.kind, item):
            return "schema"
        reference = tool_set_of(item.get("tools")) if plan.kind == "behaviour" else None
        if reference is None:
            e.expanded = item
        elif reference != plan.target:
            return "schema"
        else:
            e.expanded = {**item, "tools": _tool_set(spec_path, plan, cache)}
        return None

    return judge


def _same(a, b):
    """Whether two items match by R14's three rules, whichever of them holds the long strings."""
    return rule_of(a, b) is not None or rule_of(b, a) is not None


def _duplicates(kept):
    def judge(e):
        if any(_same(k.texts, e.texts) for k in kept):
            return "duplicate"
        kept.append(e)
        return None

    return judge


def _window(base):
    """`serve.contextSize` of the chat entry the profile of `base` names as `servedAs` (R9, R31)."""
    served = read_profile(base, BLOCK).get("servedAs")
    if not isinstance(served, str) or SEGMENT.fullmatch(served) is None:
        raise Refused(f"{BLOCK}: the profile of {base} names no servedAs entry")
    path = catalogue_path(served)
    if path is not None:
        entry = read_json(path, f"the catalogue entry {served}", BLOCK)
        size = entry.get("serve", {}).get("contextSize") if isinstance(entry, dict) else None
        if not isinstance(size, int) or isinstance(size, bool) or size < 1:
            raise Refused(f"{BLOCK}: the catalogue entry {served} records no serve.contextSize")
        return size
    raise Refused(f"{BLOCK}: the profile of {base} names {served}, which is no catalogue entry of the pack or the tree")


def _judge_tools(plan):
    def count(e):
        return "tool-count" if len(tools_of(plan.kind, e.expanded)) > TOOLS_MOST else None

    def name(e):
        return "tool-name" if any(TOOL_NAME.fullmatch(t["name"]) is None for t in tools_of(plan.kind, e.expanded)) else None

    return count, name


def _judge_window(plan, tokenizer, window):
    def judge(e):
        used = tokenizer.count(request_text(plan.kind, e.expanded)) + CAP_TOKENS + MARGIN_TOKENS
        return "window" if used > window else None

    return judge


def _rules(entries, plan, args, job, spec_path, refused, cache):
    """Every rule in order; the entries that remain. `cache` holds the target's tool set once read."""
    live = _pass(entries, lambda e: f"refused-{refused[e.id]}" if e.id in refused else None)
    live = _pass(live, _schema(plan, spec_path, cache))
    if plan.kind in ("behaviour", "function-calling"):
        live = _pass(live, lambda e: expect_faults(plan.kind, e.expanded))
    first = {}

    def repeated(e):
        if e.id in first:
            return "duplicate-id"
        first[e.id] = e
        return None

    live = _pass(live, repeated)
    if plan.kind == "loop-gate":
        return live
    for e in live:
        e.texts = item_texts(e.expanded, plan.kind)
    live = _pass(live, _duplicates([]))
    live = _pass(live, _frozen_judge(args, plan))
    if "train" in args:
        rows = [texts for _, texts in rows_of(args["train"], BLOCK)]
        live = _pass(live, lambda e: "leak" if any(_same(r, e.texts) for r in rows) else None)
    if plan.kind in SERVED:
        count, name = _judge_tools(plan)
        live = _pass(live, count)
        live = _pass(live, name)
        tokenizer = Tokenizer(BLOCK, args["base"], job.models)
        live = _pass(live, _judge_window(plan, tokenizer, _window(args["base"])))
    return live


def _frozen_judge(args, plan):
    """The rule against every set already frozen, but version 0 of the set an update revises (R31)."""
    revised = None
    if "revises" in args:
        set_id, version, _ = _described(args["revises"], "revises")
        revised = f"{set_id}.{version}"
    sets = frozen_of(args.get("frozen", []), BLOCK)
    held = [texts for label, items in sets if label != revised for _, texts in items]
    return lambda e: "frozen-duplicate" if any(_same(h, e.texts) for h in held) else None


def _changes(live, plan, args):
    """R31's update count: items changed, added and removed against version 0, against `maxChangedPct` of its items."""
    with open(os.path.join(args["revises"], "set.jsonl"), "rb") as f:
        old = {}
        for _, line in lines_of(decode(f.read(), BLOCK, "version 0's set.jsonl")):
            old[json.loads(line)["id"]] = line.strip()
    ids = {e.id for e in live}
    changed = sum(1 for e in live if e.id in old and e.line != old[e.id])
    added = sum(1 for e in live if e.id not in old)
    removed = sum(1 for i in old if i not in ids)
    moved = changed + added + removed
    pct = plan.max_changed
    if not isinstance(pct, int) or isinstance(pct, bool):
        raise Refused(f"{BLOCK}: the update of {args['set']} has no whole maxChangedPct")
    if moved * 100 > pct * len(old):
        raise Refused(
            f"{BLOCK}: the update of {args['set']} changes {changed}, adds {added} and removes {removed} items of version 0's {len(old)}, more than its maxChangedPct of {pct}"
        )


def _draft_text(args):
    if "adapted" in args:
        path = os.path.join(args["adapted"], "items.jsonl")
        if not os.path.isfile(path):
            raise Refused(f"{BLOCK}: the adapted items hold no items.jsonl")
        with open(path, "rb") as f:
            return decode(f.read(), BLOCK, "items.jsonl")
    return source_text(args["draft"], args, BLOCK)


def _mix(counts, total, plan, args):
    """R31's mix: each assertion's share of the items, in points, within 5 of the specification's."""
    if not isinstance(plan.mix, dict) or not all(isinstance(v, int) for v in plan.mix.values()):
        raise Refused(f"{BLOCK}: the mix of {args['set']} is not whole points by assertion")
    for assertion in sorted(plan.mix):
        if assertion not in counts:
            raise Refused(f"{BLOCK}: the mix of {args['set']} names {assertion}, which is no assertion")
    for assertion, wanted in sorted(plan.mix.items()):
        if total and abs(counts[assertion] * 100 - wanted * total) > MIX_POINTS * total:
            raise Refused(
                f"{BLOCK}: the mix of {args['set']} has {assertion} at {counts[assertion] * 100 // total} points of {total} items, more than {MIX_POINTS} from the {wanted} the specification gives"
            )


def _counted(live):
    """Each assertion group's count of the behaviour items."""
    counts = {a: 0 for a in ASSERTIONS}
    for e in live:
        counts[assertion_of(e.expanded)] += 1
    return counts


def run(job):
    args = job.arguments
    _check_names(args)
    spec = read_json(args["spec"], "the specification", BLOCK)
    if not isinstance(spec, dict):
        raise Refused(f"{BLOCK}: the specification is not an object")
    plan = _plan(spec, args)
    _check_plan(args, plan)
    entries = [Entry(position, line.strip()) for position, (_, line) in enumerate(lines_of(_draft_text(args)), start=1)]
    if not entries:
        raise Refused(f"{BLOCK}: the draft holds no item")
    if plan.kind in SERVED and len(entries) > SERVED_MOST:
        raise Refused(f"{BLOCK}: {args['set']} has {len(entries)} items; a served set holds at most {SERVED_MOST:,}")
    _parse(entries)
    refused = _refusals(args["refusals"], entries) if "refusals" in args else {}
    cache = {}
    live = _rules(entries, plan, args, job, args["spec"], refused, cache)
    assertions = _counted(live) if plan.kind == "behaviour" else {}
    if plan.mix is not None:
        _mix(assertions, len(live), plan, args)
    if plan.min_items is not None and len(live) < plan.min_items:
        raise Refused(f"{BLOCK}: {args['set']} has {len(live)} items of the {plan.min_items} it needs")
    if plan.mode == "update":
        _changes(live, plan, args)
    tools = _known_tools(plan, live, args, cache)
    return _freeze(entries, live, plan, args, job, assertions, tools)


def _known_tools(plan, live, args, cache):
    """The bytes of `out/tools.json`: the tool names of the job's own files the set offers (R15, R14)."""
    if plan.mode == "update":
        return read_tool_names(args["revises"], BLOCK, "the revises job's output", "the revises job's")
    if plan.mode in ("write", "gap"):
        names = [] if plan.slot == "intake" else [t["name"] for t in _tool_set(args["spec"], plan, cache)]
    else:
        names = [t["name"] for e in live for t in tools_of(plan.kind, e.expanded)]
    kept = sorted({n for n in names if isinstance(n, str) and TOOL_NAME.fullmatch(n)})
    return (json.dumps({"tools": kept}) + "\n").encode("utf-8")


def _freeze(entries, live, plan, args, job, assertions, tools):
    """Writes the frozen set, the file for the eval side, a served set's copy and the tool names; the result's fields."""
    lines = [e.line if e.expanded is e.item else canonical_line(e.expanded) for e in live]
    text = "".join(line + "\n" for line in lines)
    with open(os.path.join(job.out, "set.jsonl"), "w", encoding="utf-8", newline="") as f:
        f.write(text)
    with open(os.path.join(job.out, "tools.json"), "wb") as f:
        f.write(tools)
    counts = {}
    os.makedirs(args["dropped"], exist_ok=True)
    with open(os.path.join(args["dropped"], "dropped.txt"), "w", encoding="utf-8", newline="") as f:
        for e in entries:
            if e.rule is not None:
                f.write(f"{e.label} {e.rule}\n")
                counts[e.rule] = counts.get(e.rule, 0) + 1
    if "measure" in args:
        os.makedirs(args["measure"], exist_ok=True)
        with open(os.path.join(args["measure"], "set.jsonl"), "w", encoding="utf-8", newline="") as f:
            f.write(text)
    return {
        "set": {"id": args["set"], "version": args["version"], "kind": plan.kind, "items": len(live)},
        "dropped": counts,
        "assertions": assertions,
    }
