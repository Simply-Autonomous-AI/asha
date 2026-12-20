"""The preparer (docs/plans/archive/nonneural-3d-modeler.md R15, B13).

``python -I -B prepare.py <spec_path> <candidates_dir> <review_dir>``: for each
candidate folder holding an exported ``candidate.json`` (not the exporter's failure
record, R14) it runs the checker (R17) and
writes ``review/<member>.json`` — the checker's report, which the reviewer
reads and never changes — then renders exactly ``review/<member>/preview-1.png
… preview-4.png`` with the pack's rasterizer (B13): the 3MF's mesh, each part
decimated on its own for drawing only when the whole is over 100,000 triangles
(R17's tolerance doubling), each part in its 3MF colour; a ``bad_3mf`` candidate
gets its report and no previews. It writes ``review/summary.json``
``{look_at, candidates: [{member, ok, defects, score_hint}], all_ok, revise, next}`` — ``look_at`` every
drawn candidate's four preview paths as the reviewer names them (``/channel/build-<n>/review/<member>/preview-<k>.png``),
each report's defects
cut to 6 of at most 100 characters, the score hint 5 when the report is ok and
1 otherwise — and answers ``PREPARED <k>: <member> ok|<first defect>, …``. A candidates folder
holding no candidate is ``no_candidates: …``, exit 1, nothing written.

A ``review_dir`` that is not a build's ``…/build-<n>/review/`` is refused
(``invalid: review: …``, exit 1) before anything is written: only publish
writes the channel root (``folders.py``, R16).

numpy and PIL run here; manifold3d only loads when a mesh is over the drawing
cap (the image has it; the small candidates need none).
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check  # noqa: E402
import raster  # noqa: E402
import threemf  # noqa: E402
from folders import review_refusal  # noqa: E402

#: Over this triangle count the drawing mesh is decimated (B13); the 3MF keeps the full mesh.
DRAW_TRIANGLE_CAP = 100_000

#: summary.json's bounds (R15).
MAX_SUMMARY_BYTES = 4_000
MAX_DEFECTS = 6
MAX_DETAIL = 100


def _drawing_mesh(
    vertices: list[list[float]], triangles: list[list[int]], tolerance_mm: float, cap: int
) -> tuple[list[list[float]], list[list[int]]]:
    """One part's mesh decimated for drawing only, by R17's tolerance doubling, toward ``cap`` triangles."""
    import numpy as np

    import manifold3d

    # The wheel's ndarray caster takes owning arrays only: copy, float32/uint32 as its signature demands.
    mesh = manifold3d.Mesh(
        np.array(vertices, dtype=np.float32),
        np.array(triangles, dtype=np.uint32),
    )
    manifold = manifold3d.Manifold(mesh)
    t = 0.01
    simplified = manifold.simplify(t)
    while simplified.num_tri() > cap and t <= tolerance_mm / 4:
        t *= 2
        simplified = manifold.simplify(t)
    mesh = simplified.to_mesh()
    props = mesh.vert_properties
    out_vertices = [[float(p[0]), float(p[1]), float(p[2])] for p in props]
    out_triangles = [[int(a), int(b), int(c)] for a, b, c in mesh.tri_verts]
    return out_vertices, out_triangles


def _previews(folder: str, out_dir: str, spec: dict) -> None:
    """preview-1..4.png from the 3MF's meshes, each part in its 3MF colour (B13).

    Over ``DRAW_TRIANGLE_CAP`` in all, each part is decimated on its own toward its share of the cap, so every
    drawn triangle carries its own part's colour — a decimation of the merged mesh reorders the triangles and
    loses which part each came from.
    """
    import numpy as np
    from PIL import Image

    parts = threemf.read(os.path.join(folder, "model.3mf"))
    tolerance = float(spec["tolerance_mm"])
    total = sum(len(parts[name]["triangles"]) for name in parts)  # type: ignore[arg-type]
    vertices: list[list[float]] = []
    triangles: list[list[int]] = []
    colours: list[list[int]] = []
    for name in sorted(parts):
        record = parts[name]
        part_vertices: list[list[float]] = record["vertices"]  # type: ignore[assignment]
        part_triangles: list[list[int]] = record["triangles"]  # type: ignore[assignment]
        if total > DRAW_TRIANGLE_CAP:
            share = max(4, DRAW_TRIANGLE_CAP * len(part_triangles) // total)
            part_vertices, part_triangles = _drawing_mesh(part_vertices, part_triangles, tolerance, share)
        base = len(vertices)
        vertices.extend(part_vertices)
        colour = [int(str(record["colour"])[i : i + 2], 16) for i in (0, 2, 4)]
        for triangle in part_triangles:
            triangles.append([base + int(triangle[0]), base + int(triangle[1]), base + int(triangle[2])])
            colours.append(colour)
    images = raster.render(
        # Shaped (n, 3) even when empty: a candidate of no triangles still gets its four (blank) previews.
        np.asarray(vertices, dtype=np.float64).reshape(-1, 3),
        np.asarray(triangles, dtype=np.int64).reshape(-1, 3),
        np.asarray(colours, dtype=np.uint8).reshape(-1, 3),
    )
    os.makedirs(out_dir, exist_ok=True)
    for view, image in enumerate(images, start=1):
        Image.fromarray(image).save(os.path.join(out_dir, f"preview-{view}.png"))


def _export_failed(path: str) -> bool:
    """Whether ``candidate.json`` is the exporter's failure record (R14): the member's last run failed, so it has
    no candidate this round, whatever an earlier round left beside it. One that does not parse is a candidate,
    and the checker's ``candidate_json`` report says why it fails."""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            record = json.load(handle)
    except (OSError, ValueError):
        return False
    return isinstance(record, dict) and "failed" in record


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: python -I -B prepare.py <spec_path> <candidates_dir> <review_dir>", file=sys.stderr)
        return 2
    spec_path, candidates_dir, review_dir = argv
    refused = review_refusal(review_dir)
    if refused is not None:
        print(f"invalid: review: {refused}")
        return 1
    with open(spec_path, "r", encoding="utf-8") as handle:
        spec = json.load(handle)
    members = [
        name
        for name in sorted(os.listdir(candidates_dir))
        if os.path.isdir(os.path.join(candidates_dir, name))
        and os.path.isfile(os.path.join(candidates_dir, name, "candidate.json"))
        and not _export_failed(os.path.join(candidates_dir, name, "candidate.json"))
    ]
    # The protocol never prepares a build with no candidate (the designer replies when every modeler failed, R15):
    # a summary of none would carry a REVISE naming no member, so the call fails, writing nothing.
    if not members:
        print(f"no_candidates: {candidates_dir} holds no candidate folder with an exported candidate.json")
        return 1
    os.makedirs(review_dir, exist_ok=True)
    # The build number, from the review folder review_refusal has accepted (…/build-<n>/review).
    build = os.path.normpath(review_dir).split(os.sep)[-2]

    summary: list[dict[str, object]] = []
    drawn: list[str] = []
    for name in members:
        folder = os.path.join(candidates_dir, name)
        report = check.run(folder, spec)
        with open(os.path.join(review_dir, f"{name}.json"), "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=2)
            handle.write("\n")
        # An unreadable 3MF has no mesh to draw: its report's bad_3mf is the summary's REVISE, and the round goes on.
        if not any(defect["code"] == "bad_3mf" for defect in report["defects"]):
            _previews(folder, os.path.join(review_dir, name), spec)
            drawn.append(name)
        cut = [
            {"code": defect["code"], "detail": defect["detail"][:MAX_DETAIL]}
            for defect in report["defects"][:MAX_DEFECTS]
        ]
        summary.append(
            {
                "member": name,
                "ok": report["ok"],
                "defects": cut,
                "score_hint": 5 if report["ok"] else 1,
            }
        )

    # R15, amended 2026-10-26 (step 9's runs): the summary carries the decision the reviewer's rule reads —
    # all_ok, and the ready-made REVISE line naming every not-ok candidate — so the reviewer's choice is a
    # copy, never a quantifier over this list.
    all_ok = all(entry["ok"] for entry in summary)
    # R15's REVISE line: `<member>: <what to change>, …`, the members joined by ", ".
    revise = ", ".join(
        f"{entry['member']}: {(entry['defects'][0]['code'] if entry['defects'] else 'failed')}"
        for entry in summary
        if not entry["ok"]
    )
    # next carries the verdict line itself: the reviewer's REVISE is a copy off the summary, never a quantifier.
    next_line = "ACCEPT" if all_ok else f"REVISE: {revise}"
    # look_at, amended 2026-10-27 (D1's studio runs): the paths the reviewer's one look_at copies, every candidate's
    # four, so it never builds them member by member (qwen3-vl-8b looked at fixture-bad's alone in round 1); a
    # bad_3mf candidate has none, so it is left out rather than naming files look_at would refuse.
    look_at = [f"/channel/{build}/review/{member}/preview-{view}.png" for member in drawn for view in range(1, 5)]
    body = json.dumps(
        {"look_at": look_at, "candidates": summary, "all_ok": all_ok, "revise": revise, "next": next_line},
        separators=(",", ":"),
    )
    size = len(body.encode("utf-8"))
    if size > MAX_SUMMARY_BYTES:
        raise SystemExit(f"review/summary.json is {size} bytes, over {MAX_SUMMARY_BYTES}")
    with open(os.path.join(review_dir, "summary.json"), "w", encoding="utf-8") as handle:
        handle.write(body + "\n")

    states = ", ".join(
        f"{entry['member']} {'ok' if entry['ok'] else (entry['defects'][0]['code'] if entry['defects'] else 'failed')}"
        for entry in summary
    )
    print(f"PREPARED {len(summary)}: {states}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
