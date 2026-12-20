"""The faceted AP214 STEP writer and its Part-21 reader (docs/plans/archive/nonneural-3d-modeler.md R17, B11).

The writer (``write``) emits an ISO 10303-21 file, schema ``AUTOMOTIVE_DESIGN``
(AP214), holding per part: a ``PRODUCT`` (its ``name`` the part's) →
``PRODUCT_DEFINITION_FORMATION`` → ``PRODUCT_DEFINITION`` →
``PRODUCT_DEFINITION_SHAPE`` → ``SHAPE_DEFINITION_REPRESENTATION`` → one
``ADVANCED_BREP_SHAPE_REPRESENTATION`` whose items hold exactly one
``MANIFOLD_SOLID_BREP`` over one ``CLOSED_SHELL`` of one planar
``ADVANCED_FACE`` per triangle — a ``PLANE`` on an ``AXIS2_PLACEMENT_3D``, a
``FACE_OUTER_BOUND`` over an ``EDGE_LOOP`` of three ``ORIENTED_EDGE``s, each
over an ``EDGE_CURVE`` shared by its two faces (a ``LINE`` with a ``VECTOR``
and ``DIRECTION`` between two ``VERTEX_POINT``s), vertices and edges
deduplicated — and, in one
``MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION``, a ``STYLED_ITEM``
whose item is that ``MANIFOLD_SOLID_BREP`` →
``PRESENTATION_STYLE_ASSIGNMENT`` → ``SURFACE_STYLE_USAGE`` (``.BOTH.``) →
``SURFACE_SIDE_STYLE`` → ``SURFACE_STYLE_FILL_AREA`` → ``FILL_AREA_STYLE`` →
``FILL_AREA_STYLE_COLOUR`` → ``COLOUR_RGB`` whose three reals are the colour's
bytes ÷ 255. Vertices and edges are deduplicated per part; an undirected edge
is one ``EDGE_CURVE``, first-seen direction stored, referenced by its two faces
through ``ORIENTED_EDGE``s of opposite orientation.

The reader is the checker's (B11): a tokenizer that strips comments, splits on
``;`` outside quotes, parses ``#n=NAME(args)`` and the complex-entity form
``#n=(A(…) B(…))`` into nested values (references as ``Ref``), and resolves
``#n`` references on demand. ``read(path)`` returns
``{product_name: {"points", "edge_refs", "colour", "solids", "triangles"}}``.
"""

from __future__ import annotations

import math
import os
import re

from threemf import FileTooLarge, MAX_ATTACHMENT_BYTES

SCHEMA = "AUTOMOTIVE_DESIGN"


class Ref(int):
    """A Part-21 entity reference ``#n``; an ``int`` the resolver turns into ``(type, args)``."""


def _num(value: float) -> str:
    """A Part-21 real: always a decimal point, the shortest digits the checker's tolerance needs."""
    text = f"{value:.6f}".rstrip("0")
    if text.endswith("."):
        text += "0"
    if text in ("-0.0", ".0", "-.0"):
        text = "0.0"
    return text


def _unit(v: list[float]) -> list[float]:
    length = (v[0] ** 2 + v[1] ** 2 + v[2] ** 2) ** 0.5
    if length == 0:
        return [0.0, 0.0, 0.0]
    return [v[0] / length, v[1] / length, v[2] / length]


def _sub(a: list[float], b: list[float]) -> list[float]:
    return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]


def _dot(a: list[float], b: list[float]) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _cross(a: list[float], b: list[float]) -> list[float]:
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def _ref_direction(normal: list[float]) -> list[float]:
    """A unit direction perpendicular to ``normal``: the coordinate axis least aligned with it, orthogonalised."""
    axis = min(range(3), key=lambda i: abs(normal[i]))
    e = [0.0, 0.0, 0.0]
    e[axis] = 1.0
    return _unit(_sub(e, [normal[0] * _dot(e, normal), normal[1] * _dot(e, normal), normal[2] * _dot(e, normal)]))


class _Ids:
    """The DATA section's entity list: ``add`` appends and returns the new ``#n``."""

    def __init__(self) -> None:
        self.n = 0
        self.lines: list[str] = []

    def add(self, body: str) -> int:
        self.n += 1
        self.lines.append(f"#{self.n}={body};")
        return self.n


