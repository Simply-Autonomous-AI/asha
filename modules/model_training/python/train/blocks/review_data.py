# The `review-data` block (docs/plans/archive/model-training-team.md R13, R14; its build notes "The blocks"; Answered 46 and
# 50): a training set version asked every hostile question of the Pico V3 dataset review gate (blocks/review.py). A
# row any check holds refuses the job: its reason on stderr names each check by its code and each row by its position,
# at most five rows of a check, never an id or what a row says (R14 (4)); `out/review.json` holds the counts and the
# first ten positions of each check. A set that passes writes `checked` with `refused` 0: a refused row fails the job,
# so no result holds a row refused. It loads no model.
#
# Arguments: `set`, the `import-rows` job's output.

import json
import os

from blocks import Refused
from blocks.review import ReviewFault, review_rows
from blocks.rows import set_rows

NAMED_MOST = 5
RECORDED_MOST = 10


def _named(finding):
    shown = ", ".join(str(n) for n in finding.rows[:NAMED_MOST])
    more = len(finding.rows) - NAMED_MOST
    return f"{finding.check} ({'row' if len(finding.rows) == 1 else 'rows'} {shown}{f', and {more} more' if more > 0 else ''})"


def run(job):
    block = "review-data"
    args = job.arguments
    for name in sorted(args):
        if name != "set":
            raise Refused(f"{block}: an argument it does not take: {name}")
    if "set" not in args:
        raise Refused(f"{block}: no set argument")
    rows = set_rows(args["set"], block, "set")
    try:
        findings = review_rows(rows)
    except ReviewFault as fault:
        raise Refused(f"{block}: {fault}")
    with open(os.path.join(job.out, "review.json"), "w", encoding="utf-8") as f:
        json.dump(
            {
                "checked": len(rows),
                "findings": [
                    {"check": x.check, "count": x.count, "rows": x.rows[:RECORDED_MOST]} for x in findings
                ],
            },
            f,
            sort_keys=True,
        )
        f.write("\n")
    if findings:
        held = sorted({n for x in findings for n in x.rows})
        checks = len(findings)
        raise Refused(
            f"{block}: {len(held)} {'row is' if len(held) == 1 else 'rows are'} refused by "
            f"{checks} {'check' if checks == 1 else 'checks'}: " + ", ".join(_named(x) for x in findings)
        )
    return {"checked": len(rows), "refused": 0}
