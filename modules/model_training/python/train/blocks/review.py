# The checks of `review-data` (docs/plans/archive/model-training-team.md R13, R14; its build notes "What is copied from the Pico
# V3 tools"): the Pico V3 dataset review gate, `dataset_review_v3.py`, and the checks of the earlier gate it adds to,
# `dataset_review.py` of its snapshot, both of the Pico V3 tools at their commit 5b885f55, under Apache-2.0 (the owner,
# record training-engine-from-pico-v3). Each check asks a hostile question of the rows and the decision of each is the
# tools' own, unchanged: the same constants, the same rules, the checks in their order — the nine of V3 first, then
# the V2 gate's `target_arguments`, `context_argument_fidelity`, `context_arguments_valid`, `tool_surface`,
# `degenerate_targets`, `duplicate_rows` and `empty_fields`.
#
# What changes, and nothing else:
#
# - a finding names its rows by their position in the set, counted from 1, and holds no row's id, no tool's name and no
#   text a row holds (R14 (4)): its count and its positions, under the check's name, which is a fixed code;
# - every finding fails the job (the notes' command is `dataset_review_v3.py --warn-as-block`), so a `warn` of the gate
#   is a refusal here too;
# - the checks that need what only a corpus of the earlier model has are not carried: `check_split_population` (a
#   `splitBand` of the corpus), `check_review_verdicts` (the data-reviewer's refusals are `import-rows`' gate),
#   `check_excluded_agents` and `check_eval_screen_leakage` (a list of the production agents, and the earlier model's
#   evaluation files; the leak of a row into an evaluation set is `leak`'s), and `duplicate-id` (an id used twice is
#   refused by `import-rows` and by the reader of a set, so no set reaches this block with one);
# - `duplicate-row` keys a row with no `agentId`, `caseId` and `turnIndex` of its own by its messages and its target:
#   keyed by the target alone, as the gate keys a corpus row, every conversation that ends in the same call would be a
#   duplicate of every other;
# - a tool schema with a `type` the review does not know raises `ReviewFault` naming the row, not the type, where the
#   gate's `argcheck` raised on it.
#
# The gate's negative control, the earlier model's training file whose 795 fused targets it must find exactly, is a
# fixture of the unit test, with the number of rows the fixture holds.

import hashlib
import json
import re
from collections import Counter

#: Empty arguments on a tool that declares required properties: no legitimate instance, so the tolerance is zero.
MAX_EMPTY_REQUIRED_ARG_CALLS = 0
#: A target repeating the same (name, arguments) more than this many times is degenerate.
MAX_IDENTICAL_TARGET_CALLS = 3
#: The floor of a prefix match of a fused final answer, in characters.
MIN_FUSED_PREFIX_CHARS = 100
#: The earlier builder's stamp on every reconstructed call: a signature of the legacy fused rows.
LEGACY_FUSED_TOOLUSE_PREFIX = "tooluse_e2b"
#: Text before a call that is too long to be a genuine preamble.
MAX_PREAMBLE_CHARS = 200
#: Caps a builder has used to cut a target. An exact hit is a signature, not proof.
KNOWN_TARGET_CAPS = (600, 1000, 2000, 4000, 8000, 8192, 16384)
#: A target ending on one of these was cut inside a clause.
DANGLING_ENDINGS = frozenset(",;([{")
#: Words that almost never end a complete English sentence.
DANGLING_WORDS = frozenset({
    "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "by",
    "for", "from", "with", "as", "is", "are", "was", "were", "be", "been",
    "that", "which", "than", "then", "so", "because", "while", "when", "where",
    "if", "into", "over", "under", "about", "like", "via", "per", "not", "no",
})
#: Short elliptical questions legitimately end on a preposition; only a long target ending that way is a cut clause.
MIN_DANGLING_CHARS = 60
#: Families whose target must end the turn.
STOP_FAMILY_IDS = frozenset({"A", "B", "C"})
STOP_FAMILY_NAMES = frozenset({
    "answer-after-results", "answer-after-result",
    "repeated-call-notice", "repeated-call",
    "step-limit-nudge", "step-limit",
})
# A URL: "http://" or "https://" and then characters up to white space, an angle bracket, a quote or a closing
# bracket. Matches "https://example.com/order?id=1", not "example.com" alone.
URL_RE = re.compile(r"https?://[^\s<>\"')\]]+")
# A figure: a dollar amount, a percentage, or a number with thousands separators. Matches "$1,234.50", "15 %",
# "12,000"; not "1234" alone.
FIGURE_RE = re.compile(
    r"\$\s?\d[\d,]*(?:\.\d+)?"
    r"|\d[\d,]*(?:\.\d+)?\s?%"
    r"|\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b"
)
# A sentence that attributes what it states to a source of its own: "according to", "the page", "source:" and so on.
ATTRIBUTION_RE = re.compile(
    r"\b(?:according to|per the|the (?:page|site|article|source|report)"
    r"|source:|reported(?:ly)?|states? that|shows? that)\b",
    re.IGNORECASE,
)
SENTENCE_RE = re.compile(r"(?<=[.!?])\s+")

