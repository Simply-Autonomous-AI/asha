"""The spec validator and writer (docs/plans/archive/nonneural-3d-modeler.md R13, B8).

``python -I -B spec.py <build_dir> <spec_text>`` — the ``spec_write`` command's
script: it validates the spec as a closed object
``{name, units: "mm", dims: {x, y, z}, tolerance_mm, parts: [{name, colour:
"#rrggbb", material, description}], formats, engines, reference_image?}`` with
the standard library only (no jsonschema) — every key present and no other,
types and ranges (``dims`` positive reals ≤ 1,000, ``tolerance_mm`` in (0, 5],
1–32 parts, names unique and ``^[a-z][a-z0-9-]{0,31}$``, colours
``^#[0-9a-f]{6}$``, 1–3 engines from the team's modelers, ``reference_image``
a ``/channel/…`` path) — then writes ``<build_dir>/spec.json`` and exits 0, or
prints ``invalid: <field>: <why>`` and exits 1; a ``build_dir`` that is not a
build folder ``…/build-<n>/`` is refused the same way (``invalid: build: …``),
before anything is written — only publish writes the channel root (R16). The team's modelers are
``checks/modelers.json``, beside this script: ``["geometry"]`` until a mesh member
joins the team (step 8 of the plan).
"""

from __future__ import annotations

import json
import os
import re
import sys

CHECKS = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, CHECKS)

from folders import build_refusal  # noqa: E402

NAME = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
COLOUR = re.compile(r"^#[0-9a-f]{6}$")
#: A file name as the channel names an attachment (agent-files R13; ``src/shared/files.ts``): no ``/``, no control
#: character (C0, DEL, C1), not ``.`` or ``..``; spaces allowed, as a screenshot's name has them (code review cr3 R7).
NAME_PART = re.compile(r"^(?!\.\.?$)[^/\x00-\x1f\x7f-\x9f]+$")
KEYS = ("name", "units", "dims", "tolerance_mm", "parts", "formats", "engines")
PART_KEYS = ("name", "colour", "material", "description")
#: The spec text's own bound (R13): the command's pattern bounds it first; the script re-checks.
MAX_SPEC_BYTES = 6_000
MAX_PARTS = 32
MAX_ENGINES = 3


def invalid(field: str, why: str) -> int:
    print(f"invalid: {field}: {why}")
    return 1


