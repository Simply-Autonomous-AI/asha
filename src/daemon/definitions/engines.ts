// An engine (docs/plans/archive/model-builds.md R1, R4): a file `engines/<id>.json` of the checkout or installation the daemon
// runs from, naming a llama.cpp repository and commit that asha builds once on the machine, with the security analysis
// on record that lets it be built. Checked here, where it is loaded, with its record and the analysis prompt read
// through the reader it is given: a file whose analysis does not match its commit, or reports a high finding or a
// medium the owner has not accepted by name, is refused, naming the file and the field, so a daemon cannot build a
// commit whose record is missing.

import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';

import type { TeamPackManifest } from '../../shared/modules.js';
import { closedObject, DefinitionError, matching, str } from './index.js';

/** The tools an engine may also build from its commit (R26): the quantiser and the converter. */
const ENGINE_TOOLS = ['quantize', 'convert'] as const;
type EngineTool = (typeof ENGINE_TOOLS)[number];

/** The licence of the engine's tree at its commit: its `LICENSE` file, by URL and sha256, and the date it was read. */
interface EngineLicense {
  readonly id: string;
  readonly source: string;
  readonly sha256: string;
  readonly verified: string;
}

/** An upstream release (R4): the commit a release tag of ggml-org/llama.cpp peels to. */
interface UpstreamReleaseAnalysis {
  readonly basis: 'upstream-release';
  readonly tag: string;
  /** The annotated tag's own object, or null for a tag that is not annotated. */
  readonly tagObject: string | null;
  readonly verified: string;
  readonly record: string;
}

/** A diff review (R4, R6): the whole diff from the newest upstream release that is an ancestor, reviewed on record. */
interface DiffReviewAnalysis {
  readonly basis: 'diff-review';
  readonly base: { readonly tag: string; readonly commit: string };
  readonly diffSha256: string;
  readonly files: number;
  readonly record: string;
  readonly reviewed: string;
  readonly verified: string;
  readonly reviewer: { readonly model: string; readonly promptSha256: string };
  readonly findings: { readonly high: number; readonly medium: number; readonly low: number };
  /** Each medium finding the owner accepted by name (R4); absent when there is none. */
  readonly accepted?: readonly AcceptedFinding[];
}

/**
 * A medium finding of a diff review that the owner accepted by name (R4; the owner's answer to the record
 * `model-builds-engine-b-mirror`, 2026-11-27): its id in the record, the decision record that accepted it, and the
 * date. The record's `## Findings` says so in one sentence, {@link acceptedSentence}.
 */
interface AcceptedFinding {
  readonly finding: string;
  readonly decision: string;
  readonly date: string;
}

/** An `engines/<id>.json`, as {@link parseEngine} accepts it. */
export interface Engine {
  readonly id: string;
  readonly repo: string;
  /** Provenance only: never fetched (R7 fetches by `commit`). */
  readonly ref: string;
  readonly commit: string;
  readonly cmake: readonly string[];
  readonly license: EngineLicense;
  readonly analysis: UpstreamReleaseAnalysis | DiffReviewAnalysis;
  /** Absent for an engine with none. */
  readonly tools?: readonly EngineTool[];
}

/** A tree file's text by its path from the root (`engines/analyses/<id>.md`), or undefined when there is none. */
export type TreeReader = (path: string) => string | undefined;

/** The one repository an upstream release can come from (R4). */
const UPSTREAM_REPO = 'ggml-org/llama.cpp';
/** The prompt a diff review is written from, by its path from the root (R4, R6). */
const ANALYSIS_PROMPT = 'engines/analysis-prompt.md';

/**
 * The nine headings of the analysis prompt, in order (R4, the build notes' "The analysis prompt"): a `diff-review`
 * record holds each as a level-two heading, `## <heading>`, with text under it, like its `## Files` section.
 */
export const ANALYSIS_HEADINGS = [
  'Identity',
  'Network',
  'Files and processes',
  "The server's surface",
  'The build',
  'Binary and generated content',
  'Parsing of the model file',
  'Code asha never runs',
  'Findings',
] as const;

/**
 * R1's patterns. An engine id: "llama-cpp-1.0.0" matches, "Llama" does not
 * (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C63%7D%24&testString=llama-cpp-1.0.0%0ALlama).
 */
