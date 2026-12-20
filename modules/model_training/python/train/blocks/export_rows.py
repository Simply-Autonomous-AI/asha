# The `export-rows` block (docs/plans/archive/model-training-team.md R14, R29; its build notes "The blocks"; Answered 50 and
# 56): a training set version's rows, whole, as a working copy for the data-curator, written as `rows.jsonl` (the
# set's own name) in the write path `out` of the space `train`, a folder, since a collect copies a write path only as a
# folder (at most 268,435,456 bytes, which a collect copies, R29). The curator reads ids in it and never an
# eval item: the rows are the set's, and nothing else of the job folder is in its space. It loads no model.
#
# Arguments: `set`, the `import-rows` job's output; `out`, the write path, a folder.

import os
import shutil

from blocks import Refused
from blocks.rows import regular_file

BYTES_MOST = 268_435_456


def run(job):
    block = "export-rows"
    args = job.arguments
    for name in sorted(args):
        if name not in ("set", "out"):
            raise Refused(f"{block}: an argument it does not take: {name}")
    for name in ("set", "out"):
        if name not in args:
            raise Refused(f"{block}: no {name} argument")
    source = os.path.join(args["set"], "rows.jsonl")
    if not os.path.isfile(source):
        raise Refused(f"{block}: the set holds no rows.jsonl")
    size = regular_file(source, block, "the set's rows.jsonl")
    if size > BYTES_MOST:
        raise Refused(f"{block}: the set is {size} bytes, over the {BYTES_MOST} a working copy may be")
    os.makedirs(args["out"], exist_ok=True)
    shutil.copyfile(source, os.path.join(args["out"], "rows.jsonl"))
    with open(source, "rb") as f:
        rows = sum(1 for line in f if line.strip())
    return {"rows": rows}
