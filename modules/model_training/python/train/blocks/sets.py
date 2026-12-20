# The rows and the sets `leak` and `screen` read (docs/plans/archive/model-training-team.md R14, R36; its build notes "The
# blocks" and "A written item"), each as its prepared texts by position. A position is the 1-based place of an item or a
# row among its file's lines that are not blank, which is what a block says of one in its failure and its result: never
# an id (R14 (4)).
#
# - a training-set version, the output of an `import-rows` job given as `set`: `rows.jsonl`, one row of the Pico V3
#   form a line (the file name is this block's reading, which `import-rows` writes when step 6 builds it);
# - a frozen set, the output of a `validate-evals` job in a `frozen` list: `set.jsonl`, its kind and its id and version
#   from that job's `result.json` (`set`), the form of a line that kind's;
# - a folder `input/`, each file that reads as an evaluation set (R36), whatever the intake made of it.

import json
import os

from blocks import Refused
from blocks.formats import SET_FORMATS, SET_KIND, is_behaviour_item, is_loop_gate_position, is_row
from blocks.formats import is_tool_gate_item, objects_of, reads_as
from blocks.matcher import item_texts, row_texts

_ITEM_READER = {
    "tool-gate": is_tool_gate_item,
    "loop-gate": is_loop_gate_position,
    "behaviour": is_behaviour_item,
    "function-calling": is_behaviour_item,
}


def _lines(path, block):
    try:
        with open(path, "rb") as f:
            data = f.read()
    except OSError as error:
        raise Refused(f"{block}: {path} could not be read: {error}")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused(f"{block}: {os.path.basename(path)} is not UTF-8")
    return data, [line for line in text.split("\n") if line.strip()]


def rows_of(folder, block):
    """The training set version in `folder`: [(position, Texts)] of each row of its `rows.jsonl`."""
    _, lines = _lines(os.path.join(folder, "rows.jsonl"), block)
    found = []
    for position, line in enumerate(lines, start=1):
        try:
            row = json.loads(line)
        except ValueError:
            row = None
        if not isinstance(row, dict) or not is_row(row):
            raise Refused(f"{block}: row {position} is not a training row")
        found.append((position, row_texts(row)))
    return found


def frozen_of(folders, block):
    """Every frozen set of the `frozen` list: [(label `<id>.<version>`, [(position, Texts)])], in the list's order."""
    sets = []
    for n, folder in enumerate(folders, start=1):
        try:
            with open(os.path.join(folder, "result.json"), encoding="utf-8") as f:
                described = json.load(f)["set"]
            label, kind = f"{described['id']}.{described['version']}", described["kind"]
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise Refused(f"{block}: frozen.{n} holds no result.json naming its set ({error})")
        if kind not in _ITEM_READER:
            raise Refused(f"{block}: {label} is a set of the kind {kind}, which has no reader")
        _, lines = _lines(os.path.join(folder, "set.jsonl"), block)
        items = []
        for position, line in enumerate(lines, start=1):
            try:
                item = json.loads(line)
            except ValueError:
                item = None
            if not isinstance(item, dict) or not _ITEM_READER[kind](item):
                raise Refused(f"{block}: item {position} of {label} is not an item of the kind {kind}")
            items.append((position, item_texts(item, kind)))
        sets.append((label, items))
    return sets


def input_sets_of(folder, block):
    """Each file of `folder` that reads as an evaluation set, in path order, once for each such format it reads as:
    [(label `input/<path>`, [(position, Texts)])]. The files are read as `inspect` lists them."""
    found = []
    names = sorted(
        os.path.relpath(os.path.join(root, name), folder).replace(os.sep, "/")
        for root, _, files in os.walk(folder)
        for name in files
    )
    for rel in names:
        path = os.path.join(folder, *rel.split("/"))
        if os.path.islink(path) or not os.path.isfile(path):
            raise Refused(f"{block}: input/{rel} is a link or a special file")
        with open(path, "rb") as f:
            data = f.read()
        formats, _ = reads_as(data)
        for fmt in formats:
            if fmt not in SET_FORMATS:
                continue
            kind = SET_KIND[fmt]
            objects = objects_of(data.decode("utf-8"))
            found.append((f"input/{rel}", [(p, item_texts(o, kind)) for p, o in enumerate(objects, start=1)]))
    return found

