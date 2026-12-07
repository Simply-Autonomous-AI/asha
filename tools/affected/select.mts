// `npm run test:affected` (CONTRIBUTING.md), its pure half: where the changed paths come from and what runs on them.
// The coding team's director names the run's changed paths in ASHA_CHANGED_PATHS for every command of record
// (docs/plans/coding-team.md R13); a person running it has no such file, and the paths are then taken from git.

import type { SpawnSyncReturns } from 'node:child_process';

import { byCodeUnit } from '../../src/shared/order.js';
import { readersOf, snapshotOwner, type TreeReads } from './tree-reads.mjs';

/** The variable the coding team's director sets (coding-team R13). */
const CHANGED_PATHS_VARIABLE = 'ASHA_CHANGED_PATHS';

/** What a person sees when the paths come from git, not the director's file. */
export const FALLBACK_NOTE = `test:affected: ${CHANGED_PATHS_VARIABLE} is unset, so the changed paths are the diff against origin/main and the untracked files`;

/** Where the changed paths are read from: the environment, a file read and git's output, injected for the tests. */
export interface AffectedSources {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (path: string) => string;
  readonly git: (args: readonly string[]) => string;
}

/** The changed paths, sorted, and the note to print when they came from git. */
interface Changed {
  readonly paths: readonly string[];
  readonly note: string | null;
}

/** The files each program is given, and the code under src/ that must have a test. */
export interface Selection {
  readonly vitest: readonly string[];
  /**
   * The integration tests to run whole, each when a path it guards changed: the relay's paths test (stage-e2e R20) and
   * the daemon's ({@link INTEGRATION_GUARDS}).
   */
  readonly integration: readonly string[];
  readonly eslint: readonly string[];
  readonly prettier: readonly string[];
  readonly secrets: readonly string[];
  readonly source: readonly string[];
  /**
   * The guards to run whole: each unit test whose recorded reads of the tree hold a changed path, present or deleted
   * (tree-reads.mts), each whose own snapshot file changed, and each that carries the whole-tree marker, for any
   * change; sorted.
   */
  readonly guards: readonly string[];
  /**
   * Whether the whole-project typecheck runs: a TypeScript file, a tsconfig, package.json or the lockfile changed (types
   * come from the dependencies too), present or deleted.
   */
  readonly typecheck: boolean;
  /** Whether knip runs: code, package.json or knip's config changed, present or deleted. */
  readonly unused: boolean;
  /** What to print before the run: each integration guard chosen and left out of this tree ({@link leftOutNote}). */
  readonly notes: readonly string[];
}

/** One program to run, from the repository's root. */
export interface Step {
  readonly name:
    | 'vitest'
    | 'vitest:integration'
    | 'vitest:guards'
    | 'eslint'
    | 'lint:unused'
    | 'prettier'
    | 'typecheck'
    | 'scan:secrets';
  readonly file: string;
  readonly args: readonly string[];
}

/** What one program's run came to, as `spawnSync` reports it. */
export type StepResult = Pick<SpawnSyncReturns<Buffer>, 'error' | 'status' | 'signal'>;

/** The code files vitest and eslint are given: TypeScript and JavaScript, any module kind. */
const CODE = /\.(?:[cm]?ts|tsx|[cm]?js)$/;

/** A path under `prefix`, a folder, or `prefix` itself. */
const within = (path: string, prefix: string): boolean => path === prefix || path.startsWith(`${prefix}/`);

/**
 * What the typecheck reads: TypeScript of any module kind, a TypeScript project file, and the root manifest and lockfile,
 * which pick the dependencies whose types it reads. Matches `src/a.mts`, `tsconfig.build.json` and `package-lock.json`;
 * rejects `images/x/package.json` and `src/a.js`.
 * https://regex101.com/?regex=%28%3F%3A%5C.%28%3F%3A%5Bcm%5D%3Fts%7Ctsx%29%7C%28%3F%3A%5E%7C%5C%2F%29tsconfig%5B%5E%2F%5D*%5C.json%7C%5Epackage%28%3F%3A-lock%29%3F%5C.json%29%24&testString=package-lock.json
 */
