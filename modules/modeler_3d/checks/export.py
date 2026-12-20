"""The candidate exporter (docs/plans/archive/nonneural-3d-modeler.md R14, R17).

``python -I -B export.py <spec_path> <out_dir> <source>`` is ``csg_run``: it
writes ``source`` to ``build.py`` in the candidate folder as the record,
imports it, calls ``parts()`` — ``[(name, Manifold), …]``, one per spec part —
and writes ``model.3mf`` and ``model.step`` by R17, each part in its spec
colour and material. It refuses (exit 1, the code as stdout's last line, the
detail on stderr): a part whose ``Manifold.status()`` is not ``NoError``
(``not_manifold``), a part with no triangles (``part_empty``: two separate solids joined with ``^`` share nothing,
so the XOR erases both — ``+`` joins them), a candidate name not in the spec (``unknown_part``), a
name given to more than one part (``duplicate_part``: the checker would refuse
the file as ``bad_3mf``), a spec part with no candidate part
(``missing_part``), parts that do not make one solid (``parts_disconnected``), a part all but hidden inside
the parts before it (``part_buried``), a part whose surface is pinched — distinct vertices at one position
(``pinched_surface``) — a candidate over 500,000
triangles in all (``too_many_triangles``: counted on the source's parts, and again on the trimmed ones), parts the STEP decimation — each
toward its share of the 20,000-triangle cap, which holds for the whole file,
within ``tolerance_mm ÷ 4`` — cannot bring under it together
(``step_too_detailed``) and a written file over ``MAX_ATTACHMENT_BYTES``
(``file_too_large``); ``parts()`` returning anything but ``(name, Manifold)``
pairs is ``export_failed``. The 3MF keeps the full mesh; the STEP's is the
decimated one. Before any file is written the parts are put in the spec's order and each is trimmed by the parts
before it (``_trim``), so no two parts share volume — a multi-material file never holds two colours in one place
(R26(d)). The STEP is the spec's to ask for: when its ``formats`` leave
``step`` out, neither mode decimates, caps or writes ``model.step`` — the
checker reads the STEP, and its cap, only when ``formats`` names it, and
publish copies it only then — and ``candidate.json``'s ``step`` is ``"none"``
(code review R13-DESIGN-001). ``candidate.json`` ends the folder: ``{member,
model, files, materials, step, triangles}``. Once the folder exists, ``candidate.json`` is
first written as the failure record ``{member, failed: "export_failed"}``
(``_supersede``) and a refusal rewrites it with its code (``_fail``), so a run
that ends any way but success — the source's own ``sys.exit`` included —
supersedes an earlier round's candidate; only success overwrites the record.
The rest of the run — the spec, the source's import and ``parts()``, the
meshes, the decimation and the files — is bounded by the
exporter itself (``_bounded``): it runs in a forked process of its own process
group, and past ``RUN_BOUND_S`` (150 s, under the command's 180 s) the group is
killed and the record rewritten ``export_timeout`` (exit 1). The harness writes
nothing back from a call past the command's bound, and the call container's
copy of the folder starts empty, so without this bound a run that never ended
left the earlier round's candidate standing as this one's (code review
R14-DESIGN-001). A work process ended by a signal is ``export_failed``, the
signal named.
The source's own output — whatever it prints or writes to file descriptors 1
and 2 while it is imported and ``parts()`` runs — never reaches stdout, which
stays the exporter's own (the summary and the result line, at most 2,000
bytes, so the code stays the last line the model reads): its last bytes reach
stderr as one note of at most 1,000 bytes, before the refusal's detail, cut to
the 1,000 bytes left of the 2,000 (``_run_source``; code review
R11-RELIABILITY-008).

``python -I -B export.py <spec_path> <out_dir> <source>`` first refuses an
``out`` that is not a candidate folder
``…/build-<n>/candidates/<member>/`` (``invalid: out: <why>``, exit 1, nothing
written): a write path is the model's argument, and only publish writes the
channel root (``folders.py``, R16).

The manifold3d import is lazy: this script runs in the pack's
image, and a refusal that never reaches it must not depend on it.
"""

from __future__ import annotations

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import spec as spec_module  # noqa: E402
import step21  # noqa: E402
import threemf  # noqa: E402
from check import STEP_TRIANGLE_CAP  # noqa: E402
from folders import candidate_refusal  # noqa: E402

#: The candidate's triangle cap in all (R14): on the source's parts before the structural rules, and on the trimmed
#: parts the files hold.
TOO_MANY_TRIANGLES = 500_000

