# The `screen` block (docs/plans/archive/model-training-team.md R14 (3), (4), R36; its build notes "The blocks"): whether a text
# or a file of notes matches what the side that is to receive it must not see, by the same three rules as `leak`
# (blocks/matcher.py): the frozen sets when it goes to a data member, the strategist or the analyst (`frozen`), the
# training set when it goes to an evaluation member (`train`). It finds a copy and not a paraphrase, so no path rests
# on it alone (R14 (4)). It answers `match` and never says what matched, and it fails on no match: the director
# withholds a text that matches.
#
# Arguments: `text`, a file; exactly one of `frozen`, the `validate-evals` jobs' outputs, and `train`, the
# `import-rows` job's output.

import os

from blocks import Refused
from blocks.leak import first_match
from blocks.matcher import Texts
from blocks.sets import frozen_of, rows_of


def run(job):
    args = job.arguments
    for name in sorted(args):
        if name not in ("text", "frozen", "train"):
            raise Refused(f"screen: an argument it does not take: {name}")
    if "text" not in args:
        raise Refused("screen: no text argument")
    if ("frozen" in args) == ("train" in args):
        raise Refused("screen: given both frozen and train, or neither; it screens against exactly one")
    path = args["text"]
    if not os.path.isfile(path) or os.path.islink(path):
        raise Refused(f"screen: {path} is not a file")
    with open(path, "rb") as f:
        data = f.read()
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        raise Refused("screen: the text is not UTF-8")
    held = frozen_of(args["frozen"], "screen") if "frozen" in args else [("train", rows_of(args["train"], "screen"))]
    # The text stands for a user message and for the whole conversation, each side of a match.
    texts = Texts([text], text, [])
    return {"match": first_match(texts, held) is not None}