const TYPED = /(?:\.(?:[cm]?ts|tsx)|(?:^|\/)tsconfig[^/]*\.json|^package(?:-lock)?\.json)$/;

/** What knip reads besides the code: the manifest, its own config and the TypeScript projects. */
const UNUSED_INPUTS = /^(?:package\.json|knip\.jsonc?|tsconfig[^/]*\.json)$/;

/** Sorted by code unit, duplicates dropped. */
function sorted(paths: readonly string[]): readonly string[] {
  return [...new Set(paths)].sort(byCodeUnit);
}

/** The paths of a NUL-separated list. */
function nulList(text: string): readonly string[] {
  return text.split('\0').filter((p) => p !== '');
}

/** The changed paths: the director's file when the variable is set (a missing file fails loudly), else git's. */
export function changedPaths(sources: AffectedSources): Changed {
  const file = sources.env[CHANGED_PATHS_VARIABLE];
  if (file !== undefined && file !== '') {
    const paths = sources
      .readFile(file)
      .split('\n')
      .filter((p) => p !== '');
    return { paths: sorted(paths), note: null };
  }
  const diff = nulList(sources.git(['diff', '-z', '--name-only', '--no-renames', 'origin/main']));
  const untracked = nulList(sources.git(['ls-files', '-z', '--others', '--exclude-standard']));
  return { paths: sorted([...diff, ...untracked]), note: FALLBACK_NOTE };
}

/**
 * The unit test that loads every committed ladder (model-ladder R3, R14a): run whenever a path a ladder hashes changed.
 * No test imports an eval's comment or a brief, so vitest related alone never ran it (R14a's check at 9fcd5578d,
 * 2026-11-30, refused in 14 s on a comment changed in evals/coding-team/score.ts).
 */
export const LADDER_GUARD = 'tests/unit/model-ladder.test.ts';

/**
 * The relay's integration test on a real daemon and the wall clock (the web repository's plan stage-e2e.md, R19, R20):
 * run whenever a path it guards changed, present or deleted. vitest related never reaches it, since it runs the unit
 * config alone; the app `state` escape of 2026-12-04 (a fractional AbortSignal.timeout bound) passed every unit test
 * that injected a whole-millisecond clock.
 */
export const RELAY_PATHS_TEST = 'tests/integration/cloud-relay-paths.test.ts';

/**
 * The daemon's integration test over HTTP, whose lists of the control routes (control-api-auth A1) and of a watched
 * channel's stream must follow every route and stream event added: the gate at 0501a43 found both stale (`/v1/apps`
 * and `model_start`, applications R125), since no affected run chose it. About 50 s alone.
 */
export const DAEMON_TEST = 'tests/integration/daemon.test.ts';

/**
 * What test:affected prints for an integration guard a change chose that the public export leaves out (the short review
 * of 2026-12-06, M1): the published clone has no such file, and vitest given it alone exits 1 on "No test files found".
 */
export const leftOutNote = (test: string): string =>
  `test:affected: ${test} guards a changed path and is not in this tree: ` +
  'the public export leaves it out (tools/oss/manifest.json), so it is not run';

/**
 * Each integration test and what it guards: a change under any of its paths, present or deleted, runs it. The relay's
 * are R20's; the daemon test's are what its route list and its watched stream run through: the routes (server.ts, the
 * repository's routes.ts, the model gateway's `/v1` routes), the wiring (compose.ts), the protocol's routes and events,
 * the channel, the agents and the run's models that write model events to the stream, the stream's decoding and
 * printing (sse.ts, lines.ts) and the CLI's watch (the short review of 2026-12-06, R1-DESIGN-003).
 */
