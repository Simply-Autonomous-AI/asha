"""Where a pack command may write (docs/plans/archive/nonneural-3d-modeler.md R16, corrected 2026-10-26).

Every command but ``publish`` writes inside one build's folder only — ``spec_write`` the build folder
``/channel/build-<n>/``, a modeler's command its candidate folder ``build-<n>/candidates/<member>/``,
``prepare`` the build's ``review/`` — so nothing but publish's certified copies reaches the channel root,
the one place ``reply_with_files`` returns a file from. A write path is a model's argument, so each script
refuses one of the wrong shape before it writes anything: ``invalid: <argument>: <why>`` on stdout, exit 1.
The shape is the path's last components, so the rule holds in the call's container (``/channel/…``) and in a
test's temporary folder alike.
"""

from __future__ import annotations

import os
import re

#: A build folder's name (R13): ``build-<n>``, n from 1.
BUILD = re.compile(r"^build-[1-9][0-9]*$")
#: A member's name, as a team names it (and the candidate folder after it).
MEMBER = re.compile(r"^[a-z][a-z0-9-]{0,31}$")


def _parts(path: str) -> list[str]:
    return os.path.normpath(path).split(os.sep)


def build_refusal(path: str) -> str | None:
    """Why ``path`` is not a build folder ``…/build-<n>``, or None."""
    if not BUILD.match(_parts(path)[-1]):
        return f"{path} is not a build folder /channel/build-<n>/"
    return None


def candidate_refusal(path: str) -> str | None:
    """Why ``path`` is not a candidate folder ``…/build-<n>/candidates/<member>``, or None."""
    parts = _parts(path)
    if len(parts) < 3 or not MEMBER.match(parts[-1]) or parts[-2] != "candidates" or not BUILD.match(parts[-3]):
        return f"{path} is not a candidate folder /channel/build-<n>/candidates/<member>/"
    return None


def review_refusal(path: str) -> str | None:
    """Why ``path`` is not a build's review folder ``…/build-<n>/review``, or None."""
    parts = _parts(path)
    if len(parts) < 2 or parts[-1] != "review" or not BUILD.match(parts[-2]):
        return f"{path} is not a review folder /channel/build-<n>/review/"
    return None