const ENGINE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/**
 * `<owner>/<name>` on GitHub: "ggml-org/llama.cpp" matches, "-x/y" does not
 * (https://regex101.com/?regex=%5E%5BA-Za-z0-9%5D%5BA-Za-z0-9-%5D%7B0%2C38%7D%2F%5BA-Za-z0-9._-%5D%7B1%2C100%7D%24&testString=ggml-org%2Fllama.cpp%0A-x%2Fy).
 */
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
/**
 * A tag, a pull request's head or a branch: "refs/tags/v1.0.0" and "refs/pull/30817/head" match, "v1.0.0" does not
 * (https://regex101.com/?regex=%5Erefs%2F(tags%2F%5BA-Za-z0-9._-%5D%2B%7Cpull%2F%5Cd%2B%2Fhead%7Cheads%2F%5BA-Za-z0-9._%2F-%5D%2B)%24&testString=refs%2Ftags%2Fv1.0.0%0Arefs%2Fpull%2F30817%2Fhead%0Av1.0.0).
 */
const REF = /^refs\/(tags\/[A-Za-z0-9._-]+|pull\/\d+\/head|heads\/[A-Za-z0-9._/-]+)$/;
/**
 * A tag's name, as `ref` admits it after `refs/tags/`: "v1.0.0" matches, "v1 0" does not
 * (https://regex101.com/?regex=%5E%5BA-Za-z0-9._-%5D%2B%24&testString=v1.0.0%0Av1%200).
 */
const TAG = /^[A-Za-z0-9._-]+$/;
/**
 * A full commit (or tag object) id, lower case, 40 hexadecimal characters: "b1b770d90d94cad9e9ea5b993bdbc383a522fb28"
 * matches, "B1B770D" does not (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B40%7D%24&testString=b1b770d90d94cad9e9ea5b993bdbc383a522fb28%0AB1B770D).
 */
const COMMIT = /^[0-9a-f]{40}$/;
/**
 * A sha256, lower case, 64 hexadecimal characters: "94f2…010d" written whole matches, "94f2" does not
 * (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d%0A94f2).
 */
const SHA256 = /^[0-9a-f]{64}$/;
/**
 * A date, `YYYY-MM-DD`: "2026-11-25" matches, "25 Nov 2026" does not
 * (https://regex101.com/?regex=%5E%5Cd%7B4%7D-%5Cd%7B2%7D-%5Cd%7B2%7D%24&testString=2026-11-25%0A25%20Nov%202026).
 */
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/**
 * A medium finding's id in a review record: "M1" matches, "H1" does not
 * (https://regex101.com/?regex=%5EM%5Cd%2B%24&testString=M1%0AH1).
 */
const MEDIUM_ID = /^M\d+$/;
/**
 * A decision record's id in `decisions/queue.json`: "model-builds-engine-b-mirror" matches, "Model Builds" does not
 * (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9-%5D%7B0%2C99%7D%24&testString=model-builds-engine-b-mirror%0AModel%20Builds).
 */
const DECISION_ID = /^[a-z0-9][a-z0-9-]{0,99}$/;
/** The options an engine's `cmake` may set (R1), each `=ON` or `=OFF`. */
const CMAKE_OPTIONS = ['-DGGML_METAL', '-DGGML_NATIVE', '-DGGML_ACCELERATE', '-DGGML_BLAS', '-DGGML_LTO'] as const;
/** The most items an engine's `cmake` holds (R1). */
const CMAKE_MAX = 5;
/**
 * An item's `=ON` or `=OFF`, stripped to leave its option: "-DGGML_METAL=ON" matches, "-DGGML_METAL" does not
 * (https://regex101.com/?regex=%3D(ON%7COFF)%24&testString=-DGGML_METAL%3DON%0A-DGGML_METAL).
 */
const ON_OFF = /=(ON|OFF)$/;
/** A header line's separator, `key: value`. */
const HEADER_SEPARATOR = ': ';
/** A record's level-two heading, `## <heading>`. */
const HEADING = '## ';
/** The lines of a Markdown table that are not its rows: its header and its separator. */
const TABLE_HEAD_LINES = 2;