const INTEGRATION_GUARDS: readonly { readonly test: string; readonly guarded: readonly string[] }[] = [
  {
    test: RELAY_PATHS_TEST,
    guarded: ['src/daemon/cloud', 'src/daemon/apps', 'src/daemon/jobs', 'src/shared', 'src/daemon/compose.ts'],
  },
  {
    test: DAEMON_TEST,
    guarded: [
      'src/cli',
      'src/daemon/agents',
      'src/daemon/channel',
      'src/daemon/compose.ts',
      'src/daemon/model-gateway',
      'src/daemon/repo/routes.ts',
      'src/daemon/run-models',
      'src/daemon/server.ts',
      'src/shared/lines.ts',
      'src/shared/protocol.ts',
      'src/shared/sse.ts',
    ],
  },
];

/**
 * What the committed ladders hash, from `ladders/<file>` and each one's `<eval>/eval.json` (src/shared/eval-record.ts's
 * listings): each ladder file, its eval folder, and its eval's recipes and inputs folders. `read` takes a path from the
 * repository's root; a ladder that names no eval holds only its own file.
 */
export function ladderInputs(
  ladderFiles: readonly string[],
  read: (path: string) => string,
): (path: string) => boolean {
  const roots: string[] = [];
  for (const file of ladderFiles) {
    roots.push(`ladders/${file}`);
    const ladder = JSON.parse(read(`ladders/${file}`)) as { readonly eval?: string };
    if (ladder.eval === undefined) continue;
    const description = JSON.parse(read(`${ladder.eval}/eval.json`)) as {
      readonly recipes: readonly string[];
      readonly inputs?: readonly string[];
    };
    roots.push(ladder.eval, ...description.recipes, ...(description.inputs ?? []));
  }
  return (path) => roots.some((root) => within(path, root));
}

/** What {@link selection} reads besides the paths: what the committed ladders hash, and the guards' record. */
export interface SelectionInputs {
  readonly ladderHashed?: (path: string) => boolean;
  /** Each unit test's recorded reads of the tree ({@link TreeReads}, tests/unit/tree-reads.json). */
  readonly treeReads?: TreeReads;
  /** The unit tests that carry the whole-tree marker (tree-reads.mts `markedWholeTree`), run for any change. */
  readonly marked?: readonly string[];
  /** Whether the public export leaves a path out, by its manifest (tools/oss/manifest.json, as inputs.mts reads it). */
  readonly leftOut?: (path: string) => boolean;
}

/**
 * The integration tests guarding a changed path, present or deleted, that are in this tree, and a note for each the
 * public export leaves out and this tree lacks: the published clone. One absent that the manifest ships fails loudly.
 */
function integrationGuards(
  paths: readonly string[],
  exists: (path: string) => boolean,
  leftOut: (path: string) => boolean,
): { readonly tests: readonly string[]; readonly notes: readonly string[] } {
  const tests: string[] = [];
  const notes: string[] = [];
  for (const { test, guarded } of INTEGRATION_GUARDS) {
    if (!paths.some((path) => guarded.some((p) => within(path, p)))) continue;
    if (exists(test)) tests.push(test);
    else if (leftOut(test)) notes.push(leftOutNote(test));
    else
      throw new Error(
        `test:affected: ${test} guards a changed path and is not in this tree, though tools/oss/manifest.json ships it`,
      );
  }
  return { tests, notes };
}

/**
 * What each program is given: deleted paths dropped, code to vitest and eslint, every file to prettier and the secret
 * scan; and the ladder guard to vitest when any path, present or deleted, is one a committed ladder hashes. The
 * whole-repository checks are chosen on every path, present or deleted, since a deletion can break an importer, a link
 * or knip's graph: the typecheck for TypeScript, a tsconfig, package.json or the lockfile, knip for code, package.json
 * or its config, and the guards, each unit test whose recorded reads hold a changed path, since no import shows what
 * it reads. A changed guard runs once, with the guards, not again under vitest related.
 */
