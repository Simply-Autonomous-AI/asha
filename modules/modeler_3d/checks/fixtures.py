"""The fixture writer (docs/plans/archive/nonneural-3d-modeler.md A13, B17).

``python -I fixtures.py [out_dir]`` writes the A13 fixture set: one folder per
defect code of R17 under ``<out_dir>``, each a candidate folder with its own
``spec.json``, plus ``good/`` — the perfect two-part cube that passes — and a
second folder for the rules that share a code: ``inside_out`` (bad_winding by
the signed volume) and ``candidate_files`` (candidate_json by its files). Each
defect fixture fails the checker with exactly its code and no other.
``composed/`` passes beside ``good/`` as a three-part object whose parts are
placed relative to each other, and ``parts_coincident``/``parts_identical``
are rule (l)'s two shapes (R24(c), 2026-11-02).

``python -I fixtures.py --candidate <build_dir> <out_dir> [case]`` is the
suite pack's ``fixture_run`` (B17): it reads ``<build_dir>/spec.json`` and
writes into ``out_dir`` — which must be ``<build_dir>/candidates/<member>/`` —
the known-good two-part coloured cube for ``case`` ``good``, a non-watertight
one for ``bad``, and with no ``case`` the structural choice of
``_candidate_mode``.

Standard library and this folder's own modules only.
"""

from __future__ import annotations

import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import step21  # noqa: E402
import threemf  # noqa: E402
from folders import build_refusal  # noqa: E402

CHECKS = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(CHECKS, "fixtures")

BODY = {"name": "body", "colour": "#ff0000", "material": "PLA", "description": "the lower cube"}
CAP = {"name": "cap", "colour": "#00ff00", "material": "PETG", "description": "the upper cube"}


def box(x0: float, y0: float, z0: float, sx: float, sy: float, sz: float) -> tuple[list[list[float]], list[list[int]]]:
    """An axis-aligned box with outward-wound triangles."""
    v = [
        [x0, y0, z0], [x0 + sx, y0, z0], [x0 + sx, y0 + sy, z0], [x0, y0 + sy, z0],
        [x0, y0, z0 + sz], [x0 + sx, y0, z0 + sz], [x0 + sx, y0 + sy, z0 + sz], [x0, y0 + sy, z0 + sz],
    ]
    t = [
        [0, 2, 1], [0, 3, 2],  # bottom (z-)
        [4, 5, 6], [4, 6, 7],  # top (z+)
        [0, 1, 5], [0, 5, 4],  # front (y-)
        [2, 3, 7], [2, 7, 6],  # back (y+)
        [1, 2, 6], [1, 6, 5],  # right (x+)
        [3, 0, 4], [3, 4, 7],  # left (x-)
    ]
    return v, t


def cube(x0: float, y0: float, z0: float, s: float) -> tuple[list[list[float]], list[list[int]]]:
    return box(x0, y0, z0, s, s, s)


