// No shipped test reads a path the public export leaves out (tools/oss/manifest.json; docs/plans/archive/oss-release.md R12;
// PRINCIPLES §21): each shipped unit test's observed reads in tests/unit/tree-reads.json, the text of each that walks
// the tree from its root, and the text of every shipped integration and agent test file are checked against the
// manifest, so that a case reading an excluded path is moved to an internal `*-tree` twin before `npm run oss:check`'s
// clone meets it; every shipped source's relative imports (src/, tools/ and the tests alike) are resolved against
// it, so that none imports an excluded file; a shipped unit test that lists the tree with git names no tracked file the
// export leaves out; and none gives test:affected's selection the real tree's inputs with an existence that holds every
// path. Each exception is listed with its reason.

// The detail (tests/helpers/export-reads.ts holds the readers): the clone of the export of 36f1385c1 failed 13 unit
// files and that of 53a39eba3 the integration test cloud-relay-paths, each reading a path the manifest excludes, found
// only by oss:check, slow and run before a release (2026-12-06). Over those two commits' trees these checks name
// app-kit-scene, app-kit-stage.dom, host-platform and model-training-pack by their recorded reads, cc4-a12-probe-scripts,
// cloud-app-frames and model-training-twin-script by their rooted text, and cloud-relay-paths by its text; the others,
// which list the tree and asserted an exact table holding an excluded entry, are still found by the clone alone (debt
// D356). The integration and agent tiers are read by their text, not recorded: recording them would run a real daemon,
// the portal's browsers and the agents' models. The export of 398589f55 (release 0.2.14) failed three more, none named
// here then: chat-eval-record read the run folders as `join(ROOT, RESULTS)` with its root imported from a helper, and its
// record line `evals/chat` holds every read beneath it (`compact`); suite-app-chat asserted its placer and tree test among
// git's tracked files; and test-affected told the selection that every path is there, so that it read the relay test the
// export leaves out, a read the record's `tests` holds and that the selection makes here after a fixed case too. The text
// reader now takes a root imported by name from another file of the tree, and two readers more name the other two forms.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { WHOLE_TREE, parseTreeReads } from '../../tools/affected/tree-reads.mjs';
import { classify, parseManifest, readManifest } from '../../tools/oss/manifest.mjs';
import {
  existenceLeaks,
  importLeaks,
  listedLeaks,
  namedLeaks,
  recordedLeaks,
  walkers,
  type Leak,
} from '../helpers/export-reads.js';

const ROOT = join(import.meta.dirname, '..', '..');
const MANIFEST = readManifest(ROOT);
const RECORD = parseTreeReads(readFileSync(join(ROOT, 'tests', 'unit', 'tree-reads.json'), 'utf8'));
/** A mebibyte. */
const MIB = 1024 * 1024;
/** `git ls-files`' output bound: 64 MiB, far above the tree's listing. */
const LISTING_BYTES = 64 * MIB;
/** Fewer walkers than this means the record or the reader broke: 91 on 2026-12-06. */
const MIN_WALKERS = 50;
/** A reason shorter than this says nothing. */
const MIN_WHY = 20;
/** Fewer shipped unit tests that read the whole tree than this means the record broke: 69 on 2026-12-19. */
const MIN_GIT_WALKERS = 50;
/**
 * A unit test file's path: it matches "tests/unit/a.test.ts" and "tests/unit/x/b.dom.test.ts", and rejects
 * "tests/unit/fixtures/a.ts". https://regex101.com/?regex=%5Etests%5C%2Funit%5C%2F.%2B%5C.test%5C.ts%24&testString=tests%2Funit%2Fa.test.ts%0Atests%2Funit%2Ffixtures%2Fa.ts
 */
const UNIT_TEST = /^tests\/unit\/.+\.test\.ts$/;
/**
 * A TypeScript source's name: it matches "tests/agents/support.ts" and "x.mts", and rejects "tests/agents/run-1.json".
 * https://regex101.com/?regex=%5C.m%3Fts%24&testString=tests%2Fagents%2Fsupport.ts%0Ax.mts%0Atests%2Fagents%2Frun-1.json
 */
