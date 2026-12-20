# A base's profile as a block reads it (docs/plans/archive/model-training-team.md R9, R37; its build notes "A base's profile"):
# `bases/<id>.json` of the pack, the file the director also reads. `score` reads its `toolCall` and `stop`, which say how
# a reply's calls are read; `validate-evals` reads its `servedAs`. A block never guesses a profile: a base with no file,
# one that is not JSON, or one without the fields asked for fails the job naming the base and the field. It also reads
# the other small JSON a block is given by an earlier job: a `tools.json` of tool names (R15).

import json
import os
import re

from blocks import Refused
from blocks.evalitems import tool_names_ok
from blocks.rows import regular_file

# The pack's own folder, three above this file's (modules/model_training/python/train/blocks).
PACK = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", ".."))
# https://regex101.com/?regex=%5BA-Za-z0-9%5D%5BA-Za-z0-9._-%5D%2A&testString=ministral-3-8b%0Aq8_0.v2%0A..%2Fx%0A.hidden — one
# path segment of a pack's own file name, a profile's id or a catalogue entry's: "ministral-3-8b" and "q8_0.v2" match,
# "../x" and ".hidden" do not.
SEGMENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
TOOL_CALL_FORMATS = ("name[ARGS]json", "tagged-json")


def read_json(path, what, block):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        raise Refused(f"{block}: {what} could not be read as JSON")


def read_tool_names(folder, block, holder, owner):
    """The bytes of `<folder>/tools.json`, the tool names a job left (blocks.evalitems.tool_names_ok). A failure names
    the job's output as `holder` ("the set") and the file as `owner`'s ("the set's")."""
    path = os.path.join(folder, "tools.json")
    if not os.path.lexists(path):
        raise Refused(f"{block}: {holder} holds no tools.json")
    regular_file(path, block, f"{owner} tools.json")
    with open(path, "rb") as f:
        data = f.read()
    try:
        value = json.loads(data.decode("utf-8"))
    except ValueError:
        raise Refused(f"{block}: {owner} tools.json could not be read as JSON")
    if not tool_names_ok(value):
        raise Refused(f"{block}: {owner} tools.json is not a sorted list of tool names")
    return data


def catalogue_path(entry_id):
    """The file of a catalogue entry, the pack's own or else the tree's (`catalogue/<id>.json`), or None."""
    for folder in (os.path.join(PACK, "catalogue"), os.path.join(PACK, "..", "..", "catalogue")):
        path = os.path.join(folder, f"{entry_id}.json")
        if os.path.isfile(path):
            return path
    return None


def catalogue_entry(entry_id, block):
    """The catalogue entry `entry_id`, an object; refused when there is none."""
    path = catalogue_path(entry_id) if isinstance(entry_id, str) and SEGMENT.fullmatch(entry_id) else None
    if path is None:
        raise Refused(f"{block}: {entry_id} is no catalogue entry of the pack or the tree")
    entry = read_json(path, f"the catalogue entry {entry_id}", block)
    if not isinstance(entry, dict):
        raise Refused(f"{block}: the catalogue entry {entry_id} is not an object")
    return entry


def read_profile(base, block):
    """The profile of `base`, an object; refused when `base` is no profile's id or its file is not there."""
    if not isinstance(base, str) or SEGMENT.fullmatch(base) is None:
        raise Refused(f"{block}: {base} is no profile's id")
    profile = read_json(os.path.join(PACK, "bases", f"{base}.json"), f"the profile of {base}", block)
    if not isinstance(profile, dict):
        raise Refused(f"{block}: the profile of {base} is not an object")
    return profile


def tool_call_of(profile, base, block):
    """(`toolCall`, `stop`) of a profile: how `score` reads a reply's calls and what may follow the last (R37)."""
    tool_call = profile.get("toolCall")
    if not isinstance(tool_call, dict):
        raise Refused(f"{block}: the profile of {base} has no toolCall")
    start, form = tool_call.get("start"), tool_call.get("format")
    if not isinstance(start, str) or not start:
        raise Refused(f"{block}: the toolCall of {base} has no start")
    if form not in TOOL_CALL_FORMATS:
        raise Refused(f"{block}: the toolCall format of {base} is none of {', '.join(TOOL_CALL_FORMATS)}")
    if form == "tagged-json" and not (isinstance(tool_call.get("end"), str) and tool_call["end"]):
        raise Refused(f"{block}: the tagged-json toolCall of {base} has no end")
    stop = profile.get("stop")
    if not isinstance(stop, list) or not all(isinstance(s, str) for s in stop):
        raise Refused(f"{block}: the profile of {base} has no list of stop strings")
    return tool_call, stop


# https://regex101.com/?regex=%5Ba-z_%5D%5Ba-z0-9_%5D%2A%28%5C.%5Ba-z_%5D%5Ba-z0-9_%5D%2A%29%2B&testString=self_attn.q_proj%0Amlp.down_proj%0Aq_proj%0A%3Cset+by+step+6%3E
# — a module's path within a decoder layer, as mlx-lm's `linear_to_lora_layers` matches `lora_parameters.keys`:
# "self_attn.q_proj" and "mlp.down_proj" match, a bare "q_proj" and the example's "<set by step 6>" do not.
LORA_KEY = re.compile(r"[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)+")
LORA_GROUPS = ("attention", "mlp")


def tensors_of(profile, base, block):
    """The profile's `tensors`, the fused model's count (Answered 91): a whole number above 0, never a boolean."""
    tensors = profile.get("tensors")
    if isinstance(tensors, bool) or not isinstance(tensors, int) or tensors <= 0:
        raise Refused(f"{block}: the profile of {base} has no tensors count")
    return tensors


def lora_targets_of(profile, base, block):
    """The profile's `loraTargets`: its two groups, each a non-empty list of distinct module paths, none in both."""
    targets = profile.get("loraTargets")
    if not isinstance(targets, dict) or sorted(targets) != sorted(LORA_GROUPS):
        raise Refused(f"{block}: the profile of {base} has no loraTargets of {' and '.join(LORA_GROUPS)}")
    for group in LORA_GROUPS:
        keys = targets[group]
        if (not isinstance(keys, list) or not keys or len(set(keys)) != len(keys)
                or not all(isinstance(k, str) and LORA_KEY.fullmatch(k) for k in keys)):
            raise Refused(f"{block}: the loraTargets {group} of {base} is not a list of module paths")
    if set(targets["attention"]) & set(targets["mlp"]):
        raise Refused(f"{block}: the loraTargets of {base} name a module in both groups")
    return {group: list(targets[group]) for group in LORA_GROUPS}
