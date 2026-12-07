// The Testing page's unit table, written from the test files themselves (the process review of 2026-12-06,
// opportunity 5): each tests/unit/**/*.test.ts file's header — its leading `//` lines or its leading `/** … */`
// block — is its row's Focus, so a new test file is documented by its header comment alone and no row can drift from
// the file. `npm run docs` runs this before the renderer; it replaces what lies between the page's two markers and
// leaves the rest of docs/testing/index.md as it is. A test file with no header, or one whose header is only a directive
// or a bare symbol, fails the run, naming the file. tests/unit/docs.test.ts fails when the committed table differs from
// what this writes. In the public export's tree, which holds no tests/unit/ path tools/oss/manifest.json excludes, each
// internal test file is absent, so its row is carried from the page as it stands: the export generates the table the
// internal repository committed, and its guard stays green (the short review of 4f87a141, R1-RELIABILITY-001), even
// once a run there has created another excluded folder such as .qa/ (round 2 of a50d05c7d, R2-RELIABILITY-001).
// The page is scanned by the repository's own guards (shipped-files, tap-commands, no-display-wake and the rest), so a
// guard's header names no example of what it forbids; its detail goes in a comment after the header's blank line.
//
// Run: npm run docs (or node --experimental-strip-types tools/docs/unit-table.mts) — rewrites the table if it differs.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { byCodeUnit } from '../../src/shared/order.js';
import { type Manifest, classify, readManifest } from '../oss/manifest.mjs';

/** The page holding the table, from the repository root. */
export const PAGE = join('docs', 'testing', 'index.md');

/** The line before the table: the generated section starts after it. */
export const START =
  "<!-- unit-table: written by tools/docs/unit-table.mts from each test file's header comment. Edit the header, then run npm run docs. -->";

/** The line after the table. */
export const END = '<!-- /unit-table -->';

/** A test file with no header comment or one that is no sentence, or a page without the table's markers. */
export class UnitTableError extends Error {
  override readonly name = 'UnitTableError';
}

/**
 * A test file's header as one line of text: its leading `//` comment lines, or its leading `/** … *\/` block, each
 * line's comment marker and the one space after it removed, joined by spaces (with none after a path broken across
 * lines: a line whose last word holds a `/` before the one it ends in, such as `tests/unit/`). Undefined when the file
 * does not open with a comment, or its comment holds no text.
 */
export function testHeader(source: string): string | undefined {
  const lines = source.split('\n');
  const body: string[] = [];
  if (lines[0]?.startsWith('/*') === true) {
    for (const line of lines) {
      const end = line.includes('*/');
      body.push(line.replace(/\*\/.*$/, '').replace(/^\s*\/?\*+ ?/, ''));
      if (end) break;
    }
  } else {
    for (const line of lines) {
      if (!line.startsWith('//')) break;
      body.push(line.replace(/^\/\/ ?/, ''));
    }
  }
  const text = body
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .reduce((acc, l) => {
      if (acc === '') return l;
      return brokenPath(acc) ? `${acc}${l}` : `${acc} ${l}`;
    }, '');
  return text === '' ? undefined : text;
}

/** Whether text ends in a path broken across lines: its last word ends in `/` and holds another `/` after a character. */
function brokenPath(text: string): boolean {
  const word = text.slice(text.lastIndexOf(' ') + 1);
  const inner = word.indexOf('/', 1);
  return word.endsWith('/') && inner > 0 && inner < word.length - 1;
}