type Obj = Record<string, unknown>;

/**
 * An engine file's contents (R1, R4), `file` its path (its name is the engine's id), the record and the analysis
 * prompt read through `read`. Throws DefinitionError naming `file` and the key at the first problem.
 */
export function parseEngine(raw: unknown, file: string, read: TreeReader): Engine {
  const o = closedObject(
    raw,
    file,
    '',
    ['id', 'repo', 'ref', 'commit', 'cmake', 'license', 'analysis', 'tools'],
    ['tools'],
  );
  const id = matching(o, file, 'id', ENGINE_ID);
  const named = basename(file, '.json');
  if (id !== named) throw new DefinitionError(file, `id "${id}" does not match its file name "${named}"`);
  const repo = matching(o, file, 'repo', REPO);
  const ref = matching(o, file, 'ref', REF);
  const commit = matching(o, file, 'commit', COMMIT);
  const cmake = cmakeList(o['cmake'], file);
  const license = engineLicense(o['license'], file, repo, commit);
  const tools = o['tools'] === undefined ? undefined : toolList(o['tools'], file);
  const ao = closedObjectOf(o['analysis'], file, 'analysis');
  const basis = ao['basis'];
  if (basis !== 'upstream-release' && basis !== 'diff-review')
    throw new DefinitionError(file, 'analysis.basis must be "upstream-release" or "diff-review"');
  const analysis =
    basis === 'upstream-release'
      ? upstreamRelease(ao, file, { id, repo, ref, commit }, read)
      : diffReview(ao, file, { id, commit, tools }, read);
  return { id, repo, ref, commit, cmake, license, analysis, ...(tools === undefined ? {} : { tools }) };
}

/** `analysis` must be an object; its keys are its basis's, checked there. */
function closedObjectOf(raw: unknown, file: string, field: string): Obj {
  if (raw === undefined) throw new DefinitionError(file, `missing field ${field}`);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new DefinitionError(file, `${field} must be an object`);
  return raw as Obj;
}

/** `cmake` (R1): at most five of the closed options, each `=ON` or `=OFF`, none twice. */
function cmakeList(raw: unknown, file: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length > CMAKE_MAX)
    throw new DefinitionError(file, `cmake must be a list of at most ${String(CMAKE_MAX)} items`);
  const seen = new Set<string>();
  return raw.map((item: unknown, i) => {
    const at = `cmake[${String(i)}]`;
    const option = typeof item === 'string' ? item.replace(ON_OFF, '') : undefined;
    if (
      typeof item !== 'string' ||
      option === item ||
      !(CMAKE_OPTIONS as readonly (string | undefined)[]).includes(option)
    )
      throw new DefinitionError(
        file,
        `${at} ${JSON.stringify(item)} must be one of ${CMAKE_OPTIONS.join(', ')} followed by =ON or =OFF`,
      );
    const set = option as string;
    if (seen.has(set)) throw new DefinitionError(file, `${at} sets ${set} a second time`);
    seen.add(set);
    return item;
  });
}

/** `tools` (R1, R26): one or both of quantize and convert, neither twice. */
function toolList(raw: unknown, file: string): readonly EngineTool[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    !raw.every((t: unknown) => (ENGINE_TOOLS as readonly unknown[]).includes(t)) ||
    new Set(raw).size !== raw.length
  )
    throw new DefinitionError(file, `tools must list one or both of ${ENGINE_TOOLS.join(' and ')}, neither twice`);
  return raw as EngineTool[];
}

/** `license` (R1): its `source` exactly the tree's `LICENSE` at the commit. */
function engineLicense(raw: unknown, file: string, repo: string, commit: string): EngineLicense {
  const lo = closedObject(raw, file, 'license.', ['id', 'source', 'sha256', 'verified']);
  const source = str(lo, file, 'source', 'license.');
  const expected = `https://github.com/${repo}/blob/${commit}/LICENSE`;
  if (source !== expected)
    throw new DefinitionError(
      file,
      `license.source "${source}" is not ${expected}, the LICENSE at the engine's commit`,
    );
  return {
    id: str(lo, file, 'id', 'license.'),
    source,
    sha256: matching(lo, file, 'sha256', SHA256, 'license.'),
    verified: matching(lo, file, 'verified', DATE, 'license.'),
  };
}

