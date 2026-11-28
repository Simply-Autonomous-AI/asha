"""Line and branch coverage of one Python script, from the standard library alone (sys.monitoring, Python 3.12+;
``co_branches``, 3.14).

Two modes, both run with ``python -I -B``:

- ``py-cover.py run <data> <script> <arguments>`` runs ``<script>`` as ``__main__`` with ``sys.argv`` its path and the
  arguments, exactly as ``python <script> <arguments>`` would — its stdout, stderr and exit status its own — recording
  every line and every branch taken in it, appended to ``<data>`` as one JSON line.
- ``py-cover.py report <data> <script>`` prints one JSON object: the script's executable lines and branches, how many
  the recorded runs covered, and the missing ones by line (each branch as ``<line>-><line>``).

``recording`` is the recorder alone, for a test fixture that imports the scripts it measures (P1 run14's
compare, tests/unit/fixtures/video-q8-compare.py).

Written for the video suite's fixture (video-generation step 7's unit-test review, R1-COV-003: the fixture is the
suite test's subject, run through Python, which vitest's v8 coverage cannot see; coverage.py is not a dependency of
this repository, so the measure is the interpreter's own).
"""

from __future__ import annotations

import contextlib
import dis
import json
import os
import runpy
import sys
import types

TOOL = sys.monitoring.COVERAGE_ID
EVENTS = sys.monitoring.events


def code_objects(code: types.CodeType) -> list[types.CodeType]:
    """``code`` and every code object nested in it."""
    found = [code]
    for const in code.co_consts:
        if isinstance(const, types.CodeType):
            found.extend(code_objects(const))
    return found


#: Instructions after which control never falls through to the next one.
STOPS = {"RETURN_VALUE", "RAISE_VARARGS", "RERAISE", "JUMP_FORWARD", "JUMP_BACKWARD", "JUMP_BACKWARD_NO_INTERRUPT",
         "JUMP"}


def normal_offsets(code: types.CodeType) -> set[int]:
    """The instructions of ``code`` its normal flow reaches from its first: never an exception handler's, which the
    exception table alone enters (a ``with`` block's exit test, an ``except``'s match), so a branch there is the
    compiler's, not the source's."""
    instructions = list(dis.get_instructions(code))
    at = {ins.offset: i for i, ins in enumerate(instructions)}
    seen: set[int] = set()
    stack = [0]
    while stack:
        i = stack.pop()
        if i >= len(instructions) or instructions[i].offset in seen:
            continue
        ins = instructions[i]
        seen.add(ins.offset)
        if ins.jump_target is not None:
            stack.append(at[ins.jump_target])
        if ins.opname not in STOPS:
            stack.append(i + 1)
    return seen


def key(code: types.CodeType) -> str:
    return f"{code.co_qualname}:{code.co_firstlineno}"


def line_at(code: types.CodeType, offset: int) -> int | None:
    for start, end, line in code.co_lines():
        if start <= offset < end:
            return line
    return None


@contextlib.contextmanager
def recording(data: dict[str, str]):
    """Records every line and branch run in each file of ``data`` (its path -> the data file) while the block runs,
    each file's appended to its data file as one JSON line when the block ends, however it ends."""
    targets = {os.path.abspath(path): out for path, out in data.items()}
    lines: dict[str, set[int]] = {t: set() for t in targets}
    arcs: dict[str, set[tuple[str, int, int]]] = {t: set() for t in targets}

    def on_line(code: types.CodeType, line: int) -> object:
        if code.co_filename in lines:
            lines[code.co_filename].add(line)
        return sys.monitoring.DISABLE

    def on_branch(code: types.CodeType, source: int, destination: int) -> object:
        if code.co_filename in arcs:
            arcs[code.co_filename].add((key(code), source, destination))
        return sys.monitoring.DISABLE

    sys.monitoring.use_tool_id(TOOL, "asha-py-cover")
    sys.monitoring.register_callback(TOOL, EVENTS.LINE, on_line)
    sys.monitoring.register_callback(TOOL, EVENTS.BRANCH_LEFT, on_branch)
    sys.monitoring.register_callback(TOOL, EVENTS.BRANCH_RIGHT, on_branch)
    sys.monitoring.set_events(TOOL, EVENTS.LINE | EVENTS.BRANCH_LEFT | EVENTS.BRANCH_RIGHT)
    try:
        yield
    finally:
        sys.monitoring.set_events(TOOL, EVENTS.NO_EVENTS)
        sys.monitoring.free_tool_id(TOOL)
        for target, out in targets.items():
            with open(out, "a", encoding="utf-8") as handle:
                handle.write(json.dumps({"lines": sorted(lines[target]), "arcs": sorted(arcs[target])}) + "\n")


def run(data: str, script: str, argv: list[str]) -> int:
    target = os.path.abspath(script)
    sys.argv = [target, *argv]
    status = 0
    with recording({target: data}):
        try:
            runpy.run_path(target, run_name="__main__")
        except SystemExit as e:
            status = e.code if isinstance(e.code, int) else (0 if e.code is None else 1)
    return status


def report(data: str, script: str) -> dict:
    target = os.path.abspath(script)
    with open(target, encoding="utf-8") as handle:
        module = compile(handle.read(), target, "exec")
    # A function's __annotate__ is the compiler's (PEP 649), run only when its annotations are read.
    codes = {key(c): c for c in code_objects(module) if c.co_name != "__annotate__"}
    executable = {line for c in codes.values() for _, _, line in c.co_lines() if line is not None and line > 0}
    branches = {(k, src, dest) for k, c in codes.items() for src, left, right in c.co_branches()
                if src in normal_offsets(c) for dest in (left, right)}
    covered_lines: set[int] = set()
    covered_arcs: set[tuple[str, int, int]] = set()
    with open(data, encoding="utf-8") as handle:
        for row in handle:
            seen = json.loads(row)
            covered_lines.update(seen["lines"])
            covered_arcs.update((k, src, dest) for k, src, dest in seen["arcs"])

    def arc_words(arc: tuple[str, int, int]) -> str:
        code = codes[arc[0]]
        return f"{line_at(code, arc[1])}->{line_at(code, arc[2])}"

    missing_arcs = sorted(branches - covered_arcs, key=lambda a: (line_at(codes[a[0]], a[1]) or 0, a))
    return {
        "lines": {"total": len(executable), "covered": len(executable & covered_lines),
                  "missing": sorted(executable - covered_lines)},
        "branches": {"total": len(branches), "covered": len(branches & covered_arcs),
                     "missing": [arc_words(a) for a in missing_arcs]},
    }


def main(argv: list[str]) -> int:
    if len(argv) >= 3 and argv[0] == "run":
        return run(argv[1], argv[2], argv[3:])
    if len(argv) == 3 and argv[0] == "report":
        print(json.dumps(report(argv[1], argv[2])))
        return 0
    print("usage: py-cover.py run <data> <script> <arguments> | report <data> <script>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
