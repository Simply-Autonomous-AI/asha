# The `card` block (docs/plans/archive/model-training-team.md R18; its build notes "The blocks"; Answered 25, 64, 77 and 87):
# the release folder of a `release candidate`, built in the job's own `out/release/`, and its small files written to
# the write path `out`, which the director's collect copies into the channel's space and posts. It loads no model.
#
# What it is given: `ledger` (the run's ledger.jsonl), `prose` (the release-engineer's prose, checked and filled by
# the director's card-prose.ts: finished text) and `notice` (its NOTICE lines); `fused` and `quantised`, the release
# candidate's `fuse` and `quantise` jobs; `base`, the base's profile id, whose folder the daemon hands the job as a model
# (`--model <id>=<folder>`); `spec`, the job's specification; `out`, the write path; and `branding` (a file or a folder,
# or `input/` with a `place` listing the intake's branding files and their sha256), optional.
#
# What it builds, in `out/release/`: the GGUF the quantise job left (exactly one `.gguf` at the top of its output) and
# the fused safetensors (the fuse job's `fused/` folder, whole, as `safetensors/`), byte for byte; `LICENSE`; `NOTICE`;
# `branding/`; and `README.md`, the model card. The write path gets the same files but the weights.
#
# `LICENSE` (Answered 87) quotes the licences as THIRD_PARTY_LICENSES.md quotes a model's: the base's licence id, its
# repository and pinned revision and the licence file's source, from the base's catalogue entry, and the text of that
# file from the base's folder, its sha256 checked against the entry's record of `LICENSE`; then the licence the
# specification declares for the job's own data, by its id. A base whose repository ships no licence file (D294): the
# `license:` of its card's front matter, `README.md` checked against the entry's record of it, and the licence's own
# text as the pack carries it, cited with its URL and the date it was read; Apache-2.0's alone.
#
# The model card is the prose, then the tables drawn from the ledger alone (made from the Pico V3 pipeline's
# bench/card_tables.py at its snapshot commit 41155a00, as the Pico V3 tools at 5b885f55 carry it, under Apache-2.0: its
# 95 % band, its verdict words and its table's columns and formatting unchanged). What changes: its input is the ledger,
# not two benchmark `summary.json` files — the base's numbers are iteration 0's (the base's medians) and the release's
# the candidate iteration's (its verdict's and every later reading's, as the director's `numbersOf` reads them), the
# candidate being the iteration of the `fuse` job it is given; a table is a frozen set's, its items that set's `frozen`
# count; a row is a number of the engine's measures in points (spec.ts MEASURES), the band of a measure that is a share
# of items, the verdict's direction turned for a share where less is better (`*-pct` but the pass rates, which are
# more-is-better); a measure in probability has its own table of base, release and delta, with no band. Then the files,
# each with its sha256, and the base.
#
# It fails when an argument is missing or not its own; the specification is not the one the ledger's launch names; the
# ledger names no `fuse` job of the given id, no `quantise` job of the given id in the same iteration, or no frozen set
# of a number's; the base has no profile, no catalogue entry, no LICENSE on record or no folder, or its LICENSE is not
# the recorded one; the fuse job holds no `fused/` of `.safetensors`; the quantise job holds not exactly one `.gguf`; or
# a branding file of `input/` is not what its listing gave (`input changed: <path>`).
#
# Arguments: `ledger`, `prose`, `notice`, `fused`, `quantised`, `base`, `spec`, `out` (required); `branding`, `place`.

import hashlib
import json
import math
import os
import shutil

from blocks import Refused
from blocks.profile import PACK, catalogue_entry, read_json, read_profile
from blocks.rows import decode, lines_of, regular_file
from blocks.source import INPUT_CHANGED, place_files

BLOCK = "card"
ARGUMENTS = ("ledger", "prose", "notice", "fused", "quantised", "base", "spec", "out", "branding", "place")
REQUIRED = ("ledger", "prose", "notice", "fused", "quantised", "base", "spec", "out")
RELEASE = "release"
CHUNK = 1 << 20
# The engine's measures in points and in probability (images/model-training-director/src/spec.ts MEASURES).
POINTS = (
    "tool-gate.score",
    "tool-gate.looped-pct",
    "tool-gate.text-with-call-pct",
    "loop-gate.stop.share",
    "loop-gate.call.share",
    "loop-gate.v2text.share",
    "defects.malformed-pct",
    "defects.looped-pct",
    "defects.at-cap-pct",
    "defects.lost-call-pct",
    "function-calling.accuracy",
    "behaviour.pass-pct",
    "behaviour.call.pass-pct",
    "behaviour.no-call.pass-pct",
    "behaviour.answer.pass-pct",
)
PROBABILITY = ("loop-gate.stop.mean-gap", "loop-gate.call.mean-gap", "loop-gate.v2text.mean-gap")
HEADER = "| measure | items | base | release | delta | 95 % band | verdict |"
RULE = "|---|---:|---:|---:|---:|---:|---|"