/** A whole number at `prefix + key`. */
function wholeNumber(o: Obj, file: string, key: string, prefix: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)
    throw new DefinitionError(file, `${prefix}${key} must be a whole number`);
  return v;
}

/** The record's own path (R4): `engines/analyses/<id>.md`, and its text, which must exist. */
function recordText(ao: Obj, file: string, id: string, read: TreeReader): { path: string; text: string } {
  const path = str(ao, file, 'record', 'analysis.');
  const expected = `engines/analyses/${id}.md`;
  if (path !== expected) throw new DefinitionError(file, `analysis.record "${path}" is not ${expected}`);
  const text = read(path);
  if (text === undefined) throw new DefinitionError(file, `analysis.record ${path} does not exist`);
  return { path, text };
}

/**
 * A record's header block (the build notes' "A record's header block"): the fenced block of `key: value` lines it
 * begins with. A record that does not begin with one, or a line that is not `key: value`, is refused.
 */
function headerBlock(text: string, file: string, record: string): ReadonlyMap<string, string> {
  const lines = text.split('\n');
  const close = lines.indexOf('```', 1);
  if (lines[0] !== '```' || close === -1)
    throw new DefinitionError(file, `analysis.record ${record} does not begin with its header block`);
  return new Map(
    lines.slice(1, close).map((line) => {
      const colon = line.indexOf(HEADER_SEPARATOR);
      if (colon <= 0)
        throw new DefinitionError(file, `analysis.record ${record}'s header line "${line}" is not key: value`);
      return [line.slice(0, colon), line.slice(colon + HEADER_SEPARATOR.length)] as const;
    }),
  );
}

/** Each of `expected`'s keys names its value in the header, else a refusal naming the field and both values. */
function headerNames(
  header: ReadonlyMap<string, string>,
  expected: readonly (readonly [key: string, value: string, field: string])[],
  file: string,
  record: string,
): void {
  expected.forEach(([key, value, field]) => {
    const given = header.get(key);
    if (given === undefined)
      throw new DefinitionError(file, `${field}: analysis.record ${record}'s header names no ${key}`);
    if (given !== value)
      throw new DefinitionError(
        file,
        `${field}: analysis.record ${record}'s header names ${key} ${given}, and the engine ${value}`,
      );
  });
}

/** `upstream-release` (R4): the upstream repository, a tag's ref, and a record whose header names the same release. */
function upstreamRelease(
  ao: Obj,
  file: string,
  engine: { readonly id: string; readonly repo: string; readonly ref: string; readonly commit: string },
  read: TreeReader,
): UpstreamReleaseAnalysis {
  closedObject(ao, file, 'analysis.', ['basis', 'tag', 'tagObject', 'verified', 'record']);
  if (engine.repo !== UPSTREAM_REPO)
    throw new DefinitionError(
      file,
      `analysis.basis upstream-release needs repo ${UPSTREAM_REPO}, and the repo is ${engine.repo}; any other repository can only be diff-review`,
    );
  const tag = matching(ao, file, 'tag', TAG, 'analysis.');
  if (engine.ref !== `refs/tags/${tag}`)
    throw new DefinitionError(
      file,
      `ref "${engine.ref}" is not refs/tags/${tag}, the analysis.tag; an upstream-release is a release tag, anything else can only be diff-review`,
    );
  const tagObject = ao['tagObject'] === null ? null : matching(ao, file, 'tagObject', COMMIT, 'analysis.');
  const verified = matching(ao, file, 'verified', DATE, 'analysis.');
  const { path, text } = recordText(ao, file, engine.id, read);
  headerNames(
    headerBlock(text, file, path),
    [
      ['commit', engine.commit, 'commit'],
      ['tag', tag, 'analysis.tag'],
      ['tagObject', String(tagObject), 'analysis.tagObject'],
    ],
    file,
    path,
  );
  return { basis: 'upstream-release', tag, tagObject, verified, record: path };
}

/**
 * `diff-review` (R4): no high finding, every medium accepted by the owner by name, and a record that matches the
 * engine, the diff and the prompt and says each acceptance under its `## Findings`.
 */
