// A TeamPack Python environment's lock and licences (docs/plans/archive/nonneural-3d-modeler.md R8): every distribution pinned with
// `==` and at least one `--hash=sha256:`, every distribution's licence on the owner's allow-list at the version the
// lock pins, and the four OpenCascade-based distributions refused by name (the owner's answer to
// `modeler-occt-licence`, 2026-10-24). `parseLock` is the harness's reader: the installer's pack step (R2 (b)), the
// unit test over the tree (A4) and the environment image's digest (R5) read distributions through it. The wheel
// download (`pip download -r`) and the host venv's install (`pip install -r`) read the same file with pip's own
// parser, so `parseLock` accepts only lines whose meaning is the same under pip's: a comment line ending in a
// backslash, a continuation not preceded by a space and a comment after a pin are refused (pip never continues a
// comment line, glues a continued line to the next, and drops everything from ` #` on — the code review's
// R5-SECURITY-002, where `# note \` hid the next line's distribution from the checks while pip installed it); and so
// is any line break pip splits at besides `\n` (Python's `str.splitlines()`: `\r` but a CRLF's, `\v`, `\f`, `\x1c`–`\x1e`,
// `\x85`, U+2028 and U+2029 — R6-SECURITY-001, where a `\r` hid a second pin on the same `\n` line).

import { present } from './assert-present.js';
import { PYTHON_LICENCE_IDS, PYTHON_LICENCES_BY_NAME } from './licences.js';

/** The OpenCascade-based distributions no lock may name (R8; the owner's answer to `modeler-occt-licence`). */
const REFUSED_PYTHON_DISTRIBUTIONS = ['cadquery', 'cadquery-ocp', 'build123d', 'pythonocc-core'] as const;

/** One pinned distribution of a lock, as `parseLock` read it. */
export interface LockedDistribution {
  readonly name: string;
  readonly version: string;
  /** Every `--hash=sha256:` value the line carries, in its order. */
  readonly hashes: readonly string[];
}

const HASH = /--hash=sha256:([0-9a-f]{64})/g;

/**
 * A distribution name as pip compares it: every run of `-`, `_` and `.` made one `-`, then lowercased — the Python
 * Packaging User Guide's "Name normalization", `re.sub(r"[-_.]+", "-", name).lower()` (packaging.python.org,
 * specifications/name-normalization, read 2026-11-03). Every comparison of a lock's names — the OpenCascade refusal,
 * the licences lookup, the by-name admissions — goes through it, so `CadQuery_OCP` is `cadquery-ocp`.
 */