# ---- card_tables.py, unchanged in its arithmetic --------------------------------------------------------------------


def ci95_halfwidth(p_base, p_trained, n):
    """95 % half-width, in percentage points, for the difference of two rates (card_tables.py, unchanged)."""
    if not n:
        return float("inf")
    var = (p_base * (1 - p_base) / n) + (p_trained * (1 - p_trained) / n)
    return 1.96 * math.sqrt(var) * 100.0


def verdict_word(delta_pts, band_pts):
    """How a delta should be described, given its noise band (card_tables.py, unchanged)."""
    if abs(delta_pts) <= band_pts:
        return "noise"
    return "gain" if delta_pts > 0 else "regression"


def _less_is_better(measure):
    return measure.endswith("-pct") and not measure.endswith("pass-pct")


def delta_row(measure, n, base_pct, trained_pct):
    delta = trained_pct - base_pct
    band = ci95_halfwidth(base_pct / 100.0, trained_pct / 100.0, n)
    word = verdict_word(-delta if _less_is_better(measure) else delta, band)
    return {"measure": measure, "n": n, "base": base_pct, "trained": trained_pct, "delta": delta, "band": band,
            "verdict": word}


def _sign(d):
    return "+" if d >= 0 else "−"


def _fmt(row):
    """A row as card_tables.py's `_fmt` writes it."""
    d = row["delta"]
    mark = "**" if row["verdict"] != "noise" else ""
    return (f"| `{row['measure']}` | {row['n']} | {row['base']:.2f} | "
            f"{row['trained']:.2f} | {mark}{_sign(d)}{abs(d):.2f}{mark} | "
            f"±{row['band']:.2f} | {row['verdict']} |")


# ---- the ledger ------------------------------------------------------------------------------------------------------


def _events(path):
    regular_file(path, BLOCK, "the ledger")
    with open(path, "rb") as f:
        text = decode(f.read(), BLOCK, "the ledger")
    events = []
    for number, line in lines_of(text):
        try:
            event = json.loads(line)
        except ValueError:
            raise Refused(f"{BLOCK}: line {number} of the ledger is not JSON")
        if not isinstance(event, dict) or not isinstance(event.get("event"), str):
            raise Refused(f"{BLOCK}: line {number} of the ledger is no event")
        events.append(event)
    return events


def _numbers_of(events, iteration):
    """The director's `numbersOf`: every `verdict` and `reading` of the iteration, the later number of a key winning."""
    numbers = {}
    for e in events:
        if e["event"] in ("verdict", "reading") and e.get("iteration") == iteration:
            numbers.update(e.get("numbers") or {})
    return numbers


def _iteration_of(events, block, job):
    found = [e for e in events if e["event"] == "job" and e.get("block") == block and e.get("job") == job]
    if len(found) != 1 or not isinstance(found[0].get("iteration"), int):
        raise Refused(f"{BLOCK}: the ledger records no {block} job {job}")
    return found[0]["iteration"]


def _frozen_items(events):
    return {f"{e['set']}.{e['version']}": e["items"] for e in events if e["event"] == "frozen"}


def tables(events, candidate):
    """The model card's tables of the base's numbers against the candidate's, a table a frozen set (Markdown)."""
    base, release = _numbers_of(events, 0), _numbers_of(events, candidate)
    items = _frozen_items(events)
    by_set = {}
    for key in sorted(set(base) & set(release)):
        measure, _, label = key.partition("@")
        if measure not in POINTS and measure not in PROBABILITY:
            continue
        if label not in items:
            raise Refused(f"{BLOCK}: the ledger records no frozen set {label}")
        by_set.setdefault(label, []).append((measure, base[key], release[key]))
    out = ["<!-- GENERATED by the card block from the ledger — do not edit by hand. -->", ""]
    for label in sorted(by_set):
        n = items[label]
        rows = by_set[label]
        points = [delta_row(m, n, b, r) for m, b, r in rows if m in POINTS]
        if points:
            out += [f"**{label}** ({n} items)", "", HEADER, RULE] + [_fmt(r) for r in points] + [""]
        chances = [(m, b, r) for m, b, r in rows if m in PROBABILITY]
        if chances:
            out += [f"**{label}**, in probability", "", "| measure | base | release | delta |", "|---|---:|---:|---:|"]
            out += [f"| `{m}` | {b:.4f} | {r:.4f} | {_sign(r - b)}{abs(r - b):.4f} |" for m, b, r in chances] + [""]
    if not by_set:
        out += ["No measure of the base and the release is in the ledger.", ""]
    return "\n".join(out)


# ---- the files -------------------------------------------------------------------------------------------------------