def write(path: str, parts: list) -> None:
    """Writes the AP214 faceted B-rep for ``parts`` (R17), refusing a file over ``MAX_ATTACHMENT_BYTES``.

    Each part carries ``name``, ``vertices``, ``triangles`` (outward-wound) and
    ``colour`` (``rrggbb``), as :class:`threemf.Part` does.
    """
    ids = _Ids()
    # The shared product and geometric contexts.
    app_context = ids.add("APPLICATION_CONTEXT('core data for automotive mechanical design processes')")
    ids.add(
        f"APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,"
        f"#{app_context})"
    )
    product_context = ids.add(f"PRODUCT_CONTEXT('',#{app_context},'mechanical')")
    definition_context = ids.add(f"PRODUCT_DEFINITION_CONTEXT('part definition',#{app_context},'design')")
    # The unit and uncertainty context, as the standard's complex entities.
    millimetre = ids.add("(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))")
    radian = ids.add("(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))")
    steradian = ids.add("(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())")
    uncertainty = ids.add(
        f"UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-06),#{millimetre},"
        f"'distance_accuracy_value','confidence limit')"
    )
    # One representation context for every shape representation, as AP214 has it (code review cr3, round 4): the
    # complex entity of a 3-space geometric context that carries the units and the uncertainty — its types in
    # alphabetical order, the plain REPRESENTATION_CONTEXT supplying the identifier and type every context needs.
    context = ids.add(
        f"(GEOMETRIC_REPRESENTATION_CONTEXT(3)"
        f"GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#{uncertainty}))"
        f"GLOBAL_UNIT_ASSIGNED_CONTEXT((#{millimetre},#{radian},#{steradian}))"
        f"REPRESENTATION_CONTEXT('','3D'))"
    )

    styled_items: list[int] = []
    for part in parts:
        colour = part.colour
        rgb = (
            int(colour[0:2], 16) / 255.0,
            int(colour[2:4], 16) / 255.0,
            int(colour[4:6], 16) / 255.0,
        )
        product = ids.add(f"PRODUCT('{_quote(part.name)}','{_quote(part.name)}','',(#{product_context}))")
        formation = ids.add(f"PRODUCT_DEFINITION_FORMATION('','',#{product})")
        definition = ids.add(f"PRODUCT_DEFINITION('design','',#{formation},#{definition_context})")
        shape = ids.add(f"PRODUCT_DEFINITION_SHAPE('','',#{definition})")

        # Vertices deduplicated by exact coordinates, edges by undirected pair (R17).
        vertex_index: dict[tuple[float, float, float], int] = {}
        points: dict[tuple[float, float, float], int] = {}
        edges: dict[tuple[int, int], int] = {}

        def vertex_of(i: int) -> int:
            key = (part.vertices[i][0], part.vertices[i][1], part.vertices[i][2])
            at = vertex_index.get(key)
            if at is None:
                at = points.get(key)
                if at is None:
                    p = part.vertices[i]
                    at = ids.add(f"CARTESIAN_POINT('',({_num(p[0])},{_num(p[1])},{_num(p[2])}))")
                    points[key] = at
                at = ids.add(f"VERTEX_POINT('',#{at})")
                vertex_index[key] = at
            return at

        def edge_of(a: int, b: int) -> tuple[int, bool]:
            """The undirected edge's ``EDGE_CURVE`` and whether ``(a, b)`` is its stored direction."""
            key = (a, b) if a <= b else (b, a)
            at = edges.get(key)
            forward = key == (a, b)
            if at is None:
                first, second = (a, b) if forward else (b, a)
                pa, pb = part.vertices[first], part.vertices[second]
                start = points.get((pa[0], pa[1], pa[2]))
                if start is None:
                    start = ids.add(f"CARTESIAN_POINT('',({_num(pa[0])},{_num(pa[1])},{_num(pa[2])}))")
                    points[(pa[0], pa[1], pa[2])] = start
                direction = _unit(_sub(pb, pa))
                length = sum((pb[i] - pa[i]) ** 2 for i in range(3)) ** 0.5
                dir_id = ids.add(f"DIRECTION('',({_num(direction[0])},{_num(direction[1])},{_num(direction[2])}))")
                vector = ids.add(f"VECTOR('',#{dir_id},{_num(length)})")
                line = ids.add(f"LINE('',#{start},#{vector})")
                at = ids.add(
                    f"EDGE_CURVE('',#{vertex_of(first)},#{vertex_of(second)},#{line},.T.)"
                )
                edges[key] = at
            return at, forward

        faces: list[int] = []
        for t in part.triangles:
            p0, p1, p2 = (part.vertices[t[0]], part.vertices[t[1]], part.vertices[t[2]])
            normal = _unit(_cross(_sub(p1, p0), _sub(p2, p0)))
            normal_id = ids.add(f"DIRECTION('',({_num(normal[0])},{_num(normal[1])},{_num(normal[2])}))")
            ref = _ref_direction(normal)
            ref_id = ids.add(f"DIRECTION('',({_num(ref[0])},{_num(ref[1])},{_num(ref[2])}))")
            origin = ids.add(f"CARTESIAN_POINT('',({_num(p0[0])},{_num(p0[1])},{_num(p0[2])}))")
            axis = ids.add(f"AXIS2_PLACEMENT_3D('',#{origin},#{normal_id},#{ref_id})")
            plane = ids.add(f"PLANE('',#{axis},.T.)")
            oriented = []
            for a, b in ((t[0], t[1]), (t[1], t[2]), (t[2], t[0])):
                curve, forward = edge_of(a, b)
                oriented.append(ids.add(f"ORIENTED_EDGE('',*,*,#{curve},.{('T' if forward else 'F')}.)"))
            loop = ids.add(f"EDGE_LOOP('',(#{oriented[0]},#{oriented[1]},#{oriented[2]}))")
            bound = ids.add(f"FACE_OUTER_BOUND('',#{loop},.T.)")
            face = ids.add(f"ADVANCED_FACE('',(#{bound}),#{plane},.T.)")
            faces.append(face)
        shell = ids.add(f"CLOSED_SHELL('',({','.join(f'#{f}' for f in faces)}))")
        solid = ids.add(f"MANIFOLD_SOLID_BREP('{_quote(part.name)}',#{shell})")
        absr = ids.add(
            f"ADVANCED_BREP_SHAPE_REPRESENTATION('{_quote(part.name)}',(#{solid}),"
            f"#{context})"
        )
        ids.add(f"SHAPE_DEFINITION_REPRESENTATION(#{shape},#{absr})")

        # The colour: one styled item per solid (R17).
        rgb_id = ids.add(f"COLOUR_RGB('',{_num(rgb[0])},{_num(rgb[1])},{_num(rgb[2])})")
        fill_colour = ids.add(f"FILL_AREA_STYLE_COLOUR('',#{rgb_id})")
        fill_area = ids.add(f"FILL_AREA_STYLE('',(#{fill_colour}))")
        fill_usage = ids.add(f"SURFACE_STYLE_FILL_AREA(#{fill_area})")
        side_style = ids.add(f"SURFACE_SIDE_STYLE('',(#{fill_usage}))")
        style_usage = ids.add(f"SURFACE_STYLE_USAGE(.BOTH.,#{side_style})")
        assignment = ids.add(f"PRESENTATION_STYLE_ASSIGNMENT((#{style_usage}))")
        styled_items.append(ids.add(f"STYLED_ITEM('',(#{assignment}),#{solid})"))

    ids.add(
        f"MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',"
        f"({','.join(f'#{s}' for s in styled_items)}),#{context})"
    )

    header = (
        "ISO-10303-21;\n"
        "HEADER;\n"
        "FILE_DESCRIPTION(('modeler_3d candidate: faceted coloured solids'),'2;1');\n"
        "FILE_NAME('model.step','2026-01-01T00:00:00',(''),(''),'modeler_3d checks/step21.py','modeler_3d','');\n"
        f"FILE_SCHEMA(('{SCHEMA}'));\n"
        "ENDSEC;\n"
        "DATA;\n"
    )
    body = "\n".join(ids.lines) + "\n"
    with open(path, "w", encoding="ascii") as out:
        out.write(header + body + "ENDSEC;\nEND-ISO-10303-21;\n")
    size = os.path.getsize(path)
    if size > MAX_ATTACHMENT_BYTES:
        os.remove(path)
        raise FileTooLarge(path, size)


