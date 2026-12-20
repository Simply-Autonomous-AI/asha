"""The 3MF package writer and reader (docs/plans/archive/nonneural-3d-modeler.md R17, B11).

The writer emits a 3MF package — ``[Content_Types].xml``, ``_rels/.rels`` and
``3D/3dmodel.model`` — with the core namespace and the Materials Extension
namespace declared, one ``<basematerials>`` group (the core spec's) with one
``<base>`` per distinct material, one ``<m:colorgroup>`` with one ``<m:color>``
per distinct colour, one ``<object type="model">`` per part (vertices
deduplicated, triangles as given, every ``<triangle>`` carrying ``pid`` — the
colour group — and ``p1``=``p2``=``p3`` — its part's colour index), one
``<build>`` item per object, units ``millimeter``. Each object also carries a
``pid`` into the basematerials group with ``pindex`` its material's index — the
object-level attributes the 3MF Core Specification 1.4.0 (2025-02-06) defines,
and requires of an object whose triangles carry properties; ``p1`` is a
triangle's alone (code review cr3 R7) — which is how the reader recovers the
part's material.

The reader (``read``) is the checker's: ``zipfile`` and ``xml.etree`` only,
both namespaces required, returning ``{name: {"vertices", "triangles",
"colour", "material"}}``. Anything the schema requires that is missing raises
``ValueError`` — the checker turns that into ``bad_3mf``.
"""

from __future__ import annotations

import math
import os
import re
import zipfile
from xml.etree import ElementTree as ET

#: Every part's modification time in the package: fixed, so a package is reproducible byte for byte.
_ZIP_TIME = (1980, 1, 1, 0, 0, 0)

CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
MATERIALS = "http://schemas.microsoft.com/3dmanufacturing/material/2015/02"

#: The attachment bound every pack file refuses past (docs/plans/archive/nonneural-3d-modeler.md R17).
MAX_ATTACHMENT_BYTES = 25_000_000


class FileTooLarge(Exception):
    """A written file measured over ``MAX_ATTACHMENT_BYTES``; the exporter refuses the candidate."""

    def __init__(self, path: str, size: int):
        super().__init__(f"{path} is {size} bytes, over {MAX_ATTACHMENT_BYTES}")
        self.path = path
        self.size = size


_CONTENT_TYPES = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
    "</Types>\n"
)
_RELS = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Target="/3D/3dmodel.model" Id="rel0"'
    ' Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
    "</Relationships>\n"
)


def _deduplicate(vertices: list[list[float]]) -> tuple[list[list[float]], dict[tuple[float, float, float], int]]:
    """The mesh's vertices deduplicated by exact coordinates, first-seen order kept (R17)."""
    index: dict[tuple[float, float, float], int] = {}
    out: list[list[float]] = []
    for v in vertices:
        key = (v[0], v[1], v[2])
        at = index.get(key)
        if at is None:
            at = len(out)
            index[key] = at
            out.append([v[0], v[1], v[2]])
    return out, index


class Part:
    """One part of a candidate: its name, mesh and colour, as the exporter holds it."""

    def __init__(
        self,
        name: str,
        vertices: list[list[float]],
        triangles: list[list[int]],
        colour: str,
        material: str,
    ):
        self.name = name
        self.vertices = vertices
        self.triangles = triangles
        self.colour = colour
        self.material = material


def write(path: str, parts: list[Part]) -> None:
    """Writes the 3MF package for ``parts`` (R17), refusing a file over ``MAX_ATTACHMENT_BYTES``."""
    materials = list(dict.fromkeys(p.material for p in parts))
    colours = list(dict.fromkeys(p.colour for p in parts))
    colour_index = {c: i for i, c in enumerate(colours)}
    material_index = {m: i for i, m in enumerate(materials)}
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        f'<model unit="millimeter" xml:lang="en-US" xmlns="{CORE}" xmlns:m="{MATERIALS}">',
        "  <resources>",
        '    <basematerials id="1">',
    ]
    for material in materials:
        lines.append(
            f'      <base name="{_escape(material)}" '
            f'displaycolor="#{material_colour_of(parts, material)}ff"/>'
        )
    lines.append("    </basematerials>")
    lines.append('    <m:colorgroup id="2">')
    for colour in colours:
        lines.append(f'      <m:color color="#{colour}ff"/>')
    lines.append("    </m:colorgroup>")
    for object_id, part in enumerate(parts, start=3):
        unique, index = _deduplicate(part.vertices)
        lines.append(
            f'    <object id="{object_id}" type="model" name="{_escape(part.name)}"'
            f' pid="1" pindex="{material_index[part.material]}">'
        )
        lines.append("      <mesh>")
        lines.append("        <vertices>")
        for v in unique:
            lines.append(f'          <vertex x="{_number(v[0])}" y="{_number(v[1])}" z="{_number(v[2])}"/>')
        lines.append("        </vertices>")
        lines.append("        <triangles>")
        p1 = colour_index[part.colour]
        for t in part.triangles:
            a, b, c = (
                index[tuple(part.vertices[t[0]])],
                index[tuple(part.vertices[t[1]])],
                index[tuple(part.vertices[t[2]])],
            )
            lines.append(f'          <triangle v1="{a}" v2="{b}" v3="{c}" pid="2" p1="{p1}" p2="{p1}" p3="{p1}"/>')
        lines.append("        </triangles>")
        lines.append("      </mesh>")
        lines.append("    </object>")
    lines.append("  </resources>")
    lines.append("  <build>")
    for object_id in range(3, 3 + len(parts)):
        lines.append(f'    <item objectid="{object_id}"/>')
    lines.append("  </build>")
    lines.append("</model>")
    model = "\n".join(lines) + "\n"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as package:
        for name, text in (("[Content_Types].xml", _CONTENT_TYPES), ("_rels/.rels", _RELS), ("3D/3dmodel.model", model)):
            # A fixed time, the zip format's earliest: the same parts make the same bytes (code review cr3 R7).
            package.writestr(zipfile.ZipInfo(name, date_time=_ZIP_TIME), text, zipfile.ZIP_DEFLATED)
    size = os.path.getsize(path)
    if size > MAX_ATTACHMENT_BYTES:
        os.remove(path)
        raise FileTooLarge(path, size)