def subdivided_cube(x0: float, y0: float, z0: float, s: float, n: int) -> tuple[list[list[float]], list[list[int]]]:
    """A cube with each face an n×n grid — 12·n² triangles, outward-wound, watertight.

    The faces' grids share their vertices (keyed by exact coordinates), so the
    edges along the cube's edges and corners are single edges both the 3MF's
    watertight count and the STEP's edge deduplication see.
    """
    vertices: list[list[float]] = []
    index: dict[tuple[float, float, float], int] = {}

    def vertex(p: list[float]) -> int:
        key = (p[0], p[1], p[2])
        at = index.get(key)
        if at is None:
            at = len(vertices)
            index[key] = at
            vertices.append([p[0], p[1], p[2]])
        return at

    triangles: list[list[int]] = []
    faces = [
        # (corner, du, dv, outward normal along)
        ([x0, y0, z0], [s, 0, 0], [0, s, 0], 2, False),     # bottom, normal -z
        ([x0, y0, z0 + s], [s, 0, 0], [0, s, 0], 2, True),  # top, +z
        ([x0, y0, z0], [s, 0, 0], [0, 0, s], 1, False),     # front, -y
        ([x0, y0 + s, z0], [s, 0, 0], [0, 0, s], 1, True),  # back, +y
        ([x0, y0, z0], [0, s, 0], [0, 0, s], 0, False),     # left, -x
        ([x0 + s, y0, z0], [0, s, 0], [0, 0, s], 0, True),  # right, +x
    ]
    for corner, du, dv, normal_axis, positive in faces:
        grid = [
            [
                vertex([
                    corner[0] + du[0] * i / n + dv[0] * j / n,
                    corner[1] + du[1] * i / n + dv[1] * j / n,
                    corner[2] + du[2] * i / n + dv[2] * j / n,
                ])
                for j in range(n + 1)
            ]
            for i in range(n + 1)
        ]
        for i in range(n):
            for j in range(n):
                a, b, c, d = grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]
                # Winding so the face normal points outward.
                if (normal_axis == 0 and positive) or (normal_axis == 1 and not positive) or (normal_axis == 2 and positive):
                    triangles.append([a, b, c])
                    triangles.append([a, c, d])
                else:
                    triangles.append([a, c, b])
                    triangles.append([a, d, c])
    return vertices, triangles


def parts_good() -> list[threemf.Part]:
    return [
        threemf.Part("body", *cube(0, 0, 0, 10), "ff0000", "PLA"),
        threemf.Part("cap", *cube(0, 0, 10, 10), "00ff00", "PETG"),
    ]


def parts_non_watertight() -> list[threemf.Part]:
    v, t = cube(0, 0, 0, 10)
    return [
        threemf.Part("body", v, t[:-1], "ff0000", "PLA"),
        threemf.Part("cap", *cube(0, 0, 10, 10), "00ff00", "PETG"),
    ]


TWO_PART_SPEC = {
    "name": "stacked cubes",
    "units": "mm",
    "dims": {"x": 10, "y": 10, "z": 20},
    "tolerance_mm": 0.5,
    "parts": [BODY, CAP],
    "formats": ["step", "3mf"],
    "engines": ["geometry"],
}


def _spec(**over) -> dict:
    spec = json.loads(json.dumps(TWO_PART_SPEC))
    spec.update(over)
    return spec


def _write_candidate(
    folder: str,
    parts: list[threemf.Part],
    spec: dict,
    *,
    with_step: bool = True,
    materials: str = "multi",
    triangles: int | None = None,
    extra_files: dict[str, bytes] | None = None,
    step_parts: list[threemf.Part] | None = None,
    step_transform=None,
) -> None:
    """One candidate folder: model.3mf (and model.step), spec.json, candidate.json naming every file."""
    os.makedirs(folder, exist_ok=True)
    threemf.write(os.path.join(folder, "model.3mf"), parts)
    if with_step:
        step21.write(os.path.join(folder, "model.step"), step_parts if step_parts is not None else parts)
    if extra_files:
        for name, blob in extra_files.items():
            with open(os.path.join(folder, name), "wb") as handle:
                handle.write(blob)
    with open(os.path.join(folder, "spec.json"), "w", encoding="utf-8") as handle:
        json.dump(spec, handle, indent=2)
        handle.write("\n")
    if triangles is None:
        triangles = sum(len(p.triangles) for p in parts)
    files = sorted(
        set(os.listdir(folder)) | {"candidate.json"}
    )
    files = [name for name in files if os.path.isfile(os.path.join(folder, name)) or name == "candidate.json"]
    candidate = {
        "member": "geometry",
        "model": "qwen3-8b-q4_k_m",
        "files": files,
        "materials": materials,
        "step": "faceted" if with_step else "none",
        "triangles": triangles,
    }
    with open(os.path.join(folder, "candidate.json"), "w", encoding="utf-8") as handle:
        json.dump(candidate, handle, indent=2)
        handle.write("\n")