#: Where the mesh lands in candidate.json: the modelling library, as the record of what made it (R14).
CSG_MODEL = "manifold3d"

_STDOUT_LIMIT = 2_000
_STDERR_LIMIT = 2_000
#: The stderr note of the source's own output, header included, at most this many bytes; the refusal's detail has the
#: rest of ``_STDERR_LIMIT`` (R14).
_SOURCE_NOTE_LIMIT = 1_000
#: How long the exporter waits for the source's output to drain once ``parts()`` has returned: a process the source
#: started may hold the pipe open, and the wait is bounded.
_SOURCE_DRAIN_S = 5.0
#: The exporter's own bound on its work once the failure record is written (``_bounded``; code review R14-DESIGN-001):
#: 150 s, 30 s under ``csg_run``'s ``timeoutMs`` of 180 s. The command's bound runs from the
#: call's start, this one from the exporter's, so the margin holds everything else the call does within the 180 s:
#: before the exporter starts, the path checks, the container's creation, the copy-in (a spec of at most 6,000 bytes)
#: and the interpreter's start; after the bound, the kill, the record, the exit and
#: the copy-out and write-back of the folder (``build.py`` of at most 16,000 bytes, the record, and at most the model
#: files a killed run had begun). The harness writes nothing back from a call past its own bound, so a margin too thin
#: loses the record this bound exists to land. A module constant, not an argument or an environment variable: nothing
#: a call carries sets it (the unit tests set it on the imported module).
RUN_BOUND_S = 150.0
#: How long the exporter waits, once it has killed its work's process group, for the kill to be seen.
_REAP_S = 5.0

# The structural rules (R26(d), 2026-11-02): what the checker's file reading cannot see, and the exporter, the one
# writer of a candidate (R16), can — with the geometry kernel in hand.
#: Two pieces join when the gap between them is at most this, in mm: a face contact is a gap of 0, though
#: ``decompose()`` of a union keeps two face-touching solids as two pieces; the margin absorbs the rounding a rotate
#: and the fit's scale leave in a contact the source meant exactly.
JOIN_GAP_MM = 0.01
#: How far the join test searches, in mm: a little over ``JOIN_GAP_MM``, since ``min_gap`` returns its search length
#: itself when nothing is within it. A search costs work for every pair of the two pieces' triangles within its length
#: of each other, so one over the whole model costs, for a pair of pieces not in contact, work for every pair of their
#: triangles (about 28 s for two 32,768-triangle spheres in manifold3d 3.5.4, against 3 ms at 0.02 mm; the R26 code
#: review's R1-DESIGN-001). The gaps the refusal names start here too, the search doubled until it finds the gap —
#: under twice the gap — and bounded by the model's diagonal (``_gap_to``; the R26 code review's R2-DESIGN-001).
_JOIN_REACH_MM = 0.02
#: More pieces than this in all is refused before the pairwise gap search, which is quadratic in them.
MAX_PIECES = 200
#: The trim's slivers: a piece of a trimmed part under this volume, in mm³ — or under 1 % of the part, when that is
#: less, so a small part of its own is never one — is dropped: below what a printer lays.
SLIVER_MM3 = 0.5
#: A part with less than this share of its own volume outside every other part is buried.
BURIED_SHARE = 0.05
#: How many separate pieces a ``parts_disconnected`` detail names, nearest first after the farthest.
_NAMED_PIECES = 6


def _cut_bytes(text: str, limit: int, *, tail: bool = False) -> str:
    """``text`` cut to at most ``limit`` UTF-8 bytes, whole characters only: its head, or with ``tail`` its end."""
    encoded = text.encode("utf-8")
    if len(encoded) <= limit:
        return text
    kept = encoded[-limit:] if tail else encoded[:limit]
    return kept.decode("utf-8", "ignore")


def _refuse(code: str, detail: str) -> int:
    """Exit 1 with the code as stdout's last line and a detail on stderr, bounded to what the source's note left."""
    print(code)
    print(_cut_bytes(detail, _STDERR_LIMIT - _SOURCE_NOTE_LIMIT - 1), file=sys.stderr)
    return 1


def _source_note(kept: bytes, total: int) -> str:
    """The source's own output as one stderr note of at most ``_SOURCE_NOTE_LIMIT`` bytes: its last bytes, named."""
    if total == 0:
        return ""
    named = f"the source's own output, {total} bytes"
    text = kept.decode("utf-8", "replace")
    # The budget is the longer header's, so the note is within its bound whichever header it carries.
    body = _cut_bytes(text, _SOURCE_NOTE_LIMIT - len(f"{named}, its end:") - 2, tail=True)
    whole = total == len(kept) and body == text
    return f"{named}{':' if whole else ', its end:'}\n{body}"


