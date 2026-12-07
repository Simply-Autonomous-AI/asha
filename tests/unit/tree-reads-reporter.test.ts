// `npm run tree-reads`'s reporter (tests/helpers/tree-reads.reporter.ts), over a fake repository of its own: which lines
// it replaces, which it only adds to, and when it fails the run (the delta review of 2026-12-06: D-TEST-001, a run with
// a skipped case refused; D-RECORD-004, a case the file skips itself, as off macOS, not; D-EXPORT-005, the lines of the
// tests the export leaves out kept in the published tree).

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestModule, TestSpecification, Vitest } from 'vitest/node';

import { TREE_READS_FILE, parseTreeReads, type TreeReads } from '../../tools/affected/tree-reads.mjs';
import { TreeReadsRecorder } from '../helpers/tree-reads.reporter.js';
import { observationFile } from '../helpers/tree-reads.js';

const A = 'tests/unit/a.test.ts';
const B = 'tests/unit/b.test.ts';
const GONE = 'tests/unit/gone.test.ts';
const INTERNAL = 'tests/unit/internal.test.ts';
/** The line a run narrowed to a test's line names (its value is never read: only that one was given). */
const LINE = 3;
/** How many cases a narrowed run skipped of a file. */
const SKIPPED = 2;
/**
 * A `-t` pattern, as vitest resolves one; the reporter only sees that one was given, never matches it.
 * Accepts "runs one case"; rejects "runs another".
 * https://regex101.com/?regex=one%20case&testString=runs%20one%20case
 */
const PATTERN = /one case/;

/** What the run did with one test file: its state, its skipped cases, what it was seen to read (none: no file). */
interface Ran {
  readonly test: string;
  readonly state: 'passed' | 'failed' | 'skipped';
  readonly skipped?: number;
  readonly read?: readonly string[];
}

let root = '';
let tmp = '';
let logs: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'asha-tree-reads-reporter-'));
  tmp = mkdtempSync(join(tmpdir(), 'asha-tree-reads-observed-'));
  logs = [];
  vi.stubEnv('ASHA_TREE_READS', 'write');
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    logs.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
});

function put(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/**
 * A repository holding `record` as its tree-reads record, the test files `onDisk`, and a manifest that excludes
 * INTERNAL and `docs/plans/`; `internal` puts `docs/plans/` on disk, as this repository holds it and the export does not.
 */
function repository(record: TreeReads, onDisk: readonly string[], internal: boolean): void {
  put(TREE_READS_FILE, JSON.stringify(record));
  put(
    'tools/oss/manifest.json',
    JSON.stringify({ note: '', ship: ['tests/', 'tools/'], exclude: [INTERNAL, 'docs/plans/'] }),
  );
  onDisk.forEach((test) => {
    put(test, '');
  });
  if (internal) put('docs/plans/index.md', '');
}

/** A test module as vitest gives it to the reporter. */
function module({ test, state, skipped = 0 }: Ran): TestModule {
  return {
    moduleId: join(root, test),
    state: () => state,
    children: { allTests: (which: string) => (which === 'skipped' ? Array.from({ length: skipped }) : []).values() },
  } as unknown as TestModule;
}

/** The reporter's whole run: its init (a `-t` pattern or none), its specifications, its end; then the record. */
async function record(
  ran: readonly Ran[],
  narrowed: { readonly pattern?: RegExp; readonly lines?: readonly string[] } = {},
): Promise<TreeReads> {
  ran.forEach(({ test, read }) => {
    if (read === undefined) return;
    const file = observationFile(tmp, test);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(read));
  });
  const reporter = new TreeReadsRecorder({ root, tmp: () => tmp });
  reporter.onInit({ config: { testNamePattern: narrowed.pattern } } as unknown as Pick<Vitest, 'config'>);
  reporter.onTestRunStart(
    ran.map(({ test }) => ({
      moduleId: join(root, test),
      testLines: (narrowed.lines ?? []).includes(test) ? [LINE] : undefined,
    })) as unknown as TestSpecification[],
  );
  await reporter.onTestRunEnd(ran.map(module));
  return parseTreeReads(readFileSync(join(root, TREE_READS_FILE), 'utf8'));
}