/** Text outside a code span, made literal in Markdown: no emphasis, link, HTML, gap marker or stray backtick. */
function literal(text: string): string {
  return text
    .replace(/[\\`*_[\]~|]/g, (c) => `\\${c}`)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/TODO:/g, 'TODO&#58;');
}

/** A header's code spans, and its empty ones (` `` `), which are text: matched first, so no span pairs across one. */
const SPANS = /``|`[^`\n]+`/g;

/** A header as a table cell's Markdown: its `code spans` kept, everything else literal, every `|` escaped. */
export function cell(header: string): string {
  let out = '';
  let at = 0;
  for (const m of header.matchAll(SPANS)) {
    out += literal(header.slice(at, m.index)) + (m[0] === '``' ? literal(m[0]) : m[0].replace(/\|/g, '\\|'));
    at = m.index + m[0].length;
  }
  return out + literal(header.slice(at));
}

/**
 * Whether a header is no sentence: a directive (`@vitest-environment`, `eslint-…`, `prettier-…`, `istanbul …`, `c8 …`,
 * a `///` reference) or nothing but code spans and symbols — no letter outside its code spans.
 */
export function notASentence(header: string): boolean {
  return (
    /^(?:@|\/|eslint|prettier|istanbul\b|c8\b|global\b|jshint\b)/.test(header) ||
    !/\p{L}/u.test(header.replace(SPANS, ' '))
  );
}

/** Every tests/unit/**\/*.test.ts file, relative to tests/unit, in code-unit order. */
export function unitTestFiles(root: string): string[] {
  const dir = join(root, 'tests', 'unit');
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((f) => f.split('\\').join('/'))
    .filter((f) => f.endsWith('.test.ts'))
    .sort(byCodeUnit);
}

/**
 * Whether `root` is the public export's tree: it holds none of the tests/unit/ paths the manifest excludes. Only those
 * decide: the shipped tree itself creates other excluded paths when used — `.qa/` from an sdlc/ workflow,
 * tests/agents/results/ from tests/agents/support.ts, an evals/*\/results/ folder — and the internal repository, where
 * one internal test file may be deleted, still holds the others (the short review round 2 of a50d05c7d,
 * R2-RELIABILITY-001).
 */
export function isExportTree(root: string, manifest: Manifest): boolean {
  return manifest.exclude
    .filter((entry) => entry.startsWith('tests/unit/'))
    .every((entry) => !existsSync(join(root, entry)));
}

/** Of `page`'s table, each internal file's row (its File a code span), by the file's path relative to tests/unit. */
function internalRows(page: string): Map<string, string> {
  return new Map(
    [...page.matchAll(/^\| `(?<file>[^`\n]+\.test\.ts)` \| .* \|$/gm)].flatMap((m) =>
      m.groups?.file === undefined ? [] : [[m.groups.file, m[0]] as const],
    ),
  );
}

/**
 * The table's Markdown: one row per test file, its File a link to it — or, for an internal file the public export
 * leaves out (tools/oss/manifest.json), its name as code, since the link would break there — and its header as Focus.
 * In the export's tree (isExportTree), each internal file `page` lists is absent, and its row is carried from `page`.
 */
export function unitTable(root: string, page: string): string {
  const manifest = readManifest(root);
  const internal = (f: string): boolean => classify(manifest, `tests/unit/${f}`) === 'exclude';
  const rows = new Map<string, string>(
    unitTestFiles(root).map((f) => {
      const header = testHeader(readFileSync(join(root, 'tests', 'unit', f), 'utf8'));
      if (header === undefined)
        throw new UnitTableError(
          `tests/unit/${f} has no header comment: open it with a // comment saying what it tests (its Testing row)`,
        );
      if (notASentence(header))
        throw new UnitTableError(
          `tests/unit/${f}: its header "${header}" is a directive or a bare symbol, not a sentence: open the file with a // comment saying what it tests (its Testing row)`,
        );
      const file = internal(f) ? `\`${f}\`` : `[${f}](../../tests/unit/${f})`;
      return [f, `| ${file} | ${cell(header)} |`] as const;
    }),
  );
  if (isExportTree(root, manifest)) for (const [f, row] of internalRows(page)) if (internal(f)) rows.set(f, row);
  const ordered = [...rows].sort(([a], [b]) => byCodeUnit(a, b)).map(([, row]) => row);
  return ['| File | Focus |', '|---|---|', ...ordered].join('\n');
}

/** The page with the table between its markers replaced by `table`. */
export function spliceUnitTable(page: string, table: string): string {
  const start = page.indexOf(`${START}\n`);
  const end = page.indexOf(`\n${END}`);
  if (start < 0 || end < start || page.indexOf(`${START}\n`, start + 1) >= 0)
    throw new UnitTableError(`${PAGE} must hold the line ${START} once, and ${END} after it`);
  return `${page.slice(0, start + START.length + 1)}\n${table}\n${page.slice(end)}`;
}

/** Rewrites the page's table when it differs, saying so through `say`; returns whether it did. */
export function main(
  root: string,
  say: (line: string) => void = (line) => {
    process.stdout.write(line);
  },
): boolean {
  const path = join(root, PAGE);
  const page = readFileSync(path, 'utf8');
  const next = spliceUnitTable(page, unitTable(root, page));
  if (next === page) return false;
  writeFileSync(path, next);
  say(`wrote the unit table of ${PAGE}\n`);
  return true;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
}