def _quote(text: str) -> str:
    return text.replace("'", "''")


# --- the Part-21 reader -----------------------------------------------------


def _strip_comments(text: str) -> str:
    return re.sub(r"/\*.*?\*/", "", text, flags=re.S)


def _statements(text: str) -> list[str]:
    """The file's statements: split on ``;`` outside single quotes."""
    out: list[str] = []
    buf: list[str] = []
    in_string = False
    i = 0
    while i < len(text):
        ch = text[i]
        if in_string:
            buf.append(ch)
            if ch == "'":
                if i + 1 < len(text) and text[i + 1] == "'":
                    buf.append("'")
                    i += 1
                else:
                    in_string = False
        elif ch == "'":
            in_string = True
            buf.append(ch)
        elif ch == ";":
            out.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


class _ArgParser:
    """One argument list's recursive-descent parser, over the statement's body."""

    def __init__(self, text: str):
        self.text = text
        self.at = 0

    def value(self):  # noqa: ANN202 - the value's type is the grammar's
        self._space()
        ch = self.text[self.at] if self.at < len(self.text) else ""
        if ch == "#":
            self.at += 1
            start = self.at
            while self.at < len(self.text) and self.text[self.at].isdigit():
                self.at += 1
            return Ref(int(self.text[start : self.at]))
        if ch == "'":
            self.at += 1
            out: list[str] = []
            while self.at < len(self.text):
                if self.text[self.at] == "'":
                    if self.at + 1 < len(self.text) and self.text[self.at + 1] == "'":
                        out.append("'")
                        self.at += 2
                        continue
                    self.at += 1
                    return "".join(out)
                out.append(self.text[self.at])
                self.at += 1
            raise ValueError("an unterminated string")
        if ch == "(":
            self.at += 1
            items = []
            for _ in range(10 ** 9):
                self._space()
                if self.at < len(self.text) and self.text[self.at] == ")":
                    self.at += 1
                    return items
                items.append(self.value())
                self._space()
                if self.at < len(self.text) and self.text[self.at] == ",":
                    self.at += 1
        if ch == ".":
            end = self.text.index(".", self.at + 1)
            token = self.text[self.at + 1 : end]
            self.at = end + 1
            if token in ("T", "F"):
                return token == "T"
            return f".{token}."
        if ch == "*":
            self.at += 1
            return None
        if ch == "$":
            self.at += 1
            return None
        # A keyword: NAME(args) — a typed value — or a bare number.
        match = re.match(r"[A-Za-z_][A-Za-z0-9_]*", self.text[self.at :])
        if match and self.text[self.at + match.end() : self.at + match.end() + 1] == "(":
            name = match.group(0)
            self.at += match.end() + 1
            args = []
            for _ in range(10 ** 9):
                self._space()
                if self.at < len(self.text) and self.text[self.at] == ")":
                    self.at += 1
                    return (name, args)
                args.append(self.value())
                self._space()
                if self.at < len(self.text) and self.text[self.at] == ",":
                    self.at += 1
        number = re.match(r"[+-]?(?:\d+\.\d*(?:[Ee][+-]?\d+)?|\.\d+(?:[Ee][+-]?\d+)?|\d+[Ee][+-]?\d+)", self.text[self.at :])
        if number:
            self.at += number.end()
            return float(number.group(0))
        integer = re.match(r"[+-]?\d+", self.text[self.at :])
        if integer:
            self.at += integer.end()
            return int(integer.group(0))
        raise ValueError(f"cannot parse an argument at {self.text[self.at : self.at + 20]!r}")

    def _space(self) -> None:
        while self.at < len(self.text) and self.text[self.at] in " \t\r\n":
            self.at += 1


