"""The deterministic checker (docs/plans/archive/nonneural-3d-modeler.md R17, B11).

``python -I check.py <candidate_dir> <spec_path>`` prints the JSON report and
exits 0 when ``ok``, 1 otherwise; ``publish.py`` and ``prepare.py`` import
``run(candidate_dir, spec)`` and never shell out. Only the standard library and
this folder's own ``threemf`` and ``step21`` are imported — no model call, no
third-party package. Checks (a)–(k) run in order and each appends
``{code, detail}``; the geometry is pure Python: watertightness by a dict of
undirected edges → count (every count 2), winding by the directed-edge rule
(every directed edge once and its reverse once) and the signed tetrahedron sum
(positive), the bbox by min/max. Check (l) refuses parts that are not composed:
every part sharing the union's minimum corner (a pile at the origin) or two
parts with identical bounding boxes (R24(c), 2026-11-02). ``measures`` is
``{bbox_3mf, bbox_step, triangles, bytes: {file: n}}``.
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import step21  # noqa: E402
import threemf  # noqa: E402

MAX_ATTACHMENT_BYTES = threemf.MAX_ATTACHMENT_BYTES
#: The STEP's triangle cap (R17): a mesh over it is decimated by the exporter, refused by the checker.
STEP_TRIANGLE_CAP = 20_000


def _bbox_of(points: list[list[float]]) -> list[list[float]] | None:
    if not points:
        return None
    return [
        [min(p[0] for p in points), min(p[1] for p in points), min(p[2] for p in points)],
        [max(p[0] for p in points), max(p[1] for p in points), max(p[2] for p in points)],
    ]


def _extent(bbox: list[list[float]], axis: int) -> float:
    return bbox[1][axis] - bbox[0][axis]


def _signed_volume(vertices: list[list[float]], triangles: list[list[int]]) -> float:
    total = 0.0
    for a, b, c in triangles:
        p, q, r = vertices[a], vertices[b], vertices[c]
        total += (
            p[0] * (q[1] * r[2] - q[2] * r[1])
            - p[1] * (q[0] * r[2] - q[2] * r[0])
            + p[2] * (q[0] * r[1] - q[1] * r[0])
        ) / 6.0
    return total


def _edge_counts(triangles: list[list[int]]) -> tuple[dict[tuple[int, int], int], dict[tuple[int, int], int]]:
    undirected: dict[tuple[int, int], int] = {}
    directed: dict[tuple[int, int], int] = {}
    for a, b, c in triangles:
        for u, v in ((a, b), (b, c), (c, a)):
            key = (u, v) if u <= v else (v, u)
            undirected[key] = undirected.get(key, 0) + 1
            directed[(u, v)] = directed.get((u, v), 0) + 1
    return undirected, directed


def run(candidate_dir: str, spec: dict) -> dict:
    """The R17 report for one candidate folder against one validated spec."""
    defects: list[dict[str, str]] = []
    measures: dict = {"bbox_3mf": None, "bbox_step": None, "triangles": 0, "bytes": {}}
    tolerance = float(spec["tolerance_mm"])

    files = sorted(f for f in os.listdir(candidate_dir) if os.path.isfile(os.path.join(candidate_dir, f)))
    for name in files:
        measures["bytes"][name] = os.path.getsize(os.path.join(candidate_dir, name))

    # (a) model.3mf unzips and 3dmodel.model parses with both namespaces.
    parts: dict[str, dict] | None = None
    try:
        parts = threemf.read(os.path.join(candidate_dir, "model.3mf"))
    except Exception as error:  # any reader refusal is the candidate's defect, never the checker's crash
        defects.append({"code": "bad_3mf", "detail": str(error)})

    matched: list[str] = []
    if parts is not None:
        measures["triangles"] = sum(len(rec["triangles"]) for rec in parts.values())
        union: list[list[float]] | None = None
        for rec in parts.values():
            box = _bbox_of(rec["vertices"])
            if box is None:
                continue
            if union is None:
                union = [list(box[0]), list(box[1])]
                continue
            for axis in range(3):
                union[0][axis] = min(union[0][axis], box[0][axis])
                union[1][axis] = max(union[1][axis], box[1][axis])
        measures["bbox_3mf"] = union

        spec_names = [p["name"] for p in spec["parts"]]
        # (b) one object per spec part, matched by name, each with at least 4 triangles.
        for name in spec_names:
            if name not in parts:
                defects.append({"code": "missing_part", "detail": f"the spec's part {name} has no 3MF object"})
        for name in parts:
            if name not in spec_names:
                defects.append({"code": "unknown_part", "detail": f"the 3MF object {name} is not a spec part"})
        matched = [name for name in spec_names if name in parts]
        for name in matched:
            if len(parts[name]["triangles"]) < 4:
                defects.append(
                    {"code": "not_watertight", "detail": f"{name} holds {len(parts[name]['triangles'])} triangles, fewer than 4"}
                )

        # (c) each part's colour equals the spec's.
        for part in spec["parts"]:
            rec = parts.get(part["name"])
            if rec is not None and str(rec["colour"]).lower() != part["colour"][1:].lower():
                defects.append(
                    {
                        "code": "wrong_colour",
                        "detail": f"{part['name']} is #{rec['colour']}, the spec's is {part['colour']}",
                    }
                )

        # (d) watertight, consistently wound, positive signed volume.
        for name in matched:
            rec = parts[name]
            undirected, directed = _edge_counts(rec["triangles"])
            loose = {f"{u}-{v}": n for (u, v), n in undirected.items() if n != 2}
            if loose:
                worst = sorted(loose.items(), key=lambda kv: -kv[1])[:3]
                defects.append(
                    {"code": "not_watertight", "detail": f"{name}: {worst} — every undirected edge must be in exactly 2 triangles"}
                )
                continue
            reversed_missing = [
                (u, v) for (u, v), n in directed.items() if n != 1 or directed.get((v, u), 0) != 1
            ]
            volume = _signed_volume(rec["vertices"], rec["triangles"])
            if reversed_missing:
                u, v = sorted(reversed_missing)[:1][0]
                defects.append(
                    {
                        "code": "bad_winding",
                        "detail": f"{name}: the directed edge {u}->{v} is not matched by {v}->{u} exactly once",
                    }
                )
            elif volume <= 0:
                defects.append(
                    {"code": "bad_winding", "detail": f"{name}: the signed volume is {volume:.3f}, not positive"}
                )

        # (e) the union fits inside dims ± tolerance_mm on each axis, and reaches the box on at least one (a model
        # that fills none of it is a scrap in a big box). The rule was an exact match on every axis until 2026-11-02:
        # filling the box stretched a butterfly's thin wings and slender body to the spec's guessed 40 mm thickness —
        # the cone-shaped body of that day's run — so the model keeps its own proportions and the designer's wrapper
        # scales it uniformly to fit, which is what the spec-writer's "a box every part fits inside" promises.
        if union is not None:
            dims = [float(spec["dims"]["x"]), float(spec["dims"]["y"]), float(spec["dims"]["z"])]
            reaches = False
            for axis, dim in enumerate(dims):
                extent = _extent(union, axis)
                if extent > dim + tolerance:
                    defects.append(
                        {
                            "code": "bbox",
                            "detail": f"axis {'xyz'[axis]}: the bbox is {extent:.3f}, over the spec's {dim:.3f} + {tolerance}",
                        }
                    )
                    reaches = True  # over the box is not a scrap in it; the defect above is the report
                elif abs(extent - dim) <= tolerance:
                    reaches = True
            if not reaches:
                defects.append(
                    {
                        "code": "bbox",
                        "detail": f"no axis reaches the spec's dims {dims[0]:g} × {dims[1]:g} × {dims[2]:g} ± {tolerance}: the model is a scrap in a big box",
                    }
                )

        # (l) the parts are composed, not piled: every part sharing the union's minimum corner on all three axes
        # (the origin pile the fit wrapper scales into one block), or two parts with identical bounding boxes (the
        # same wing twice) — R24(c), 2026-11-02. At most one report per candidate, so each fixture fails with
        # exactly its code and no other.
        boxes = {name: _bbox_of(parts[name]["vertices"]) for name in matched}
        placed = {name: box for name, box in boxes.items() if box is not None}
        if len(placed) >= 2 and union is not None:
            low = union[0]
            piled = all(
                all(abs(box[0][axis] - low[axis]) <= 1e-6 for axis in range(3)) for box in placed.values()
            )
            twin: tuple[str, str] | None = None
            seen: dict[tuple[float, ...], str] = {}
            for name, box in placed.items():
                key = tuple(round(value, 6) for value in (box[0][0], box[0][1], box[0][2], box[1][0], box[1][1], box[1][2]))
                if key in seen:
                    twin = (seen[key], name)
                    break
                seen[key] = name
            if piled:
                defects.append(
                    {
                        "code": "parts_coincident",
                        "detail": f"every part starts at the union's minimum corner {low}: the parts are piled at "
                        "one corner instead of being placed relative to each other — a brick",
                    }
                )
            elif twin is not None:
                defects.append(
                    {
                        "code": "parts_coincident",
                        "detail": f"{twin[0]} and {twin[1]} have identical bounding boxes: the same part is placed twice",
                    }
                )

    # (f)–(g) the STEP checks, when the spec asks for the format.
    formats = spec.get("formats") or ["step", "3mf"]
    if "step" in formats:
        entities: dict[int, tuple[str, list]] | None = None
        try:
            entities = step21.parse(os.path.join(candidate_dir, "model.step"))
            # The walk reads the entities' arguments by position: a malformed one is the candidate's bad_step too.
            products = step21.products_of(entities)
            solids = step21.total_solids(entities)
        except Exception as error:  # any reader refusal is the candidate's defect, never the checker's crash
            defects.append({"code": "bad_step", "detail": str(error)})
            entities = None
        if entities is not None:
            total_triangles = sum(int(rec["triangles"]) for rec in products.values())
            # (f) each spec part's name is a PRODUCT with exactly one MANIFOLD_SOLID_BREP, and no other exists.
            for part in spec["parts"]:
                rec = products.get(part["name"])
                if rec is None:
                    defects.append({"code": "step_parts", "detail": f"no PRODUCT named {part['name']}"})
                elif rec["solids"] != 1:
                    defects.append(
                        {"code": "step_parts", "detail": f"{part['name']}'s chain reaches {rec['solids']} MANIFOLD_SOLID_BREPs"}
                    )
            if solids != len(spec["parts"]):
                defects.append(
                    {
                        "code": "step_parts",
                        "detail": f"the file holds {solids} MANIFOLD_SOLID_BREPs for {len(spec['parts'])} spec parts",
                    }
                )
            # (f) every EDGE_CURVE is referenced by exactly two ORIENTED_EDGEs of opposite orientation.
            for name, rec in products.items():
                for edge, flags in rec["edge_refs"].items():
                    if len(flags) != 2 or flags[0] == flags[1]:
                        defects.append(
                            {
                                "code": "step_open_shell",
                                "detail": f"{name}: EDGE_CURVE #{edge} is referenced {len(flags)} time(s), orientations {flags}",
                            }
                        )
            # (f) each solid's bbox agrees with its 3MF object's within tolerance.
            step_union: list[list[float]] | None = None
            for part in spec["parts"]:
                rec = products.get(part["name"])
                if rec is None:
                    continue
                box = _bbox_of(rec["points"])
                if box is None:
                    continue
                if step_union is None:
                    step_union = [list(box[0]), list(box[1])]
                else:
                    for axis in range(3):
                        step_union[0][axis] = min(step_union[0][axis], box[0][axis])
                        step_union[1][axis] = max(step_union[1][axis], box[1][axis])
                obj = (parts or {}).get(part["name"])
                if obj is not None:
                    obj_box = _bbox_of(obj["vertices"])
                    if obj_box is not None:
                        for axis in range(3):
                            if abs(box[0][axis] - obj_box[0][axis]) > tolerance or abs(
                                box[1][axis] - obj_box[1][axis]
                            ) > tolerance:
                                defects.append(
                                    {
                                        "code": "step_bbox",
                                        "detail": f"{part['name']}: axis {'xyz'[axis]} bbox {box[0][axis]:.3f}..{box[1][axis]:.3f}"
                                        f" against the 3MF's {obj_box[0][axis]:.3f}..{obj_box[1][axis]:.3f}",
                                    }
                                )
            measures["bbox_step"] = step_union
            # (g) each solid's COLOUR_RGB, each real × 255 rounded, equals the spec's bytes.
            for part in spec["parts"]:
                rec = products.get(part["name"])
                if rec is None:
                    continue  # the missing PRODUCT is step_parts' report, not a colour one
                if rec["colour"] is None:
                    defects.append(
                        {"code": "step_colour", "detail": f"{part['name']} has no COLOUR_RGB through its STYLED_ITEM"}
                    )
                    continue
                want = [int(part["colour"][i + 1 : i + 3], 16) for i in (0, 2, 4)]
                got = [round(float(v) * 255) for v in rec["colour"]]
                if got != want:
                    defects.append(
                        {
                            "code": "step_colour",
                            "detail": f"{part['name']}: COLOUR_RGB {got} against the spec's {want}",
                        }
                    )
            # (k) the STEP holds at most 20,000 triangles.
            if total_triangles > STEP_TRIANGLE_CAP:
                defects.append(
                    {"code": "step_too_detailed", "detail": f"the STEP holds {total_triangles} triangles, over {STEP_TRIANGLE_CAP}"}
                )

    # (h) candidate.json exists, names exactly the files present, its triangles equals the 3MF's count.
    candidate_json: dict | None = None
    candidate_path = os.path.join(candidate_dir, "candidate.json")
    if not os.path.isfile(candidate_path):
        defects.append({"code": "candidate_json", "detail": "no candidate.json"})
    else:
        try:
            with open(candidate_path, "r", encoding="utf-8") as handle:
                candidate_json = json.load(handle)
        except (OSError, ValueError) as error:
            defects.append({"code": "candidate_json", "detail": f"candidate.json does not parse: {error}"})
            candidate_json = None
        if candidate_json is not None and not isinstance(candidate_json, dict):
            defects.append({"code": "candidate_json", "detail": "candidate.json is not a JSON object"})
            candidate_json = None
        elif candidate_json is not None and candidate_json.get("failed") is not None:
            # The exporter's failure record (R14): the folder's model files are an earlier round's, never this one's.
            defects.append({"code": "candidate_json", "detail": f"the last export failed: {candidate_json['failed']}"})
            candidate_json = None
        elif candidate_json is not None:
            named = candidate_json.get("files")
            if not isinstance(named, list) or sorted(str(n) for n in named) != files:
                defects.append(
                    {
                        "code": "candidate_json",
                        "detail": f"files {named} is not exactly the folder's {files}",
                    }
                )
            if candidate_json.get("triangles") != measures["triangles"]:
                defects.append(
                    {
                        "code": "candidate_json",
                        "detail": f"triangles {candidate_json.get('triangles')} is not the 3MF's {measures['triangles']}",
                    }
                )

    # (i) a single-material candidate against a multi-colour or multi-material spec.
    if candidate_json is not None and candidate_json.get("materials") == "single":
        colours = {p["colour"] for p in spec["parts"]}
        materials = {p["material"] for p in spec["parts"]}
        if len(colours) > 1 or len(materials) > 1:
            defects.append(
                {
                    "code": "materials_single",
                    "detail": f"materials is single, but the spec has {len(colours)} colours and {len(materials)} materials",
                }
            )

    # (j) every file in the candidate folder is at most MAX_ATTACHMENT_BYTES.
    for name in files:
        if measures["bytes"][name] > MAX_ATTACHMENT_BYTES:
            defects.append(
                {
                    "code": "file_too_large",
                    "detail": f"{name} is {measures['bytes'][name]} bytes, over {MAX_ATTACHMENT_BYTES}",
                }
            )

    return {"ok": not defects, "defects": defects, "measures": measures}


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: python -I check.py <candidate_dir> <spec_path>", file=sys.stderr)
        return 2
    with open(argv[1], "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    report = run(argv[0], spec)
    print(json.dumps(report))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