#: JSON Schema `type` -> the Python types that satisfy it (argcheck.py's table, unchanged).
_TYPES = {
    "string": (str,),
    "number": (int, float),
    "integer": (int,),
    "boolean": (bool,),
    "array": (list,),
    "object": (dict,),
    "null": (type(None),),
}


class ReviewFault(Exception):
    """A row the review cannot read: its message names the row by position and says no more."""


class Finding:
    """One check's finding: its code, the count it measures and the positions of the rows it holds."""

    __slots__ = ("check", "count", "rows")

    def __init__(self, check, count, rows):
        self.check = check
        self.count = count
        self.rows = rows


def _target_text(message):
    return " ".join(
        b.get("text", "") for b in (message.get("content") or []) if isinstance(b, dict) and b.get("type") == "text"
    )


def _tool_uses(message):
    return [b for b in (message.get("content") or []) if isinstance(b, dict) and b.get("type") == "toolUse"]


def _target(row):
    return row.get("target") or {}


def _schemas(row):
    return {t["name"]: (t.get("inputSchema") or {}) for t in (row.get("tools") or []) if isinstance(t, dict) and t.get("name")}


def _context_calls(row):
    return [
        block
        for message in (row.get("messages") or [])
        if isinstance(message, dict) and message.get("role") == "assistant"
        for block in (message.get("content") or [])
        if isinstance(block, dict) and block.get("type") == "toolUse"
    ]


def _meta(row):
    return row.get("meta") or {}


def _positions(rows, hit):
    """The positions, from 1, of the rows `hit` holds of."""
    return [n for n, row in enumerate(rows, start=1) if hit(row)]


def _type_ok(value, declared):
    if declared is None:
        return True
    names = declared if isinstance(declared, list) else [declared]
    for name in names:
        allowed = _TYPES.get(name)
        if allowed is None:
            raise ValueError("an unknown schema type")
        if name == "integer" and isinstance(value, bool):
            continue
        if name == "boolean" and not isinstance(value, bool):
            continue
        if name == "number" and isinstance(value, bool):
            continue
        if isinstance(value, allowed):
            return True
    return False


def validate_call(name, args, schemas):
    """(is_valid, reason) as argcheck.py's `validate_call`: the reason is `` exactly when the call is valid."""
    if name not in schemas:
        return False, "unknown-tool"
    if not isinstance(args, dict):
        return False, "args-not-object"
    schema = schemas[name]
    props = schema.get("properties") or {}
    required = schema.get("required") or []
    for key in required:
        if key not in args:
            return False, f"missing-required:{key}"
        value = args[key]
        if value is None or (isinstance(value, str) and not value.strip()):
            return False, f"empty:{key}"
    for key, value in args.items():
        spec = props.get(key)
        if spec is None:
            if schema.get("additionalProperties") is False:
                return False, f"unexpected:{key}"
            continue
        if not _type_ok(value, spec.get("type")):
            return False, f"type:{key}"
        choices = spec.get("enum")
        if choices is not None and value not in choices:
            return False, f"enum:{key}"
    return True, ""


def _valid(position, name, args, schemas):
    try:
        return validate_call(name, args, schemas)
    except ValueError:
        raise ReviewFault(f"row {position} offers a tool whose schema has a type the review does not know") from None


