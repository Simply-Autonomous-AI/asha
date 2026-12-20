# The `leak` block (docs/plans/archive/model-training-team.md R14 (3), R36; its build notes "The blocks" and "A written item"):
# the rows of a training-set version against every item of every frozen set and, when it is given `input`, of every
# file of `input/` that reads as an evaluation set, frozen or not, by R14's three rules (blocks/matcher.py). It loads
# no model. A row that matches an item makes the job fail, the failure naming each such row by its position and the
# item by its position in its set (never an id), so the director ends the run `stopped: leak`; nothing matching
# writes `matches` 0. `out/matches.json` holds each matching row's first match.
#
# Arguments: `set`, the `import-rows` job's output (its `rows.jsonl`); `frozen`, the `validate-evals` jobs' outputs;
# `input`, the folder `input/`, optional.

import json
import os

from blocks import Refused
from blocks.matcher import rule_of
from blocks.sets import frozen_of, input_sets_of, rows_of

NAMED_MOST = 5


def first_match(texts, sets):
    """(label, item position, rule) of the first item of `sets` that `texts` matches, or None."""
    for label, items in sets:
        for position, item in items:
            rule = rule_of(texts, item)
            if rule is not None:
                return label, position, rule
    return None


def run(job):
    args = job.arguments
    for name in sorted(args):
        if name not in ("set", "frozen", "input"):
            raise Refused(f"leak: an argument it does not take: {name}")
    for name in ("set", "frozen"):
        if name not in args:
            raise Refused(f"leak: no {name} argument")
    rows = rows_of(args["set"], "leak")
    sets = frozen_of(args["frozen"], "leak")
    if "input" in args:
        if not os.path.isdir(args["input"]):
            raise Refused(f"leak: the input folder {args['input']} is not a folder")
        sets += input_sets_of(args["input"], "leak")
    matches = []
    for position, texts in rows:
        found = first_match(texts, sets)
        if found is not None:
            matches.append({"row": position, "set": found[0], "item": found[1], "rule": found[2]})
    with open(os.path.join(job.out, "matches.json"), "w", encoding="utf-8") as f:
        json.dump({"matches": matches}, f, sort_keys=True)
        f.write("\n")
    if matches:
        named = ", ".join(f"row {m['row']} (item {m['item']} of {m['set']}, {m['rule']})" for m in matches[:NAMED_MOST])
        more = len(matches) - NAMED_MOST
        raise Refused(
            f"leak: {len(matches)} {'row matches' if len(matches) == 1 else 'rows match'}: {named}"
            + (f", and {more} more" if more > 0 else "")
        )
    return {"matches": 0}
