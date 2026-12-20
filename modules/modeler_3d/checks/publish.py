"""Certification is structural (docs/plans/archive/nonneural-3d-modeler.md R16, B14).

``python -I -B publish.py <spec_path> <candidate_dir> <previews_dir> <dest>``
refuses a ``spec_path`` that is not the candidate's own build's
``build-<n>/spec.json`` and a spec ``spec.py`` does not validate (``invalid: spec:
<why>``, exit 1), and a ``previews_dir`` that is not the candidate's own
``build-<n>/review/<member>/`` (``invalid: previews: <why>``, exit 1), runs the checker of R17 itself on the candidate and, only when
its own run reports ``ok``, copies ``model.step`` (when present and the spec's
``formats`` names step — the checker reads it only then), ``model.3mf`` and the 4
previews to ``<dest>/build<n>-<member>-<file>`` — single-component names
obeying agent-files R13 — printing one ``published: /channel/<name>`` line per
copied file. Otherwise it exits 1 with ``not_certified: <the first defect
code>`` and copies nothing. It never reads ``review/<member>.json`` or any
verdict from a file: the reviewer's report is advice to the reviewer, never an
input to certification — the only inputs are the spec, the candidate folder
and the preview images.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import check  # noqa: E402
import spec as spec_module  # noqa: E402

#: The candidate path's shape: /channel/build-<n>/candidates/<member>/ (R16).
CANDIDATE_PATH = re.compile(r"build-(\d+)[/\\]candidates[/\\]([^/\\]+)$")


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        print("usage: python -I -B publish.py <spec_path> <candidate_dir> <previews_dir> <dest>", file=sys.stderr)
        return 2
    spec_path, candidate, previews, dest = argv
    matched = CANDIDATE_PATH.search(os.path.normpath(candidate))
    if matched is None:
        print("candidate_path: the candidate is not /channel/build-<n>/candidates/<member>/", file=sys.stderr)
        return 1
    build, member = matched.group(1), matched.group(2)

    # The spec certified against is the candidate's own build's, as spec_write wrote it: a spec named anywhere
    # else — a lenient copy a build.py wrote beside its candidate, another build's — is refused, and the one
    # accepted is validated again, so certification never rests on a file the validator has not passed.
    own_spec = os.path.join(os.path.dirname(os.path.dirname(os.path.normpath(candidate))), "spec.json")
    if os.path.normpath(spec_path) != own_spec:
        print(f"invalid: spec: {spec_path} is not the candidate's build spec {own_spec}")
        return 1
    with open(spec_path, "r", encoding="utf-8") as handle:
        try:
            spec = spec_module.validate(json.load(handle))
        except ValueError as error:
            print(f"invalid: spec: {error}")
            return 1
    # The previews published are the candidate's own, as prepare drew them: another build's or member's folder would
    # publish someone else's images under this candidate's name (code review cr3, round 4).
    own_previews = os.path.join(os.path.dirname(own_spec), "review", member)
    if os.path.normpath(previews) != own_previews:
        print(f"invalid: previews: {previews} is not the candidate's previews {own_previews}")
        return 1
    report = check.run(candidate, spec)
    if not report["ok"]:
        print(f"not_certified: {report['defects'][0]['code']}")
        return 1

    # Only the formats the spec asks for: the checker looked at model.step only then (R17 (f)–(g), (k)).
    sources = [os.path.join(candidate, "model.step")] if "step" in spec["formats"] else []
    sources.append(os.path.join(candidate, "model.3mf"))
    sources = [source for source in sources if os.path.isfile(source)]
    for view in range(1, 5):
        image = os.path.join(previews, f"preview-{view}.png")
        if not os.path.isfile(image):
            print(f"previews_missing: preview-{view}.png")
            return 1
        sources.append(image)

    root = dest.rstrip("/") if dest.rstrip("/") else "/"
    for source in sources:
        name = f"build{build}-{member}-{os.path.basename(source)}"
        shutil.copyfile(source, os.path.join(root, name))
        print(f"published: {root}/{name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
