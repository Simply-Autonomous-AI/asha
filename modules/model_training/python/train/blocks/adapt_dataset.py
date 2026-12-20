# The `adapt-dataset` block (docs/plans/archive/model-training-team.md R20, R31; its build notes "The blocks"; Answered 30, 68):
# a staged public dataset, in the function-calling benchmark's format, as the items of a `function-calling` set — at most
# 2,000, those whose ids' sha256 sort first, and how many it left out — written to `out/items.jsonl` for `validate-evals`,
# which freezes them as it freezes any set. It loads no model. The adapter is the one the manifest's `measure` enum
# lists; a measure it has no adapter for is refused naming it.
#
# Made from the Pico V3 tools' `bfcl_local.py` at their pipeline snapshot's commit 41155a00, which runs the benchmark
# BFCL V4 (harness pin f7cf7359) and says in its header that the request side rewrites `.` in a function's name to `_`
# (`underscore_to_dot`) and the checker maps it back. Here the item is made once, with the rewrite done in the tools and in
# what is expected, and nothing is mapped back. The benchmark's files are read as they lie on disk, one JSON object a line:
# a question file `{"id", "question": [[{"role": "user", "content"}]], "function": [{"name", "description", "parameters"}]}`
# and, beside it in a folder `possible_answer/` under the same name, `{"id", "ground_truth": [{<function>: {<parameter>:
# [<accepted value>, …]}}]}`. An item is one turn, one user message, and its answer the calls to make, each parameter's
# accepted values listed (the checker's own form: `score` reads them, step 6). `question` of any other shape (a
# conversation of several turns), a question file without its answer file, an answer for no question, a file that is
# neither, and a file of a format the adapter does not read (`.parquet`, `.csv`) refuse the dataset naming it: nothing is
# left out but by the 2,000, and `leftOut` counts only those. The stage's own `entry.json`, the licence file (a top-level
# LICENSE, LICENCE or COPYING) and any `.md` or `.txt` file (the readme) are not items.
#
# Arguments: `dataset`, the staged folder; `measure`, `function-calling`.

import hashlib
import json
import os
import stat

from blocks import Refused
from blocks.evalitems import SERVED_MOST
from blocks.formats import objects_of
from blocks.rows import decode

BLOCK = "adapt-dataset"
MEASURES = ("function-calling",)
ANSWERS = "possible_answer"
_NOT_ITEMS = (".md", ".txt")
_DATA = (".json", ".jsonl")
STAGE_ENTRY = "entry.json"
# The licence file the stage admits (src/daemon/datasets/index.ts `LICENCE_FILE`): a top-level LICENSE, LICENCE or COPYING.
_LICENCE_FILES = ("LICENSE", "LICENCE", "COPYING")


def _files(folder):
    """Every file under `folder`, as paths relative to it with `/`, in code-unit order; a link (of a file or a folder) or
    a special file refuses."""
    found = []
    for root, folders, names in os.walk(folder):
        for name in folders + names:
            path = os.path.join(root, name)
            mode = os.lstat(path).st_mode
            rel = os.path.relpath(path, folder).replace(os.sep, "/")
            if stat.S_ISLNK(mode) or (name in names and not stat.S_ISREG(mode)):
                raise Refused(f"{BLOCK}: {rel} is not a regular file")
            if name in names:
                found.append(rel)
    return sorted(found)


def _objects(folder, rel):
    with open(os.path.join(folder, *rel.split("/")), "rb") as f:
        objects = objects_of(decode(f.read(), BLOCK, rel))
    if objects is None:
        raise Refused(f"{BLOCK}: {rel} is not a file of JSON objects, one a line")
    return objects


def _is_answer_file(rel):
    return rel.split("/")[-2:-1] == [ANSWERS]


def _answer_path(rel):
    folder, _, name = rel.rpartition("/")
    return f"{folder}/{ANSWERS}/{name}" if folder else f"{ANSWERS}/{name}"


def _question_ok(question):
    """One turn of one user message: `[[{"role": "user", "content": <text>}]]`."""
    if not (isinstance(question, list) and len(question) == 1 and isinstance(question[0], list) and len(question[0]) == 1):
        return False
    message = question[0][0]
    return isinstance(message, dict) and message.get("role") == "user" and isinstance(message.get("content"), str)


def _name(name):
    """The function's name as it is requested: `math.factorial` as `math_factorial` (`bfcl_local.py`)."""
    return name.replace(".", "_")


def _tool(function, where):
    fault = f"{BLOCK}: {where} has a function with no name, description and parameters"
    if not (
        isinstance(function, dict)
        and isinstance(function.get("name"), str)
        and isinstance(function.get("description"), str)
        and isinstance(function.get("parameters"), dict)
    ):
        raise Refused(fault)
    return {"name": _name(function["name"]), "description": function["description"], "parameters": function["parameters"]}