def _positive_real(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    if not 0.0 < number <= 1_000.0 or number in (float("inf"), float("-inf")) or number != number:
        return None
    return number


def _modelers() -> list[str]:
    with open(os.path.join(CHECKS, "modelers.json"), "r", encoding="utf-8") as handle:
        modelers = json.load(handle)
    if not isinstance(modelers, list) or not all(isinstance(m, str) for m in modelers):
        raise SystemExit("modelers.json must be a list of names")
    return modelers  # type: ignore[no-any-return]


def validate(spec: object) -> dict:
    """The validated spec, or ``ValueError`` with ``<field>: <why>``."""
    if not isinstance(spec, dict):
        raise ValueError("spec: the spec is not a JSON object")
    seen = set(spec.keys())
    for key in KEYS:
        if key not in seen:
            raise ValueError(f"{key}: missing")
    for key in seen:
        if key not in KEYS and key != "reference_image":
            raise ValueError(f"{key}: unexpected key")

    name = spec["name"]
    if not isinstance(name, str) or not 0 < len(name.encode("utf-8")) <= 200:
        raise ValueError("name: a non-empty string of at most 200 bytes")
    if spec["units"] != "mm":
        raise ValueError("units: the unit is mm")
    dims = spec["dims"]
    if not isinstance(dims, dict) or set(dims.keys()) != {"x", "y", "z"}:
        raise ValueError("dims: an object with exactly x, y and z")
    for axis in ("x", "y", "z"):
        value = _positive_real(dims[axis])
        if value is None:
            raise ValueError(f"dims.{axis}: a positive real of at most 1,000")
    tolerance = spec["tolerance_mm"]
    if isinstance(tolerance, bool) or not isinstance(tolerance, (int, float)):
        raise ValueError("tolerance_mm: a real in (0, 5]")
    if not 0 < float(tolerance) <= 5:
        raise ValueError("tolerance_mm: a real in (0, 5]")

    parts = spec["parts"]
    if not isinstance(parts, list) or not parts:
        raise ValueError("parts: a non-empty list")
    if len(parts) > MAX_PARTS:
        raise ValueError("parts: too_many_parts")
    names: set[str] = set()
    for i, part in enumerate(parts):
        if not isinstance(part, dict) or set(part.keys()) != set(PART_KEYS):
            raise ValueError(f"parts[{i}]: an object with exactly name, colour, material and description")
        part_name = part["name"]
        if not isinstance(part_name, str) or not NAME.match(part_name):
            raise ValueError(f"parts[{i}].name: a name matching {NAME.pattern}")
        if part_name in names:
            raise ValueError(f"parts[{i}].name: {part_name} names a second part")
        names.add(part_name)
        if not isinstance(part["colour"], str) or not COLOUR.match(part["colour"]):
            raise ValueError(f"parts[{i}].colour: a colour matching {COLOUR.pattern}")
        material = part["material"]
        if not isinstance(material, str) or not 0 < len(material.encode("utf-8")) <= 64:
            raise ValueError(f"parts[{i}].material: a non-empty string of at most 64 bytes")
        description = part["description"]
        if not isinstance(description, str) or not 0 < len(description.encode("utf-8")) <= 1_000:
            raise ValueError(f"parts[{i}].description: a non-empty string of at most 1,000 bytes")

    formats = spec["formats"]
    # Each element's type first: the set below hashes them, and a list or object in the list is unhashable.
    if isinstance(formats, list) and not all(isinstance(f, str) for f in formats):
        raise ValueError("formats: each format is step or 3mf")
    if not isinstance(formats, list) or not formats or len(formats) > 2 or len(set(formats)) != len(formats):
        raise ValueError("formats: 1 or 2 distinct formats")
    if not all(f in ("step", "3mf") for f in formats):
        raise ValueError("formats: each format is step or 3mf")

    engines = spec["engines"]
    for engine in engines if isinstance(engines, list) else []:
        if not isinstance(engine, str):
            raise ValueError(f"engines: {engine!r} is not a modeler name")
    if not isinstance(engines, list) or not engines or len(engines) > MAX_ENGINES or len(set(engines)) != len(engines):
        raise ValueError(f"engines: 1 to {MAX_ENGINES} distinct engines")
    modelers = _modelers()
    for engine in engines:
        if not isinstance(engine, str) or not NAME.match(engine):
            raise ValueError(f"engines: {engine!r} is not a modeler name")
        if engine not in modelers:
            raise ValueError(f"engines: {engine} is not one of the team's modelers ({', '.join(modelers)})")

    if "reference_image" in seen:
        reference = spec["reference_image"]
        if not isinstance(reference, str) or not _channel_path(reference):
            raise ValueError("reference_image: a /channel/… path, each name without a control character, never . or ..")
    return spec  # type: ignore[return-value]


def _channel_path(path: str) -> bool:
    """Whether ``path`` is a file under ``/channel/``, each of its names one R13 allows."""
    if not path.startswith("/channel/"):
        return False
    return all(NAME_PART.match(part) for part in path[len("/channel/") :].split("/"))


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: python -I -B spec.py <build_dir> <spec_text>", file=sys.stderr)
        return 2
    build_dir, spec_text = argv
    if len(spec_text.encode("utf-8")) > MAX_SPEC_BYTES:
        return invalid("spec", f"the spec is over {MAX_SPEC_BYTES} bytes")
    try:
        raw = json.loads(spec_text)
    except ValueError as error:
        return invalid("spec", f"the spec does not parse as JSON: {error}")
    try:
        spec = validate(raw)
    except ValueError as error:
        message = str(error)
        field, _, why = message.partition(": ")
        return invalid(field, why if why else message)
    refused = build_refusal(build_dir)
    if refused is not None:
        return invalid("build", refused)
    os.makedirs(build_dir, exist_ok=True)
    with open(os.path.join(build_dir, "spec.json"), "w", encoding="utf-8") as handle:
        json.dump(spec, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    print(f"spec written: {os.path.join(build_dir, 'spec.json')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