def _run_source(call):
    """Runs ``call`` — the untrusted source's import and ``parts()`` — with file descriptors 1 and 2, and
    ``sys.stdout`` and ``sys.stderr`` over them, pointed into a pipe a thread drains, keeping only the last
    ``_SOURCE_NOTE_LIMIT`` bytes; then restores them. Returns ``(value, error, note)``: ``call``'s value, or the
    ``BaseException`` it raised (its ``sys.exit`` included), and the note of what it printed (``_source_note``)."""
    import threading

    read_fd, write_fd = os.pipe()
    kept = bytearray()
    total = [0]

    def drain() -> None:
        with os.fdopen(read_fd, "rb", buffering=0) as pipe:
            while True:
                chunk = pipe.read(65_536)
                if not chunk:
                    return
                total[0] += len(chunk)
                kept.extend(chunk)
                del kept[:-_SOURCE_NOTE_LIMIT]

    reader = threading.Thread(target=drain, name="source-output", daemon=True)
    reader.start()
    out, err = sys.stdout, sys.stderr
    out.flush()
    err.flush()
    saved = (os.dup(1), os.dup(2))
    os.dup2(write_fd, 1)
    os.dup2(write_fd, 2)
    os.close(write_fd)
    value = None
    error: BaseException | None = None
    try:
        value = call()
    except BaseException as raised:  # noqa: BLE001 - the source is untrusted: its sys.exit is its candidate's failure too
        error = raised
    finally:
        try:
            out.flush()
            err.flush()
        finally:
            os.dup2(saved[0], 1)
            os.dup2(saved[1], 2)
            os.close(saved[0])
            os.close(saved[1])
            sys.stdout, sys.stderr = out, err
    reader.join(_SOURCE_DRAIN_S)
    return value, error, _source_note(bytes(kept), total[0])


def _supersede(out_dir: str) -> None:
    """Writes the failure record ``{member, failed: "export_failed"}`` as ``candidate.json`` before any fallible
    step: a run that ends any way but the success path — a refusal, a traceback, the source's own ``sys.exit``, a
    run past the exporter's bound (``_bounded``, which rewrites it ``export_timeout``) — leaves no earlier round's
    candidate standing as this one's. The success path overwrites it last."""
    _record(out_dir, "export_failed")


def _record(out_dir: str, code: str) -> None:
    record = {"member": os.path.basename(os.path.normpath(out_dir)), "failed": code}
    with open(os.path.join(out_dir, "candidate.json"), "w", encoding="utf-8") as handle:
        json.dump(record, handle, indent=2)
        handle.write("\n")


def _fail(out_dir: str, code: str, detail: str) -> int:
    """A refusal once the candidate folder exists: ``candidate.json`` becomes the failure record
    ``{member, failed: <code>}`` before the refusal is printed. The harness copies a write path back whatever the
    exit code, file by file, so an earlier round's model files stay beside this run's ``build.py``; the record is
    what supersedes them — the checker refuses a folder holding it (``candidate_json``), and the preparer skips it
    as no candidate (R14: a failed conversion is a FAILED candidate, never a partial one)."""
    _record(out_dir, code)
    return _refuse(code, detail)


