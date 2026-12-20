# Makes tests/unit/fixtures/model-training-bfcl-cases.jsonl, the function-calling checker's cases from the benchmark's
# own data, each with the verdict of the benchmark's own checker (docs/plans/archive/model-training-team.md Answered 88). Not
# part of any suite: it runs once, by hand, in an environment holding the `bfcl-eval` package installed from
# ShishirPatil/gorilla at commit f7cf7359b7ac615a0b294831c5ba2bc95ee4a000 (the commit the pack's ast_checker.py is
# ported from), given that package's `bfcl_eval/data` folder:
#
#   <that environment's python> -B model-training-bfcl-cases.py <bfcl_eval/data> > model-training-bfcl-cases.jsonl
#
# For the first 6 items of each of the categories simple_python, multiple, parallel and parallel_multiple, three
# replies: `gold`, each expected call with its first accepted value of each parameter (a parallel item's calls
# reversed); `value`, the first parameter of the first call changed; `dropped`, that parameter left out. The verdict
# and error type are the original checker's, run on the item as the benchmark writes it, its function names with `.`,
# under a model of `underscore_to_dot` False; the item and the reply are written as `adapt-dataset` writes an item
# (names with `_`) and as the Ministral profile's reply, so that the port's verdict on them can be compared. The data
# files are under the Apache License, Version 2.0, as that repository's LICENSE at the commit states.

import json, sys, copy
from bfcl_eval.eval_checker.ast_eval import ast_checker as orig
from bfcl_eval.constants.enums import Language
from bfcl_eval.constants.model_config import MODEL_CONFIG_MAPPING
D = sys.argv[1]
model = next(k for k, v in MODEL_CONFIG_MAPPING.items() if not v.underscore_to_dot)
PER = 6
out = []
def first(vs):
    for v in vs:
        if v != "":
            return v
    return None
def changed(v):
    if isinstance(v, bool): return not v
    if isinstance(v, (int, float)): return v + 1000
    if isinstance(v, str): return v + " zz"
    if isinstance(v, list): return []
    if isinstance(v, dict): return {}
    return None
for cat in ("simple_python", "multiple", "parallel", "parallel_multiple"):
    qs = [json.loads(l) for l in open(f"{D}/BFCL_v4_{cat}.json")][:PER]
    ans = {e["id"]: e["ground_truth"] for e in map(json.loads, open(f"{D}/possible_answer/BFCL_v4_{cat}.json"))}
    for q in qs:
        truth = ans[q["id"]]
        gold = []
        for call in truth:
            (name, params), = call.items()
            gold.append({name: {p: first(vs) for p, vs in params.items() if first(vs) is not None}})
        variants = {"gold": gold if "parallel" not in cat else list(reversed(gold))}
        wrong = copy.deepcopy(gold)
        (n0, a0), = wrong[0].items()
        if a0:
            k = sorted(a0)[0]; a0[k] = changed(a0[k])
        else:
            a0["unexpected_x"] = 1
        variants["value"] = wrong
        fewer = copy.deepcopy(gold)
        (n1, a1), = fewer[0].items()
        if a1: a1.pop(sorted(a1)[0])
        else: fewer = fewer[1:] or [{"no_such_function": {}}]
        variants["dropped"] = fewer
        for vname, output in variants.items():
            r = orig.ast_checker(q["function"], copy.deepcopy(output), truth, Language.PYTHON, cat, model)
            u = lambda s: s.replace(".", "_")
            item = {
                "id": q["id"],
                "tools": [{"name": u(f["name"]), "description": f["description"], "parameters": f["parameters"]} for f in q["function"]],
                "messages": [{"role": "user", "content": q["question"][0][0]["content"]}],
                "expect": {"type": "calls", "calls": [{"tool": u(next(iter(c))), "arguments": next(iter(c.values()))} for c in truth]},
            }
            text = "".join(f"[TOOL_CALLS]{u(next(iter(c)))}[ARGS]{json.dumps(next(iter(c.values())))}" for c in output)
            out.append({"case": f"{q['id']}:{vname}", "item": item, "text": text, "valid": bool(r["valid"]),
                        "errorType": None if r["valid"] else r["error_type"]})
for o in out:
    print(json.dumps(o, sort_keys=True, ensure_ascii=False))