def _repoint_one_oriented_edge(step_path: str) -> None:
    """The second ORIENTED_EDGE of the first loop repointed at the first's EDGE_CURVE: one open shell."""
    with open(step_path, "r", encoding="ascii") as handle:
        lines = handle.read().splitlines(keepends=True)
    oriented = [i for i, line in enumerate(lines) if "ORIENTED_EDGE" in line]
    second = re.search(r",#(\d+),\.", lines[oriented[1]])
    first = re.search(r",#(\d+),\.", lines[oriented[0]])
    assert second is not None and first is not None
    lines[oriented[1]] = lines[oriented[1]].replace(f",#{second.group(1)},", f",#{first.group(1)},")
    with open(step_path, "w", encoding="ascii") as handle:
        handle.write("".join(lines))


def _recolour_cap(step_path: str) -> None:
    with open(step_path, "r", encoding="ascii") as handle:
        text = handle.read()
    mutated = text.replace("COLOUR_RGB('',0.0,1.0,0.0)", "COLOUR_RGB('',0.0,1.0,0.4)", 1)
    assert mutated != text, "the cap's COLOUR_RGB line was not found"
    with open(step_path, "w", encoding="ascii") as handle:
        handle.write(mutated)


def _shift_body_z(parts: list[threemf.Part], dz: float) -> list[threemf.Part]:
    """The same parts with ``body``'s every vertex raised by ``dz`` — the whole solid, for step_bbox."""
    shifted: list[threemf.Part] = []
    for part in parts:
        if part.name == "body":
            shifted.append(
                threemf.Part(part.name, [[v[0], v[1], v[2] + dz] for v in part.vertices], part.triangles, part.colour, part.material)
            )
        else:
            shifted.append(part)
    return shifted


def _fixture_good(out: str) -> None:
    _write_candidate(os.path.join(out, "good"), parts_good(), _spec())


def _fixture_composed(out: str) -> None:
    # A composed candidate passes (R24(c)): a body between two wings, each in its own region, so no part shares the
    # union's minimum corner and no two bounding boxes are identical.
    spec = _spec(
        name="composed wings",
        dims={"x": 30, "y": 10, "z": 10},
        parts=[
            BODY,
            {"name": "left-wing", "colour": "#00ff00", "material": "PLA", "description": "the left wing"},
            {"name": "right-wing", "colour": "#0000ff", "material": "PLA", "description": "the right wing"},
        ],
    )
    parts = [
        threemf.Part("body", *cube(0, 0, 0, 10), "ff0000", "PLA"),
        threemf.Part("left-wing", *cube(-10, 0, 0, 10), "00ff00", "PLA"),
        threemf.Part("right-wing", *cube(10, 0, 0, 10), "0000ff", "PLA"),
    ]
    _write_candidate(os.path.join(out, "composed"), parts, spec)


def _fixture_parts_coincident(out: str) -> None:
    # Rule (l)'s brick (R24(c)): both parts pinned at the origin, so the fit wrapper's union is one 10 mm block —
    # the butterfly run's failure, refused before a reviewer sees it.
    spec = _spec(name="piled cubes", dims={"x": 10, "y": 10, "z": 10})
    parts = [
        threemf.Part("body", *cube(0, 0, 0, 10), "ff0000", "PLA"),
        threemf.Part("cap", *cube(0, 0, 0, 10), "00ff00", "PETG"),
    ]
    _write_candidate(os.path.join(out, "parts_coincident"), parts, spec)