def _bounded(out_dir: str, work) -> int:
    """Runs ``work`` — the rest of the run once the failure record is written — in a forked process, the leader of
    its own process group, and waits ``RUN_BOUND_S`` for it. Past the bound the group is killed — the work and any
    process the source started in it — and ``candidate.json`` rewritten as the failure record ``export_timeout``
    (exit 1), so the harness, which writes the folder back only from a call within the command's bound, carries the
    record that supersedes an earlier round's candidate (code review R14-DESIGN-001). A watchdog thread or a
    ``SIGALRM`` handler would not do: the thread needs the interpreter's lock and the handler runs only between
    bytecodes, and a long ``manifold3d`` boolean, one C call, can hold off both. The work's
    exit code is the exporter's, its stdout and stderr the exporter's own descriptors; a work process ended by a
    signal is ``export_failed``, the signal named.

    The work's group is set by one call, the parent's, and the work does not begin until it is made: the shell idiom
    of both processes calling ``setpgid`` for the child races on macOS, where one of the two calls fails with EPERM
    about once in a thousand forks (more under load), which ended the run 1 with a traceback and no candidate. The
    work waits on a pipe whose write end the parent closes once the group is set (or dies without closing: the end of
    file comes either way), so nothing the source starts can be outside the group the bound kills."""
    import signal
    import threading

    sys.stdout.flush()
    sys.stderr.flush()
    grouped_r, grouped_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        code = 1
        try:
            os.close(grouped_w)
            os.read(grouped_r, 1)  # end of file only: the parent has set this process's group
            os.close(grouped_r)
            code = work()
        except BaseException:  # noqa: BLE001 - the work's own traceback, as an unforked run printed it, exit 1
            import traceback

            traceback.print_exc()
        finally:
            try:
                sys.stdout.flush()
                sys.stderr.flush()
            finally:
                os._exit(code)
    os.close(grouped_r)
    try:
        os.setpgid(pid, pid)
    except ProcessLookupError:
        pass  # the work was killed from outside before it began: the wait below reaps it
    finally:
        os.close(grouped_w)
    status: list[int] = []
    waiter = threading.Thread(target=lambda: status.append(os.waitpid(pid, 0)[1]), name="export-work", daemon=True)
    waiter.start()
    waiter.join(RUN_BOUND_S)
    if waiter.is_alive():
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            waiter.join(_REAP_S)  # the work ended at the bound and was reaped: its own exit stands
        else:
            waiter.join(_REAP_S)
            return _fail(out_dir, "export_timeout", f"the export ran past its bound of {RUN_BOUND_S:g} s and was stopped")
    code = os.waitstatus_to_exitcode(status[0])
    if code < 0:
        named = {number.value: number.name for number in signal.Signals}
        return _fail(out_dir, "export_failed", f"the export ended by signal {named.get(-code, -code)}")
    return code


def _gap_text(gap: float) -> str:
    return f"{gap:.2f} mm" if gap < 0.1 else f"{gap:.1f} mm"


def _buried(made: list[tuple[str, object]]) -> str | None:
    """Why a part is hidden, or None (R26(d)): a part with under ``BURIED_SHARE`` of its own volume outside the union
    of every other part — measured against all of them, so the order the parts are listed in never decides it (an
    eye listed before the head that encloses it is buried as surely as one listed after)."""
    from manifold3d import Manifold, OpType

    for k, (name, part) in enumerate(made):
        others = [other for j, (_other_name, other) in enumerate(made) if j != k]
        whole = part.volume()
        outside = (part - Manifold.batch_boolean(others, OpType.Add)).volume() if others else whole
        share = outside / whole if whole > 0 else 0.0
        if share < BURIED_SHARE:
            covers = [other_name for j, (other_name, other) in enumerate(made) if j != k and (other ^ part).volume() > 0]
            return (
                f"part {name}: {share * 100:.1f} % of it lies outside {', '.join(covers)}, under "
                f"{BURIED_SHARE * 100:g} % — it is hidden inside {'it' if len(covers) == 1 else 'them'}; move it out or "
                "make it larger"
            )
    return None


def _trim(made: list[tuple[str, object]]) -> tuple[list[tuple[str, object]], str | None]:
    """Each part, in the given (the spec's) order, minus the union of the parts before it, so no two share volume
    (R26(d)); a piece of a trimmed part under min(``SLIVER_MM3``, 1 % of the part) is a sliver of the cut and is cut
    away from it. Only a piece of positive volume is a sliver: ``decompose()`` gives a sealed cavity's wall as a piece
    of its own of negative volume, and the part is never recomposed from its pieces (``Manifold.compose`` of the outer
    and the cavity's wall loses the cavity, 2026-11-04), so a hollow part keeps its cavity (the R26 code review's
    R2-DESIGN-003). Returns the trimmed parts, and why one was left with nothing — the parts before it covering all
    but slivers of it — or None."""
    from manifold3d import Manifold, OpType

    trimmed: list[tuple[str, object]] = []
    before = None
    for name, part in made:
        whole = part.volume()
        cut = part if before is None else part - before
        floor = min(SLIVER_MM3, whole * 0.01)
        solids = [piece for piece in cut.decompose() if piece.volume() > 0]
        slivers = [piece for piece in solids if piece.volume() < floor]
        if len(slivers) == len(solids):
            return trimmed, (
                f"part {name}: the parts before it in the spec cover all of it but slivers under {floor:.2g} mm³ — "
                "move it out or make it larger"
            )
        trimmed.append((name, cut - Manifold.batch_boolean(slivers, OpType.Add) if slivers else cut))
        before = part if before is None else before + part
    return trimmed, None


def _inside(inner: tuple, outer: tuple) -> bool:
    """Whether the bounding box ``inner`` lies within ``outer`` (each ``(x0, y0, z0, x1, y1, z1)``)."""
    return all(outer[axis] <= inner[axis] and inner[axis + 3] <= outer[axis + 3] for axis in range(3))