def _body_args(body: str) -> list:
    """One statement's argument list, or the complex entity's list of typed values."""
    body = body.strip()
    if body.startswith("("):
        # The complex entity form: (A(…) B(…)) — typed values back to back.
        parser = _ArgParser(body)
        values = []
        parser.at = 1
        while True:
            parser._space()
            if parser.at < len(parser.text) and parser.text[parser.at] == ")":
                break
            values.append(parser.value())
            parser._space()
            if parser.at < len(parser.text) and parser.text[parser.at] == ")":
                break
        return values
    parser = _ArgParser(body)
    parser.at = body.index("(") + 1
    args = []
    while True:
        parser._space()
        if parser.at < len(parser.text) and parser.text[parser.at] == ")":
            break
        args.append(parser.value())
        parser._space()
        if parser.at < len(parser.text) and parser.text[parser.at] == ",":
            parser.at += 1
    return args


def parse(path: str) -> dict[int, tuple[str, list]]:
    """The file's entities: ``{id: (TYPE, args)}``; a complex entity becomes ``(first, [typed values])``."""
    with open(path, "r", encoding="ascii") as handle:
        text = handle.read()
    data = text.split("DATA;", 1)[1].split("ENDSEC;", 1)[0]
    entities: dict[int, tuple[str, list]] = {}
    for statement in _statements(_strip_comments(data)):
        if not statement.startswith("#"):
            continue
        head, _, body = statement.partition("=")
        ident = int(head[1:])
        body = body.strip()
        if body.startswith("("):
            values = _body_args(body)
            first = values[0][0] if values and isinstance(values[0], tuple) else "COMPLEX"
            entities[ident] = (first, values)
        else:
            name = body.split("(", 1)[0].strip()
            entities[ident] = (name, _body_args(body))
    return entities


