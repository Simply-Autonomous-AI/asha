# The `inspect` block (docs/plans/model-training-team.md R2, R36; its build notes "The blocks"; Answered 46, 50, 68
# and 81): it reads one thing of the job folder and digests it, writing only its own out/ and, for a staged dataset's
# licence file, the copy the director reads in the space `measure`. It loads no model.
#
# - `spec`, the job folder (read whole): out/spec.json, and beside it at its own path in the job folder each file the
#   specification names — its `notes`, each `evals.update` entry's `instruction`, and each `evals.write` entry's and
#   `evals.gap`'s `systemPrompt`, `toolSet` and `workflow` — every one a file of at most 65,536 bytes (R1); a value
#   `"intake"`, or one not a string, names no file, and the director's parse of the specification refuses what is not
#   of its form. `bytes` and `count` are those of the files written. Each is written again under the write path
#   `copy`, given with `spec` and only then, at the same path: a collect copies a job's write paths and nothing else of
#   its sealed output (resource-scheduler R29), so it is there that the director reads them (Answered 83).
# - `target`, a folder (the rows, or one supplied set): out/digest.json, each file's path, size and sha256 in path
#   order; `bytes` and `count` its size and its files.
# - `target`, a file, with `intake` (a staged dataset's licence file, Answered 68): the file copied whole under the
#   write path `intake` when it is of at most 65,536 bytes, the most a member is given, and not otherwise; `bytes` its
#   size and `count` 1.
# - `target`, a folder, with `intake` (input/, R36): refused, since its listing gives each file's `readsAs` by the
#   readers of `import-rows`, `score` and `measure`, step 4's copied tools; with one missing a held-out set would be
#   listed as text and copied to the intake.
#
# A link or a special file anywhere is refused, naming it.

import hashlib
import json
import os
import shutil
import stat

from blocks import Refused

FILE_MOST = 65_536
CHUNK = 1 << 20


def _regular(path, what):
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise Refused(f"inspect: {what} is not a regular file")
    return info.st_size


def _sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _files_under(folder):
    """Every file under `folder`, relative to it, in code-point order; a link or a special file refused."""
    found = []
    for root, dirs, files in os.walk(folder):
        for name in dirs:
            if os.path.islink(os.path.join(root, name)):
                raise Refused(f"inspect: {os.path.relpath(os.path.join(root, name), folder)} is a link")
        for name in files:
            path = os.path.join(root, name)
            rel = os.path.relpath(path, folder)
            _regular(path, rel)
            found.append(rel)
    return sorted(found)


def named_files(spec):
    """The job folder's files the specification names (R1), in its order, each once: strings other than "intake"."""
    places = []
    if isinstance(spec, dict):
        places.append(spec.get("notes"))
        evals = spec.get("evals") if isinstance(spec.get("evals"), dict) else {}
        for entry in evals.get("update") or []:
            if isinstance(entry, dict):
                places.append(entry.get("instruction"))
        targets = [e for e in evals.get("write") or [] if isinstance(e, dict)]
        if isinstance(evals.get("gap"), dict):
            targets.append(evals["gap"])
        for entry in targets:
            places += [entry.get("systemPrompt"), entry.get("toolSet"), entry.get("workflow")]
    names = []
    for place in places:
        if isinstance(place, str) and place != "intake" and place not in names:
            names.append(place)
    return names


def _inside(folder, rel):
    parts = rel.split("/")
    if rel.startswith("/") or any(p in ("", ".", "..") for p in parts):
        raise Refused(f"inspect: the specification names {rel}, which is not a path inside the job folder")
    path = os.path.join(folder, *parts)
    for depth in range(1, len(parts)):
        if os.path.islink(os.path.join(folder, *parts[:depth])):
            raise Refused(f"inspect: the specification names {rel}, which passes through a link")
    return path


def _copy(source, target):
    os.makedirs(os.path.dirname(target), exist_ok=True)
    shutil.copyfile(source, target)


def _spec(job, folder, copy):


    source = os.path.join(folder, "spec.json")
    if not os.path.lexists(source):
        raise Refused("inspect: the job folder holds no spec.json")
    sizes = [_regular(source, "spec.json")]
    with open(source, encoding="utf-8") as f:
        text = f.read()
    _copy(source, os.path.join(job.out, "spec.json"))
    _copy(source, os.path.join(copy, "spec.json"))
    try:
        spec = json.loads(text)
    except ValueError:
        spec = None
    for rel in named_files(spec):
        path = _inside(folder, rel)
        if not os.path.lexists(path):
            raise Refused(f"inspect: the specification names {rel}, which is not in the job folder")
        size = _regular(path, rel)
        if size > FILE_MOST:
            raise Refused(f"inspect: {rel} is {size} bytes, over the {FILE_MOST} a file the specification names may be")
        _copy(path, os.path.join(job.out, *rel.split("/")))
        _copy(path, os.path.join(copy, *rel.split("/")))
        sizes.append(size)
    return {"bytes": sum(sizes), "count": len(sizes)}


def _folder(job, folder):


    files = []
    for rel in _files_under(folder):
        path = os.path.join(folder, rel)
        files.append({"path": rel, "bytes": os.path.getsize(path), "sha256": _sha256(path)})
    with open(os.path.join(job.out, "digest.json"), "w", encoding="utf-8") as f:
        json.dump({"files": files}, f, sort_keys=True)
        f.write("\n")
    return {"bytes": sum(f["bytes"] for f in files), "count": len(files)}


def _licence(target, intake):
    size = _regular(target, os.path.basename(target))
    if size <= FILE_MOST:
        _copy(target, os.path.join(intake, os.path.basename(target)))
    return {"bytes": size, "count": 1}


def run(job):
    args = job.arguments
    for name in sorted(args):
        if name not in ("spec", "target", "intake", "copy"):
            raise Refused(f"inspect: an argument it does not take: {name}")
    if ("spec" in args) == ("target" in args):
        raise Refused("inspect: given both spec and target, or neither; it reads exactly one")
    if "spec" in args:
        if "intake" in args:
            raise Refused("inspect: the specification is read with no intake")
        if "copy" not in args:
            raise Refused("inspect: the specification is read with a copy, the folder a collect gives the director")
        if not os.path.isdir(args["spec"]):
            raise Refused(f"inspect: the job folder {args['spec']} is not a folder")
        return _spec(job, args["spec"], args["copy"])
    if "copy" in args:
        raise Refused("inspect: a copy is given with the specification alone")
    target = args["target"]
    if not os.path.lexists(target):
        raise Refused(f"inspect: {target} is not there")
    if os.path.isdir(target) and not os.path.islink(target):
        if "intake" in args:
            raise Refused(
                "inspect: listing input/ needs the rows, tool-gate-set and loop-gate-set readers of step 4's copied tools"
            )
        return _folder(job, target)
    if "intake" not in args:
        raise Refused(f"inspect: {target} is a file: a file is read with an intake, a folder without one")
    return _licence(target, args["intake"])