def _solids(part) -> list:
    """The part's separate solids, each with its cavities. ``decompose()`` gives each solid's outer skin as a solid
    piece and each sealed cavity's wall as a piece of negative volume, so a piece loose in a cavity lies inside the
    outer skin, at a gap of 0 to it; each solid is instead the part within its outer skin, less any smaller solid's
    skin that lies in it (one nested in its cavity), so a piece in a cavity is apart from the shell around it by its
    gap to the cavity's wall (the R26 code review's R2-DESIGN-003). A part with no cavity is its pieces as they are."""
    from manifold3d import Manifold, OpType

    pieces = part.decompose()
    skins = [piece for piece in pieces if piece.volume() > 0]
    if len(skins) == len(pieces):
        return skins
    solids = []
    for skin in skins:
        box, volume = skin.bounding_box(), skin.volume()
        nested = [
            other for other in skins if other.volume() < volume and _inside(other.bounding_box(), box)
        ]
        solid = part ^ skin
        solids.append(solid - Manifold.batch_boolean(nested, OpType.Add) if nested else solid)
    return solids


def _gap_to(piece, body, diagonal: float) -> float:
    """``piece``'s gap to ``body``: searched from ``_JOIN_REACH_MM``, the search doubled while ``min_gap`` finds
    nothing within it, up to ``diagonal`` (the model's, which no gap exceeds) — so the last search is under twice the
    gap, and its cost grows with the triangles within twice the gap, never the whole model's (the R26 code review's
    R2-DESIGN-001)."""
    reach = _JOIN_REACH_MM
    gap = piece.min_gap(body, reach)
    while gap >= reach and reach < diagonal:
        reach = min(reach * 2, diagonal)
        gap = piece.min_gap(body, reach)
    return gap