def resolve(entities: dict[int, tuple[str, list]], value):
    """A reference resolved on demand (B11): ``Ref`` → ``(type, args)``, anything else itself."""
    if isinstance(value, Ref):
        return entities.get(int(value))
    return value


def total_solids(entities: dict[int, tuple[str, list]]) -> int:
    """Every ``MANIFOLD_SOLID_BREP`` in the file, whether a product's chain reaches it or not."""
    return sum(1 for kind, _ in entities.values() if kind == "MANIFOLD_SOLID_BREP")


def _points_under(entities: dict[int, tuple[str, list]], root: int, seen: set[int], out: list[list[float]]) -> None:
    """Every ``CARTESIAN_POINT``'s coordinates reachable from ``root``, once each."""
    stack = [root]
    while stack:
        ident = stack.pop()
        if ident in seen:
            continue
        seen.add(ident)
        entity = entities.get(ident)
        if entity is None:
            continue
        kind, args = entity
        if kind == "CARTESIAN_POINT":
            coords = args[1] if len(args) > 1 else []
            out.append([float(coords[0]), float(coords[1]), float(coords[2])])
            continue
        for arg in args:
            if isinstance(arg, Ref):
                stack.append(int(arg))
            elif isinstance(arg, list):
                for item in arg:
                    if isinstance(item, Ref):
                        stack.append(int(item))
            elif isinstance(arg, tuple):
                for item in arg[1]:
                    if isinstance(item, Ref):
                        stack.append(int(item))