describe("the tree-reads reporter's record", () => {
  it('replaces the line of a file run whole, drops one that read nothing and one whose test is gone', async () => {
    repository({ [A]: ['.'], [B]: ['b'], [GONE]: ['g'], [INTERNAL]: ['i'] }, [A, B, INTERNAL], true);
    const ran: Ran[] = [
      { test: A, state: 'passed', read: ['src/a.ts'] },
      { test: B, state: 'passed', read: [] },
    ];
    expect(await record(ran)).toEqual({ [A]: ['src/a.ts'], [INTERNAL]: ['i'] });
    expect(logs).toEqual(['tree reads: 2 test files run, 2 lines in tests/unit/tree-reads.json']);
  });

  it('refuses no other value of ASHA_TREE_READS than write', () => {
    vi.stubEnv('ASHA_TREE_READS', '');
    const reporter = new TreeReadsRecorder({ root, tmp: () => tmp });
    expect(() => {
      reporter.onInit({ config: {} } as unknown as Pick<Vitest, 'config'>);
    }).toThrow('tree reads: the reporter records only with ASHA_TREE_READS=write');
  });

  // D-TEST-001 (R2-RECORD-005's fix): a case the run skipped may read what the line holds, so the line is not narrowed.
  describe('a run narrowed with a case skipped', () => {
    const refusal =
      `tree reads: a case was skipped in ${A}, a run narrowed by -t, a test's line or id, or a tag, so what it read ` +
      `is not all the file reads: its line kept what it held, with what it read added; run each file whole to record it`;

    it.each([
      ['by -t', { pattern: PATTERN }],
      ["by a test's line", { lines: [A] }],
    ])('%s: keeps the line, adds what was read, and fails the run', async (_by, narrowed) => {
      repository({ [A]: ['docs', 'src/a.ts'] }, [A], true);
      const ran: Ran[] = [{ test: A, state: 'passed', skipped: SKIPPED, read: ['README.md'] }];
      await expect(record(ran, narrowed)).rejects.toThrow(refusal);
      expect(parseTreeReads(readFileSync(join(root, TREE_READS_FILE), 'utf8'))).toEqual({
        [A]: ['README.md', 'docs', 'src/a.ts'],
      });
    });

    it('replaces the line of a file the narrowing skipped nothing of', async () => {
      repository({ [A]: ['docs'] }, [A], true);
      expect(await record([{ test: A, state: 'passed', read: ['src'] }], { pattern: PATTERN })).toEqual({
        [A]: ['src'],
      });
    });
  });

  // D-RECORD-004: `skipIf(skipOffMacOS(…))` skips a case off macOS in every run there; it narrows nothing.
  describe('a case the file skips itself, in a run not narrowed', () => {
    it('keeps the line, adds what was read, names the file and fails nothing', async () => {
      repository({ [A]: ['docs'], [B]: ['b'] }, [A, B], true);
      const ran: Ran[] = [
        { test: A, state: 'passed', skipped: 1, read: ['src/a.ts'] },
        { test: B, state: 'skipped' },
      ];
      expect(await record(ran)).toEqual({ [A]: ['docs', 'src/a.ts'], [B]: ['b'] });
      expect(logs).toEqual([
        'tree reads: 2 test files run, 2 lines in tests/unit/tree-reads.json',
        'tree reads: added to the lines of the files that skip a case themselves (off macOS, a platform skip), ' +
          `keeping what each held: ${A}, ${B}`,
      ]);
    });
  });

  it('keeps the line of a file that failed, with what it read before failing added, and names it', async () => {
    repository({ [A]: ['docs'], [B]: ['b'] }, [A, B], true);
    const ran: Ran[] = [
      { test: A, state: 'failed', read: ['src'] },
      { test: B, state: 'failed' },
    ];
    expect(await record(ran)).toEqual({ [A]: ['docs', 'src'], [B]: ['b'] });
    expect(logs).toEqual([
      'tree reads: 2 test files run, 2 lines in tests/unit/tree-reads.json',
      `tree reads: added to the lines of the files that did not pass, keeping what each held: ${A}, ${B}`,
    ]);
  });

  // D-EXPORT-005: the export ships the record whole, so in the published tree a test it leaves out is not on disk.
  describe("a line whose test is not on disk, by the export's manifest", () => {
    it('in the published tree, keeps the line of a test the export leaves out and drops one it ships', async () => {
      repository({ [A]: ['a'], [GONE]: ['g'], [INTERNAL]: ['i'] }, [A], false);
      expect(await record([{ test: A, state: 'passed', read: ['src'] }])).toEqual({ [A]: ['src'], [INTERNAL]: ['i'] });
    });

    it('in this repository, drops it: the test is gone', async () => {
      repository({ [A]: ['a'], [INTERNAL]: ['i'] }, [A], true);
      expect(await record([{ test: A, state: 'passed', read: ['src'] }])).toEqual({ [A]: ['src'] });
    });
  });
});
