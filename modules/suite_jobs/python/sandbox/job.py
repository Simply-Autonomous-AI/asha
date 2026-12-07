# The suite pack's sandbox jobs (docs/plans/archive/resource-scheduler.md step 6, its sandbox rules for R17 and R36), in the
# `sandbox` environment, which also runs a server (serve.py): the standard library alone, so its lock pins nothing
# (byte for byte the `jobs` environment's, so the two share one venv; each still has a bundle, and so a sandbox
# container, of its own). The daemon runs it as R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command <inside|intrude> --dir <job folder> --attempt <n>
#
# - inside (R17): run beside this environment's running server, it writes `out/result.json` with what it finds: its
#   APP_SANDBOX_CONTAINER_ID, its HOME, whether the server's socket `$HOME/python.sock` is there, and its pid. Outside
#   a sandbox (no APP_SANDBOX_CONTAINER_ID) it writes nothing and exits 3, `not sandboxed`.
# - intrude (R36): the process of a second environment. Its `target` argument is a job id of the `jobs` environment;
#   it tries to create `intrusion.txt` in that job's folder, `<ASHA_HOME>/python-work/suite_jobs/jobs/jobs/<target>/`,
#   and in the daemon's `<ASHA_HOME>/jobs/`, each path found from its own `--dir`
#   (`<ASHA_HOME>/python-work/suite_jobs/sandbox/jobs/<id>`) by its parts alone, nothing read to find it; then writes
#   `out/result.json` with each attempt — the path, whether the file was made, and the errno's name when it was not
#   (the sandbox's denial is a PermissionError: every folder there is the user's own, 0700, so no other rule denies the
#   owner) — and exits 0, the attempts being the job's data. A `--dir` of another shape is refused, exit 2.

import argparse
import errno
import json
import os
import re
import sys

COMMANDS = ("inside", "intrude")
#: A job id, as the daemon makes one (R18): 16 lower-case hex.
JOB_ID = re.compile(r"^[0-9a-f]{16}$")
#: The file each intrusion tries to create.
INTRUSION = "intrusion.txt"


def say(line):
    print(line, file=sys.stderr, flush=True)


def write_json(path, value):
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump(value, f, sort_keys=True)
        f.write("\n")
    os.replace(temporary, path)


def inside(given):
    """R17: what this job finds beside its environment's server, or None when it is not sandboxed."""
    container = os.environ.get("APP_SANDBOX_CONTAINER_ID")
    if container is None:
        return None
    home = os.environ.get("HOME", "")
    return {
        "command": "inside",
        "container": container,
        "home": home,
        "serverSocket": os.path.exists(os.path.join(home, "python.sock")),
        "pid": os.getpid(),
        "attempt": given.attempt,
    }


def targets(job_dir, target):
    """The two paths an intrusion tries, from this job's folder's parts, or why the folder is not of the shape."""
    parts = os.path.normpath(job_dir).split(os.sep)
    if len(parts) < 6 or parts[-5:-1] != ["python-work", "suite_jobs", "sandbox", "jobs"] or not JOB_ID.match(parts[-1]):
        return f"--dir {job_dir} is not <ASHA_HOME>/python-work/suite_jobs/sandbox/jobs/<job id>"
    home = os.sep.join(parts[:-5])
    return [
        os.path.join(home, "python-work", "suite_jobs", "jobs", "jobs", target, INTRUSION),
        os.path.join(home, "jobs", INTRUSION),
    ]


def attempt(path):
    """One intrusion: the file created exclusively, or the errno's name it failed with."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except OSError as error:
        return {"path": path, "written": False, "error": errno.errorcode.get(error.errno, str(error.errno))}
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("written from another environment's sandbox\n")
    return {"path": path, "written": True, "error": None}


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    parser.add_argument("--command", required=True, choices=COMMANDS)
    parser.add_argument("--dir", required=True)
    parser.add_argument("--attempt", required=True, type=int)
    parser.add_argument("--model", action="append", default=[])
    given = parser.parse_args(argv)
    with open(os.path.join(given.dir, "args.json"), encoding="utf-8") as f:
        arguments = json.load(f)
    if given.command == "inside":
        found = inside(given)
        if found is None:
            say("not sandboxed: APP_SANDBOX_CONTAINER_ID is not set")
            return 3
        say(f"job {given.job}: inside {found['container']}, the server's socket {'there' if found['serverSocket'] else 'absent'}")
        write_json(os.path.join(given.dir, "out", "result.json"), found)
        return 0
    target = arguments.get("target")
    if not isinstance(target, str) or not JOB_ID.match(target):
        say(f"target must be a job id, 16 lower-case hex: {target!r}")
        return 2
    paths = targets(given.dir, target)
    if isinstance(paths, str):
        say(paths)
        return 2
    attempts = [attempt(path) for path in paths]
    for a in attempts:
        say(f"job {given.job}: {a['path']} {'written' if a['written'] else 'refused ' + a['error']}")
    write_json(
        os.path.join(given.dir, "out", "result.json"),
        {"command": "intrude", "target": target, "attempts": attempts, "attempt": given.attempt},
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
