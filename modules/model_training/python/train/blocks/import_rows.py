# The `import-rows` block (docs/plans/archive/model-training-team.md R2, R13, R36; its build notes "The blocks" and "The
# vocabulary of a change"; Answered 46, 50, 56 and 70): the training rows of a run, one version at a time. A version is
# `out/rows.jsonl`, one row a line in the order of the set, and `out/manifest.json`; the result reports the version's
# row count and tokens, by the base's tokenizer, and the count of each shape added, removed and replaced (blocks/rows.py),
# which the director checks against the change the strategist named (R13). It loads no model.
#
# Made from the Pico V3 tools' `prep_data_v3.py` at their commit 5b885f55 as the notes' table says — one entry point
# taking rows, an optional parent set and one operation, the manifest counting each shape — and from its rule that no
# row enters a set without a usable verdict, which here is the data-reviewer's refusals file: a row it refused is left
# out and counted. What `prep_data_v3.py` did to a corpus (its `reject` and `edit` verdicts, its folding of copies) is
# not part of it: a curator's rows are written for the change, and a reviewer accepts or refuses each.
#
# Arguments (the blocks' table, `BLOCK_ARGUMENTS`): `rows`, a folder of `.jsonl` files (the grant's `train/`), a file
# (the curator's, a file of `input/`) or, with `place`, the folder `input/`; `sha256`, the one a file of `input/` was
# listed with; `place`, a JSON file `{"files": [{"path", "sha256"}]}` of several files of `input/` to be joined line by
# line in path order; `parent`, the earlier version, with `operation`, `add-rows`, `remove-rows` or `replace-rows`;
# `refusals`, the reviewer's file of lines `<position> <reason>`; `base`, whose tokenizer counts the tokens. A file of
# `input/` whose sha256 is not the one given fails the job as `input changed: <path>` and nothing more, the line the
# director reads to end the run `stopped: specification changed` (R36).

import json
import os

from blocks import Refused
from blocks.rows import SHAPES, decode, lines_of, line_of, parse_rows, render_text, set_rows, shape_of
from blocks.source import source_text
from blocks.tokens import Tokenizer

OPERATIONS = ("add-rows", "remove-rows", "replace-rows")


def _parsed(text, block):
    rows = parse_rows(text, block)
    if not rows:
        raise Refused(f"{block}: the rows hold no row")
    return rows


def _refused(path, count, block):
    """The positions of the curator's rows the reviewer refused, from lines `<position> <reason>`."""
    with open(path, "rb") as f:
        text = decode(f.read(), block, "the refusals")
    positions = {}
    for number, line in lines_of(text):
        position, _, reason = line.strip().partition(" ")
        if not position.isdigit() or not reason.strip():
            raise Refused(f'{block}: refusals line {number} is not "<position> <reason>"')
        at = int(position)
        if not 1 <= at <= count:
            raise Refused(f"{block}: refusals line {number} names row {at}, and the file holds {count}")
        if at in positions:
            raise Refused(f"{block}: refusals line {number} repeats row {at}")
        positions[at] = number
    return set(positions)


def _ids(text, parent, block):
    """The ids of a removal's file, one a line, each a row of the parent set, none twice."""
    seen = {}
    for number, line in lines_of(text):
        row_id = line.strip()
        if row_id not in parent:
            raise Refused(f"{block}: line {number} names no row of the parent set")
        if row_id in seen:
            raise Refused(f"{block}: line {number} repeats line {seen[row_id]}")
        seen[row_id] = number
    if not seen:
        raise Refused(f"{block}: the file names no id")
    return list(seen)


def run(job):
    block = "import-rows"
    args = job.arguments
    for name in sorted(args):
        if name not in ("rows", "sha256", "parent", "operation", "base", "refusals", "place"):
            raise Refused(f"{block}: an argument it does not take: {name}")
    for name in ("rows", "base"):
        if name not in args:
            raise Refused(f"{block}: no {name} argument")
    operation = args.get("operation")
    if operation is not None and operation not in OPERATIONS:
        raise Refused(f"{block}: {operation} is not an operation: add-rows, remove-rows or replace-rows")
    if operation is not None and "parent" not in args:
        raise Refused(f"{block}: {operation} needs a parent set")
    if operation is None and "parent" in args:
        raise Refused(f"{block}: a parent set needs an operation")
    if "refusals" in args and operation not in ("add-rows", "replace-rows"):
        raise Refused(f"{block}: refusals are given with add-rows or replace-rows on a parent set")
    tokenizer = Tokenizer(block, args["base"], job.models)
    text = source_text(args["rows"], args, block)
    parent = set_rows(args["parent"], block, "parent set") if operation is not None else []
    by_id = {row["id"]: row for row in parent}
    counts = {s: {"added": 0, "removed": 0, "replaced": 0} for s in SHAPES}
    refused = 0
    if operation is None:
        rows = _parsed(text, block)
        for row in rows:
            counts[shape_of(row)]["added"] += 1
    elif operation == "remove-rows":
        gone = set(_ids(text, by_id, block))
        for row_id in gone:
            counts[shape_of(by_id[row_id])]["removed"] += 1
        rows = [row for row in parent if row["id"] not in gone]
    else:
        new = _parsed(text, block)
        left_out = _refused(args["refusals"], len(new), block) if "refusals" in args else set()
        refused = len(left_out)
        taken = [(position, row) for position, row in enumerate(new, start=1) if position not in left_out]
        if operation == "add-rows":
            for position, row in taken:
                if row["id"] in by_id:
                    raise Refused(f"{block}: row {position} of the file has the id of a row of the parent set")
                counts[shape_of(row)]["added"] += 1
            rows = parent + [row for _, row in taken]
        else:
            replacements = {}
            for position, row in taken:
                if row["id"] not in by_id:
                    raise Refused(f"{block}: row {position} of the file names no row of the parent set")
                old, now = shape_of(by_id[row["id"]]), shape_of(row)
                counts[old]["replaced"] += 1
                if now != old:
                    counts[now]["replaced"] += 1
                replacements[row["id"]] = row
            rows = [replacements.get(row["id"], row) for row in parent]
    tokens = sum(tokenizer.count(render_text(row)) for row in rows)
    with open(os.path.join(job.out, "rows.jsonl"), "w", encoding="utf-8") as f:
        for row in rows:
            f.write(line_of(row) + "\n")
    in_set = {s: 0 for s in SHAPES}
    for row in rows:
        in_set[shape_of(row)] += 1
    manifest = {"rows": len(rows), "tokens": tokens, "operation": operation, "refused": refused, "inSet": in_set}
    with open(os.path.join(job.out, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, sort_keys=True)
        f.write("\n")
    return {"rows": len(rows), "tokens": tokens, "shapes": counts}