function diffReview(
  ao: Obj,
  file: string,
  engine: { readonly id: string; readonly commit: string; readonly tools: readonly EngineTool[] | undefined },
  read: TreeReader,
): DiffReviewAnalysis {
  closedObject(
    ao,
    file,
    'analysis.',
    ['basis', 'base', 'diffSha256', 'files', 'record', 'reviewed', 'verified', 'reviewer', 'findings', 'accepted'],
    ['accepted'],
  );
  const bo = closedObject(ao['base'], file, 'analysis.base.', ['tag', 'commit']);
  const base = {
    tag: matching(bo, file, 'tag', TAG, 'analysis.base.'),
    commit: matching(bo, file, 'commit', COMMIT, 'analysis.base.'),
  };
  const diffSha256 = matching(ao, file, 'diffSha256', SHA256, 'analysis.');
  const files = wholeNumber(ao, file, 'files', 'analysis.');
  const reviewed = matching(ao, file, 'reviewed', DATE, 'analysis.');
  const verified = matching(ao, file, 'verified', DATE, 'analysis.');
  const ro = closedObject(ao['reviewer'], file, 'analysis.reviewer.', ['model', 'promptSha256']);
  const reviewer = {
    model: str(ro, file, 'model', 'analysis.reviewer.'),
    promptSha256: matching(ro, file, 'promptSha256', SHA256, 'analysis.reviewer.'),
  };
  const fo = closedObject(ao['findings'], file, 'analysis.findings.', ['high', 'medium', 'low']);
  const findings = {
    high: wholeNumber(fo, file, 'high', 'analysis.findings.'),
    medium: wholeNumber(fo, file, 'medium', 'analysis.findings.'),
    low: wholeNumber(fo, file, 'low', 'analysis.findings.'),
  };
  if (findings.high !== 0)
    throw new DefinitionError(
      file,
      `analysis.findings: ${String(findings.high)} high; an engine is built only with none (R4)`,
    );
  const accepted = acceptedFindings(ao['accepted'], file);
  if (findings.medium !== (accepted ?? []).length)
    throw new DefinitionError(
      file,
      `analysis.findings: ${String(findings.medium)} medium and ${String((accepted ?? []).length)} accepted by the owner in analysis.accepted; an engine is built only when the owner has accepted every medium by name (R4)`,
    );
  const { path, text } = recordText(ao, file, engine.id, read);
  headerNames(
    headerBlock(text, file, path),
    [
      ['commit', engine.commit, 'commit'],
      ['baseCommit', base.commit, 'analysis.base.commit'],
      ['diffSha256', diffSha256, 'analysis.diffSha256'],
      ['files', String(files), 'analysis.files'],
      ['tools', engine.tools === undefined ? 'none' : engine.tools.join(','), 'tools'],
    ],
    file,
    path,
  );
  checkRecordBody(text, file, path, files);
  checkAcceptedSaid(accepted ?? [], text, file, path);
  const prompt = read(ANALYSIS_PROMPT);
  if (prompt === undefined)
    throw new DefinitionError(file, `analysis.reviewer.promptSha256: ${ANALYSIS_PROMPT} does not exist`);
  const promptSha256 = createHash('sha256').update(prompt).digest('hex');
  if (reviewer.promptSha256 !== promptSha256)
    throw new DefinitionError(
      file,
      `analysis.reviewer.promptSha256 ${reviewer.promptSha256} is not the sha256 of ${ANALYSIS_PROMPT}, ${promptSha256}`,
    );
  return {
    basis: 'diff-review',
    base,
    diffSha256,
    files,
    record: path,
    reviewed,
    verified,
    reviewer,
    findings,
    ...(accepted === undefined ? {} : { accepted }),
  };
}

/** `analysis.accepted` (R4): absent, or a list of the medium findings the owner accepted, none twice. */
function acceptedFindings(raw: unknown, file: string): readonly AcceptedFinding[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new DefinitionError(file, 'analysis.accepted must be a list');
  const seen = new Set<string>();
  return raw.map((item: unknown, i) => {
    const prefix = `analysis.accepted[${String(i)}].`;
    const o = closedObject(item, file, prefix, ['finding', 'decision', 'date']);
    const finding = matching(o, file, 'finding', MEDIUM_ID, prefix);
    if (seen.has(finding))
      throw new DefinitionError(file, `analysis.accepted[${String(i)}]: ${finding} is accepted twice`);
    seen.add(finding);
    return {
      finding,
      decision: matching(o, file, 'decision', DECISION_ID, prefix),
      date: matching(o, file, 'date', DATE, prefix),
    };
  });
}