def _colour_of_solid(entities: dict[int, tuple[str, list]], solid: int) -> tuple[float, float, float] | None:
    """The ``COLOUR_RGB`` of the ``STYLED_ITEM`` whose item is ``solid``, walking the presentation chain."""
    for kind, args in entities.values():
        if kind != "STYLED_ITEM":
            continue
        item = args[2] if len(args) > 2 else None
        if not (isinstance(item, Ref) and int(item) == solid):
            continue
        styles = args[1] if len(args) > 1 else []
        for style in styles if isinstance(styles, list) else []:
            assignment = entities.get(int(style)) if isinstance(style, Ref) else None
            if assignment is None or assignment[0] != "PRESENTATION_STYLE_ASSIGNMENT":
                continue
            for usage in assignment[1][0] if assignment[1] else []:
                usage_entity = entities.get(int(usage)) if isinstance(usage, Ref) else None
                if usage_entity is None or usage_entity[0] != "SURFACE_STYLE_USAGE":
                    continue
                side = entities.get(int(usage_entity[1][1])) if isinstance(usage_entity[1][1], Ref) else None
                if side is None or side[0] != "SURFACE_SIDE_STYLE":
                    continue
                for fill in side[1][1] if len(side[1]) > 1 and isinstance(side[1][1], list) else []:
                    fill_entity = entities.get(int(fill)) if isinstance(fill, Ref) else None
                    if fill_entity is None or fill_entity[0] != "SURFACE_STYLE_FILL_AREA":
                        continue
                    area = entities.get(int(fill_entity[1][0])) if isinstance(fill_entity[1][0], Ref) else None
                    if area is None or area[0] != "FILL_AREA_STYLE":
                        continue
                    for colour in area[1][1] if len(area[1]) > 1 and isinstance(area[1][1], list) else []:
                        colour_entity = entities.get(int(colour)) if isinstance(colour, Ref) else None
                        if colour_entity is None or colour_entity[0] != "FILL_AREA_STYLE_COLOUR":
                            continue
                        rgb = entities.get(int(colour_entity[1][1])) if isinstance(colour_entity[1][1], Ref) else None
                        if rgb is not None and rgb[0] == "COLOUR_RGB":
                            return tuple(float(v) for v in rgb[1][1:4])
    return None


#: The fewest arguments each entity the reader walks must carry: the highest index it reads, plus one (B11).
#: A file whose entity has fewer is malformed — the checker's ``bad_step`` — never an ``IndexError``.
MIN_ARITY: dict[str, int] = {
    "PRODUCT": 1,
    "PRODUCT_DEFINITION": 3,
    "PRODUCT_DEFINITION_FORMATION": 3,
    "PRODUCT_DEFINITION_SHAPE": 3,
    "SHAPE_DEFINITION_REPRESENTATION": 2,
    "ADVANCED_BREP_SHAPE_REPRESENTATION": 2,
    "MANIFOLD_SOLID_BREP": 2,
    "CLOSED_SHELL": 2,
    "ADVANCED_FACE": 2,
    "FACE_OUTER_BOUND": 2,
    "EDGE_LOOP": 2,
    "ORIENTED_EDGE": 5,
    "CARTESIAN_POINT": 2,
    "PRESENTATION_STYLE_ASSIGNMENT": 1,
    "SURFACE_STYLE_USAGE": 2,
    "SURFACE_STYLE_FILL_AREA": 1,
    "FILL_AREA_STYLE_COLOUR": 2,
    "COLOUR_RGB": 4,
}


def _real(value: object) -> bool:
    """Whether ``value`` is a finite real as the parser reads one (a ``Ref`` is an int, so never)."""
    return isinstance(value, (int, float)) and not isinstance(value, (bool, Ref)) and math.isfinite(value)


def check_entities(entities: dict[int, tuple[str, list]]) -> None:
    """Raises ``ValueError`` naming the first entity (by id) the checker cannot measure as written: fewer
    arguments than ``MIN_ARITY`` asks, a ``CARTESIAN_POINT`` that is not three finite reals, or a
    ``COLOUR_RGB`` component that is not a real in 0..1 (the reader accepts ``1.E999``, which is inf)."""
    for ident in sorted(entities):
        kind, args = entities[ident]
        least = MIN_ARITY.get(kind)
        if least is not None and len(args) < least:
            raise ValueError(f"#{ident} {kind} has {len(args)} argument(s), fewer than {least}")
        if kind == "CARTESIAN_POINT":
            coords = args[1]
            if not isinstance(coords, list) or len(coords) != 3 or not all(_real(c) for c in coords):
                raise ValueError(f"#{ident} CARTESIAN_POINT is not three finite reals: {coords}")
        elif kind == "COLOUR_RGB":
            for component in args[1:4]:
                if not _real(component) or not 0.0 <= float(component) <= 1.0:
                    raise ValueError(f"#{ident} COLOUR_RGB has a component {component}, not a real in 0..1")