def _fixture_parts_identical(out: str) -> None:
    # Rule (l)'s second shape (R24(c)): the same part placed twice. The body at the origin keeps the union's
    # minimum corner off the twins' boxes, so this is the identical-bbox report, not the brick's.
    spec = _spec(
        name="twin parts",
        dims={"x": 20, "y": 10, "z": 10},
        parts=[BODY, CAP, {"name": "extra", "colour": "#0000ff", "material": "PLA", "description": "a second cap"}],
    )
    parts = [
        threemf.Part("body", *cube(0, 0, 0, 10), "ff0000", "PLA"),
        threemf.Part("cap", *cube(10, 0, 0, 10), "00ff00", "PETG"),
        threemf.Part("extra", *cube(10, 0, 0, 10), "0000ff", "PLA"),
    ]
    _write_candidate(os.path.join(out, "parts_identical"), parts, spec)


def _fixture_bad_3mf(out: str) -> None:
    folder = os.path.join(out, "bad_3mf")
    _write_candidate(folder, parts_good(), _spec(), triangles=0)
    with open(os.path.join(folder, "model.3mf"), "wb") as handle:
        handle.write(b"not a zip package")


def _fixture_missing_part(out: str) -> None:
    # 3mf-only so the STEP checks stay out; dims of the one present part so the bbox stays in.
    spec = _spec(parts=[BODY, CAP], formats=["3mf"], dims={"x": 10, "y": 10, "z": 10})
    _write_candidate(os.path.join(out, "missing_part"), parts_good()[:1], spec, with_step=False)


def _fixture_unknown_part(out: str) -> None:
    spec = _spec(formats=["3mf"])
    extra = threemf.Part("extra", *cube(0, 0, 0, 5), "0000ff", "PLA")
    _write_candidate(os.path.join(out, "unknown_part"), parts_good() + [extra], spec, with_step=False)


def _fixture_wrong_colour(out: str) -> None:
    # The spec keeps the cap green; the candidate paints it blue (3mf-only, so the STEP stays out).
    spec = _spec(formats=["3mf"])
    parts = [threemf.Part("body", *cube(0, 0, 0, 10), "ff0000", "PLA"),
             threemf.Part("cap", *cube(0, 0, 10, 10), "0000ff", "PETG")]
    _write_candidate(os.path.join(out, "wrong_colour"), parts, spec, with_step=False)


def _fixture_not_watertight(out: str) -> None:
    spec = _spec(formats=["3mf"])
    _write_candidate(os.path.join(out, "not_watertight"), parts_non_watertight(), spec, with_step=False)


def _fixture_bad_winding(out: str) -> None:
    spec = _spec(formats=["3mf"])
    v, t = cube(0, 0, 0, 10)
    flipped = [list(t[0][::-1])] + [list(x) for x in t[1:]]
    parts = [threemf.Part("body", v, flipped, "ff0000", "PLA"),
             threemf.Part("cap", *cube(0, 0, 10, 10), "00ff00", "PETG")]
    _write_candidate(os.path.join(out, "bad_winding"), parts, spec, with_step=False)


def _fixture_inside_out(out: str) -> None:
    # R17 (d)'s volume rule alone: body's every triangle reversed, in the 3MF and the STEP alike — its edges still pair
    # once each way and its STEP shell stays closed, so only the signed volume, -1000, is wrong.
    v, t = cube(0, 0, 0, 10)
    parts = [threemf.Part("body", v, [list(x[::-1]) for x in t], "ff0000", "PLA"),
             threemf.Part("cap", *cube(0, 0, 10, 10), "00ff00", "PETG")]
    _write_candidate(os.path.join(out, "inside_out"), parts, _spec())


def _fixture_bbox(out: str) -> None:
    spec = _spec(formats=["3mf"])
    parts = [threemf.Part("body", *box(0, 0, 0, 12, 10, 10), "ff0000", "PLA"),
             threemf.Part("cap", *cube(0, 0, 10, 10), "00ff00", "PETG")]
    _write_candidate(os.path.join(out, "bbox"), parts, spec, with_step=False)


def _fixture_bad_step(out: str) -> None:
    folder = os.path.join(out, "bad_step")
    _write_candidate(folder, parts_good(), _spec())
    with open(os.path.join(folder, "model.step"), "w", encoding="ascii") as handle:
        handle.write("this file is not an ISO 10303-21 exchange\n")