def _disconnected(made: list[tuple[str, object]]) -> str | None:
    """Why the parts, as exported (trimmed), do not make one solid, or None when they do (R26(d)). Every part's
    solids (``_solids``: its pieces, each with its cavities) are joined when the gap between them, searched only to
    ``_JOIN_REACH_MM``, is at most ``JOIN_GAP_MM`` — trimmed parts never
    share volume, so a join is a contact, and ``decompose()`` of a union keeps two face-touching solids as two
    pieces; more than one group is refused, naming each piece apart from the group with the most volume (the first
    in the spec's order on a tie) by its part and its gap to that group (``_gap_to``), farthest first."""
    from manifold3d import Manifold

    pieces = [(name, piece) for name, part in made for piece in _solids(part)]
    if len(pieces) > MAX_PIECES:
        return (
            f"the model is {len(pieces)} separate pieces, over {MAX_PIECES}: every part must touch or overlap the "
            "part it attaches to"
        )
    parent = list(range(len(pieces)))

    def root(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in range(len(pieces)):
        for j in range(i + 1, len(pieces)):
            if root(i) != root(j) and pieces[i][1].min_gap(pieces[j][1], _JOIN_REACH_MM) <= JOIN_GAP_MM:
                parent[root(i)] = root(j)
    groups: dict[int, list[int]] = {}
    for i in range(len(pieces)):
        groups.setdefault(root(i), []).append(i)
    if len(groups) == 1:
        return None
    ordered = sorted(groups.values(), key=lambda group: (-sum(pieces[i][1].volume() for i in group), min(group)))
    main = ordered[0]
    body = Manifold.compose([pieces[i][1] for i in main])
    # The gaps the refusal names, once per piece apart, never per pair: each search doubled from the join's until it
    # finds the gap, bounded by the model's bounding box's diagonal (_gap_to).
    boxes = [piece.bounding_box() for _name, piece in pieces]
    diagonal = sum(
        (max(box[axis + 3] for box in boxes) - min(box[axis] for box in boxes)) ** 2 for axis in range(3)
    ) ** 0.5
    apart = sorted(
        ((pieces[i][0], _gap_to(pieces[i][1], body, diagonal)) for group in ordered[1:] for i in group),
        key=lambda named: (-named[1], named[0]),
    )
    listed = "; ".join(f"{name}: a piece {_gap_text(gap)} from the rest" for name, gap in apart[:_NAMED_PIECES])
    more = f"; and {len(apart) - _NAMED_PIECES} more" if len(apart) > _NAMED_PIECES else ""
    return (
        f"the model is {len(groups)} separate groups, not one solid — {listed}{more}. Every part must touch or "
        "overlap the part it attaches to"
    )


def _pinched(name: str, vertices: list[list[float]], triangles: list[list[int]]) -> str | None:
    """Why the part's surface is pinched, or None (R26(d)): two of the vertices its triangles use — after the mesh's
    own merge (``merge_from_vert`` → ``merge_to_vert``, ``_mesh_arrays``) — at exactly equal coordinates, the
    equality the 3MF writer merges by (``threemf._deduplicate``), which would make the part not watertight. Two
    causes are known (probed in the pinned wheel, 2026-11-02): ``smooth_out`` followed by ``refine`` folds a concave
    outline onto itself (34 vertices at 19 positions; ``smooth_out`` alone, ``refine`` alone, ``revolve``,
    ``sphere`` and booleans of overlapping solids gave none), and two surfaces meeting at only a point or an edge —
    the trim can leave that where parts graze."""
    used = sorted({index for triangle in triangles for index in triangle})
    positions = {(vertices[i][0], vertices[i][1], vertices[i][2]) for i in used}
    if len(positions) == len(used):
        return None
    return (
        f"part {name}: {len(used) - len(positions)} of its {len(used)} vertices share a position with another — the "
        "surface folds onto itself or meets another at only a point or an edge (smooth_out followed by refine folds "
        "a concave outline; parts that only graze each other leave such contacts): drop smooth_out, and make parts "
        "that meet overlap clearly"
    )


def _summary(lines: list[str]) -> None:
    """The part summary lines plus the result line, stdout bounded to 2,000 bytes (R14)."""
    out: list[str] = []
    used = 0
    for line in lines:
        if used + len(line) + 1 > _STDOUT_LIMIT - 1:
            break
        out.append(line)
        used += len(line) + 1
    print("\n".join(out))


def _mesh_arrays(mesh) -> tuple[list[list[float]], list[list[int]]]:
    """The mesh's vertices and triangles, from a MeshGL (``vert_properties``) or the older Mesh."""
    if hasattr(mesh, "vert_properties"):
        props = mesh.vert_properties
        vertices = [[float(p[0]), float(p[1]), float(p[2])] for p in props]
        # The mesh's own merge (a vertex split for its properties is one vertex): applied, so only a real fold
        # leaves two vertices at one position (``_pinched``).
        merged = dict(zip((int(i) for i in getattr(mesh, "merge_from_vert", ())), (int(i) for i in getattr(mesh, "merge_to_vert", ()))))
        triangles = [[merged.get(int(v), int(v)) for v in triangle] for triangle in mesh.tri_verts]
        return vertices, triangles
    verts = mesh.verts
    vertices = [[float(verts[i]), float(verts[i + 1]), float(verts[i + 2])] for i in range(0, len(verts), 3)]
    triangles = [[int(t[0]), int(t[1]), int(t[2])] for t in mesh.tris]
    return vertices, triangles


def _decimate_for_step(manifold, tolerance_mm: float, triangles: int, budget: int) -> tuple[object, int, bool]:
    """R17's decimation of one part: ``simplify(t)`` from t = 0.01, doubled while over ``budget`` and t ≤ tolerance ÷ 4.

    ``budget`` is the part's share of the STEP's cap, which holds for the whole file (the checker's (k)). Returns
    the decimated manifold, its triangle count and whether decimation happened; parts still over the cap together
    are the caller's ``step_too_detailed``.
    """
    if triangles <= budget:
        return manifold, triangles, False
    t = 0.01
    simplified = manifold.simplify(t)
    count = simplified.num_tri()
    while count > budget and t <= tolerance_mm / 4:
        t *= 2
        simplified = manifold.simplify(t)
        count = simplified.num_tri()
    return simplified, count, True


def _load_spec(spec_path: str) -> dict | str:
    """The spec at ``spec_path``, validated as ``spec_write`` validated it (R13), or why it does not load — read
    only after the failure record is written, so a spec that does not load supersedes an earlier candidate too."""
    try:
        with open(spec_path, "r", encoding="utf-8") as handle:
            return spec_module.validate(json.load(handle))
    except (OSError, ValueError) as error:
        return f"the spec does not load: {type(error).__name__}: {error}"


def _spec_parts(spec: dict) -> list[dict]:
    return spec["parts"]


def _write_candidate(
    out_dir: str,
    member: str,
    model: str,
    parts_3mf: list[threemf.Part],
    parts_step: list[threemf.Part] | None,
    step: str,
) -> int:
    """The model files — the STEP only when ``parts_step`` is given — then candidate.json; stdout's summary; the
    result line last."""
    try:
        threemf.write(os.path.join(out_dir, "model.3mf"), parts_3mf)
        if parts_step is not None:
            step21.write(os.path.join(out_dir, "model.step"), parts_step)
    except threemf.FileTooLarge as error:
        return _fail(out_dir, "file_too_large", str(error))
    triangles = sum(len(p.triangles) for p in parts_3mf)
    files = sorted(set(os.listdir(out_dir)) | {"candidate.json"})
    files = [name for name in files if os.path.isfile(os.path.join(out_dir, name)) or name == "candidate.json"]
    candidate = {
        "member": member,
        "model": model,
        "files": files,
        "materials": "multi",
        "step": step,
        "triangles": triangles,
    }
    with open(os.path.join(out_dir, "candidate.json"), "w", encoding="utf-8") as handle:
        json.dump(candidate, handle, indent=2)
        handle.write("\n")
    lines = [f"part {p.name}: {len(p.triangles)} triangles (3mf)" for p in parts_3mf]
    lines.append(f"exported: {out_dir}")
    _summary(lines)
    return 0


def _main_csg(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: python -I -B export.py <spec_path> <out_dir> <source>", file=sys.stderr)
        return 2
    spec_path, out_dir, source = argv
    refused = candidate_refusal(out_dir)
    if refused is not None:
        print(f"invalid: out: {refused}")
        return 1
    os.makedirs(out_dir, exist_ok=True)
    _supersede(out_dir)
    return _bounded(out_dir, lambda: _export_csg(spec_path, out_dir, source))


def _export_csg(spec_path: str, out_dir: str, source: str) -> int:
    """``csg_run``'s work once the failure record is written, run under the exporter's bound (``_bounded``)."""
    spec = _load_spec(spec_path)
    if isinstance(spec, str):
        return _fail(out_dir, "export_failed", spec)
    spec_parts = _spec_parts(spec)
    with open(os.path.join(out_dir, "build.py"), "w", encoding="utf-8") as handle:
        handle.write(source)

    import importlib.util

    module_spec = importlib.util.spec_from_file_location("asha_modeler_build", os.path.join(out_dir, "build.py"))
    assert module_spec is not None and module_spec.loader is not None
    build = importlib.util.module_from_spec(module_spec)
    loader = module_spec.loader

    def run_build():
        loader.exec_module(build)
        return build.parts()

    # The source's own output is held off stdout, bounded, and noted on stderr (R14; code review R11-RELIABILITY-008).
    made, error, note = _run_source(run_build)
    if note:
        print(note, file=sys.stderr)
    if error is not None:
        return _fail(out_dir, "export_failed", f"{type(error).__name__}: {error}")

    from manifold3d import Error, Manifold

    # parts()'s result is the untrusted source's too: its shape is checked before anything unpacks it.
    if not isinstance(made, (list, tuple)):
        return _fail(out_dir, "export_failed", f"parts() returned {type(made).__name__}, not a list of (name, Manifold) pairs")
    for item in made:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            return _fail(out_dir, "export_failed", f"parts() yielded a {type(item).__name__} item, not a (name, Manifold) pair")
    made = [(item[0], item[1]) for item in made]
    for name, manifold in made:
        if not isinstance(name, str) or not isinstance(manifold, Manifold):
            return _fail(
                out_dir, "export_failed", f"parts() yielded a ({type(name).__name__}, {type(manifold).__name__}) item"
            )
        status = manifold.status()
        if status != Error.NoError:
            # InvalidConstruction names no cause the model can act on, and three fix rounds repeated the same broken
            # nozzle (the R26 benchmark, 2026-11-02). Its usual cause, proved on the pinned wheel: a CrossSection
            # outline listed clockwise is empty (area 0), and extruding or revolving it gives InvalidConstruction.
            hint = (
                " — most often an m.CrossSection outline listed clockwise, which makes it empty (its .area() is 0)"
                " so its extrude or revolve builds nothing: list the points counter-clockwise, or reverse them"
                if status == Error.InvalidConstruction
                else ""
            )
            return _fail(out_dir, "not_manifold", f"part {name}: Manifold.status() is {status}{hint}")
        # An empty part is a brick's cause the 3MF reader could only report as `bad_3mf: pid 1 is not a colour group`
        # (a part with no triangles names its object's material group). Name it here: two separate solids combined
        # with `^` share nothing, so the XOR removes both (the butterfly run of 2026-11-02), and `+` joins them.
        if int(manifold.num_tri()) == 0:
            return _fail(
                out_dir,
                "part_empty",
                f"part {name} holds no triangles — an empty Manifold (separate solids joined with ^ share nothing, so the XOR erases both; join them with +)",
            )
    names = [name for name, _ in made]
    spec_names = [part["name"] for part in spec_parts]
    for name in names:
        if name not in spec_names:
            return _fail(out_dir, "unknown_part", f"part {name} is not a spec part")
    # One object per spec part, matched by name (the checker's (b)): a name given twice is a file the checker refuses
    # as bad_3mf, so it is refused here, naming it, before anything is written (code review R11-RELIABILITY-007).
    for name in dict.fromkeys(names):
        if names.count(name) > 1:
            return _fail(
                out_dir, "duplicate_part", f"part {name} is given {names.count(name)} times; each spec part is one Manifold"
            )
    for name in spec_names:
        if name not in names:
            return _fail(out_dir, "missing_part", f"spec part {name} has no candidate part")
    # The triangle cap first (the R26 code review's R1-DESIGN-001): the structural rules' booleans and gap searches
    # grow with the triangles, so a model over the cap is refused for its size, never run into the exporter's bound.
    total = sum(int(m.num_tri()) for _, m in made)
    if total > TOO_MANY_TRIANGLES:
        return _fail(out_dir, "too_many_triangles", f"the candidate holds {total} triangles, over {TOO_MANY_TRIANGLES}")
    # The structural rules (R26(d)): a hidden part, measured against all the others; then the trim, in the spec's
    # order; then one solid, on the parts as exported; each mesh's pinches as the files are built (below).
    by_name = dict(made)
    made = [(name, by_name[name]) for name in spec_names]
    buried = _buried(made)
    if buried is not None:
        return _fail(out_dir, "part_buried", buried)
    made, emptied = _trim(made)
    if emptied is not None:
        return _fail(out_dir, "part_buried", emptied)
    # The cap again on the parts as exported (R14; the R26 code review's R2-DESIGN-002): a cut adds the cutter's
    # surface to the part it cuts, so the trim can take a candidate under the cap over it.
    total = sum(int(m.num_tri()) for _, m in made)
    if total > TOO_MANY_TRIANGLES:
        return _fail(
            out_dir, "too_many_triangles", f"the candidate holds {total} triangles after the trim, over {TOO_MANY_TRIANGLES}"
        )
    disconnected = _disconnected(made)
    if disconnected is not None:
        return _fail(out_dir, "parts_disconnected", disconnected)

    tolerance = float(spec["tolerance_mm"])
    by_spec = {part["name"]: part for part in spec_parts}
    parts_3mf: list[threemf.Part] = []
    for name, manifold in made:
        vertices, triangles = _mesh_arrays(manifold.to_mesh())
        pinched = _pinched(name, vertices, triangles)
        if pinched is not None:
            return _fail(out_dir, "pinched_surface", pinched)
        part = by_spec[name]
        parts_3mf.append(threemf.Part(name, vertices, triangles, part["colour"][1:], part["material"]))
    member = os.path.basename(os.path.normpath(out_dir))
    # The STEP only when the spec asks for it (code review R13-DESIGN-001): the checker reads it, and its cap, only then.
    if "step" not in spec["formats"]:
        return _write_candidate(out_dir, member, CSG_MODEL, parts_3mf, None, "none")
    # The STEP's cap holds for the whole file (the checker's (k)): over it in all, each part is decimated toward
    # its share of the cap, and parts still over it together are refused here, never written for prepare to fail.
    whole = sum(len(p.triangles) for p in parts_3mf)
    parts_step: list[threemf.Part] = []
    decimated = False
    for (name, manifold), part_3mf in zip(made, parts_3mf):
        count = len(part_3mf.triangles)
        budget = count if whole <= STEP_TRIANGLE_CAP else max(4, STEP_TRIANGLE_CAP * count // whole)
        step_manifold, _step_count, was = _decimate_for_step(manifold, tolerance, count, budget)
        decimated = decimated or was
        step_vertices, step_triangles_list = _mesh_arrays(step_manifold.to_mesh())
        parts_step.append(threemf.Part(name, step_vertices, step_triangles_list, part_3mf.colour, part_3mf.material))
    step_whole = sum(len(p.triangles) for p in parts_step)
    if step_whole > STEP_TRIANGLE_CAP:
        return _fail(
            out_dir,
            "step_too_detailed",
            f"the STEP would hold {step_whole} triangles after decimation, over {STEP_TRIANGLE_CAP}",
        )
    step = "faceted-decimated" if decimated else "faceted"
    return _write_candidate(out_dir, member, CSG_MODEL, parts_3mf, parts_step, step)


def main(argv: list[str]) -> int:
    return _main_csg(argv)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