def _reference_text(row):
    for container in (row, _meta(row)):
        for key in ("referenceText", "finalReply"):
            value = container.get(key)
            if isinstance(value, str) and value.strip():
                return " ".join(value.split())
    return None


def target_fusion(row):
    """Whether a target is a fused final answer: text and a call, the text the turn's final reply whole or as a prefix
    of at least 100 characters, or a call carrying the legacy stamp."""
    target = _target(row)
    text = _target_text(target)
    calls = _tool_uses(target)
    if not text or not calls:
        return False
    reference = _reference_text(row)
    normalized = " ".join(text.split())
    if reference:
        if normalized == reference:
            return True
        if len(normalized) >= MIN_FUSED_PREFIX_CHARS and reference.startswith(normalized):
            return True
    return any(str(c.get("toolUseId") or "").startswith(LEGACY_FUSED_TOOLUSE_PREFIX) for c in calls)


def check_fused_targets(rows):
    hits = _positions(rows, target_fusion)
    return [Finding("fused-target", len(hits), hits)] if hits else []


def check_text_before_call(rows):
    hits = _positions(rows, lambda r: bool(_target_text(_target(r)).strip()) and bool(_tool_uses(_target(r))))
    return [Finding("text-before-call", len(hits), hits)] if hits else []


def check_truncated_targets(rows):
    hits, cap_only = [], []
    for position, row in enumerate(rows, start=1):
        target = _target(row)
        text = _target_text(target).strip()
        if not text:
            continue
        calls = _tool_uses(target)
        reference = _reference_text(row)
        normalized = " ".join(text.split())
        legacy = any(str(call.get("toolUseId") or "").startswith(LEGACY_FUSED_TOOLUSE_PREFIX) for call in calls)
        why = ""
        if reference and normalized != reference and reference.startswith(normalized):
            why = "prefix of the final reply"
        elif _meta(row).get("truncated") is True:
            why = "flagged truncated"
        elif len(text) in KNOWN_TARGET_CAPS and legacy:
            why = "exactly at a cap"
        elif text[-1] in DANGLING_ENDINGS:
            why = "ends on a dangling mark"
        elif text[-1].isalnum():
            words = re.findall(r"[A-Za-z']+", text)
            if words and words[-1].lower() in DANGLING_WORDS and len(text) > MIN_DANGLING_CHARS:
                why = "ends on a dangling word"
        if why:
            hits.append(position)
        elif len(text) in KNOWN_TARGET_CAPS:
            cap_only.append(position)
    out = []
    if hits:
        out.append(Finding("truncated-target", len(hits), hits))
    if cap_only:
        out.append(Finding("target-cap", len(cap_only), cap_only))
    return out


def check_preamble_length(rows):
    def long_preamble(row):
        target = _target(row)
        text = _target_text(target)
        return bool(text) and bool(_tool_uses(target)) and len(" ".join(text.split())) > MAX_PREAMBLE_CHARS

    hits = _positions(rows, long_preamble)
    return [Finding("preamble-length", len(hits), hits)] if hits else []


def check_answer_ordering(rows):
    """An answer may not precede the tool result it relies on: the target is text alone and the last assistant turn
    before it called a tool whose result is absent from the history."""

    def hit(row):
        target = _target(row)
        if not _target_text(target) or _tool_uses(target):
            return False
        messages = row.get("messages") or []
        last_call = None
        for index in range(len(messages) - 1, -1, -1):
            message = messages[index]
            if isinstance(message, dict) and message.get("role") == "assistant" and _tool_uses(message):
                last_call = index
                break
        if last_call is None:
            return False
        return not any(
            isinstance(block, dict) and block.get("type") == "toolResult"
            for message in messages[last_call + 1:]
            for block in (message.get("content") or [])
        )

    hits = _positions(rows, hit)
    return [Finding("answer-before-result", len(hits), hits)] if hits else []


def _v3_family(row):
    for key in ("v3Family", "family"):
        value = _meta(row).get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _is_stop_family(family):
    if not family:
        return False
    first = re.split(r"[.\s:]", family, maxsplit=1)[0]
    return first in STOP_FAMILY_IDS or family.lower() in STOP_FAMILY_NAMES


