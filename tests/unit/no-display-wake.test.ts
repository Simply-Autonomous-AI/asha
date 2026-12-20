// Nothing the repo runs or advises keeps the Mac's display awake or wakes it (the owner, 2026-11-29): of `caffeinate`,
// only its hold on system idle sleep is allowed, and `pmset`'s display sleep is never changed. Every tracked file is
// scanned but the records of past runs, the rendered pages and this file.

// The header above is the Testing page's row (tools/docs/unit-table.mts), so it names no forbidden example; the detail:
//
// Nothing the repo runs or advises keeps the Mac's display awake or wakes it (the owner, 2026-11-29: "attempts to wake
// up or keep the display awake will crash the claude code application… don't even try to do that"). `caffeinate -i`,
// which holds off system idle sleep only, is allowed; its `-d` (the display) and `-u` (the user is active, which wakes
// the display) flags are not, alone or in a combined flag such as the one the gate's advice carried until then, and
// neither is a change of `pmset`'s `displaysleep`. This scans every tracked file but the records of past runs (an
// `evals/probes/**/README.md`, a `.patch`), the rendered pages (their Markdown sources are scanned), and this file,
// whose cases hold the forbidden commands as data. Added 2026-11-29 after the advice in docs/testing/index.md and
// docs/plans/archive/studio-gate.md R4 was found to carry them (PRINCIPLES §21).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exempt, SCAN_TIMEOUT_MS, scanned, SELF } from '../helpers/display-wake-scan.js';

const ROOT = join(import.meta.dirname, '..', '..');
/** `caffeinate` as a command or an argv element: not `caffeinate.sh` or `caffeinate-wrapper`. */
const CAFFEINATE = /\bcaffeinate(?![\w.-])/g;
/**
 * `pmset` setting `displaysleep`, in a command or an argv array, with no `-g` read between: not `pmset -g | grep`.
 * A command ends at `;`, `|`, `&` or the line's end.
 */
