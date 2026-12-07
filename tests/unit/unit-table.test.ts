// The Testing page's unit table generator (tools/docs/unit-table.mts; the process review of 2026-12-06, opportunity
// 5): a test file's header read from its leading `//` lines or `/** … */` block, joined to one line; a header made a
// table cell, its code spans kept and everything else literal; the table over a fixture repository, an internal file
// named as code, a header-less, directive or bare-symbol one refused by name, and in the public export's tree (where
// the internal files are absent) each internal row carried from the page as it stands; and the splice between the
// page's markers, refused without them, with main's one line said through its injected writer.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  END,
  START,
  UnitTableError,
  cell,
  main,
  spliceUnitTable,
  testHeader,
  unitTable,
  unitTestFiles,
} from '../../tools/docs/unit-table.mjs';

const roots: string[] = [];

afterEach(() => {
  roots.splice(0).forEach((r) => {
    rmSync(r, { recursive: true, force: true });
  });
});

/** A repository with `files` (path → content) and a manifest excluding `exclude`. */
function repo(files: Readonly<Record<string, string>>, exclude: readonly string[] = []): string {
  const root = mkdtempSync(join(tmpdir(), 'unit-table-'));
  roots.push(root);
  const all: Record<string, string> = {
    'tools/oss/manifest.json': JSON.stringify({ ship: ['tests/'], exclude }),
    ...files,
  };
  Object.entries(all).forEach(([path, content]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  });
  return root;
}

/** The Testing page with `table` between its markers. */
const page = (table: string): string => `# Testing\n\nBefore.\n\n${START}\n\n${table}\n\n${END}\n\nAfter.\n`;

describe('testHeader', () => {
  it('joins the leading // lines, dropping blank comment lines, and stops at the first other line', () => {
    expect(testHeader('// One thing\n// and another.\n//\n// Second.\n\nimport x;\n// not this\n')).toBe(
      'One thing and another. Second.',
    );
  });

  it('joins a path broken after a slash without a space', () => {
    expect(testHeader('// reads tests/unit/\n// agent.test.ts here\n')).toBe('reads tests/unit/agent.test.ts here');
    // A plan's path built here, so this file's text holds no citation for plan-citations.test.ts to read.
    const plans = ['docs', 'plans'].join('/');
    expect(testHeader(`// reads ${plans}/\n// x.md\n`)).toBe(`reads ${plans}/x.md`);
  });

  it('keeps the space after a line ending in a slash that is no path broken across lines', () => {
    expect(testHeader('// either and/\n// or both\n')).toBe('either and/ or both');
    expect(testHeader('// a lone /\n// slash\n')).toBe('a lone / slash');
  });

  it('reads a leading /** … */ block, each line its * removed', () => {
    expect(testHeader('/**\n * A download waits.\n * For room.\n */\nimport x;\n')).toBe('A download waits. For room.');
    expect(testHeader('/* One line. */\n')).toBe('One line.');
  });

  it('is undefined for a file that opens with code, or with a comment holding no text', () => {
    expect(testHeader("import { x } from 'y';\n// late\n")).toBeUndefined();
    expect(testHeader('//\n//   \n\nimport x;\n')).toBeUndefined();
    expect(testHeader('')).toBeUndefined();
  });
});

describe('cell', () => {
  it('keeps code spans, escaping only their pipes', () => {
    expect(cell('runs `a | b` and `c*d`')).toBe('runs `a \\| b` and `c*d`');
  });

  it('keeps an empty code span literal, never pairing its backticks with the next span', () => {
    expect(cell('an untagged `` row and `x`')).toBe('an untagged \\`\\` row and `x`');
  });

  it('makes everything else literal: emphasis, links, HTML, entities, pipes, a gap marker and a stray backtick', () => {
    expect(cell('tests/**/*.ts _x_ [a](b) <name> & a|b TODO: ~~s~~ c:\\d one ` tick')).toBe(
      'tests/\\*\\*/\\*.ts \\_x\\_ \\[a\\](b) &lt;name> &amp; a\\|b TODO&#58; \\~\\~s\\~\\~ c:\\\\d one \\` tick',
    );
  });
});

