# What a block reads of a rows file, a folder of them or a place of several files of `input/` (docs/plans/archive/model-training-team.md
# R36; Answered 24 and 70), shared by `import-rows` and `validate-evals`: one file, or a folder's `.jsonl` files joined in
# path order (a hidden file left out, any other refused), or, given the `sha256` its listing gave, one file of `input/`, or,
# given a `place`, the files it lists. A file of `input/` that is not what its listing gave fails the job as
# `input changed: <path>` and nothing more, the line the director reads to end the run `stopped: specification changed`.

import json
import os

from blocks import Refused
from blocks.rows import decode, regular_file, sha256_of

INPUT_CHANGED = "input changed: "
_PLACE_SHAPE = 'the place is not {"files": [{"path", "sha256"}]}'


def input_name(path):
    """The name a file of `input/` is told by: `input/<name>` when its folder is `input`, else its name."""
    folder, name = os.path.split(path)
    return f"input/{name}" if os.path.basename(folder) == "input" else name


def read_file(path, block):
    regular_file(path, block, os.path.basename(path))
    with open(path, "rb") as f:
        return f.read()


def folder_text(folder, block):
    """The `.jsonl` files of a rows folder joined in path order; a hidden file is no part of it, any other file is
    refused, and so is a link or a special file."""
    name = os.path.basename(folder.rstrip(os.sep))
    found = []
    for root, _, files in os.walk(folder):
        for file in files:
            if not file.startswith("."):
                found.append(os.path.relpath(os.path.join(root, file), folder))
    texts = []
    for rel in sorted(found):
        if not rel.endswith(".jsonl"):
            raise Refused(f"{block}: {name} holds {rel}, which is not a .jsonl file")
        texts.append(decode(read_file(os.path.join(folder, rel), block), block, rel))
    if not texts:
        raise Refused(f"{block}: {name} holds no .jsonl file")
    return "\n".join(t if t.endswith("\n") or not t else t + "\n" for t in texts)


def place_files(place, block):
    """The files a place names, `[(path of input/, sha256)]` in path order."""
    try:
        with open(place, encoding="utf-8") as f:
            listed = json.load(f)
    except (OSError, ValueError):
        raise Refused(f"{block}: {_PLACE_SHAPE}")
    files = listed.get("files") if isinstance(listed, dict) else None
    if not isinstance(files, list) or not all(
        isinstance(e, dict) and isinstance(e.get("path"), str) and isinstance(e.get("sha256"), str) for e in files
    ):
        raise Refused(f"{block}: {_PLACE_SHAPE}")
    if not files:
        raise Refused(f"{block}: the place names no file")
    for entry in files:
        parts = entry["path"].split("/")
        if parts[0] != "input" or len(parts) < 2 or any(p in ("", ".", "..") for p in parts):
            raise Refused(f"{block}: the place names {entry['path']}, which is not a file of input/")
    return sorted((e["path"], e["sha256"]) for e in files)


def place_text(folder, place, block):
    """The text of a place: each file read inside `folder`, `input/`, its sha256 checked, joined in path order."""
    texts = []
    for path, wanted in place_files(place, block):
        file = os.path.join(folder, *path.split("/")[1:])
        if not os.path.lexists(file):
            raise Refused(f"{INPUT_CHANGED}{path}")
        data = read_file(file, block)
        if sha256_of(data) != wanted:
            raise Refused(f"{INPUT_CHANGED}{path}")
        text = decode(data, block, path)
        texts.append(text if text.endswith("\n") or not text else text + "\n")
    return "".join(texts)


def source_text(rows, args, block):
    """The text of the file or folder `rows`, read as the `sha256` or `place` of `args` says."""
    name = os.path.basename(rows.rstrip(os.sep))
    if not os.path.lexists(rows):
        raise Refused(f"{block}: {name} is not there")
    folder = os.path.isdir(rows) and not os.path.islink(rows)
    if "place" in args:
        if "sha256" in args:
            raise Refused(f"{block}: a place and a sha256 are not given together")
        if not folder:
            raise Refused(f"{block}: a place is given with a folder, and {name} is a file")
        return place_text(rows, args["place"], block)
    if "sha256" in args:
        if folder:
            raise Refused(f"{block}: a sha256 is given with a file, and {name} is a folder")
        data = read_file(rows, block)
        if sha256_of(data) != args["sha256"]:
            raise Refused(f"{INPUT_CHANGED}{input_name(rows)}")
        return decode(data, block, name)
    if folder:
        return folder_text(rows, block)
    return decode(read_file(rows, block), block, name)