const SOURCE = /\.m?ts$/;
/**
 * A source that imports: it matches "src/cli/main.ts", "x.mts", "x.mjs" and "a.dom.tsx", and rejects "x.json" and
 * "x.d.json". https://regex101.com/?regex=%5C.(%3F%3Am%3Fts%7Ctsx%7Cmjs)%24&testString=src%2Fcli%2Fmain.ts%0Ax.mts%0Ax.mjs%0Aa.dom.tsx%0Ax.json%0Ax.d.json
 */
const IMPORTER = /\.(?:m?ts|tsx|mjs)$/;

/** A path a shipped test reads or names that the export leaves out, and why that is not a leak. */
interface Allowed {
  readonly file: string;
  readonly path: string;
  readonly why: string;
  /**
   * Met by a git listing alone (listedLeaks), which names only a file the tree tracks: in the published tree, which
   * tracks none the export leaves out, it is not met, and need not be.
   */
  readonly listed?: true;
}

const ALLOWED: readonly Allowed[] = [
  {
    file: 'tests/unit/oss-files.test.ts',
    path: 'docs/plans/archive/oss-release.md',
    why: 'read only when it exists (`existsSync(PLAN)`): gate G3 is asserted from the plan here and from the files a published clone holds there',
  },
  {
    file: 'tests/unit/oss-manifest.test.ts',
    path: 'docs/plans',
    why: 'asked only whether it exists, to tell the internal repository from a published clone, whose excluded paths it then expects absent',
  },
  {
    file: 'tests/unit/docs.test.ts',
    path: 'docs/plans',
    why: "compared with a page's path, or asked whether it exists before a plan is looked for in it (`existsSync(PLANS) &&`): the plans' pages are told apart, and a planned badge checked only where the plans are",
  },
  {
    file: 'tests/agents/coding-team-step11.studio.test.ts',
    path: 'tests/agents/results',
    why: "the folder it writes step 11's records to, made by the run; it reads none from it",
  },
  {
    file: 'tests/agents/support.ts',
    path: 'tests/agents/results',
    why: "the agent suites' results folder, which each suite writes and the export leaves out as the internal record",
  },
  {
    file: 'tests/agents/film-crew-team-suites.ts',
    path: 'tests/agents/film-crew-fixture.test.ts',
    why: 'named so that vitest.agents.config.mts leaves the film crew suite out of test:agents; nothing reads it',
  },
  {
    file: 'tests/agents/film-crew-team-suites.ts',
    path: 'tests/agents/video-generation-fixture.test.ts',
    why: 'named so that vitest.agents.config.mts leaves the video generation fixture out of test:agents; nothing reads it',
  },
  // The files the export leaves out that a shipped test listing the tree names as data, not as a listing's entry (each
  // holds in the published clone: the oss:check of 398589f55 passed them).
  {
    file: 'tests/unit/lint-format.test.ts',
    path: 'tests/unit/docs-plans.test.ts',
    listed: true,
    why: "a key of the lint's own table of rules turned off by file, and a file allowed a TODO marker; neither expects it listed",
  },
  {
    file: 'tests/unit/no-display-wake.test.ts',
    path: 'evals/probes',
    listed: true,
    why: 'records of past runs given to the exemption filter, which is asked whether it leaves each out; none is expected listed',
  },
  {
    file: 'tests/unit/no-display-wake.test.ts',
    path: 'docs/plans',
    listed: true,
    why: 'a plan given to the exemption filter, which must not leave it out; it is not expected listed',
  },
  {
    file: 'tests/unit/oss-manifest.test.ts',
    path: 'decisions',
    listed: true,
    why: "a row of R2's table of what is kept private, each checked against the manifest and tracked only where it exists",
  },
  {
    file: 'tests/unit/oss-manifest.test.ts',
    path: 'tests/unit/decision-queue.test.ts',
    listed: true,
    why: "a row of R2's table of what is kept private, each checked against the manifest and tracked only where it exists",
  },
  {
    file: 'tests/unit/oss-manifest.test.ts',
    path: 'tests/integration/decision-queue-page.test.ts',
    listed: true,
    why: "a row of R2's table of what is kept private, each checked against the manifest and tracked only where it exists",
  },
  {
    file: 'tests/unit/oss-manifest.test.ts',
    path: 'tests/unit/agent-results-users.test.ts',
    listed: true,
    why: "a row of R2's table of what is kept private, each checked against the manifest and tracked only where it exists",
  },
  {
    file: 'tests/unit/workflows.test.ts',
    path: 'workflows/film-crew',
    listed: true,
    why: "classified by the manifest as excluded; the listing's own table is the shipped workflows",
  },
  {
    file: 'tests/unit/workflows.test.ts',
    path: 'workflows/film-crew-fx',
    listed: true,
    why: "classified by the manifest as excluded; the listing's own table is the shipped workflows",
  },
];
/** This file, whose table above names the paths it allows: its strings are the exceptions, never a listing's entries. */
const SELF = 'tests/unit/oss-test-reads.test.ts';