def _check_args(args):
    for name in sorted(args):
        if name not in ARGUMENTS:
            raise Refused(f"{BLOCK}: an argument it does not take: {name}")
    for name in REQUIRED:
        if name not in args:
            raise Refused(f"{BLOCK}: no {name} argument")
    if "place" in args and "branding" not in args:
        raise Refused(f"{BLOCK}: a place is given with a branding folder")


def _sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(CHUNK), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _job_id(folder, name):
    job = read_json(os.path.join(folder, "job.json"), f"the {name} job's job.json", BLOCK)
    if not isinstance(job, dict) or not isinstance(job.get("job"), str):
        raise Refused(f"{BLOCK}: the {name} job's job.json names no job")
    return job["job"]


def _weights(fused, quantised):
    """(the fuse job's `fused/` folder, its `.safetensors` names; the one `.gguf` of the quantise job)."""
    folder = os.path.join(fused, "fused")
    if not os.path.isdir(folder) or os.path.islink(folder):
        raise Refused(f"{BLOCK}: the fuse job holds no fused/ folder")
    names = sorted(os.listdir(folder))
    if not any(n.endswith(".safetensors") for n in names):
        raise Refused(f"{BLOCK}: the fuse job's fused/ holds no .safetensors file")
    for n in names:
        regular_file(os.path.join(folder, n), BLOCK, f"fused/{n}")
    ggufs = sorted(n for n in os.listdir(quantised) if n.endswith(".gguf"))
    if len(ggufs) != 1:
        raise Refused(f"{BLOCK}: the quantise job holds {len(ggufs)} .gguf files, not one")
    regular_file(os.path.join(quantised, ggufs[0]), BLOCK, ggufs[0])
    return folder, names, ggufs[0]


# A base whose repository ships no licence file (D294, the lead's call of 2026-11-29): its card's front matter is the
# record, and the licence's own text the pack carries. Only Apache-2.0's: the pack's LICENSE-APACHE-2.0 is
# https://www.apache.org/licenses/LICENSE-2.0.txt as read 2026-11-29 (sha256 cfc7749b…), but for its first blank line.
CARD = "README.md"
CARRIED = {"apache-2.0": ("LICENSE-APACHE-2.0", "https://www.apache.org/licenses/LICENSE-2.0.txt", "2026-11-29")}


def _front_licence(text):
    """The `license:` value of a model card's YAML front matter, or None."""
    lines = text.split("\n")
    if not lines or lines[0].strip() != "---":
        return None
    for line in lines[1:]:
        if line.strip() == "---":
            return None
        key, sep, value = line.partition(":")
        if sep and key == "license":
            return value.strip() or None
    return None


def _recorded(entry, folder, name, base):
    """The base folder's file `name`, checked against the catalogue entry's record of it; (its text, its sha256)."""
    record = next((f for f in entry.get("files", []) if isinstance(f, dict) and f.get("path") == name), None)
    path = os.path.join(folder, name)
    if record is None or not os.path.isfile(path) or _sha256_file(path) != record.get("sha256"):
        raise Refused(f"{BLOCK}: the {name} of {base} is not the one its catalogue entry records")
    with open(path, "rb") as f:
        return decode(f.read(), BLOCK, f"the {name} of {base}"), record["sha256"]


def _quoted(entry, folder, base, licence):
    """The base's licence as LICENSE quotes it: its licence file, or its card's `license:` and the text the pack carries."""
    head = f"This release is a LoRA fine-tune of `{base}`, `{entry.get('repo')}` at `{entry.get('revision')}`, under {licence.get('id')}."
    files = {f.get("path") for f in entry.get("files", []) if isinstance(f, dict)}
    if "LICENSE" in files:
        text, _ = _recorded(entry, folder, "LICENSE", base)
        return [f"{head} Its licence file at that revision, {licence.get('source')}, read {licence.get('verified')}:", text]
    carried = CARRIED.get(licence.get("id"))
    if carried is None or CARD not in files:
        raise Refused(f"{BLOCK}: the catalogue entry {base} records no LICENSE file and licence")
    card, sha = _recorded(entry, folder, CARD, base)
    if _front_licence(card) != licence.get("id"):
        raise Refused(f"{BLOCK}: the {CARD} of {base} declares no license: {licence.get('id')}")
    name, url, read = carried
    try:
        with open(os.path.join(PACK, name), "rb") as f:
            text = decode(f.read(), BLOCK, name)
    except OSError:
        raise Refused(f"{BLOCK}: the pack carries no {name}")
    return [
        f"{head} Its repository holds no licence file at that revision; its card, {CARD} (sha256 {sha}), "
        f"{licence.get('source')}, declares `license: {licence.get('id')}` in its front matter, read "
        f"{licence.get('verified')}. The licence's text, {url}, read {read}:",
        text,
    ]