/** The sentence a record's `## Findings` holds for a medium the owner accepted (R4). */
function acceptedSentence(a: AcceptedFinding): string {
  return `${a.finding} accepted by the owner, ${a.date}, record \`${a.decision}\`.`;
}

/** Each accepted medium is said to be accepted, in its own sentence, under the record's `## Findings` (R4). */
function checkAcceptedSaid(accepted: readonly AcceptedFinding[], text: string, file: string, record: string): void {
  const said = sections(text).find((s) => s.heading === 'Findings')?.body ?? '';
  accepted.forEach((a, i) => {
    const sentence = acceptedSentence(a);
    if (!said.includes(sentence))
      throw new DefinitionError(
        file,
        `analysis.accepted[${String(i)}]: analysis.record ${record}'s ## Findings does not say "${sentence}"`,
      );
  });
}

/** A record's level-two sections, each heading with the text under it up to the next. */
function sections(text: string): readonly { readonly heading: string; readonly body: string }[] {
  const found = text.split('\n').reduce<{ heading: string; body: string[] }[]>((acc, line) => {
    if (line.startsWith(HEADING)) acc.push({ heading: line.slice(HEADING.length).trim(), body: [] });
    else acc.at(-1)?.body.push(line);
    return acc;
  }, []);
  return found.map((s) => ({ heading: s.heading, body: s.body.join('\n') }));
}

/**
 * A `diff-review` record's body (R4): its `## Files` table has exactly `files` rows, beneath its header row and its
 * separator; and the prompt's nine headings are present, in order, each with text under it.
 */
function checkRecordBody(text: string, file: string, record: string, files: number): void {
  const all = sections(text);
  const table = all.find((s) => s.heading === 'Files');
  const rows = (table?.body.split('\n') ?? []).filter((line) => line.trimStart().startsWith('|'));
  const count = Math.max(rows.length - TABLE_HEAD_LINES, 0);
  if (table === undefined || count !== files)
    throw new DefinitionError(
      file,
      `analysis.files: analysis.record ${record}'s ## Files table has ${String(count)} rows, and analysis.files is ${String(files)}`,
    );
  const answered = all.filter((s) => (ANALYSIS_HEADINGS as readonly string[]).includes(s.heading));
  ANALYSIS_HEADINGS.forEach((heading, i) => {
    const at = answered[i];
    if (at?.heading !== heading)
      throw new DefinitionError(
        file,
        `analysis.record ${record} lacks the prompt's heading ${String(i + 1)}, "${heading}", in its place`,
      );
    if (at.body.trim() === '')
      throw new DefinitionError(
        file,
        `analysis.record ${record} has no text under the prompt's heading ${String(i + 1)}, "${heading}"`,
      );
  });
  if (answered.length !== ANALYSIS_HEADINGS.length)
    throw new DefinitionError(file, `analysis.record ${record} holds one of the prompt's headings twice`);
}

/**
 * A pack's own engine (R27): an engine file of a TeamPack, parsed by {@link parseEngine} with the pack's reader, and
 * held to four rules more, a refusal naming the file and the rule: an upstream release only, since a diff review can
 * only be the harness's; listing `quantize`, whose version line checks its build; and an id that is not one of
 * `harness`, the engines the harness ships. The fourth, that an `engineTool` argument of the pack names it, is the
 * manifest's (src/shared/modules.ts, checkPackEngineFiles).
 */
function parsePackEngine(raw: unknown, file: string, read: TreeReader, harness: ReadonlySet<string>): Engine {
  const analysis = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>)['analysis'] : undefined;
  const basis = typeof analysis === 'object' && analysis !== null ? (analysis as Obj)['basis'] : undefined;
  if (basis === 'diff-review')
    throw new DefinitionError(
      file,
      `analysis.basis must be "upstream-release": a diff-review engine can only be the harness's (model-builds R27)`,
    );
  const engine = parseEngine(raw, file, read);
  if (!(engine.tools ?? []).includes('quantize'))
    throw new DefinitionError(
      file,
      `tools must list "quantize", whose version line checks a pack engine's build (model-builds R27)`,
    );
  if (harness.has(engine.id))
    throw new DefinitionError(
      file,
      `id "${engine.id}" is an engine the harness ships; a pack's engine has an id of its own (model-builds R27)`,
    );
  return engine;
}