const text = (file: string): string => readFileSync(join(ROOT, file), 'utf8');
/** A file of the tree by its path, or undefined when there is none: what a root imported from another file is read through. */
const inTree = (file: string): string | undefined => (existsSync(join(ROOT, file)) ? text(file) : undefined);
/** Every tracked path. */
const trackedFiles = (): string[] =>
  execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: LISTING_BYTES })
    .split('\n')
    .filter((f) => f.length > 0);
/** The committed ladders the export leaves out (held back, tools/release/held-back.mts), by file name. */
const LADDERS = join(ROOT, 'ladders');
const HELD_LADDERS = (existsSync(LADDERS) ? readdirSync(LADDERS) : []).filter(
  (f) => f.endsWith('.json') && classify(MANIFEST, `ladders/${f}`) !== 'ship',
);
/**
 * The exact paths the daemon's load of a held ladder reads, as tree-reads records them: the ladder file, its eval folder
 * and its `eval.json`, and the eval's recipes and inputs as `eval.json` names them. Exact, not what lies inside them: a read
 * of a file inside an input folder that the ladder's load does not make is named (review M7).
 */
const HELD_LADDER_READS = new Set(
  HELD_LADDERS.flatMap((f) => {
    const ladder = JSON.parse(text(`ladders/${f}`)) as { readonly eval?: string };
    if (ladder.eval === undefined) return [`ladders/${f}`];
    const description = JSON.parse(text(`${ladder.eval}/eval.json`)) as {
      readonly recipes: readonly string[];
      readonly inputs?: readonly string[];
    };
    return [
      `ladders/${f}`,
      ladder.eval,
      `${ladder.eval}/eval.json`,
      ...description.recipes,
      ...(description.inputs ?? []),
    ];
  }),
);
/**
 * A recorded read by a test that reads the committed ladders (`ladders` among its reads), of a path a held ladder hashes:
 * the test walks every committed ladder as the daemon does, and a published clone holds no held ladder, so it reads none of
 * what one names there (Chat's, chat part 3, T25). A read of the same path by a test that reads no ladder is still named.
 */
const throughHeldLadder = (leak: Leak): boolean =>
  (RECORD[leak.file] ?? []).includes('ladders') && HELD_LADDER_READS.has(leak.path);
const allowed = (leak: Leak): boolean => ALLOWED.some((a) => a.file === leak.file && a.path === leak.path);
const named = (leaks: readonly Leak[]): string[] =>
  leaks.filter((l) => !allowed(l)).map((l) => `${l.file}:${String(l.line)}: ${l.path}`);

/** The shipped integration and agent test files, helpers and support included. */
function tierFiles(): string[] {
  return execFileSync('git', ['ls-files', '--', 'tests/integration', 'tests/agents'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: LISTING_BYTES,
  })
    .split('\n')
    .filter((f) => SOURCE.test(f) && classify(MANIFEST, f) === 'ship');
}

