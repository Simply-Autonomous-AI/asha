# The suite pack's job (docs/plans/archive/resource-scheduler.md step 7, A21): the standard library alone, so its lock pins
# nothing (model-training-team Answered 33). The daemon runs it as R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command <name> --dir <job folder> --attempt <n>
#
# It reads <job folder>/args.json, counts one step a second, printing each as the step line a host server's calls print
# (`jobs server: step <i>/<n>`, R23), and writes `count.txt` into the folder its `out` argument names, then
# `out/result.json` last (R22). `count` takes 20 steps and keeps no checkpoint; `checkpointed` takes 120 and writes
# `work/checkpoint.json` every 10, and an attempt that finds one begins from it, saying so on stderr (R27: a resume
# keeps `work/`). Exit 0 only once `result.json` is written.

import argparse
import json
import os
import sys
import time

STEPS = {"count": 20, "checkpointed": 120}
CHECKPOINT_EVERY = 10


def say(line):
    print(line, file=sys.stderr, flush=True)


def write_json(path, value):
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump(value, f, sort_keys=True)
        f.write("\n")
    os.replace(temporary, path)


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    parser.add_argument("--command", required=True, choices=sorted(STEPS))
    parser.add_argument("--dir", required=True)
    parser.add_argument("--attempt", required=True, type=int)
    parser.add_argument("--model", action="append", default=[])
    given = parser.parse_args(argv)
    with open(os.path.join(given.dir, "args.json"), encoding="utf-8") as f:
        arguments = json.load(f)
    out_dir = arguments["out"]
    total = STEPS[given.command]
    checkpoint = os.path.join(given.dir, "work", "checkpoint.json")
    begun = 0
    if given.command == "checkpointed" and os.path.exists(checkpoint):
        with open(checkpoint, encoding="utf-8") as f:
            begun = json.load(f)["step"]
        say(f"job {given.job} attempt {given.attempt}: resumed from step {begun}")
    else:
        say(f"job {given.job} attempt {given.attempt}: began at step 0")
    for step in range(begun + 1, total + 1):
        time.sleep(1)
        say(f"jobs server: step {step}/{total}")
        if given.command == "checkpointed" and step % CHECKPOINT_EVERY == 0:
            write_json(checkpoint, {"step": step})
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "count.txt"), "w", encoding="utf-8") as f:
        f.write(f"{given.command} counted {total} steps for job {given.job}, resumed from step {begun}\n")
    write_json(
        os.path.join(given.dir, "out", "result.json"),
        {"command": given.command, "steps": total, "resumedFrom": begun, "attempt": given.attempt},
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