/** The engine an `engineTool` argument names (R26, R27), with the pack that ships it when it is a pack's own. */
export interface EngineToolRef {
  readonly engine: Engine;
  /** The pack's id for a pack's own engine; absent for one the harness ships. */
  readonly pack?: string;
  readonly tool: EngineTool;
}

/** Each `engineTool` argument of a pack's commands, by command name and then argument name. */
export type PackEngineTools = ReadonlyMap<string, ReadonlyMap<string, EngineToolRef>>;

/** A pack engine file, `engines/<id>.json` (R27). */
const PACK_ENGINE_FILE = /^engines\/[^/]+\.json$/;

/**
 * `read`, each file the manifest lists checked against its sha256 there (R27: what the installed pack's manifest
 * hashes), so a file edited after the install is refused at every load and launch, naming it; a file it does not
 * list is read as it is (the caller refuses one it needs).
 */
function listedReader(files: Readonly<Record<string, string>>, dir: string, read: TreeReader): TreeReader {
  return (path) => {
    const text = read(path);
    const want = Object.hasOwn(files, path) ? files[path] : undefined;
    if (text === undefined || want === undefined) return text;
    const got = createHash('sha256').update(text).digest('hex');
    if (got !== want)
      throw new DefinitionError(
        join(dir, path),
        `its sha256 ${got} is not the ${want} the pack's manifest lists for it (model-builds R27)`,
      );
    return text;
  };
}

/**
 * A pack's engines and the engine of each of its `engineTool` arguments (R26, R27), when the pack is installed and
 * whenever it is loaded: every `engines/<id>.json` its manifest lists, read through `read` (the pack's own files, by
 * their path in it) and parsed by {@link parsePackEngine}; then each argument's engine, the pack's own first and then
 * the harness's — never another pack's, a repository or a commit — which must list the argument's tool. Throws
 * DefinitionError naming the file, and for an argument its field, at the first that does not hold.
 */
export function packEngineTools(
  pack: Pick<TeamPackManifest, 'id' | 'files' | 'commands'>,
  dir: string,
  read: TreeReader,
  harness: ReadonlyMap<string, Engine>,
): PackEngineTools {
  const own = new Map<string, Engine>();
  const harnessIds = new Set(harness.keys());
  const listed = listedReader(pack.files, dir, read);
  for (const path of Object.keys(pack.files).filter((p) => PACK_ENGINE_FILE.test(p))) {
    const file = join(dir, path);
    const text = listed(path);
    if (text === undefined) throw new DefinitionError(file, 'does not exist');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new DefinitionError(file, `does not read as JSON: ${(error as Error).message}`);
    }
    const engine = parsePackEngine(raw, file, listed, harnessIds);
    own.set(engine.id, engine);
  }
  const manifest = join(dir, 'module.json');
  return new Map(
    pack.commands.map((command, i) => [
      command.name,
      new Map(
        Object.entries(command.arguments).flatMap(([name, arg]) => {
          if (arg.type !== 'engineTool') return [];
          const field = `commands[${String(i)}].arguments.${name}`;
          const { engine: id, tool } = arg;
          const mine = own.get(id);
          const engine = mine ?? harness.get(id);
          if (engine === undefined)
            throw new DefinitionError(
              manifest,
              `${field}.engine: "${id}" is neither an engine of this pack nor one the harness ships (model-builds R27)`,
            );
          if (!(engine.tools ?? []).includes(tool))
            throw new DefinitionError(
              manifest,
              `${field}.tool: the engine ${id} lists no tool ${tool} (model-builds R26)`,
            );
          const ref: EngineToolRef = mine === undefined ? { engine, tool } : { engine, pack: pack.id, tool };
          return [[name, ref] as const];
        }),
      ),
    ]),
  );
}