def check_stop_family(rows):
    def hit(row):
        if not _tool_uses(_target(row)):
            return False
        return _is_stop_family(_v3_family(row)) or _meta(row).get("kind") == "answer-turn"

    hits = _positions(rows, hit)
    return [Finding("stop-family-call", len(hits), hits)] if hits else []


def _canonical_call(call):
    return (str(call.get("name") or ""), json.dumps(call.get("input") or {}, sort_keys=True, separators=(",", ":"), default=str))


def _repeat_allowed(row):
    meta = _meta(row)
    return (
        meta.get("v3Family") == "E"
        or meta.get("allowRepeat") is True
        or (meta.get("review") or {}).get("repeatAllowed") is True
    )


def check_identical_repeats(rows):
    def hit(row):
        if _repeat_allowed(row):
            return False
        calls = _tool_uses(_target(row))
        if not calls:
            return False
        prior = {_canonical_call(call) for call in _context_calls(row)}
        return any(_canonical_call(call) in prior for call in calls)

    hits = _positions(rows, hit)
    return [Finding("identical-repeat", len(hits), hits)] if hits else []


def _tool_results_text(row):
    chunks = []
    for message in row.get("messages") or []:
        for block in message.get("content") or []:
            if not isinstance(block, dict) or block.get("type") != "toolResult":
                continue
            content = block.get("content")
            chunks.append(content if isinstance(content, str) else json.dumps(content, sort_keys=True, default=str))
            if block.get("structuredContent") is not None:
                chunks.append(json.dumps(block["structuredContent"], sort_keys=True, default=str))
    return "\n".join(chunks).replace("\\/", "/").replace("&amp;", "&")


def _url_variants(url):
    base = url.rstrip(".,;:!?")
    return {base, base.rstrip("/"), base.replace("&amp;", "&")}


def check_ungrounded_urls(rows):
    def hit(row):
        if _meta(row).get("allowExternalCitations") is True:
            return False
        urls = URL_RE.findall(_target_text(_target(row)))
        if not urls:
            return False
        results = _tool_results_text(row)
        if not results and _v3_family(row) != "A":
            return False
        missing = [u for u in dict.fromkeys(urls) if not any(v in results for v in _url_variants(u))]
        return bool(missing)

    hits = _positions(rows, hit)
    return [Finding("ungrounded-url", len(hits), hits)] if hits else []


def _figure_in(raw, results):
    digits = re.sub(r"[^\d.]", "", raw)
    variants = {raw.strip(), digits}
    if re.fullmatch(r"\d+", digits):
        variants.add(f"{int(digits):,}")
        variants.add(f"{int(digits):.2f}")
    elif re.fullmatch(r"\d+\.\d+", digits):
        try:
            number = float(digits)
            variants.add(f"{number:,}")
            variants.add(f"{number:.2f}")
            variants.add(f"{number:,.2f}")
        except ValueError:
            pass
    return any(v and v in results for v in variants)


def check_ungrounded_figures(rows):
    blocking, warning = [], []
    for position, row in enumerate(rows, start=1):
        text = _target_text(_target(row))
        results = _tool_results_text(row)
        if not text or not results:
            continue
        figures = list(dict.fromkeys(FIGURE_RE.findall(text)))
        missing = [f for f in figures if not _figure_in(f, results)]
        if not missing:
            continue
        sentences = [s for s in SENTENCE_RE.split(text) if s.strip()]
        attributed = any(ATTRIBUTION_RE.search(s) and any(f in s for f in missing) for s in sentences)
        (blocking if attributed else warning).append(position)
    out = []
    if blocking:
        out.append(Finding("ungrounded-figure", len(blocking), blocking))
    if warning:
        out.append(Finding("figure-unverified", len(warning), warning))
    return out


def check_target_arguments(rows):
    """No target may teach a call that violates its own tool's schema."""
    hits, count = [], 0
    for position, row in enumerate(rows, start=1):
        schemas = _schemas(row)
        bad = [c for c in _tool_uses(_target(row)) if not _valid(position, c.get("name"), c.get("input"), schemas)[0]]
        if bad:
            hits.append(position)
            count += len(bad)
    return [Finding("target-arguments", count, hits)] if hits else []


