// The coding team's coverage bar, the director's own (docs/plans/archive/coding-team.md R20): the coverage command's output
// read in the profile's format — Node's built-in table (`node-test`), lcov or cobertura — into each file's line and
// branch percentages and the report's own line total; and the director's findings from it. Each changed source file
// meets the bar on its own, read from its own row or record, in every format (the owner, 2026-11-26,
// coding-team-node-coverage (a)); the repository's total may not fall below the baseline's. A miss is a high naming
// the file; output that does not parse, holds a second Node report or names a file twice is a medium, `coverage not
// measurable`.

import { type Open, withoutTrailingSlashes } from './rounds.js';

/** One file's coverage, in percent: a file with no line or no branch to cover is at 100 %. */
interface FileCoverage {
  readonly line: number;
  readonly branch: number;
}

export type CoverageReport =
  | { readonly kind: 'measured'; readonly files: ReadonlyMap<string, FileCoverage>; readonly totalLine: number }
  | { readonly kind: 'unmeasurable'; readonly reason: string };

/** The work tree the director measures; a path under it is read relative to it. */
const REPO = '/repo/';

const PERCENT = 100;

/** A path as the review's lists hold it: relative to /repo, with no leading './'. */
const relative = (path: string): string =>
  path.startsWith(REPO) ? path.slice(REPO.length) : path.replace(/^\.\//u, '');

const ratio = (hit: number, found: number): number => (found === 0 ? PERCENT : (hit / found) * PERCENT);

/** Thrown inside a reader and caught at the edge: the output is expected data, refused with its reason. */
class Unreadable extends Error {}

/** Sets `file`'s coverage, refusing a file the report names twice: which of its figures is the real one is unknown. */
function setOnce(files: Map<string, FileCoverage>, file: string, coverage: FileCoverage): void {
  if (files.has(file)) throw new Unreadable(`the coverage output names ${JSON.stringify(file)} twice`);
  files.set(file, coverage);
}

/** A cell of Node's table: two decimals, "62.50" but not "sixty". */
const NODE_PERCENT = /^\d{1,3}\.\d{2}$/u;
/** A row of Node's table after its prefix, split at its bars: the name with its indent, then the line and branch cells. */
function nodeRow(body: string): { depth: number; name: string; line: string; branch: string } | undefined {
  const cells = body.split('|');
  if (cells.length !== 5) return undefined;
  const [first = '', line = '', branch = ''] = cells;
  const name = first.trim();
  if (name === '') return undefined;
  return { depth: first.length - first.trimStart().length, name, line: line.trim(), branch: branch.trim() };
}

/** The one Node report's marker lines in `lines`: a second report, which a test can forge, is refused. */
function nodeBlock(lines: readonly string[]): { start: number; end: number } {
  const isStart = (l: string): boolean => /^(?:# |ℹ )start of coverage report$/u.test(l);
  const reports = lines.filter(isStart).length;
  if (reports > 1) throw new Unreadable(`the coverage output holds ${String(reports)} Node coverage reports, not one`);
  const start = lines.findIndex(isStart);
  const end = lines.findIndex((l, i) => i > start && /^(?:# |ℹ )end of coverage report$/u.test(l));
  if (start < 0 || end < 0) throw new Unreadable('the coverage output holds no Node coverage report');
  return { start, end };
}

/**
 * Node's table, as `node --test --experimental-test-coverage` prints it between its markers, each row prefixed `# `
 * (the tap reporter) or `ℹ ` (spec): folder rows have empty cells, and a file's path is its folder rows' names by
 * indent; `all files` gives the total. The command's output also holds what the repository's tests print, so a
 * second report, which a test can forge, makes the output not measurable rather than one of them read.
 */
function readNode(output: string): CoverageReport {
  const lines = output.split('\n');
  const { start, end } = nodeBlock(lines);
  const files = new Map<string, FileCoverage>();
  const folders: string[] = [];
  let total: number | undefined;
  for (const raw of lines.slice(start + 1, end)) {
    const body = raw.replace(/^(?:# |ℹ )/u, '');
    if (/^-+$/u.test(body.trim()) || /^file +\|/u.test(body)) continue;
    const row = nodeRow(body);
    if (row === undefined) throw new Unreadable(`the coverage output's Node row "${raw}" does not parse`);
    const { depth, name, line, branch } = row;
    if (line === '' && branch === '') {
      folders.splice(depth, folders.length - depth, name);
      continue;
    }
    if (!NODE_PERCENT.test(line) || !NODE_PERCENT.test(branch)) {
      throw new Unreadable(`the coverage output's Node row "${raw}" does not parse`);
    }
    if (depth === 0 && name === 'all files') {
      total = Number(line);
      continue;
    }
    setOnce(files, [...folders.slice(0, depth), name].join('/'), { line: Number(line), branch: Number(branch) });
  }
  if (total === undefined) throw new Unreadable("the coverage output's Node report has no all-files row");
  return { kind: 'measured', files, totalLine: total };
}

/**
 * lcov: one record a file from SF to end_of_record, its counts LF/LH and BRF/BRH; the total sums the lines; a file
 * named twice is refused.
 */
function readLcov(output: string): CoverageReport {
  const records = output.split(/^end_of_record$/mu).filter((r) => /^SF:/mu.test(r));
  if (records.length === 0) throw new Unreadable('the coverage output holds no lcov record');
  const files = new Map<string, FileCoverage>();
  let [hitAll, foundAll] = [0, 0];
  for (const record of records) {
    const field = (key: string): string | undefined => new RegExp(`^${key}:(.*)$`, 'mu').exec(record)?.[1]?.trim();
    const file = relative(field('SF') ?? '');
    const count = (key: string, required: boolean): number => {
      const value = field(key);
      if (value === undefined && !required) return 0;
      if (value === undefined || !/^\d+$/u.test(value))
        throw new Unreadable(`the coverage output's lcov record "${file}" lacks ${key}`);
      return Number(value);
    };
    const [lf, lh, brf, brh] = [count('LF', true), count('LH', true), count('BRF', false), count('BRH', false)];
    setOnce(files, file, { line: ratio(lh, lf), branch: ratio(brh, brf) });
    hitAll += lh;
    foundAll += lf;
  }
  return { kind: 'measured', files, totalLine: ratio(hitAll, foundAll) };
}

/** An XML attribute's value from one element's text: `filename="src/a.js"`. */
const attribute = (element: string, name: string): string | undefined =>
  new RegExp(`\\s${name}="([^"]*)"`, 'u').exec(element)?.[1];

/**
 * cobertura: each class's lines by its filename, under the report's one source; a line counted once however many
 * classes hold it, hit when any does, and its branches from `condition-coverage="50% (1/2)"`.
 */
function readCobertura(output: string): CoverageReport {
  const sources = [...output.matchAll(/<source>([^<]*)<\/source>/gu)].map((m) => m[1]?.trim() ?? '');
  if (sources.length > 1)
    throw new Unreadable(`the coverage output's cobertura names ${String(sources.length)} sources, not one`);
  const base = sources[0] === undefined || sources[0] === '.' ? '' : `${withoutTrailingSlashes(sources[0])}/`;
  const classes = [...output.matchAll(/<class\s[^>]*>[\s\S]*?<\/class>/gu)].map((m) => m[0]);
  if (classes.length === 0) throw new Unreadable('the coverage output holds no cobertura class');
  const byFile = new Map<string, Map<string, { hit: boolean; covered: number; branches: number }>>();
  for (const element of classes) {
    const name = attribute(element, 'filename');
    if (name === undefined) throw new Unreadable('the coverage output has a cobertura class with no filename');
    const file = relative(name.startsWith('/') ? name : `${base}${name}`);
    const lines = byFile.get(file) ?? new Map<string, { hit: boolean; covered: number; branches: number }>();
    for (const [line] of element.matchAll(/<line\s[^>]*\/?>/gu)) {
      const number = attribute(line, 'number');
      const hits = attribute(line, 'hits');
      if (number === undefined || hits === undefined || !/^\d+$/u.test(hits)) {
        throw new Unreadable(`the coverage output's cobertura line in "${file}" lacks number or hits`);
      }
      const condition = /\((\d+)\/(\d+)\)/u.exec(attribute(line, 'condition-coverage') ?? '');
      const seen = lines.get(number) ?? { hit: false, covered: 0, branches: 0 };
      lines.set(number, {
        hit: seen.hit || Number(hits) > 0,
        covered: Math.max(seen.covered, Number(condition?.[1] ?? 0)),
        branches: Math.max(seen.branches, Number(condition?.[2] ?? 0)),
      });
    }
    byFile.set(file, lines);
  }
  const files = new Map<string, FileCoverage>();
  let [hitAll, foundAll] = [0, 0];
  for (const [file, lines] of byFile) {
    const all = [...lines.values()];
    const hit = all.filter((l) => l.hit).length;
    const covered = all.reduce((n, l) => n + l.covered, 0);
    const branches = all.reduce((n, l) => n + l.branches, 0);
    files.set(file, { line: ratio(hit, all.length), branch: ratio(covered, branches) });
    hitAll += hit;
    foundAll += all.length;
  }
  return { kind: 'measured', files, totalLine: ratio(hitAll, foundAll) };
}

const READERS: Readonly<Record<string, (output: string) => CoverageReport>> = {
  'node-test': readNode,
  lcov: readLcov,
  cobertura: readCobertura,
};

/** The coverage command's output read in the profile's `coverage.format`; anything unreadable is not measurable. */
export function parseCoverage(format: string, output: string): CoverageReport {
  const reader = READERS[format];
  if (reader === undefined) {
    return {
      kind: 'unmeasurable',
      reason: `the profile names coverage format "${format}", not lcov, cobertura or node-test`,
    };
  }
  try {
    return reader(output);
  } catch (error) {
    if (error instanceof Unreadable) return { kind: 'unmeasurable', reason: error.message };
    throw error;
  }
}

/** The bar in percent: the profile's `lineBar` and `branchBar`, or 95 and 75 when it gives none (R20). */
interface Bar {
  readonly line: number;
  readonly branch: number;
}

export interface CoverageInput {
  readonly round: number;
  readonly report: CoverageReport;
  /** The same command's report on the base (R15's baseline). */
  readonly baseline: CoverageReport;
  /** The changed source files: reviewFiles of the diff from the base under the profile's sourceDirs. */
  readonly changed: readonly string[];
  readonly bar: Bar;
}

/** A figure as a finding words it: 90, 74.99, 79.5. */
const figure = (n: number): string => String(Math.round(n * PERCENT) / PERCENT);

/**
 * The director's coverage findings of a round (R20): a high for each changed source file below either bar on its own,
 * or missing from the report, which no test then loads; a high when the repository's line total falls below the
 * baseline's; and one medium, `coverage not measurable`, when this report or the baseline's does not parse.
 */
export function coverageFindings(input: CoverageInput): Open[] {
  const titles: [string, 'high' | 'medium', string][] = [];
  const { report, baseline, bar } = input;
  if (report.kind === 'unmeasurable') {
    titles.push(['', 'medium', `coverage not measurable: ${report.reason}`]);
  } else {
    for (const file of input.changed) {
      const c = report.files.get(file);
      if (c === undefined) {
        titles.push([file, 'high', `${file} is not in the coverage report: no test loads it`]);
      } else if (c.line < bar.line || c.branch < bar.branch) {
        titles.push([
          file,
          'high',
          `${file} is below the coverage bar: lines ${figure(c.line)} % (bar ${figure(bar.line)} %), branches ${figure(c.branch)} % (bar ${figure(bar.branch)} %)`,
        ]);
      }
    }
    if (baseline.kind === 'unmeasurable') {
      titles.push(['', 'medium', `coverage not measurable: the baseline's ${baseline.reason}`]);
    } else if (report.totalLine < baseline.totalLine) {
      titles.push([
        '',
        'high',
        `the repository's line coverage is ${figure(report.totalLine)} %, below the baseline's ${figure(baseline.totalLine)} %`,
      ]);
    }
  }
  return titles.map(([row, severity, title], i): Open => ({
    workflow: 'director',
    id: `R${String(input.round)}-COV-D${String(i + 1).padStart(3, '0')}`,
    gate: 'COVERAGE',
    severity,
    row,
    location: row,
    state: 'open',
    title,
  }));
}