export function selection(
  paths: readonly string[],
  exists: (path: string) => boolean,
  inputs: SelectionInputs = {},
): Selection {
  const { ladderHashed = () => false, treeReads = {}, marked = [], leftOut = () => false } = inputs;
  const present = paths.filter(exists);
  const code = present.filter((p) => CODE.test(p));
  const ladder = paths.some(ladderHashed) && !code.includes(LADDER_GUARD) ? [LADDER_GUARD] : [];
  // A test's own snapshot file, which the record leaves out, selects its test while the test is there.
  const owners = paths.map(snapshotOwner).filter((test): test is string => test !== undefined && exists(test));
  const always = paths.length > 0 ? sorted([...readersOf(treeReads, paths), ...owners, ...marked]) : [];
  const integration = integrationGuards(paths, exists, leftOut);
  return {
    vitest: [...code, ...ladder].filter((p) => !always.includes(p)),
    integration: integration.tests,
    eslint: code,
    prettier: present,
    secrets: present,
    source: code.filter((p) => p.startsWith('src/') && !p.endsWith('.d.ts')),
    guards: always,
    typecheck: paths.some((p) => TYPED.test(p)),
    unused: paths.some((p) => CODE.test(p) || UNUSED_INPUTS.test(p)),
    notes: integration.notes,
  };
}

/** The src/ files no test of the unit suite imports, directly or not. */
export function missingTests(source: readonly string[], relatedTests: (path: string) => number): readonly string[] {
  return source.filter((p) => relatedTests(p) === 0);
}

/**
 * The programs to run on a selection, each the repository's own, as `npm test`, `npm run lint` and Prettier run; the
 * static checks in the gate's order (lint, unused code, format, typecheck, secret scan). The typecheck and knip are the
 * gate's own npm scripts, whole-project, since types and imports cross files.
 */
export function plan(chosen: Selection): readonly Step[] {
  const steps: Step[] = [];
  if (chosen.vitest.length > 0)
    steps.push({
      name: 'vitest',
      file: 'node',
      args: [
        'node_modules/vitest/vitest.mjs',
        'related',
        '--run',
        '--passWithNoTests',
        '--config',
        'vitest.config.mts',
        ...chosen.vitest,
      ],
    });
  if (chosen.integration.length > 0)
    steps.push({
      name: 'vitest:integration',
      file: 'node',
      args: [
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        'vitest.integration.config.mts',
        ...chosen.integration,
      ],
    });
  if (chosen.guards.length > 0)
    steps.push({
      name: 'vitest:guards',
      file: 'node',
      args: ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.config.mts', ...chosen.guards],
    });
  if (chosen.eslint.length > 0)
    steps.push({
      name: 'eslint',
      file: 'node',
      args: [
        '--max-old-space-size=8192',
        'node_modules/eslint/bin/eslint.js',
        '--max-warnings',
        '0',
        '--no-warn-ignored',
        ...chosen.eslint,
      ],
    });
  if (chosen.unused) steps.push({ name: 'lint:unused', file: 'npm', args: ['run', '--silent', 'lint:unused'] });
  if (chosen.prettier.length > 0)
    steps.push({
      name: 'prettier',
      file: 'node',
      args: ['node_modules/prettier/bin/prettier.cjs', '--check', '--ignore-unknown', ...chosen.prettier],
    });
  if (chosen.typecheck) steps.push({ name: 'typecheck', file: 'npm', args: ['run', '--silent', 'typecheck'] });
  // `npm run scan:secrets` given the files: a copy of exactly the changed ones, scanned with no git (the coding team's
  // container has none) and with a file nothing has added yet (tools/oss/scan-secrets.mts).
  if (chosen.secrets.length > 0)
    steps.push({
      name: 'scan:secrets',
      file: 'node',
      args: [
        '--experimental-transform-types',
        '--disable-warning=ExperimentalWarning',
        '--import',
        './tools/demos/register.mjs',
        'tools/oss/scan-secrets.mts',
        ...chosen.secrets,
      ],
    });
  return steps;
}

/** Runs every step, in order, none skipped for another's failure; the failed ones, each named with why. */
export function failedSteps(steps: readonly Step[], run: (step: Step) => StepResult): readonly string[] {
  const failed: string[] = [];
  for (const step of steps) {
    const result = run(step);
    if (result.error !== undefined) failed.push(`${step.name} (${result.error.message})`);
    else if (result.status !== 0) failed.push(`${step.name} (exit ${String(result.status ?? result.signal)})`);
  }
  return failed;
}