def products_of(entities: dict[int, tuple[str, list]]) -> dict[str, dict[str, object]]:
    """The B11 record: ``{product_name: {"points", "edge_refs", "colour", "solids", "triangles"}}``."""
    check_entities(entities)
    # PRODUCT_DEFINITION → PRODUCT_DEFINITION_FORMATION → PRODUCT, per chain.
    definition_of_product: dict[int, list[int]] = {}
    for ident, (kind, args) in entities.items():
        if kind != "PRODUCT_DEFINITION":
            continue
        formation = entities.get(int(args[2])) if isinstance(args[2], Ref) else None
        if formation is None or formation[0] != "PRODUCT_DEFINITION_FORMATION":
            continue
        product_ref = formation[1][2]
        if not isinstance(product_ref, Ref):
            continue
        definition_of_product.setdefault(int(product_ref), []).append(ident)

    out: dict[str, dict[str, object]] = {}
    for ident, (kind, args) in entities.items():
        if kind != "PRODUCT":
            continue
        name = str(args[0])
        definitions = definition_of_product.get(ident, [])
        solids = 0
        triangles = 0
        points: list[list[float]] = []
        edge_refs: dict[int, list[bool]] = {}
        colour: tuple[float, float, float] | None = None
        for definition in definitions:
            # PRODUCT_DEFINITION_SHAPE → SHAPE_DEFINITION_REPRESENTATION → the B-rep.
            for pds_id, (pds_kind, pds_args) in entities.items():
                if pds_kind != "PRODUCT_DEFINITION_SHAPE" or not (isinstance(pds_args[2], Ref) and int(pds_args[2]) == definition):
                    continue
                for sdr_id, (sdr_kind, sdr_args) in entities.items():
                    if sdr_kind != "SHAPE_DEFINITION_REPRESENTATION":
                        continue
                    if not (isinstance(sdr_args[0], Ref) and int(sdr_args[0]) == pds_id):
                        continue
                    rep = entities.get(int(sdr_args[1])) if isinstance(sdr_args[1], Ref) else None
                    if rep is None or rep[0] != "ADVANCED_BREP_SHAPE_REPRESENTATION":
                        continue
                    items = rep[1][1]
                    for item in items if isinstance(items, list) else []:
                        if not isinstance(item, Ref):
                            continue
                        solid = entities.get(int(item))
                        if solid is None or solid[0] != "MANIFOLD_SOLID_BREP":
                            continue
                        solids += 1
                        shell = entities.get(int(solid[1][1])) if isinstance(solid[1][1], Ref) else None
                        if shell is None or shell[0] != "CLOSED_SHELL":
                            continue
                        seen: set[int] = set()
                        faces = shell[1][1] if isinstance(shell[1][1], list) else []
                        triangles += len(faces)
                        for face_ref in faces:
                            face = entities.get(int(face_ref)) if isinstance(face_ref, Ref) else None
                            if face is None:
                                continue
                            _points_under(entities, int(face_ref), seen, points)
                            # The face's outer bound's edge loop's oriented edges.
                            for bound_ref in face[1][1] if isinstance(face[1][1], list) else []:
                                bound = entities.get(int(bound_ref)) if isinstance(bound_ref, Ref) else None
                                if bound is None or bound[0] != "FACE_OUTER_BOUND":
                                    continue
                                loop = entities.get(int(bound[1][1])) if isinstance(bound[1][1], Ref) else None
                                if loop is None or loop[0] != "EDGE_LOOP":
                                    continue
                                for oriented_ref in loop[1][1] if isinstance(loop[1][1], list) else []:
                                    oriented = (
                                        entities.get(int(oriented_ref)) if isinstance(oriented_ref, Ref) else None
                                    )
                                    if oriented is None or oriented[0] != "ORIENTED_EDGE":
                                        continue
                                    curve = oriented[1][3]
                                    if isinstance(curve, Ref):
                                        edge_refs.setdefault(int(curve), []).append(bool(oriented[1][4]))
                        if colour is None:
                            colour = _colour_of_solid(entities, int(item))
        out[name] = {
            "points": points,
            "edge_refs": edge_refs,
            "colour": colour,
            "solids": solids,
            "triangles": triangles,
        }
    return out


def read(path: str) -> dict[str, dict[str, object]]:
    """The B11 record for the file's products."""
    return products_of(parse(path))