def _fixture_step_parts(out: str) -> None:
    # One solid of two: the STEP holds only body's product (A13's own case).
    _write_candidate(
        os.path.join(out, "step_parts"), parts_good(), _spec(),
        step_parts=parts_good()[:1],
    )


def _fixture_step_open_shell(out: str) -> None:
    folder = os.path.join(out, "step_open_shell")
    _write_candidate(folder, parts_good(), _spec())
    _repoint_one_oriented_edge(os.path.join(folder, "model.step"))


def _fixture_step_bbox(out: str) -> None:
    _write_candidate(
        os.path.join(out, "step_bbox"), parts_good(), _spec(),
        step_parts=_shift_body_z(parts_good(), 0.9),
    )


def _fixture_step_colour(out: str) -> None:
    folder = os.path.join(out, "step_colour")
    _write_candidate(folder, parts_good(), _spec())
    _recolour_cap(os.path.join(folder, "model.step"))


def _fixture_candidate_json(out: str) -> None:
    _write_candidate(os.path.join(out, "candidate_json"), parts_good(), _spec(), triangles=99)


def _fixture_candidate_files(out: str) -> None:
    # R17 (h)'s files rule alone: the good candidate, its candidate.json's files leaving out the model.step beside it.
    folder = os.path.join(out, "candidate_files")
    _write_candidate(folder, parts_good(), _spec())
    path = os.path.join(folder, "candidate.json")
    with open(path, "r", encoding="utf-8") as handle:
        candidate = json.load(handle)
    candidate["files"].remove("model.step")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(candidate, handle, indent=2)
        handle.write("\n")


def _fixture_materials_single(out: str) -> None:
    _write_candidate(os.path.join(out, "materials_single"), parts_good(), _spec(), materials="single")


def _fixture_file_too_large(out: str) -> None:
    _write_candidate(
        os.path.join(out, "file_too_large"), parts_good(), _spec(),
        extra_files={"big.bin": b"x" * (threemf.MAX_ATTACHMENT_BYTES + 1)},
    )


def _fixture_step_too_detailed(out: str) -> None:
    # One part, 12·41² = 20,172 triangles — over the 20,000 cap — in both files (A13: 20,001-and-over).
    spec = _spec(
        parts=[BODY],
        dims={"x": 10, "y": 10, "z": 10},
        formats=["step", "3mf"],
    )
    vertices, triangles = subdivided_cube(0, 0, 0, 10, 41)
    parts = [threemf.Part("body", vertices, triangles, "ff0000", "PLA")]
    _write_candidate(os.path.join(out, "step_too_detailed"), parts, spec)


#: The A13 fixture set, in R17's order: the passing cube, then one folder per defect code, and one per rule sharing it.
FIXTURE_BUILDERS = [
    ("good", _fixture_good),
    ("composed", _fixture_composed),
    ("bad_3mf", _fixture_bad_3mf),
    ("missing_part", _fixture_missing_part),
    ("unknown_part", _fixture_unknown_part),
    ("wrong_colour", _fixture_wrong_colour),
    ("not_watertight", _fixture_not_watertight),
    ("bad_winding", _fixture_bad_winding),
    ("inside_out", _fixture_inside_out),
    ("bbox", _fixture_bbox),
    ("bad_step", _fixture_bad_step),
    ("step_parts", _fixture_step_parts),
    ("step_open_shell", _fixture_step_open_shell),
    ("step_bbox", _fixture_step_bbox),
    ("step_colour", _fixture_step_colour),
    ("candidate_json", _fixture_candidate_json),
    ("candidate_files", _fixture_candidate_files),
    ("materials_single", _fixture_materials_single),
    ("file_too_large", _fixture_file_too_large),
    ("step_too_detailed", _fixture_step_too_detailed),
    ("parts_coincident", _fixture_parts_coincident),
    ("parts_identical", _fixture_parts_identical),
]