def check_context_argument_fidelity(rows):
    """A context that demonstrates `{}` for a tool that declares required properties: the model imitates the context it
    is shown. `{}` for a tool that declares nothing required is the correct replay."""
    total = empty_required = 0
    hits = []
    for position, row in enumerate(rows, start=1):
        schemas = _schemas(row)
        found = False
        for call in _context_calls(row):
            total += 1
            args = call.get("input")
            if not (isinstance(args, dict) and not args):
                continue
            if (schemas.get(call.get("name")) or {}).get("required") or []:
                empty_required += 1
                found = True
        if found:
            hits.append(position)
    if total == 0 or empty_required <= MAX_EMPTY_REQUIRED_ARG_CALLS:
        return []
    return [Finding("context-argument-fidelity", empty_required, hits)]


def check_context_arguments_valid(rows):
    """Replayed calls must satisfy their schemas, not merely be non-empty."""
    hits, count = [], 0
    for position, row in enumerate(rows, start=1):
        schemas = _schemas(row)
        bad = [c for c in _context_calls(row) if not _valid(position, c.get("name"), c.get("input"), schemas)[0]]
        if bad:
            hits.append(position)
            count += len(bad)
    return [Finding("context-arguments-valid", count, hits)] if hits else []


def check_tool_surface(rows):
    """A call the model could not have made must not appear as though it could."""
    off, off_rows, no_schema, no_schema_rows = 0, [], 0, []
    for position, row in enumerate(rows, start=1):
        schemas = _schemas(row)
        calls = _tool_uses(_target(row)) + _context_calls(row)
        missing = [c for c in calls if c.get("name") not in schemas]
        if missing:
            off += len(missing)
            off_rows.append(position)
        bare = [name for name, sch in schemas.items() if not isinstance(sch, dict) or "type" not in sch]
        if bare:
            no_schema += len(bare)
            no_schema_rows.append(position)
    out = []
    if off:
        out.append(Finding("tool-surface", off, off_rows))
    if no_schema:
        out.append(Finding("tool-schema-present", no_schema, no_schema_rows))
    return out


def check_degenerate_targets(rows):
    """No target may teach a repeat loop."""

    def hit(row):
        sigs = Counter((c.get("name"), json.dumps(c.get("input"), sort_keys=True)) for c in _tool_uses(_target(row)))
        return any(n > MAX_IDENTICAL_TARGET_CALLS for n in sigs.values())

    hits = _positions(rows, hit)
    return [Finding("degenerate-target", len(hits), hits)] if hits else []


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def _row_key(row):
    identity = (row.get("agentId") or _meta(row).get("agentId"), row.get("caseId") or _meta(row).get("caseId"),
                row.get("turnIndex") if row.get("turnIndex") is not None else _meta(row).get("turnIndex"))
    if all(part is None for part in identity):
        return (_digest(row.get("messages")), _digest(row.get("target")))
    return (*identity, _digest(row.get("target")))


def check_duplicate_rows(rows):
    """Exact duplicates inflate a population and skew a split silently."""
    seen, hits = set(), []
    for position, row in enumerate(rows, start=1):
        key = _row_key(row)
        if key in seen:
            hits.append(position)
        seen.add(key)
    return [Finding("duplicate-row", len(hits), hits)] if hits else []


def check_empty_fields(rows):
    """A row that teaches nothing, or teaches emptiness."""
    empty = _positions(rows, lambda r: not _target(r).get("content"))
    no_tools = _positions(rows, lambda r: not (r.get("tools") or []))
    out = []
    if empty:
        out.append(Finding("empty-target", len(empty), empty))
    if no_tools:
        out.append(Finding("no-tool-surface", len(no_tools), no_tools))
    return out


#: The gate's order: the loop checks first, then the inherited ones.
CHECKS = (
    check_fused_targets,
    check_text_before_call,
    check_truncated_targets,
    check_preamble_length,
    check_answer_ordering,
    check_stop_family,
    check_identical_repeats,
    check_ungrounded_urls,
    check_ungrounded_figures,
    check_target_arguments,
    check_context_argument_fidelity,
    check_context_arguments_valid,
    check_tool_surface,
    check_degenerate_targets,
    check_duplicate_rows,
    check_empty_fields,
)


def review_rows(rows):
    """Every finding of every check, in the gate's order."""
    found = []
    for check in CHECKS:
        found.extend(check(rows))
    return found