export function canonicalName(name: string): string {
  return name.replace(/[-_.]+/g, '-').toLowerCase();
}
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** One line's distribution, or why the line is refused: parsed by hand, so no backtracking is possible. */
function lockLine(
  line: string,
): { readonly problem: string } | { readonly problem?: undefined; readonly distribution: LockedDistribution } {
  const eq = line.indexOf('==');
  if (eq <= 0)
    return { problem: `it does not pin a distribution as name==version (it is ${JSON.stringify(line.slice(0, 80))})` };
  const name = line.slice(0, eq);
  if (!NAME.test(name)) return { problem: `${JSON.stringify(name)} is not a distribution name` };
  const rest = line.slice(eq + 2);
  const end = /[ \t[;]/.exec(rest)?.index ?? rest.length;
  const version = rest.slice(0, end);
  if (version === '') return { problem: `${name} pins no version` };
  const hashes = [...rest.matchAll(HASH)].flatMap((h) => (h[1] === undefined ? [] : [h[1]]));
  if (hashes.length === 0) return { problem: `${name} carries no --hash=sha256: pin (R8)` };
  return { distribution: { name, version, hashes } };
}

/**
 * The line breaks pip splits a lock at besides `\n`: pip's `req_file.preprocess` splits it with Python's
 * `str.splitlines()` (pip 26.2.1, `pip/_internal/req/req_file.py:168`), which breaks at these code points too
 * (enumerated under Python 3.14, 2026-11-03). `\r` is one of them, allowed only as the end of a CRLF, which both
 * readers end the line at.
 */
const OTHER_LINE_BREAKS: ReadonlySet<number> = new Set([0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);

/**
 * The problem of a lock holding a line break pip honours and a `\n` split does not, naming its line and code point;
 * undefined when there is none (helper of {@link parseLock}). Read whole, such a line hid a pin from the checks that
 * pip installed (the code review's R6-SECURITY-001).
 */
function otherLineBreak(lines: readonly string[]): string | undefined {
  for (const [i, line] of lines.entries()) {
    const body = line.endsWith('\r') ? line.slice(0, -1) : line;
    for (const char of body) {
      const code = present(char.codePointAt(0), 'a code point');
      if (OTHER_LINE_BREAKS.has(code)) {
        const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
        return `line ${String(i + 1)} holds ${name}, at which pip ends a line: pip would read what follows as a line of its own`;
      }
    }
  }
  return undefined;
}

/**
 * The entry that begins at `lines[start]`, read as pip reads it (helper of {@link parseLock}): `''` for a comment or
 * a blank; an entry continued with a trailing backslash, as pip writes its own --hash lines, joined with the next;
 * `last` the index of its last line. The problem when pip would read it differently (R5-SECURITY-002).
 */
function joinedEntry(
  lines: readonly string[],
  start: number,
):
  | { readonly problem: string }
  | { readonly problem?: undefined; readonly entry: string; readonly first: number; readonly last: number } {
  const first = start + 1;
  let entry = lines[start]?.trim() ?? '';
  if (entry.startsWith('#')) {
    if (entry.endsWith('\\'))
      return {
        problem: `line ${String(first)} is a comment ending in a backslash, which pip does not continue: pip reads the next line as an entry of its own`,
      };
    return { entry: '', first, last: start };
  }
  let n = start;
  while (entry.endsWith('\\') && n + 1 < lines.length) {
    if (!/\s\\$/.test(entry))
      return {
        problem: `line ${String(n + 1)} ends in a backslash with no space before it: pip would join it to the next line with none`,
      };
    n += 1;
    entry = `${entry.slice(0, -1).trimEnd()} ${(lines[n] ?? '').trim()}`;
  }
  if (/\s#/.test(entry))
    return {
      problem: `line ${String(first)} carries a comment after its pin, from which pip drops the rest of the entry`,
    };
  return { entry, first, last: n };
}

/**
 * The lock's distributions, or the problem the lock has: a comment line (`#`) or a blank is skipped — a lock of
 * nothing else pins nothing, and is read as no distribution — and every other non-empty line must pin one distribution with `==` and at least one sha256 hash (R8). `-r`/`-e`/option lines are
 * refused: a lock is flat. Refused too, as reading differently under pip's parser (pip's `req_file.py`
 * `join_lines` and `ignore_comments`, `COMMENT_RE = (^|\s+)#.*$`): a comment line ending in `\`, which pip ends
 * rather than continues; a continuation whose `\` follows no space, which pip glues to the next line; and a `#`
 * after a space in an entry, from which pip drops the rest (R5-SECURITY-002); and a line break pip splits at besides
 * `\n` and a CRLF's `\r` (R6-SECURITY-001).
 */
export function parseLock(text: string):
  | {
      readonly problem: string;
    }
  | { readonly problem?: undefined; readonly distributions: readonly LockedDistribution[] } {
  const distributions: LockedDistribution[] = [];
  const lines = text.split('\n');
  const otherBreak = otherLineBreak(lines);
  if (otherBreak !== undefined) return { problem: otherBreak };
  let n = 0;
  while (n < lines.length) {
    const joined = joinedEntry(lines, n);
    if (joined.problem !== undefined) return { problem: joined.problem };
    n = joined.last + 1;
    if (joined.entry === '') continue;
    const read = lockLine(joined.entry);
    if (read.problem !== undefined) return { problem: `line ${String(joined.first)} ${read.problem}` };
    distributions.push(read.distribution);
  }
  // A lock may pin nothing: its environment is the bare interpreter (model-training-team Answered 33, 2026-11-26).
  return { distributions };
}

/** One entry of a lock's licences.json (R8): what the distribution is licensed by, read where and when. */
interface DistributionLicence {
  readonly distribution: string;
  readonly version: string;
  readonly licence: string;
  readonly url: string;
  readonly read: string;
}

/** The licences entries, each field a non-empty string, or the problem (helper of {@link lockLicencesProblem}). */
function readEntries(
  licences: unknown,
): { readonly problem: string } | { readonly problem?: undefined; readonly entries: readonly DistributionLicence[] } {
  if (!Array.isArray(licences)) return { problem: 'licences.json must be a list of entries' };
  const entries: DistributionLicence[] = [];
  for (const [i, raw] of licences.entries()) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
      return { problem: `licences[${String(i)}] must be an object` };
    const o = raw as Record<string, unknown>;
    const entry: Record<string, string> = {};
    for (const key of ['distribution', 'version', 'licence', 'url', 'read']) {
      const value = o[key];
      if (typeof value !== 'string' || value === '')
        return { problem: `licences[${String(i)}].${key} must be a non-empty string` };
      entry[key] = value;
    }
    entries.push(entry as unknown as DistributionLicence);
  }
  return { entries };
}

/** The lock side of the comparison (helper of {@link lockLicencesProblem}): every pinned distribution licensed. */
function lockAgainstEntries(
  lock: readonly LockedDistribution[],
  entries: readonly DistributionLicence[],
): string | undefined {
  const byName = new Map(entries.map((e) => [canonicalName(e.distribution), e]));
  for (const d of lock) {
    const name = canonicalName(d.name);
    const refused = (REFUSED_PYTHON_DISTRIBUTIONS as readonly string[]).find(
      (r) => name === r || name.startsWith(`${r}-`),
    );
    if (refused !== undefined)
      return `${d.name} names an OpenCascade-based distribution (${refused}), which the owner excluded (record modeler-occt-licence, 2026-10-24)`;
    const entry = byName.get(name);
    if (entry === undefined) return `${d.name} has no entry in licences.json`;
    if (entry.version !== d.version)
      return `${d.name}: the lock pins ${d.version}, licences.json says ${entry.version}`;
    if (
      !(PYTHON_LICENCE_IDS as readonly string[]).includes(entry.licence) &&
      !PYTHON_LICENCES_BY_NAME.some((p) => p.distribution === name && p.licence === entry.licence)
    )
      return `${d.name}: licence ${entry.licence} is off the allow-list (adding an id is the owner's decision)`;
  }
  return undefined;
}

/** The licences side (helper of {@link lockLicencesProblem}): no entry for a distribution the lock does not pin. */
function entriesAgainstLock(
  entries: readonly DistributionLicence[],
  lock: readonly LockedDistribution[],
): string | undefined {
  for (const entry of entries)
    if (!lock.some((d) => canonicalName(d.name) === canonicalName(entry.distribution)))
      return `licences.json names ${entry.distribution}, which the lock does not pin`;
  return undefined;
}

/**
 * Why a lock and its licences file disagree, or a distribution is off the allow-list (R8): undefined when they pass.
 * `licences` is the parsed licences.json; its shape is checked here, so the caller need not validate it first.
 */
export function lockLicencesProblem(lock: readonly LockedDistribution[], licences: unknown): string | undefined {
  const read = readEntries(licences);
  if (read.problem !== undefined) return read.problem;
  return lockAgainstEntries(lock, read.entries) ?? entriesAgainstLock(read.entries, lock);
}
