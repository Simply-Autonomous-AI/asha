# TEST-ONLY — never shipped (modules/suite_* is left out of every release: tools/release/preconditions.mts NOT_SHIPPED).
# The stage stub's job (the web repository's plan stage-e2e.md, R12; S10): the standard library alone, so its lock pins
# nothing. The daemon runs it as resource-scheduler R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command <ok|fail> --dir <job folder> --attempt <n>
#
# It counts three steps, one a second, printing each as the step line a host server's calls print
# (`jobs server: step <i>/3`, R23). `ok` then writes `out/result.json` (R22) and exits 0; `fail` says so on stderr and
# exits 1, so the job ends `failed` at its last step: the two end states the console must draw apart.

import argparse
import json
import os
import sys
import time

STEPS = 3


def say(line):
    print(line, file=sys.stderr, flush=True)


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    parser.add_argument("--command", required=True, choices=["ok", "fail"])
    parser.add_argument("--dir", required=True)
    parser.add_argument("--attempt", required=True, type=int)
    parser.add_argument("--model", action="append", default=[])
    given = parser.parse_args(argv)
    for step in range(1, STEPS + 1):
        time.sleep(1)
        say(f"jobs server: step {step}/{STEPS}")
    if given.command == "fail":
        say(f"job {given.job}: fails on purpose after step {STEPS}")
        return 1
    out = os.path.join(given.dir, "out")
    os.makedirs(out, exist_ok=True)
    temporary = os.path.join(out, "result.json.partial")
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump({"command": given.command, "steps": STEPS, "attempt": given.attempt}, f, sort_keys=True)
        f.write("\n")
    os.replace(temporary, os.path.join(out, "result.json"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
