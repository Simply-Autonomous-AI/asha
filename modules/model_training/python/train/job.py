# The model training pack's `train` environment's one job entry (docs/plans/archive/model-training-team.md, its build notes
# "The blocks" and "out/result.json"; Answered 46, 50 and 80): it runs one block, blocks/<command>.py, and writes what
# every block's result shares. The standard library alone. The daemon runs it as resource-scheduler R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command <name> --dir <work>/jobs/<id> --attempt <n> ["--model <id>=<folder>"]...
#
# A job of this environment writes `out/job.json`, `{"job": <its id>}`, before anything else of `out/`, so that a later
# job given its output as a `job` argument — the daemon's copy of that `out/` under `in/<name>/` — can name it in its
# result's `given` (Answered 80); the twin's `twin.json` is the same rule. Then the block runs, and `out/result.json` is
# written last: `block` the command with `-` for `_`, `version` "1", `given` the id each job argument's copy names
# (`<name>.<n>` from 1 for a `jobs` list), `peakGiB` the largest resident size of the process or of a child it waited
# for, with what MLX held on the GPU when the block loaded it (its peak and its cache's bound: neither is resident
# size, so P3's `train` read 16.75 against mlx-lm's 134.78 GB, Status mtP), and the block's own fields.
# A refusal or a block's failure is the job's, its reason on stderr, exit 1; exit 0 only once result.json is written.

import importlib
import json
import math
import os
import resource
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from blocks import Refused  # noqa: E402

# Each block's arguments of type `job` and `jobs`, as BLOCK_ARGUMENTS in
# images/model-training-director/src/arguments.ts declares them (Answered 50); model-training-job holds them equal.
JOB_ARGUMENTS = {
    "inspect": {},
    "import_rows": {"parent": "job"},
    "export_rows": {"set": "job"},
    "review_data": {"set": "job"},
    "leak": {"set": "job", "frozen": "jobs"},
    "screen": {"frozen": "jobs", "train": "job"},
    "adapt_dataset": {},
    "export_evals": {"set": "job"},
    "validate_evals": {"adapted": "job", "frozen": "jobs", "revises": "job", "train": "job"},
    "parity": {},
    "train": {"set": "job"},
    "fuse": {"adapter": "job"},
    "quantise": {"fused": "job", "parity": "job"},
    "measure": {"set": "job", "adapter": "job", "fused": "job"},
    "score": {"set": "job"},
    "defects": {"score": "job", "base": "job"},
    "influence": {"adapter": "job", "set": "job", "positions": "job"},
    "delta": {"adapter": "job"},
    "card": {"fused": "job", "quantised": "job"},
}
GIB = 1024**3


def say(line):
    print(line, file=sys.stderr, flush=True)


def write_json(path, value):
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump(value, f, sort_keys=True)
        f.write("\n")
    os.replace(temporary, path)


def parse_argv(argv):
    """The daemon's arguments, exactly: four pairs, then one element `--model <id>=<folder>` per hosted entry."""
    given = {}
    models = {}
    i = 0
    while i < len(argv):
        flag = argv[i]
        if flag in ("--job", "--command", "--dir", "--attempt") and i + 1 < len(argv) and flag[2:] not in given:
            given[flag[2:]] = argv[i + 1]
            i += 2
        elif flag.startswith("--model ") and "=" in flag:
            model, folder = flag[len("--model "):].split("=", 1)
            models[model] = folder
            i += 1
        else:
            raise Refused(f"train: an argument it does not take: {flag}")
    for name in ("job", "command", "dir", "attempt"):
        if name not in given:
            raise Refused(f"train: no --{name}")
    if given["command"] not in JOB_ARGUMENTS:
        raise Refused(f"train: no block {given['command']}")
    return given, models


def job_of(folder, name):
    """The id a job argument's copy names in its job.json (Answered 80)."""
    path = os.path.join(folder, "job.json")
    try:
        with open(path, encoding="utf-8") as f:
            job = json.load(f)["job"]
    except (OSError, ValueError, KeyError, TypeError) as error:
        raise Refused(f"train: the {name} job's output holds no job.json naming it ({error})")
    if not isinstance(job, str):
        raise Refused(f"train: the {name} job's job.json names no job")
    return job


def given_of(command, arguments):
    """Each job argument's job by its name, a `jobs` list's as `<name>.<n>` from 1 (Answered 46, 50)."""
    given = {}
    for name, kind in sorted(JOB_ARGUMENTS[command].items()):
        if name not in arguments:
            continue
        value = arguments[name]
        if kind == "job":
            if not isinstance(value, str):
                raise Refused(f"train: the {name} argument is not one job's output")
            given[name] = job_of(value, name)
        else:
            if not isinstance(value, list) or not value or not all(isinstance(v, str) for v in value):
                raise Refused(f"train: the {name} argument is not a list of jobs' outputs")
            for n, folder in enumerate(value, start=1):
                given[f"{name}.{n}"] = job_of(folder, f"{name}.{n}")
    return given


def peak_gib():
    """The largest resident size of the process or of any child it waited for (a block that runs mlx-lm's own command,
    as `parity` does), in GiB, rounded up to 0.01 (macOS gives ru_maxrss in bytes); and when the block loaded MLX, what
    MLX held besides: its peak of memory in use and its buffer cache's bound, which `set_cache_limit` answers when set
    (and is set back). A child's MLX memory is not seen here (debt D334)."""
    largest = max(resource.getrusage(who).ru_maxrss for who in (resource.RUSAGE_SELF, resource.RUSAGE_CHILDREN))
    mx = sys.modules.get("mlx.core")
    if mx is not None:
        bound = mx.set_cache_limit(0)
        mx.set_cache_limit(bound)
        largest += mx.get_peak_memory() + bound
    return math.ceil(largest / GIB * 100) / 100


class Job:
    """What a block is given: its job's id, attempt and folders, its arguments and the hosted entries' folders."""

    def __init__(self, given, models, arguments):
        self.id = given["job"]
        self.command = given["command"]
        self.attempt = int(given["attempt"])
        self.dir = os.path.abspath(given["dir"])
        self.out = os.path.join(self.dir, "out")
        self.arguments = arguments
        self.models = models


def answer(given, models):
    command = given["command"]
    job_dir = os.path.abspath(given["dir"])
    try:
        with open(os.path.join(job_dir, "args.json"), encoding="utf-8") as f:
            arguments = json.load(f)
    except (OSError, ValueError) as error:
        raise Refused(f"train: args.json could not be read: {error}")
    if not isinstance(arguments, dict):
        raise Refused("train: args.json is not an object")
    job = Job(given, models, arguments)
    os.makedirs(job.out, exist_ok=True)
    write_json(os.path.join(job.out, "job.json"), {"job": job.id})
    named = given_of(command, arguments)
    own = importlib.import_module(f"blocks.{command}").run(job)
    result = {"block": command.replace("_", "-"), "version": "1", "given": named, "peakGiB": peak_gib(), **own}
    write_json(os.path.join(job.out, "result.json"), result)


def main(argv):
    try:
        answer(*parse_argv(argv))
    except Refused as refused:
        say(str(refused))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