def _calls(truth, tools, where):
    """The calls of a `ground_truth`: [{"tool", "arguments": {<parameter>: [accepted values]}}], each tool one offered."""
    offered = {t["name"] for t in tools}
    calls = []
    if not isinstance(truth, list) or not truth:
        raise Refused(f"{BLOCK}: {where} has no ground truth")
    for call in truth:
        if not (isinstance(call, dict) and len(call) == 1):
            raise Refused(f"{BLOCK}: {where} has a ground truth that is not one function a call")
        (function, parameters), = call.items()
        if not (isinstance(parameters, dict) and all(isinstance(v, list) for v in parameters.values())):
            raise Refused(f"{BLOCK}: {where} has a ground truth whose parameters do not list their accepted values")
        if _name(function) not in offered:
            raise Refused(f"{BLOCK}: {where} expects a function it does not offer")
        calls.append({"tool": _name(function), "arguments": parameters})
    return calls


def _items(folder, rel, answers, seen):
    """The items of one question file, each paired with its answer."""
    items = []
    for position, entry in enumerate(_objects(folder, rel), start=1):
        where = f"item {position} of {rel}"
        if not (isinstance(entry.get("id"), str) and entry["id"]):
            raise Refused(f"{BLOCK}: {where} has no id")
        if not _question_ok(entry.get("question")):
            raise Refused(f"{BLOCK}: {where} is not one turn of one user message")
        functions = entry.get("function")
        if not isinstance(functions, list) or not functions:
            raise Refused(f"{BLOCK}: {where} offers no function")
        if entry["id"] in seen:
            raise Refused(f"{BLOCK}: {where} repeats the id of {seen[entry['id']]}")
        seen[entry["id"]] = where
        if entry["id"] not in answers:
            raise Refused(f"{BLOCK}: {where} has no answer in the answer file")
        tools = [_tool(f, where) for f in functions]
        items.append(
            {
                "id": entry["id"],
                "tools": tools,
                "messages": [{"role": "user", "content": entry["question"][0][0]["content"]}],
                "expect": {"type": "calls", "calls": _calls(answers[entry["id"]], tools, where)},
            }
        )
    return items


def _answers(folder, rel):
    """`{id: ground truth}` of an answer file; an id twice, or an entry with none, refuses."""
    found = {}
    for position, entry in enumerate(_objects(folder, rel), start=1):
        if not (isinstance(entry.get("id"), str) and "ground_truth" in entry):
            raise Refused(f"{BLOCK}: item {position} of {rel} is not an id and its ground_truth")
        if entry["id"] in found:
            raise Refused(f"{BLOCK}: item {position} of {rel} repeats an id of its own")
        found[entry["id"]] = entry["ground_truth"]
    return found


def _read(folder):
    """Every question file's items, in path order, and the number of question files read."""
    paths = _files(folder)
    questions, answers = [], []
    for rel in paths:
        if rel == STAGE_ENTRY or rel.endswith(_NOT_ITEMS) or rel.upper() in _LICENCE_FILES:
            continue
        if not rel.endswith(_DATA):
            raise Refused(f"{BLOCK}: {rel} is a file the function-calling adapter does not read: it reads the benchmark's JSON lines")
        (answers if _is_answer_file(rel) else questions).append(rel)
    if not questions:
        raise Refused(f"{BLOCK}: the dataset holds no question file of the function-calling benchmark")
    for rel in questions:
        if _answer_path(rel) not in answers:
            raise Refused(f"{BLOCK}: {rel} has no answer file {_answer_path(rel)}")
    wanted = {_answer_path(rel) for rel in questions}
    for rel in answers:
        if rel not in wanted:
            raise Refused(f"{BLOCK}: {rel} is the answer of no question file")
    seen = {}
    items = []
    for rel in questions:
        items.extend(_items(folder, rel, _answers(folder, _answer_path(rel)), seen))
    return items


def run(job):
    args = job.arguments
    for name in sorted(args):
        if name not in ("dataset", "measure"):
            raise Refused(f"{BLOCK}: an argument it does not take: {name}")
    for name in ("dataset", "measure"):
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} argument")
    if args["measure"] not in MEASURES:
        raise Refused(f"{BLOCK}: no adapter for the measure {args['measure']}: it adapts {', '.join(MEASURES)}")
    folder = args["dataset"]
    if not os.path.isdir(folder) or os.path.islink(folder):
        raise Refused(f"{BLOCK}: the dataset {os.path.basename(folder)} is not a folder")
    items = _read(folder)
    # The ids' sha256 sorted, the first SERVED_MOST kept (R31): a dataset's own order decides nothing.
    ordered = sorted(items, key=lambda item: hashlib.sha256(item["id"].encode("utf-8")).hexdigest())
    kept = ordered[:SERVED_MOST]
    with open(os.path.join(job.out, "items.jsonl"), "w", encoding="utf-8") as f:
        for item in kept:
            f.write(json.dumps(item, sort_keys=True, ensure_ascii=False) + "\n")
    return {"items": len(kept), "leftOut": len(ordered) - len(kept)}