describe('no shipped test reads a path the export leaves out (oss-release R12)', () => {
  const recorded = recordedLeaks(RECORD, MANIFEST).filter((leak) => !throughHeldLadder(leak));
  const rooted = walkers(RECORD, MANIFEST).flatMap((f) => namedLeaks(f, text(f), MANIFEST, 'rooted', inTree));
  const tiers = tierFiles().flatMap((f) => namedLeaks(f, text(f), MANIFEST, 'anywhere', inTree));
  const tracked = new Set(trackedFiles());
  const gitWalkers = Object.entries(RECORD)
    .filter(([f, reads]) => reads.includes(WHOLE_TREE) && f !== SELF && classify(MANIFEST, f) === 'ship')
    .map(([f]) => f);
  const listed = gitWalkers.flatMap((f) => listedLeaks(f, text(f), MANIFEST, tracked));
  const unitTests = [...tracked].filter((f) => UNIT_TEST.test(f));
  const existence = unitTests.filter((f) => f !== SELF).flatMap((f) => existenceLeaks(f, text(f), MANIFEST));

  it('no shipped unit test reads one, by tests/unit/tree-reads.json, but the allowed', () => {
    expect(named(recorded)).toEqual([]);
  });

  it('no shipped unit test that walks the tree names one from its root, but the allowed', () => {
    expect(walkers(RECORD, MANIFEST).length).toBeGreaterThan(MIN_WALKERS);
    expect(named(rooted)).toEqual([]);
  });

  it('no shipped unit test that lists the tree with git names a tracked file of one as a whole string, but the allowed', () => {
    expect(gitWalkers.length).toBeGreaterThan(MIN_GIT_WALKERS);
    expect(named(listed)).toEqual([]);
  });

  it('no shipped unit test gives the selection the real tree’s inputs and an existence that holds every path', () => {
    expect(unitTests).toEqual(expect.arrayContaining(['tests/unit/test-affected.test.ts', SELF]));
    expect(named(existence)).toEqual([]);
  });

  it('no shipped integration or agent test file names one, but the allowed', () => {
    expect(tierFiles()).toEqual(
      expect.arrayContaining(['tests/integration/daemon.test.ts', 'tests/agents/support.ts']),
    );
    expect(named(tiers)).toEqual([]);
  });

  it('no shipped source imports a file the export leaves out (the release 0.2.11 oss:check of da68802db)', () => {
    const sources = [...tracked].filter((f) => IMPORTER.test(f) && classify(MANIFEST, f) === 'ship');
    expect(sources).toEqual(expect.arrayContaining(['tests/integration/daemon.test.ts', 'src/cli/main.ts']));
    const all = tracked;
    expect(
      sources
        .flatMap((f) => importLeaks(f, text(f), MANIFEST, all))
        .map((l) => `${l.file}:${String(l.line)}: ${l.path}`),
    ).toEqual([]);
  });

  it('every allowed entry is still met, and says why', () => {
    const met = [...recorded, ...rooted, ...tiers, ...listed, ...existence];
    const published = ![...tracked].some((f) => classify(MANIFEST, f) === 'exclude');
    expect(
      ALLOWED.filter((a) => !(published && a.listed === true)).filter(
        (a) => !met.some((l) => l.file === a.file && l.path === a.path),
      ),
    ).toEqual([]);
    expect(ALLOWED.filter((a) => a.why.length < MIN_WHY)).toEqual([]);
  });
});

