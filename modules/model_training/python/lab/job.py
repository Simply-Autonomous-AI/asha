# The model training pack's `lab` environment's one job entry (docs/plans/archive/model-training-team.md R7; Answered 74, the
# lead's call): it runs one script the defect-hunter wrote, on one job's output, and nothing else. The standard library
# alone; the environment's lock pins nothing until step 6 pins it with the `train` environment's packages, at the
# interpreter probe P2 settles. The daemon runs it as resource-scheduler R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command lab --dir <work>/jobs/<id> --attempt <n>
#
# args.json gives `script` and `numbers`, each a read of the channel's space, and exactly one of `train`, `fuse`,
# `delta` and `influence`, the daemon's copy of that job's sealed output (R15). A script of more than 262,144 bytes is
# refused before it runs. The script then runs in this process, as `__main__`, under the environment's own sandbox, so
# it can open no file and no socket the sandbox denies and the command's timeoutMs stops it:
#
#   sys.argv == [<script>, <numbers file>, <the job's output folder>, <the result file, out/result.json>]
#
# It writes the result file itself: what it holds is the director's to check (labNumbers: a flat object of at most 256
# keys m001 to m256 of finite numbers), never this entry's, so a lab result is never shaped here. The job fails, its
# reason on stderr, when the script raises, exits other than 0, or writes no result file.

import json
import os
import runpy
import sys
import traceback

SCRIPT_MAX_BYTES = 262_144
JOBS = ("train", "fuse", "delta", "influence")
TAKEN = ("script", "numbers", *JOBS)


class Refused(Exception):
    """A job this entry will not run, or a script that failed: its message is the job's failure, on stderr."""


def say(line):
    print(line, file=sys.stderr, flush=True)


def parse_argv(argv):
    """The daemon's four pairs, exactly: the lab environment serves no model, so it is given none."""
    given = {}
    i = 0
    while i < len(argv):
        flag = argv[i]
        if flag in ("--job", "--command", "--dir", "--attempt") and i + 1 < len(argv) and flag[2:] not in given:
            given[flag[2:]] = argv[i + 1]
            i += 2
        else:
            raise Refused(f"lab: an argument it does not take: {flag}")
    for name in ("job", "command", "dir", "attempt"):
        if name not in given:
            raise Refused(f"lab: no --{name}")
    if given["command"] != "lab":
        raise Refused(f"lab: no command {given['command']}; this environment runs lab alone")
    return given


def arguments_of(job_dir):
    """args.json's arguments: script and numbers, files; exactly one job's output, a folder; nothing else."""
    path = os.path.join(job_dir, "args.json")
    try:
        with open(path, encoding="utf-8") as f:
            arguments = json.load(f)
    except (OSError, ValueError) as error:
        raise Refused(f"lab: args.json could not be read: {error}")
    if not isinstance(arguments, dict):
        raise Refused("lab: args.json is not an object")
    for name in sorted(arguments):
        if name not in TAKEN:
            raise Refused(f"lab: an argument it does not take: {name}")
    for name in ("script", "numbers"):
        if not isinstance(arguments.get(name), str):
            raise Refused(f"lab: no {name}")
        if not os.path.isfile(arguments[name]):
            raise Refused(f"lab: the {name} {arguments[name]} is not a file")
    jobs = [name for name in JOBS if name in arguments]
    if len(jobs) != 1:
        named = f" ({', '.join(jobs)})" if jobs else ""
        raise Refused(f"lab: given {len(jobs)} jobs{named}; a lab script is given exactly one of {', '.join(JOBS)}")
    folder = arguments[jobs[0]]
    if not isinstance(folder, str) or not os.path.isdir(folder):
        raise Refused(f"lab: the {jobs[0]} job's output {folder} is not a folder")
    return arguments["script"], arguments["numbers"], jobs[0], folder


def run_script(script, numbers, folder, result):
    """The script as `__main__`, given its four argv elements; its failure the job's, with its traceback on stderr."""
    saved = sys.argv
    sys.argv = [script, numbers, folder, result]
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as stopped:
        if stopped.code not in (None, 0):
            raise Refused(f"lab: the script exited {stopped.code}")
    except Exception as error:
        traceback.print_exc(file=sys.stderr)
        raise Refused(f"lab: the script raised {type(error).__name__}: {error}")
    finally:
        sys.argv = saved


def answer(given):
    job_dir = os.path.abspath(given["dir"])
    script, numbers, block, folder = arguments_of(job_dir)
    size = os.path.getsize(script)
    if size > SCRIPT_MAX_BYTES:
        raise Refused(f"lab: the script is {size} bytes, over the {SCRIPT_MAX_BYTES} a lab script may be")
    out = os.path.join(job_dir, "out")
    os.makedirs(out, exist_ok=True)
    result = os.path.join(out, "result.json")
    say(f"lab: running the script ({size} bytes) on the {block} job's output")
    run_script(script, numbers, folder, result)
    if not os.path.isfile(result):
        raise Refused("lab: the script wrote no out/result.json")


def main(argv):
    try:
        answer(parse_argv(argv))
    except Refused as refused:
        say(str(refused))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