def material_colour_of(parts: list[Part], material: str) -> str:
    """The colour of the first part with this material: a base's ``displaycolor`` (one per material)."""
    for part in parts:
        if part.material == material:
            return part.colour
    raise KeyError(material)


def _number(value: float) -> str:
    """A coordinate as the shortest decimal that reads back exactly enough for the checker's tolerance."""
    text = f"{value:.6f}".rstrip("0").rstrip(".")
    return text if text not in ("", "-0") else "0"


def _escape(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _attribute(element: ET.Element, name: str, what: str) -> str:
    """A schema-required attribute's text; a missing one raises ``ValueError``, never a default (B11)."""
    value = element.get(name)
    if value is None:
        raise ValueError(f"{what} has no {name}")
    return value


def _coordinate(element: ET.Element, name: str, what: str) -> float:
    """A vertex coordinate: present and a finite number (``float`` alone admits nan and inf)."""
    text = _attribute(element, name, what)
    try:
        value = float(text)
    except ValueError as error:
        raise ValueError(f"{what} has {name} {text}, not a number") from error
    if not math.isfinite(value):
        raise ValueError(f"{what} has {name} {text}, not a finite number")
    return value


def _index(element: ET.Element, name: str, what: str) -> int:
    """A non-negative integer attribute (a vertex or property index): present and a whole number."""
    text = _attribute(element, name, what)
    try:
        return int(text)
    except ValueError as error:
        raise ValueError(f"{what} has {name} {text}, not an integer") from error


#: An m:color's value (the Materials Extension's ST_ColorValue): #RRGGBB or #RRGGBBAA, hex.
COLOUR_VALUE = re.compile(r"^#[0-9A-Fa-f]{6}(?:[0-9A-Fa-f]{2})?$")


def _colour(element: ET.Element) -> str:
    """An m:color's ``rrggbb``; a value that is not ``#rrggbb`` or ``#rrggbbaa`` raises ``ValueError``."""
    value = _attribute(element, "color", "an m:color")
    if not COLOUR_VALUE.match(value):
        raise ValueError(f"an m:color has color {value}, not #rrggbb or #rrggbbaa")
    return value[1:7]


def read(path: str) -> dict[str, dict[str, object]]:
    """Reads a 3MF package (B11): both namespaces required, one record per built object.

    Returns ``{name: {"vertices": [[x, y, z]...], "triangles": [[a, b, c]...],
    "colour": "rrggbb", "material": str}}`` for each object a ``<build>`` item
    names — an object no item names is not printed, so it is not a part. Anything
    the schema requires that is missing raises ``ValueError`` — the checker
    turns that into ``bad_3mf`` — and so does what the checker cannot measure as
    written: a non-finite coordinate, a vertex or colour index outside its list,
    a ``pid`` that is not a colour group's id, a build item's ``transform``, an
    object built twice, two resources with one id. A triangle's colour is one
    colour for all three corners or the checker could not name it: a ``p2`` or
    ``p3`` that is not its ``p1`` — or that a triangle with no ``p1`` carries —
    is refused, as is an object whose triangles carry ``pid`` or ``p1`` only in
    part, the rest falling back to the object's own (code review
    R11-SECURITY-002).
    """
    try:
        package = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as error:
        raise ValueError(f"not a zip: {error}") from error
    with package:
        if "3D/3dmodel.model" not in package.namelist():
            raise ValueError("no 3D/3dmodel.model")
        try:
            root = ET.fromstring(package.read("3D/3dmodel.model"))
        except ET.ParseError as error:
            raise ValueError(f"3dmodel.model does not parse: {error}") from error
    if root.tag != f"{{{CORE}}}model":
        raise ValueError("the root is not a core model")
    if root.get("unit") != "millimeter":
        raise ValueError("the unit is not millimeter")
    resources = root.find(f"{{{CORE}}}resources")
    if resources is None:
        raise ValueError("no resources")
    ids: set[str] = set()
    for resource in resources:
        resource_id = _attribute(resource, "id", f"a {resource.tag.rsplit('}', 1)[-1]} resource")
        if resource_id in ids:
            raise ValueError(f"two resources have id {resource_id}")
        ids.add(resource_id)
    groups = {
        _attribute(group, "id", "an m:colorgroup"): [_colour(c) for c in group.findall(f"{{{MATERIALS}}}color")]
        for group in resources.findall(f"{{{MATERIALS}}}colorgroup")
    }
    if not groups:
        raise ValueError("no m:colorgroup — the Materials Extension namespace is required")
    base_group = resources.find(f"{{{CORE}}}basematerials")
    if base_group is None:
        raise ValueError("no basematerials")
    basematerials_id = base_group.get("id")
    bases = [_attribute(b, "name", "a base") for b in base_group.findall(f"{{{CORE}}}base")]
    build = root.find(f"{{{CORE}}}build")
    if build is None:
        raise ValueError("no build")
    by_id = {obj.get("id"): obj for obj in resources.findall(f"{{{CORE}}}object")}
    built: list[ET.Element] = []
    for item in build.findall(f"{{{CORE}}}item"):
        object_id = _attribute(item, "objectid", "a build item")
        if item.get("transform") is not None:
            raise ValueError(f"build item {object_id} carries a transform, which the checker does not apply")
        obj = by_id.get(object_id)
        if obj is None:
            raise ValueError(f"the build names object {object_id}, which no resource holds")
        if any(seen is obj for seen in built):
            raise ValueError(f"the build names object {object_id} twice")
        built.append(obj)
    if not built:
        raise ValueError("the build names no object")
    objects: dict[str, dict[str, object]] = {}
    for obj in built:
        name = obj.get("name", "")
        if name in objects:
            raise ValueError(f"two objects named {name}")
        if obj.get("type", "model") != "model":
            raise ValueError(f"object {name} is of type {obj.get('type')}, not model")
        mesh = obj.find(f"{{{CORE}}}mesh")
        if mesh is None:
            raise ValueError(f"object {name} holds no mesh")
        vertices = [
            [_coordinate(v, axis, f"object {name}: vertex {at}") for axis in ("x", "y", "z")]
            for at, v in enumerate(mesh.findall(f"{{{CORE}}}vertices/{{{CORE}}}vertex"))
        ]
        triangles: list[list[int]] = []
        pids: set[str] = set()
        p1s: set[int] = set()
        with_pid = 0
        with_p1 = 0
        for at, t in enumerate(mesh.findall(f"{{{CORE}}}triangles/{{{CORE}}}triangle")):
            what = f"object {name}: triangle {at}"
            corners = [_index(t, corner, what) for corner in ("v1", "v2", "v3")]
            for corner, index in zip(("v1", "v2", "v3"), corners):
                if not 0 <= index < len(vertices):
                    raise ValueError(f"{what} has {corner} {index}, not a vertex index in 0..{len(vertices) - 1}")
            triangles.append(corners)
            if t.get("pid") is not None:
                pids.add(_attribute(t, "pid", what))
                with_pid += 1
            p1 = _index(t, "p1", what) if t.get("p1") is not None else None
            if p1 is not None:
                p1s.add(p1)
                with_p1 += 1
            # The Materials Extension colours each corner by its own index: p2 and p3 default to p1, and one that is
            # not p1 shows another colour, or none, over the triangle the check reads by p1 alone.
            for corner in ("p2", "p3"):
                if t.get(corner) is None:
                    continue
                index = _index(t, corner, what)
                if p1 is None:
                    raise ValueError(f"{what} has {corner} {index} and no p1")
                if index != p1:
                    raise ValueError(f"{what} has {corner} {index}, not its p1 {p1}: one colour a triangle")
        for attribute, count in (("pid", with_pid), ("p1", with_p1)):
            if 0 < count < len(triangles):
                raise ValueError(
                    f"object {name}: {count} of {len(triangles)} triangles carry {attribute}; the rest would take the object's"
                )
        if not pids:
            pid = obj.get("pid")
            if pid is not None:
                pids.add(pid)
            if obj.get("pindex") is not None:
                p1s.add(_index(obj, "pindex", f"object {name}"))
        if len(pids) != 1:
            raise ValueError(f"object {name} names no single colour group")
        pid = next(iter(pids))
        colours = groups.get(pid)
        if colours is None:
            raise ValueError(f"object {name}: pid {pid} is not a colour group")
        if len(p1s) != 1:
            raise ValueError(f"object {name} names no single colour")
        colour_at = next(iter(p1s))
        if not 0 <= colour_at < len(colours):
            raise ValueError(
                f"object {name}: p1 {colour_at} does not resolve in colour group {pid} ({len(colours)} colours)"
            )
        material = ""
        if obj.get("pid") == basematerials_id and obj.get("pindex") is not None:
            at = _index(obj, "pindex", f"object {name}")
            if not 0 <= at < len(bases):
                raise ValueError(f"object {name}'s material pindex does not resolve in the basematerials group")
            material = bases[at]
        objects[name] = {
            "vertices": vertices,
            "triangles": triangles,
            "colour": colours[colour_at],
            "material": material,
        }
    return objects
