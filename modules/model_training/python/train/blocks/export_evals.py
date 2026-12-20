# The `export-evals` block (docs/plans/archive/model-training-team.md R14, R29, R31; its build notes "The blocks"; Answered 50,
# 54): a set to update, whole, as the working copy the eval-writer reads — one file of the set's lines, `set.jsonl` (a
# frozen set's own name) in the write path `out` of the space `eval`, a folder, since a collect copies a write path only
# as a folder (at most 268,435,456 bytes, which a collect copies, R29). It loads no model. The set
# is one the job supplied, a folder of `.jsonl` files or one file read as `import-rows` reads a rows folder (`supplied`),
# or an earlier `validate-evals` job's frozen set (`set`, its `set.jsonl`), exactly one of the two; each line is copied as
# it is, less the white space around it and its line end, so that an item the writer leaves alone is byte for byte
# version 0's (R31; validate-evals compares lines so).
#
# Arguments: `supplied` or `set`; `out`, the write path, a folder.

import os

from blocks import Refused
from blocks.rows import decode, lines_of, regular_file
from blocks.source import source_text

BLOCK = "export-evals"
BYTES_MOST = 268_435_456


def run(job):
    args = job.arguments
    for name in sorted(args):
        if name not in ("supplied", "set", "out"):
            raise Refused(f"{BLOCK}: an argument it does not take: {name}")
    if "out" not in args:
        raise Refused(f"{BLOCK}: no out argument")
    if ("supplied" in args) == ("set" in args):
        raise Refused(f"{BLOCK}: given both supplied and set, or neither; it copies exactly one")
    if "set" in args:
        path = os.path.join(args["set"], "set.jsonl")
        if not os.path.isfile(path):
            raise Refused(f"{BLOCK}: the set holds no set.jsonl")
        regular_file(path, BLOCK, "the set's set.jsonl")
        with open(path, "rb") as f:
            text = decode(f.read(), BLOCK, "the set's set.jsonl")
    else:
        text = source_text(args["supplied"], {}, BLOCK)
    lines = [line for _, line in lines_of(text)]
    if not lines:
        raise Refused(f"{BLOCK}: the set holds no item")
    copy = "".join(line.strip() + "\n" for line in lines)
    size = len(copy.encode("utf-8"))
    if size > BYTES_MOST:
        raise Refused(f"{BLOCK}: the set is {size} bytes, over the {BYTES_MOST} a working copy may be")
    os.makedirs(args["out"], exist_ok=True)
    with open(os.path.join(args["out"], "set.jsonl"), "w", encoding="utf-8", newline="") as f:
        f.write(copy)
    return {"items": len(lines)}