const PMSET_DISPLAYSLEEP = /\bpmset\b(?!\s+-g\b)[^;|&\n]*\bdisplaysleep\b/g;
/** What separates a command's words and an argv array's elements: matches the space in `-i npm` and `', '` in `['-i', 'npm']`. */
const TOKEN_BREAK = /[\s,'"`()[\]{}]+/;
/** The flags `caffeinate` takes (`-disu`, `-t`, `-w`), each a run of letters after one dash. */
const FLAGS = /^-([A-Za-z]+)$/;
/** The flags of `caffeinate` that keep the display awake (`-d`) or declare the user active, waking it (`-u`). */
const DISPLAY_FLAGS = /[du]/;
/** The flags that take a value: `-t <seconds>` and `-w <pid>`. */
const VALUE_FLAGS = /[tw]/;
/** How many lines an argv array may run over before its closing bracket. */
const ARRAY_LINES = 10;
/** The tracked tree is far bigger than this: a scan that reaches fewer files has lost its list. */
const MIN_TRACKED_FILES = 1000;

/** The text after each `caffeinate` in `lines[at]`, carried over the lines of an argv array it opens. */
function afterCaffeinate(lines: readonly string[], at: number): string[] {
  const line = lines[at] ?? '';
  return [...line.matchAll(CAFFEINATE)].map((m) => {
    const rest = line.slice(m.index + m[0].length);
    if (!opens(rest)) return rest;
    const window = [rest, ...lines.slice(at + 1, at + 1 + ARRAY_LINES)].join('\n');
    const close = window.indexOf(']');
    return close === -1 ? window : window.slice(0, close);
  });
}

/** Whether `text` has a `[` its `]` has not closed. */
function opens(text: string): boolean {
  return text.split('[').length > text.split(']').length;
}

/** The display flags among `tokens`' leading flags, which end at the command `caffeinate` runs. */
function leadingDisplayFlags(tokens: readonly string[]): string[] {
  const flags = FLAGS.exec(tokens[0] ?? '')?.[1];
  if (flags === undefined) return [];
  const rest = leadingDisplayFlags(tokens.slice(VALUE_FLAGS.test(flags) ? 2 : 1));
  return DISPLAY_FLAGS.test(flags) ? [`-${flags}`, ...rest] : rest;
}

/** The display flags in one `caffeinate`'s arguments, as `afterCaffeinate` gives them. */
function displayFlags(rest: string): string[] {
  return leadingDisplayFlags((rest.split(/[;|&]/)[0] ?? '').split(TOKEN_BREAK).filter((t) => t !== ''));
}

/** Each line of `text` that runs or advises `caffeinate` with a display flag or sets `pmset`'s `displaysleep`. */
function offences(text: string): string[] {
  const lines = text.split('\n');
  return lines.flatMap((line, at) => {
    const caffeinate = afterCaffeinate(lines, at).flatMap(displayFlags);
    const pmset = [...line.matchAll(PMSET_DISPLAYSLEEP)].map((m) => m[0]);
    return caffeinate.length > 0 || pmset.length > 0 ? [`${String(at + 1)}: ${line.trim()}`] : [];
  });
}

describe('nothing keeps the display awake or wakes it', () => {
  it.each([
    ['caffeinate -d npm run check', ['-d']],
    ['caffeinate -dims npm run check', ['-dims']],
    ['under `caffeinate -dims npm run -s check:quiet`', ['-dims']],
    ['caffeinate -u', ['-u']],
    ['caffeinate -isu zsh run.sh', ['-isu']],
    ['caffeinate -i -d npm test', ['-d']],
    ['caffeinate -t 60 -u', ['-u']],
    ['caffeinate -dims -w <pid>', ['-dims']],
    ['caffeinate -i -w 4242 -d', ['-d']],
    ["spawn('caffeinate', ['-d', 'npm', 'test'])", ['-d']],
    ['const KEEP = ["caffeinate", "-dims"];', ['-dims']],
  ])('finds the display flag of %j', (line, flags) => {
    expect(afterCaffeinate([line], 0).flatMap(displayFlags)).toEqual(flags);
    expect(offences(line)).toEqual([`1: ${line.trim()}`]);
  });

  it('finds a flag in an argv array that runs over lines', () => {
    expect(offences(["execFile('caffeinate', [", "  '-i',", "  '-d',", "  'npm',", ']);'].join('\n'))).toEqual([
      "1: execFile('caffeinate', [",
    ]);
  });

  it('finds each of two commands on one line', () => {
    expect(afterCaffeinate(['caffeinate -i npm; caffeinate -u sleep 1'], 0).flatMap(displayFlags)).toEqual(['-u']);
  });

  it.each([
    'caffeinate -i npm run check',
    'caffeinate -ims npm run -s check:quiet',
    'under `caffeinate -ims npm run check`',
    'caffeinate -s npx vitest run --config vitest.agents.config.mts',
    'caffeinate -ims -w 4242',
    'caffeinate -t 60 npm test',
    "spawn('caffeinate', ['-i', 'npm', '-d'])",
    "execFile('caffeinate', [",
    'caffeinate npm run -d check',
    'zsh caffeinate.sh -d',
    'the caffeinate-wrapper -u option',
    'a run kept awake by caffeinate (system idle sleep only)',
    'pmset -g log | grep displaysleep',
    'pmset -g; echo displaysleep',
    'pmset -g log | grep -E "Sleep|Wake"',
    'pmset displaysleepnow',
    'displaysleep is a pmset setting nothing here changes: pmset -g | grep displaysleep',
  ])('passes %j', (line) => {
    expect(offences(line)).toEqual([]);
  });

  it.each([
    'sudo pmset -a displaysleep 0',
    'pmset displaysleep 30',
    'pmset -c sleep 0 displaysleep 0',
    "execFileSync('pmset', ['-a', 'displaysleep', '0'])",
    'pmset -g; pmset displaysleep 0',
  ])('finds the displaysleep change %j', (line) => {
    expect(offences(line)).toEqual([`1: ${line.trim()}`]);
  });

  it('leaves out the records of past runs, the rendered pages and itself, and no other file', () => {
    const left = [
      'evals/probes/demo-videos-2026-10-10/README.md',
      'evals/probes/demo-model-pico-runs-2026-10-09/void-sleep/README.md',
      'evals/probes/demo-videos-2026-10-10/step4-p21-reprobe/probe.patch',
      'docs/testing/index.html',
      SELF,
    ];
    expect(left.filter(exempt)).toEqual(left);
    expect(
      [
        'evals/probes/demo-videos-2026-10-10/run-recorder.sh',
        'evals/probes/demo-videos-2026-10-10/notes.md',
        'evals/probes/README.md.sh',
        'docs/testing/index.md',
        'docs/plans/archive/studio-gate.md',
        'README.md',
        'tests/unit/no-display-wake-other.test.ts',
      ].filter(exempt),
    ).toEqual([]);
  });

  it('holds in every tracked file', { timeout: SCAN_TIMEOUT_MS }, () => {
    const files = scanned();
    // The scan reaches the live advice it exists for, and a tree this size.
    // docs/plans/archive/studio-gate.md, which the export leaves out, in tests/unit/no-display-wake-tree.test.ts.
    expect(files).toEqual(expect.arrayContaining(['docs/testing/index.md']));
    expect(files.length).toBeGreaterThan(MIN_TRACKED_FILES);
    const found = files.flatMap((path) =>
      offences(readFileSync(join(ROOT, path), 'utf8')).map((line) => `${path}:${line}`),
    );
    expect(found).toEqual([]);
  });
});