def _licence(args, job, spec):
    """The release's LICENSE: the base's licence quoted as THIRD_PARTY_LICENSES.md quotes a model's, then the data's."""
    base = args["base"]
    read_profile(base, BLOCK)
    entry = catalogue_entry(base, BLOCK)
    licence = entry.get("license")
    if not isinstance(licence, dict):
        raise Refused(f"{BLOCK}: the catalogue entry {base} records no LICENSE file and licence")
    folder = job.models.get(base)
    if folder is None:
        raise Refused(f"{BLOCK}: the base {base} has no folder among the models given")
    intro, text = _quoted(entry, folder, base, licence)
    data = spec.get("data", {}).get("licence") if isinstance(spec.get("data"), dict) else None
    if not isinstance(data, str) or not data:
        raise Refused(f"{BLOCK}: the specification declares no data.licence")
    return "\n".join([
        f"# Licences of {spec['release']['name']}",
        "",
        intro,
        "",
        "```text",
        text.strip("\n"),
        "```",
        "",
        f"The job's own training data is under {data}, as its specification declares.",
        "",
    ])


def _branding(args, into):
    """The branding files copied into `into`/branding: the path given, or the files of `input/` a place lists."""
    if "branding" not in args:
        return
    given = args["branding"]
    target = os.path.join(into, "branding")
    if "place" in args:
        os.makedirs(target, exist_ok=True)
        for path, wanted in place_files(args["place"], BLOCK):
            file = os.path.join(given, *path.split("/")[1:])
            if not os.path.isfile(file) or os.path.islink(file) or _sha256_file(file) != wanted:
                raise Refused(f"{INPUT_CHANGED}{path}")
            shutil.copyfile(file, os.path.join(target, os.path.basename(path)))
    elif os.path.isdir(given) and not os.path.islink(given):
        shutil.copytree(given, target, symlinks=False)
    else:
        regular_file(given, BLOCK, "the branding")
        os.makedirs(target, exist_ok=True)
        shutil.copyfile(given, os.path.join(target, os.path.basename(given)))


def _card(prose, tables_text, files, base, entry_of):
    lines = [prose.rstrip("\n"), "", "## Measured", "", tables_text, "## Files", "", "| file | sha256 |", "|---|---|"]
    lines += [f"| `{name}` | `{sha}` |" for name, sha in files]
    lines += ["", "## Base", "", f"`{base}`, `{entry_of.get('repo')}` at `{entry_of.get('revision')}`.", ""]
    return "\n".join(lines)


def _write(folder, name, text):
    os.makedirs(folder, exist_ok=True)
    with open(os.path.join(folder, name), "w", encoding="utf-8", newline="") as f:
        f.write(text)


def run(job):
    args = job.arguments
    _check_args(args)
    events = _events(args["ledger"])
    launch = next((e for e in events if e["event"] == "launch"), None)
    spec_path = args["spec"]
    regular_file(spec_path, BLOCK, "the specification")
    if launch is None or (launch.get("spec") or {}).get("sha256") != _sha256_file(spec_path):
        raise Refused(f"{BLOCK}: the specification is not the one the ledger's launch names")
    spec = read_json(spec_path, "the specification", BLOCK)
    if not isinstance(spec, dict) or not isinstance(spec.get("release"), dict):
        raise Refused(f"{BLOCK}: the specification names no release")
    fuse_job = _job_id(args["fused"], "fused")
    candidate = _iteration_of(events, "fuse", fuse_job)
    quantise_job = _job_id(args["quantised"], "quantised")
    if _iteration_of(events, "quantise", quantise_job) != candidate:
        raise Refused(f"{BLOCK}: the quantise job {quantise_job} is not of iteration {candidate}, the fuse job's")
    folder, names, gguf = _weights(args["fused"], args["quantised"])
    licence = _licence(args, job, spec)
    with open(args["prose"], "rb") as f:
        prose = decode(f.read(), BLOCK, "the prose")
    with open(args["notice"], "rb") as f:
        notice = decode(f.read(), BLOCK, "the notice")
    release = os.path.join(job.out, RELEASE)
    os.makedirs(os.path.join(release, "safetensors"))
    files = []
    shutil.copyfile(os.path.join(args["quantised"], gguf), os.path.join(release, gguf))
    files.append((gguf, _sha256_file(os.path.join(release, gguf))))
    for n in names:
        shutil.copyfile(os.path.join(folder, n), os.path.join(release, "safetensors", n))
        files.append((f"safetensors/{n}", _sha256_file(os.path.join(release, "safetensors", n))))
    card = _card(prose, tables(events, candidate), files, args["base"], catalogue_entry(args["base"], BLOCK))
    for into in (release, args["out"]):
        _write(into, "README.md", card)
        _write(into, "LICENSE", licence)
        _write(into, "NOTICE", notice)
        _branding(args, into)
    return {}
