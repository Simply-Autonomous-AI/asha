# The model training twin's blocks (docs/plans/archive/model-training-team.md, its build notes "Tests and the twin"; Answered
# 33, 61 and 62): one job entry for every block command, the standard library alone, so its lock pins nothing. The
# daemon runs it as resource-scheduler R17 says:
#
#   <bundle>/Python -I -B blocks.py --job <id> --command <name> --dir <work>/jobs/<id> --attempt <n> ["--model <id>=<folder>"]...
#
# It trains, fuses, quantises and measures nothing. It answers each job from blocks.json beside it (Answered 61):
# {"cases": {<case>: [row, ...]}}, the case the one named by <work>/case.json, which the twin suite writes before it
# launches that case, <work> being the environment's work folder, the job's one read-write path (R36). A job is
# answered by the first row of its case whose `command` is its own and whose `nth` (its place among the distinct jobs
# of its command in that case, counted in <work>/marks/<case>.json; a whole number, or {"from": a, "to": b} for every
# place from a to b, so that a long case writes one row for a run of jobs), `attempt` and `when` (a text its args.json
# holds), each when given, match; so the twin keeps no state but those marks, and a resumed attempt keeps its place.
# A row then, in this order: holds for `holdMs` (a case that stops the daemon mid-job); fails with `fail` on stderr,
# exit 1; or writes its `files` into out/, its `into` ({<argument>: {<path>: <text>}}) under the folder that write path
# argument names in args.json, always inside out/ and always a file inside that folder, never the write path itself, as
# a collect copies a write path only as a folder (the specification's `copy`, a written set's frozen copy as
# `set.jsonl`; resource-scheduler R29, Answered 83), copies its `copy` ({"model": <id>, "file": <name>, "as": <name>}) from that
# hosted entry's folder into out/ (the `served` case's GGUF, Answered 62), then out/twin.json ({"job": <its id>}),
# then out/result.json last: the block's common fields — `block` the command with `-` for `_`, `version` "1",
# `given` read from each job argument's copy of out/twin.json, the row's `peakGiB` (0.5 when it gives none) — and the
# row's `result`. A result holds no `iteration`: the director's job event records it (Answered 80, as the real pack's
# train/job.py and its job.json). A case, row or file that is missing fails the job, naming it; exit 0 only once
# result.json is written.

import fcntl
import json
import os
import shutil
import sys
import time

BLOCKS = (
    "inspect", "import_rows", "export_rows", "review_data", "leak", "screen", "adapt_dataset", "export_evals",
    "validate_evals", "parity", "train", "fuse", "quantise", "measure", "score", "defects", "influence", "delta",
    "card",
)
ROW_FIELDS = {"command", "nth", "attempt", "when", "peakGiB", "holdMs", "fail", "files", "into", "copy", "result"}
DEFAULT_PEAK_GIB = 0.5


class Refused(Exception):
    """A job the twin cannot answer: its message is the job's failure, on stderr."""


def say(line):
    print(line, file=sys.stderr, flush=True)


def read_json(path, what):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        raise Refused(f"twin: no {what} ({path})")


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
        if flag in ("--job", "--command", "--dir", "--attempt") and i + 1 < len(argv):
            given[flag[2:]] = argv[i + 1]
            i += 2
        elif flag.startswith("--model ") and "=" in flag:
            model, folder = flag[len("--model "):].split("=", 1)
            models[model] = folder
            i += 1
        else:
            raise Refused(f"twin: an argument it does not take: {flag}")
    for name in ("job", "command", "dir", "attempt"):
        if name not in given:
            raise Refused(f"twin: no --{name}")
    if given["command"] not in BLOCKS:
        raise Refused(f"twin: no block {given['command']}")
    given["attempt"] = int(given["attempt"])
    return given, models


def work_of(job_dir):
    """The environment's work folder: the job's folder is <work>/jobs/<id> (resource-scheduler R18)."""
    jobs = os.path.dirname(os.path.abspath(job_dir))
    if os.path.basename(jobs) != "jobs":
        raise Refused(f"twin: {job_dir} is not a job folder <work>/jobs/<id>")
    return os.path.dirname(jobs)


def nth_of(work, case, command, job):
    """The job's place, from 1, among its case's distinct jobs of `command`, kept in <work>/marks/<case>.json."""
    marks_dir = os.path.join(work, "marks")
    os.makedirs(marks_dir, exist_ok=True)
    with open(os.path.join(marks_dir, ".lock"), "w", encoding="utf-8") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        path = os.path.join(marks_dir, f"{case}.json")
        marks = read_json(path, "marks") if os.path.exists(path) else {}
        jobs = marks.setdefault(command, [])
        if job not in jobs:
            jobs.append(job)
            write_json(path, marks)
        return jobs.index(job) + 1


def whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def nth_matches(given, nth):
    """A row's `nth`: a place from 1, or {"from": a, "to": b}, every place from a to b, both included (A28)."""
    if whole(given):
        return given == nth
    if isinstance(given, dict) and set(given) == {"from", "to"} and whole(given["from"]) and whole(given["to"]):
        if given["from"] <= given["to"]:
            return given["from"] <= nth <= given["to"]
    shown = json.dumps(given, sort_keys=True)
    raise Refused(
        f'twin: a row nth must be a whole number from 1 or {{"from": a, "to": b}}, whole numbers, 1 <= a <= b, not {shown}'
    )


def row_for(rows, command, nth, attempt, args_text):
    for row in rows:
        unknown = set(row) - ROW_FIELDS
        if unknown:
            raise Refused(f"twin: a row of fields it does not know: {sorted(unknown)}")
        if row["command"] != command:
            continue
        if "nth" in row and not nth_matches(row["nth"], nth):
            continue
        if "attempt" in row and row["attempt"] != attempt:
            continue
        if "when" in row and row["when"] not in args_text:
            continue
        return row
    return None


def given_of(arguments):
    """Each job argument's job, read from its copy's twin.json: `<name>`, or `<name>.<n>` from 1 for a list."""
    given = {}
    for name, value in sorted(arguments.items()):
        if isinstance(value, str) and os.path.isfile(os.path.join(value, "twin.json")):
            given[name] = read_json(os.path.join(value, "twin.json"), "twin.json")["job"]
        elif isinstance(value, list) and value and all(
            isinstance(v, str) and os.path.isfile(os.path.join(v, "twin.json")) for v in value
        ):
            for n, folder in enumerate(value, start=1):
                given[f"{name}.{n}"] = read_json(os.path.join(folder, "twin.json"), "twin.json")["job"]
    return given


def inside(out, name):
    path = os.path.normpath(os.path.join(out, name))
    if os.path.isabs(name) or not path.startswith(out + os.sep):
        raise Refused(f"twin: {name} is not a path inside out/")
    return path


def answer(given, models):
    job, command, job_dir, attempt = given["job"], given["command"], given["dir"], given["attempt"]
    work = work_of(job_dir)
    case = read_json(os.path.join(work, "case.json"), "case.json")["case"]
    table = read_json(os.path.join(os.path.dirname(os.path.abspath(__file__)), "blocks.json"), "blocks.json")
    cases = table.get("cases") if isinstance(table, dict) else None
    if not isinstance(cases, dict):
        raise Refused('twin: blocks.json holds no "cases" object')
    if case not in cases:
        raise Refused(f"twin: no case {case} in blocks.json")
    args_path = os.path.join(job_dir, "args.json")
    with open(args_path, encoding="utf-8") as f:
        args_text = f.read()
    arguments = json.loads(args_text)
    nth = nth_of(work, case, command, job)
    row = row_for(cases[case], command, nth, attempt, args_text)
    if row is None:
        raise Refused(f"twin: no row of case {case} for {command} job {nth} attempt {attempt}")
    say(f"twin: {command} job {nth} attempt {attempt} of case {case}")
    if "holdMs" in row:
        time.sleep(row["holdMs"] / 1000)
    if "fail" in row:
        raise Refused(row["fail"])
    out = os.path.join(os.path.abspath(job_dir), "out")
    os.makedirs(out, exist_ok=True)
    for name, text in sorted(row.get("files", {}).items()):
        path = inside(out, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
    for argument, files in sorted(row.get("into", {}).items()):
        folder = arguments.get(argument)
        if not isinstance(folder, str):
            raise Refused(f"twin: the row writes into {argument}, which the job was not given")
        base = os.path.normpath(os.path.abspath(folder))
        if not base.startswith(out + os.sep):
            raise Refused(f"twin: {argument} is not a write path inside out/")
        for name, text in sorted(files.items()):
            # A file inside the write path, never the path itself ("." is refused): a collect copies a folder (R29).
            path = inside(base, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
    if "copy" in row:
        copy = row["copy"]
        if copy["model"] not in models:
            raise Refused(f"twin: no model {copy['model']} was given")
        source = os.path.join(models[copy["model"]], copy["file"])
        if not os.path.isfile(source):
            raise Refused(f"twin: no file {copy['file']} in model {copy['model']}")
        shutil.copyfile(source, inside(out, copy["as"]))
    write_json(os.path.join(out, "twin.json"), {"job": job})
    result = {
        "block": command.replace("_", "-"),
        "version": "1",
        "given": given_of(arguments),
        "peakGiB": row.get("peakGiB", DEFAULT_PEAK_GIB),
        **row.get("result", {}),
    }
    write_json(os.path.join(out, "result.json"), result)


def main(argv):
    try:
        given, models = parse_argv(argv)
        answer(given, models)
    except Refused as refused:
        say(str(refused))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