describe('the readers, on a manifest and files of their own', () => {
  const manifest = parseManifest(
    JSON.stringify({
      ship: ['modules/', 'tests/', 'evals/', 'docs/'],
      exclude: ['modules/hidden/', 'tests/unit/inner-tree.test.ts', 'evals/probes/', 'docs/plans/'],
    }),
  );
  const at = (leaks: readonly Leak[]): string[] => leaks.map((l) => `${l.file}:${String(l.line)}: ${l.path}`);

  it("recordedLeaks names a shipped test's read of an excluded path, and not a walk, the whole tree or a twin's", () => {
    const record = {
      'tests/unit/a.test.ts': ['.', 'modules', 'modules/hidden/module.json', 'modules/shown/module.json'],
      'tests/unit/b.test.ts': ['docs/plans', 'evals'],
      'tests/unit/inner-tree.test.ts': ['modules/hidden'],
    };
    expect(recordedLeaks(record, manifest)).toEqual([
      { file: 'tests/unit/a.test.ts', line: 0, path: 'modules/hidden/module.json' },
      { file: 'tests/unit/b.test.ts', line: 0, path: 'docs/plans' },
    ]);
  });

  it("importLeaks names a shipped source's relative import of an excluded file, by .js, .mjs or its own name", () => {
    const tracked = new Set([
      'tests/unit/a.test.ts',
      'tests/unit/inner-tree.test.ts',
      'tests/helpers/shown.ts',
      'modules/hidden/run.mts',
      'modules/hidden/x.mjs',
      'modules/shown/y.ts',
      'evals/probes/p.ts',
    ]);
    const source = [
      "import { a } from '../helpers/shown.js';",
      "import { b } from '../../modules/hidden/run.mjs';",
      "import '../../modules/hidden/x.mjs';",
      "const c = await import('../../evals/probes/p.js');",
      "export { d } from '../../modules/shown/y.js';",
      "// import { e } from '../../modules/hidden/run.mjs';",
      "import { f } from '../../modules/hidden/gone.js';",
      "import { g } from 'node:fs';",
      "const h = reimport('../../modules/hidden/x.mjs');",
    ].join('\n');
    expect([
      importLeaks('tests/unit/a.test.ts', source, manifest, tracked),
      importLeaks('tests/unit/inner-tree.test.ts', source, manifest, tracked),
    ]).toEqual([
      [
        { file: 'tests/unit/a.test.ts', line: 2, path: 'modules/hidden/run.mts' },
        { file: 'tests/unit/a.test.ts', line: 3, path: 'modules/hidden/x.mjs' },
        { file: 'tests/unit/a.test.ts', line: 4, path: 'evals/probes/p.ts' },
      ],
      [],
    ]);
  });

  it('walkers are the shipped tests that read the whole tree or a folder holding an excluded path', () => {
    const record = {
      'tests/unit/a.test.ts': ['.'],
      'tests/unit/b.test.ts': ['modules'],
      'tests/unit/c.test.ts': ['modules/shown', 'docs/index.md'],
      'tests/unit/d.test.ts': ['tests'],
      'tests/unit/inner-tree.test.ts': ['.'],
    };
    expect(walkers(record, manifest)).toEqual(['tests/unit/a.test.ts', 'tests/unit/b.test.ts', 'tests/unit/d.test.ts']);
  });

  it("namedLeaks reads a pack's id through a bound name, a template and a run of strings, and skips comments", () => {
    const source = [
      "const PACK = 'hidden';",
      'const REPO = join(a, b);',
      "await cp(join(REPO, 'modules', PACK), join(root, 'modules', PACK));",
      '// join(REPO, "modules", "hidden") in a comment',
      'const t = `modules/${PACK}/module.json`;',
      'const u = `modules/${other}/module.json`;',
      "read(join(REPO, 'modules', 'shown', 'x.json'));",
      "throw new Error('evals/probes/x.sh: not run');",
      "const p = ['docs', 'plans', 'p.md'].join('/');",
    ].join('\n');
    expect(at(namedLeaks('tests/integration/x.test.ts', source, manifest, 'anywhere'))).toEqual([
      'tests/integration/x.test.ts:3: modules/hidden',
      'tests/integration/x.test.ts:5: modules/hidden',
      'tests/integration/x.test.ts:9: docs/plans',
    ]);
  });

  it('namedLeaks reads a statement across lines, a template after an unbound name, a typed or let binding, a URL', () => {
    // The forms the export guard's short review found unread (.qa/reviews/2026-12-06-short-review-export-guard.md M1).
    const source = [
      "const REPO = join(import.meta.dirname, '..', '..');",
      'read(`${base}/modules/hidden/x.json`);',
      'read(`${REPO}/docs/plans/index.json`);',
      "const MODS = join(REPO, 'modules');",
      "read(join(MODS, 'hidden', 'module.json'));",
      'read(join(',
      '  REPO,',
      "  'evals',",
      '  // a comment between the parts',
      "  'probes',",
      '));',
      "new URL('../../modules/hidden/module.json', import.meta.url);",
      "const TYPED: string = 'hidden';",
      "const NARROW = 'hidden' as const;",
      "let LATER = 'hidden';",
      "join(base, 'modules', TYPED);",
      "join(base, 'modules', NARROW);",
      "join(base, 'modules', LATER);",
      "new URL('../fixtures/modules/hidden/x.json', import.meta.url);",
    ].join('\n');
    expect(at(namedLeaks('tests/integration/x.test.ts', source, manifest, 'anywhere'))).toEqual([
      'tests/integration/x.test.ts:2: modules/hidden',
      'tests/integration/x.test.ts:3: docs/plans',
      'tests/integration/x.test.ts:5: modules/hidden',
      'tests/integration/x.test.ts:6: evals/probes',
      'tests/integration/x.test.ts:12: modules/hidden',
      'tests/integration/x.test.ts:16: modules/hidden',
      'tests/integration/x.test.ts:17: modules/hidden',
      'tests/integration/x.test.ts:18: modules/hidden',
    ]);
  });

  it('namedLeaks, rooted, takes a root by resolve, fileURLToPath, a URL or a name joined to another root', () => {
    const source = [
      "const TOP = resolve(import.meta.dirname, '../..');",
      "read(join(TOP, 'evals', 'probes', 'a'));",
      'const UP = dirname(fileURLToPath(import.meta.url));',
      "read(path.join(UP, '..', '..', 'docs', 'plans'));",
      "const R2 = fileURLToPath(new URL('../..', import.meta.url));",
      "read(join(R2, 'modules', 'hidden'));",
      "read(new URL('../../docs/plans/index.json', import.meta.url));",
      "const MODS = join(TOP, 'modules');",
      "read(join(MODS, 'hidden'));",
      "const FIX = join(import.meta.dirname, 'fixtures');",
      "read(join(FIX, 'modules', 'hidden'));",
      "expect(list).toContain('modules/hidden');",
    ].join('\n');
    expect(at(namedLeaks('tests/unit/y.test.ts', source, manifest, 'rooted'))).toEqual([
      'tests/unit/y.test.ts:2: evals/probes',
      'tests/unit/y.test.ts:4: docs/plans',
      'tests/unit/y.test.ts:6: modules/hidden',
      'tests/unit/y.test.ts:7: docs/plans',
      'tests/unit/y.test.ts:9: modules/hidden',
    ]);
  });

  it('namedLeaks, rooted, reads only a path made from the root, by import.meta.dirname or a name bound to it', () => {
    const source = [
      "const ROOT = join(import.meta.dirname, '..', '..');",
      "const HERE = join(import.meta.dirname, 'fixtures');",
      "const PROBE = join(import.meta.dirname, '..', '..', 'evals', 'probes', 'p-1');",
      "readFileSync(join(ROOT, 'modules', 'hidden', 'team.json'));",
      "readFileSync(join(HERE, 'modules', 'hidden', 'team.json'));",
      "expect(classify(m, 'modules/hidden/team.json')).toBe('exclude');",
      // A climb out of the root, built from parts so that tests/unit/isolation.test.ts reads no climb in this file.
      ['existsSync(join(ROOT', "'..'", "'..'", "'evals'", "'probes'));"].join(', '),
      "readFileSync(join(import.meta.dirname, 'docs', 'plans'));",
    ].join('\n');
    expect(at(namedLeaks('tests/unit/x.test.ts', source, manifest, 'rooted'))).toEqual([
      'tests/unit/x.test.ts:3: evals/probes',
      'tests/unit/x.test.ts:4: modules/hidden',
    ]);
  });

  it('namedLeaks, rooted, takes a root that a file of the tree binds and this one imports by name, through `read` alone', () => {
    const files: Readonly<Record<string, string>> = {
      'tests/helpers/root.ts': "export const ROOT = join(import.meta.dirname, '..', '..');\nexport const OTHER = 'x';",
    };
    const source = [
      "import { ROOT } from '../helpers/root.js';",
      "import { ROOT as TOP, OTHER } from '../helpers/root.js';",
      "import { GONE } from '../helpers/gone.js';",
      "const RUN = 'evals/probes/run-1';",
      'cpSync(join(ROOT, RUN), out);',
      "read(join(TOP, 'docs', 'plans'));",
      "read(join(GONE, 'docs', 'plans'));",
      "read(join(OTHER, 'docs', 'plans'));",
    ].join('\n');
    expect(at(namedLeaks('tests/unit/x.test.ts', source, manifest, 'rooted', (p) => files[p]))).toEqual([
      'tests/unit/x.test.ts:5: evals/probes',
      'tests/unit/x.test.ts:6: docs/plans',
    ]);
    expect(at(namedLeaks('tests/unit/x.test.ts', source, manifest, 'rooted'))).toEqual([]);
  });

  it('namedLeaks names no path the manifest ships by an entry of its own, inside a folder it leaves out', () => {
    const excepted = parseManifest(
      JSON.stringify({ ship: ['evals/', 'evals/x/results/m.json'], exclude: ['evals/x/results/'] }),
    );
    const source = [
      "const ROOT = join(import.meta.dirname, '..', '..');",
      "read(join(ROOT, 'evals', 'x', 'results', 'm.json'));",
      "read(join(ROOT, 'evals', 'x', 'results', 'run-1'));",
    ].join('\n');
    expect(at(namedLeaks('tests/unit/x.test.ts', source, excepted, 'rooted'))).toEqual([
      'tests/unit/x.test.ts:3: evals/x/results',
    ]);
  });

  it('listedLeaks names a tracked file the export leaves out written whole, and not a folder, a template, a comment or a twin’s', () => {
    const tracked = new Set(['modules/hidden/a.ts', 'tests/unit/inner-tree.test.ts', 'modules/shown/b.ts']);
    const source = [
      "expect(files).toEqual(['modules/shown/b.ts', 'tests/unit/inner-tree.test.ts']);",
      "expect(files).toContain('modules/hidden');",
      'expect(files).toContain(`modules/hidden/${name}`);',
      "// 'modules/hidden/a.ts' in a comment",
      "const all = ['modules/hidden/a.ts'];",
    ].join('\n');
    expect([
      at(listedLeaks('tests/unit/a.test.ts', source, manifest, tracked)),
      listedLeaks('tests/unit/inner-tree.test.ts', source, manifest, tracked),
    ]).toEqual([
      ['tests/unit/a.test.ts:1: tests/unit/inner-tree.test.ts', 'tests/unit/a.test.ts:5: modules/hidden'],
      [],
    ]);
  });

  it('existenceLeaks names the selection given the real inputs and an existence holding every path, and no other', () => {
    const source = [
      'const all = (): boolean => true;',
      'const some = (p: string): boolean => present.has(p);',
      'const inputs = affectedInputs(ROOT);',
      'selection([path], all, inputs);',
      'selection([path], () => true, affectedInputs(ROOT));',
      'selection([path], some, inputs);',
      'selection([path], all, { treeReads: READS });',
      "selection(['a'], () => false, affectedInputs(ROOT));",
      'reselection([path], all, inputs);',
    ].join('\n');
    expect([
      at(existenceLeaks('tests/unit/a.test.ts', source, manifest)),
      existenceLeaks('tests/unit/inner-tree.test.ts', source, manifest),
    ]).toEqual([['tests/unit/a.test.ts:4: selection', 'tests/unit/a.test.ts:5: selection'], []]);
  });
});