describe('unitTable', () => {
  it('lists every tests/unit test file in code-unit order, an internal one as code, with its header', () => {
    const root = repo(
      {
        'tests/unit/b.test.ts': '// B, with `code`.\n',
        'tests/unit/a.test.ts': '/** A. */\n',
        'tests/unit/memory/c.test.ts': '// C | D.\n',
        'tests/unit/helper.ts': 'export {};\n',
      },
      ['tests/unit/b.test.ts'],
    );
    expect(unitTestFiles(root)).toEqual(['a.test.ts', 'b.test.ts', 'memory/c.test.ts']);
    expect(unitTable(root, '')).toBe(
      [
        '| File | Focus |',
        '|---|---|',
        '| [a.test.ts](../../tests/unit/a.test.ts) | A. |',
        '| `b.test.ts` | B, with `code`. |',
        '| [memory/c.test.ts](../../tests/unit/memory/c.test.ts) | C \\| D. |',
      ].join('\n'),
    );
  });

  it('refuses a test file with no header, naming it', () => {
    const root = repo({ 'tests/unit/a.test.ts': '// A.\n', 'tests/unit/bare.test.ts': "import 'x';\n" });
    expect(() => unitTable(root, '')).toThrow(
      new UnitTableError(
        'tests/unit/bare.test.ts has no header comment: open it with a // comment saying what it tests (its Testing row)',
      ),
    );
  });

  it('refuses a header that is a directive or a bare symbol, naming the file', () => {
    const refused = (header: string): string =>
      `tests/unit/a.test.ts: its header "${header}" is a directive or a bare symbol, not a sentence: open the file with a // comment saying what it tests (its Testing row)`;
    for (const [source, header] of [
      ['// @vitest-environment node\n', '@vitest-environment node'],
      ['/* eslint-disable no-console */\n', 'eslint-disable no-console'],
      ['/// <reference types="node" />\n', '/ <reference types="node" />'],
      ['// `buildFingerprint`\n', '`buildFingerprint`'],
      ['// `a` — `b`.\n', '`a` — `b`.'],
      ['// prettier-ignore\n', 'prettier-ignore'],
      ['/* istanbul ignore file */\n', 'istanbul ignore file'],
      ['/* c8 ignore start */\n', 'c8 ignore start'],
      ['/* global window */\n', 'global window'],
      ['/* jshint node: true */\n', 'jshint node: true'],
    ] as const)
      expect(() => unitTable(repo({ 'tests/unit/a.test.ts': source }), ''), source).toThrow(
        new UnitTableError(refused(header)),
      );
    expect(unitTable(repo({ 'tests/unit/a.test.ts': '// `a` is read.\n' }), '')).toBe(
      '| File | Focus |\n|---|---|\n| [a.test.ts](../../tests/unit/a.test.ts) | `a` is read. |',
    );
  });

  // The public export's tree (tools/oss/manifest.json; oss-release R2): it holds none of the paths the manifest
  // excludes, so the internal test files are absent, yet it ships this page and the guard that compares it (the short
  // review of 4f87a141, R1-RELIABILITY-001). There each internal row is carried from the page as it stands, so the
  // export generates the same table the internal repository committed.
  it("in the export's tree, carries each absent internal file's row from the page, in its place, and drops any other absent row", () => {
    const committed = [
      '| File | Focus |',
      '|---|---|',
      '| [a.test.ts](../../tests/unit/a.test.ts) | A. |',
      '| `b.test.ts` | B, internal, with `code` \\| and a pipe. |',
      '| [gone.test.ts](../../tests/unit/gone.test.ts) | Gone. |',
      '| `memory/c.test.ts` | C, internal. |',
      '| `stale.test.ts` | An internal file no longer excluded. |',
    ].join('\n');
    const root = repo({ 'tests/unit/a.test.ts': '// A, edited.\n', 'tests/unit/d.test.ts': '// D.\n' }, [
      'tests/unit/b.test.ts',
      'tests/unit/memory/',
      'docs/plans/',
    ]);
    expect(unitTable(root, page(committed))).toBe(
      [
        '| File | Focus |',
        '|---|---|',
        '| [a.test.ts](../../tests/unit/a.test.ts) | A, edited. |',
        '| `b.test.ts` | B, internal, with `code` \\| and a pipe. |',
        '| [d.test.ts](../../tests/unit/d.test.ts) | D. |',
        '| `memory/c.test.ts` | C, internal. |',
      ].join('\n'),
    );
  });

  // What a run of the shipped tree creates (.qa/ from any sdlc/ workflow, tests/agents/results/ from
  // tests/agents/support.ts, an evals/*/results/ folder) is excluded too, yet must not make the export's tree look
  // internal (the short review round 2 of a50d05c7d, R2-RELIABILITY-001): only the excluded tests/unit/ entries decide.
  it("in the export's tree, still carries the internal rows when a run has created excluded folders outside tests/unit", () => {
    const committed =
      '| File | Focus |\n|---|---|\n| [a.test.ts](../../tests/unit/a.test.ts) | A. |\n| `b.test.ts` | B. |';
    const root = repo(
      {
        'tests/unit/a.test.ts': '// A.\n',
        'tests/agents/results/a.json': '{}\n',
        '.qa/code-review/1/findings.md': '# Findings\n',
        'evals/routing/results/run.json': '{}\n',
      },
      ['tests/unit/b.test.ts', 'tests/agents/results/', '.qa/', 'evals/routing/results/'],
    );
    expect(unitTable(root, page(committed))).toBe(committed);
  });

  it('in the internal tree (an excluded tests/unit file present), drops the row of an internal file that is gone', () => {
    const root = repo({ 'tests/unit/a.test.ts': '// A.\n', 'tests/unit/c.test.ts': '// C, internal.\n' }, [
      'tests/unit/b.test.ts',
      'tests/unit/c.test.ts',
    ]);
    const committed =
      '| File | Focus |\n|---|---|\n| [a.test.ts](../../tests/unit/a.test.ts) | A. |\n| `b.test.ts` | B. |\n| `c.test.ts` | C, internal. |';
    expect(unitTable(root, page(committed))).toBe(
      '| File | Focus |\n|---|---|\n| [a.test.ts](../../tests/unit/a.test.ts) | A. |\n| `c.test.ts` | C, internal. |',
    );
  });
});

