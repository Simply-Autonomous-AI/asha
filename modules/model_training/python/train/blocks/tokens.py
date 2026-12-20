# The base's tokenizer, for the blocks that count tokens with no weights loaded (docs/plans/archive/model-training-team.md R3b,
# R31; its build notes "A base's profile"): `import-rows`' `tokens` and, for `validate-evals`, the window an item's
# request must fit. The tokenizer is the one file `tokenizer.json` of the base's folder, which the daemon hands a job
# that names the base as `--model <id>=<folder>`, read by the `tokenizers` package of the environment's lock. That
# package is not part of the host's Python: the tests of the blocks run there stand a fake of it first on `sys.path`,
# and tests/unit/model-training-tokens.test.ts shows, under the environment's own Python and the pinned package (P2,
# 2026-11-29), that the fake counts as the package does. A job with no such package fails naming it, never counts by
# another way.

import os

from blocks import Refused


class Tokenizer:
    """A base's tokenizer: `count(text)`, the tokens of a text with no special token added."""

    def __init__(self, block, base, models):
        folder = models.get(base)
        if folder is None:
            raise Refused(f"{block}: the base {base} has no folder among the models given")
        path = os.path.join(folder, "tokenizer.json")
        if not os.path.isfile(path):
            raise Refused(f"{block}: the base {base}'s folder holds no tokenizer.json")
        try:
            from tokenizers import Tokenizer as Loaded
        except ImportError:
            raise Refused(f"{block}: the tokenizers package is not installed in this environment")
        self._tokenizer = Loaded.from_file(path)

    def count(self, text):
        return len(self._tokenizer.encode(text, add_special_tokens=False).ids)