#: The expected codes per fixture folder: ``good`` passes, each defect folder fails with exactly its code.
EXPECTED: dict[str, list[str]] = {
    "good": [],
    "composed": [],
    "bad_3mf": ["bad_3mf"],
    "missing_part": ["missing_part"],
    "unknown_part": ["unknown_part"],
    "wrong_colour": ["wrong_colour"],
    "not_watertight": ["not_watertight"],
    "bad_winding": ["bad_winding"],
    "inside_out": ["bad_winding"],
    "bbox": ["bbox"],
    "bad_step": ["bad_step"],
    "step_parts": ["step_parts"],
    "step_open_shell": ["step_open_shell"],
    "step_bbox": ["step_bbox"],
    "step_colour": ["step_colour"],
    "candidate_json": ["candidate_json"],
    "candidate_files": ["candidate_json"],
    "materials_single": ["materials_single"],
    "file_too_large": ["file_too_large"],
    "step_too_detailed": ["step_too_detailed"],
    "parts_coincident": ["parts_coincident"],
    "parts_identical": ["parts_coincident"],
}


def write_fixtures(out: str = FIXTURES) -> None:
    for name, build in FIXTURE_BUILDERS:
        build(out)


#: A spec whose name starts with this fails the structural call (B17): the suite's fails-twice scenario is a real
#: failed command, so the modeler's ``FAILED: <stdout's last line>`` answer is its own, never a canned line.
FAIL_PREFIX = "fail: "


def _candidate_mode(build: str, out: str, case: str | None) -> int:
    """B17's ``fixture_run``: the known-good two-part cube, or the non-watertight one, into ``out``.

    ``build`` is the build folder ``/channel/build-<n>/``, a recursive read path: the plugin runner copies into the
    call's container only its read paths' contents and an empty directory for each write path, so the build's
    ``spec.json`` and — from round 2 on — its ``review/`` reach the call through it, and nothing else of the channel
    does. With ``case`` omitted (amended 2026-10-26, step 9's runs: the model's conditional read was the one step its
    model could not follow) the case is structural: good when the build's review already holds this candidate's
    report, ``<build>/review/<member>.json`` (``<member>`` the out folder's name) — the seeded defect is fixed from
    round 2 on — and bad when it does not; and a spec named ``fail: …`` fails the call (exit 1, its code as stdout's one
    line, nothing written). A case given is written as given.
    """
    folder = os.path.normpath(out)
    refused = build_refusal(build)
    if refused is not None:
        print(f"invalid: build: {refused}")
        return 1
    if os.path.dirname(folder) != os.path.join(os.path.normpath(build), "candidates"):
        print(f"invalid: out: {folder} is not a folder of {os.path.normpath(build)}/candidates/")
        return 1
    member = os.path.basename(folder)
    with open(os.path.join(build, "spec.json"), "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    if case is None:
        name = str(spec.get("name", ""))
        if name.startswith(FAIL_PREFIX):
            print("fixture_failed: the spec's name asks for a failure")
            return 1
        if name.startswith("rounds"):
            case = "bad"
        else:
            case = "good" if os.path.isfile(os.path.join(build, "review", f"{member}.json")) else "bad"
    parts = parts_good() if case == "good" else parts_non_watertight()
    _write_candidate(out, parts, spec)
    print(f"fixture candidate written: {folder} (case {case})")
    return 0


def main(argv: list[str]) -> int:
    if argv and argv[0] == "--candidate":
        if len(argv) not in (3, 4):
            print("usage: python -I fixtures.py --candidate <build_dir> <out_dir> [case]", file=sys.stderr)
            return 2
        case = argv[3] if len(argv) == 4 else None
        if case is not None and case not in ("good", "bad"):
            print(f"invalid: case: {argv[3]} is neither good nor bad", file=sys.stderr)
            return 1
        return _candidate_mode(argv[1], argv[2], case)
    write_fixtures(argv[0] if argv else FIXTURES)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