describe('spliceUnitTable and main', () => {
  it('replaces only what lies between the markers', () => {
    expect(spliceUnitTable(page('| old |'), '| new |')).toBe(page('| new |'));
  });

  it('refuses a page without both markers, or with the start twice', () => {
    const problem = new UnitTableError(
      `${join('docs', 'testing', 'index.md')} must hold the line ${START} once, and ${END} after it`,
    );
    expect(() => spliceUnitTable('# Testing\n', 'x')).toThrow(problem);
    expect(() => spliceUnitTable(`${START}\nx\n`, 'x')).toThrow(problem);
    expect(() => spliceUnitTable(`${END}\n${START}\nx\n`, 'x')).toThrow(problem);
    expect(() => spliceUnitTable(`${START}\n${START}\n\n${END}\n`, 'x')).toThrow(problem);
  });

  it('writes the page when its table differs, and leaves it alone when it does not', () => {
    const root = repo({ 'tests/unit/a.test.ts': '// A.\n', 'docs/testing/index.md': page('| stale |') });
    const written = page('| File | Focus |\n|---|---|\n| [a.test.ts](../../tests/unit/a.test.ts) | A. |');
    const said: string[] = [];
    const say = (line: string): void => {
      said.push(line);
    };
    expect(main(root, say)).toBe(true);
    expect(readFileSync(join(root, 'docs', 'testing', 'index.md'), 'utf8')).toBe(written);
    expect(said).toEqual([`wrote the unit table of ${join('docs', 'testing', 'index.md')}\n`]);
    expect(main(root, say)).toBe(false);
    expect(readFileSync(join(root, 'docs', 'testing', 'index.md'), 'utf8')).toBe(written);
    expect(said).toHaveLength(1);
  });
});
