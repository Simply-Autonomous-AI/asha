// `npm run test:affected` (CONTRIBUTING.md): where its changed paths come from, and what it runs on them.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { affectedInputs } from '../../tools/affected/inputs.mjs';
import { GONE_TESTS, wiring } from '../helpers/affected-wiring.js';
import { internalOnly } from '../helpers/oss-tree.js';
import {
  FALLBACK_NOTE,
  LADDER_GUARD,
  leftOutNote,
  DAEMON_TEST,
  RELAY_PATHS_TEST,
  changedPaths,
  ladderInputs,
  failedSteps,
  missingTests,
  plan,
  selection,
  verdict,
  type AffectedSources,
  type StepResult,
} from '../../tools/affected/select.mjs';
import type { TestGraph } from '../../tools/affected/test-graph.mjs';
import { byCodeUnit } from '../../src/shared/order.js';
import { TREE_READS_MODE, observationFile, treeReadsMode } from '../helpers/tree-reads.js';
import {
  TREE_READS_FILE,
  WHOLE_TREE,
  WHOLE_TREE_MARKER,
  childReads,
  compact,
  formatTreeReads,
  markedWholeTree,
  mergeTreeReads,
  ownSnapshot,
  parseTreeReads,
  readersOf,
  repoPath,
  snapshotOwner,
  type TreeReads,
  uncovered,
  within,
} from '../../tools/affected/tree-reads.mjs';

/** A record as tests/unit/tree-reads.json holds one: a test that reads the whole tree, and two that read parts of it. */
const READS: TreeReads = {
  'tests/unit/docs.test.ts': ['.'],
  'tests/unit/readme.test.ts': ['README.md', 'docs/patterns'],
  'tests/unit/vm-warm.test.ts': ['harness-images', 'images'],
};
const WHOLE = ['tests/unit/docs.test.ts'];

/** A source of the changed paths, recording each git call. */
function sources(
  env: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>> = {},
): AffectedSources & { readonly gitCalls: string[][] } {
  const gitCalls: string[][] = [];
  return {
    env,
    readFile: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    git: (args) => {
      gitCalls.push([...args]);
      if (args[0] === 'diff') return 'src/a.ts\0docs/b.md\0';
      return 'new.mts\0';
    },
    gitCalls,
  };
}

describe('the changed paths (test:affected)', () => {
  it("reads the director's file named in ASHA_CHANGED_PATHS, one path a line, and calls no git", () => {
    const s = sources({ ASHA_CHANGED_PATHS: '/changed/paths' }, { '/changed/paths': 'gone.md\nsrc/b.ts\n' });
    expect(changedPaths(s)).toEqual({ paths: ['gone.md', 'src/b.ts'], added: [], note: null });
    expect(s.gitCalls).toEqual([]);
  });

  it('reads an empty file as nothing changed', () => {
    const s = sources({ ASHA_CHANGED_PATHS: '/changed/paths' }, { '/changed/paths': '' });
    expect(changedPaths(s)).toEqual({ paths: [], added: [], note: null });
  });

  it('fails loudly when the variable names a file that is not there', () => {
    const s = sources({ ASHA_CHANGED_PATHS: '/changed/paths' });
    expect(() => changedPaths(s)).toThrow('ENOENT: /changed/paths');
  });

  it('falls back, unset, to the diff against origin/main and the untracked files, and says so', () => {
    const s = sources({});
    expect(changedPaths(s)).toEqual({
      paths: ['docs/b.md', 'new.mts', 'src/a.ts'],
      added: ['new.mts'],
      note: FALLBACK_NOTE,
    });
    expect(FALLBACK_NOTE).toBe(
      'test:affected: ASHA_CHANGED_PATHS is unset, so the changed paths are the diff against origin/main and the untracked files',
    );
    expect(s.gitCalls).toEqual([
      ['diff', '-z', '--name-only', '--no-renames', 'origin/main'],
      ['ls-files', '-z', '--others', '--exclude-standard'],
    ]);
  });
});

describe('the selection (test:affected)', () => {
  const present = new Set([
    'src/a.ts',
    'src/c.mts',
    'tests/unit/a.test.ts',
    'docs/b.md',
    'images/x/Dockerfile',
    RELAY_PATHS_TEST,
    DAEMON_TEST,
  ]);
  const exists = (path: string): boolean => present.has(path);

  it('drops deleted paths, sends code to vitest and eslint, every file to prettier and the secret scan, and lists the src/ code', () => {
    expect(
      selection(
        ['docs/b.md', 'gone.ts', 'images/x/Dockerfile', 'src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
        exists,
        { treeReads: READS },
      ),
    ).toEqual({
      vitest: ['src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      integration: [],
      eslint: ['src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      prettier: ['docs/b.md', 'images/x/Dockerfile', 'src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      secrets: ['docs/b.md', 'images/x/Dockerfile', 'src/a.ts', 'src/c.mts', 'tests/unit/a.test.ts'],
      source: ['src/a.ts', 'src/c.mts'],
      guards: ['tests/unit/docs.test.ts', 'tests/unit/vm-warm.test.ts'],
      typecheck: true,
      unused: true,
      notRun: [],
      notes: [],
    });
  });

  // The A2UI renderer the website built (src/app-shell/vendor/a2ui.js) is a minified bundle that defines custom elements
  // when it runs, so no unit test can import it outside a browser; tests/unit/a2ui-vendor.test.ts holds its bytes to
  // its record instead. Only that folder is left out of the src/ code that must have a test.
  it('lists no file of src/app-shell/vendor/ as src/ code that must have a test, and every file beside it', () => {
    const vendored = ['src/app-shell/vendor/a2ui.js', 'src/app-shell/vendor/deeper/other.mjs'];
    const beside = [
      'src/app-shell/planted.ts',
      'src/app-shell/vendor-extra/planted.js',
      'src/app-shell/vendors/planted.js',
      'src/app-shell/vendor.js',
      'src/app-shell/sub/vendor/planted.js',
      'src/vendor/planted.js',
      'src/shared/a2ui/planted.js',
    ];
    const chosen = selection([...vendored, ...beside], () => true, { treeReads: READS });
    expect(chosen.source).toEqual(beside);
    expect(chosen.eslint).toEqual([...vendored, ...beside]);
    expect(chosen.prettier).toEqual([...vendored, ...beside]);
  });

  // R14a's escape of 2026-11-30: 9fcd5578d changed a comment in evals/coding-team/score.ts, the eval folder's bytes,
  // and the committed ladder no longer loaded; model-ladder.test.ts would have said so, but no test imports score.ts's
  // comment, so vitest related never ran it. A change to anything a ladder hashes runs the ladder guard too.
  it('adds the ladder guard when a path a committed ladder hashes changed, even a deleted one; else not', () => {
    const hashed = (path: string): boolean => path.startsWith('evals/coding-team/') || path === 'ladders/coding.json';
    expect(selection(['docs/b.md', 'evals/coding-team/score.ts'], exists, { ladderHashed: hashed }).vitest).toEqual([
      LADDER_GUARD,
    ]);
    expect(selection(['evals/coding-team/gone.md', 'src/a.ts'], exists, { ladderHashed: hashed }).vitest).toEqual([
      'src/a.ts',
      LADDER_GUARD,
    ]);
    expect(selection(['docs/b.md', 'src/a.ts'], exists, { ladderHashed: hashed }).vitest).toEqual(['src/a.ts']);
    expect(LADDER_GUARD).toBe('tests/unit/model-ladder.test.ts');
  });

  it("reads what each committed ladder hashes: its ladder file, its eval folder, and its eval's recipes and inputs", () => {
    const files: Record<string, string> = {
      'ladders/coding.json': JSON.stringify({ id: 'coding', eval: 'evals/coding-team', rungs: [] }),
      'ladders/empty.json': JSON.stringify({ id: 'empty', rungs: [] }),
      'evals/coding-team/eval.json': JSON.stringify({
        recipes: ['modules/coding_team/director.json'],
        cases: 5,
        repeats: 3,
        inputs: ['modules/coding_team', 'images/coding-team-director'],
      }),
    };
    const hashed = ladderInputs(['coding.json', 'empty.json'], (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    });
    expect(
      [
        'ladders/coding.json',
        'ladders/empty.json',
        'evals/coding-team/score.ts',
        'evals/coding-team/results/x.json',
        'modules/coding_team/director.json',
        'modules/coding_team/briefs/coder.md',
        'images/coding-team-director/src/main.ts',
        'images/coding-team-member/Dockerfile',
        'evals/coding-team-other/x.ts',
        'modules/coding_teamx/a.json',
      ].map((p) => [p, hashed(p)]),
    ).toEqual([
      ['ladders/coding.json', true],
      ['ladders/empty.json', true],
      ['evals/coding-team/score.ts', true],
      ['evals/coding-team/results/x.json', true],
      ['modules/coding_team/director.json', true],
      ['modules/coding_team/briefs/coder.md', true],
      ['images/coding-team-director/src/main.ts', true],
      ['images/coding-team-member/Dockerfile', false],
      ['evals/coding-team-other/x.ts', false],
      ['modules/coding_teamx/a.json', false],
    ]);
  });

  // The web plan stage-e2e.md, R20: a one-line change under each folder it names, or to the composition root, present or
  // deleted, selects the relay's integration test; a change beside them, or one whose name only begins alike, does not.
  it.each([
    ['src/daemon/cloud/app-requests.ts'],
    ['src/daemon/apps/index.ts'],
    ['src/daemon/jobs/runner.ts'],
    ['src/shared/abort.ts'],
    ['src/daemon/cloud/gone.ts'],
  ])('selects the relay paths test for a change to %s', (path) => {
    expect(selection([path], exists).integration).toEqual([RELAY_PATHS_TEST]);
  });

  it.each([
    ['src/shared-x/a.ts'],
    ['src/daemon/compose.ts.bak'],
    ['docs/b.md'],
    ['src/daemon/server.ts.bak'],
    ['src/daemon/repo/index.ts'],
    ['src/client.ts'],
  ])('selects no integration test for %s', (path) => {
    expect(selection([path], exists).integration).toEqual([]);
  });

  // The gate at 0501a43: daemon.test.ts's list of control routes (control-api-auth A1) and its watched channel stream
  // (model_start, applications R125) went stale when a route and a stream event were added, and no affected run chose
  // it. A change to the server's routes, the protocol, the channel or the agents that write the stream runs it.
  // And what its route list and its watched stream run through besides (the short review of 2026-12-06, R1-DESIGN-003):
  // the wiring, the model gateway's `/v1` routes, the stream's decoding and printing, the CLI's watch, the run's models
  // and the repository's routes.
  it.each([
    ['src/daemon/server.ts', [DAEMON_TEST]],
    ['src/daemon/channel/index.ts', [DAEMON_TEST]],
    ['src/daemon/channel/gone.ts', [DAEMON_TEST]],
    ['src/daemon/agents/index.ts', [DAEMON_TEST]],
    ['src/shared/protocol.ts', [RELAY_PATHS_TEST, DAEMON_TEST]],
    ['src/daemon/compose.ts', [RELAY_PATHS_TEST, DAEMON_TEST]],
    ['src/daemon/model-gateway/index.ts', [DAEMON_TEST]],
    ['src/shared/sse.ts', [RELAY_PATHS_TEST, DAEMON_TEST]],
    ['src/shared/lines.ts', [RELAY_PATHS_TEST, DAEMON_TEST]],
    ['src/cli/watch.ts', [DAEMON_TEST]],
    ['src/daemon/run-models/index.ts', [DAEMON_TEST]],
    ['src/daemon/repo/routes.ts', [DAEMON_TEST]],
  ])('selects the daemon integration test for a change to %s', (path, tests) => {
    expect(selection([path], exists).integration).toEqual(tests);
  });

  // 0d2f0c807 (2026-12-11) changed tests/integration/cloud-upload-fetch.test.ts alone: the file went to vitest related
  // under the unit config, which holds tests/unit/ only, printed "No test files found, exiting with code 0", and passed.
  describe('a changed test file is run, or named as not run', () => {
    const all = (): boolean => true;
    const UPLOAD = 'tests/integration/cloud-upload-fetch.test.ts';

    it('runs a changed integration test by its own config, not by the unit one', () => {
      const chosen = selection([UPLOAD], all);
      expect([chosen.integration, chosen.vitest, chosen.notRun]).toEqual([[UPLOAD], [], []]);
      expect(plan(chosen).find((step) => step.name === 'vitest:integration')?.args).toEqual([
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        'vitest.integration.config.mts',
        UPLOAD,
      ]);
    });

    it('once, with the guards a changed source chose, and itself when it is one', () => {
      expect(selection([UPLOAD, DAEMON_TEST, 'src/daemon/server.ts'], all).integration).toEqual([UPLOAD, DAEMON_TEST]);
      expect(selection([DAEMON_TEST], all).integration).toEqual([DAEMON_TEST]);
    });

    it.each(['tests/integration/fixtures/page.html', 'tests/integration/support.ts'])(
      'runs no integration test for %s, which is none',
      (path) => {
        expect(selection([path], all).integration).toEqual([]);
      },
    );

    it('a deleted one is not run, nor named', () => {
      const chosen = selection([UPLOAD, 'tests/agents/gone.test.ts'], () => false);
      expect([chosen.integration, chosen.notRun]).toEqual([[], []]);
    });

    it('names those no command here runs: they load a model, reach a vendor or draw a page, or the unit config leaves them out', () => {
      const left = [
        'tests/agents/memory-agent.test.ts',
        'tests/eval/portal.eval.test.ts',
        'tests/live/modules.test.ts',
        'tests/screenshots/portal.screenshots.ts',
        'tests/studio/image-upload.studio.test.ts',
        'tests/train/model-training-fuse.test.ts',
        'tests/unit/left-out.test.ts',
      ];
      const chosen = selection(
        [...left, 'tests/unit/a.test.ts', 'tests/agents/support.ts', 'tests/fixtures/gate-vitest/failing.test.ts'],
        all,
        { unitLeftOut: ['tests/unit/left-out.test.ts'] },
      );
      expect(chosen.notRun.map(({ path }) => path)).toEqual(left);
    });

    // The owner's rule: no browser on the Mac outside asha's VM, headless included. 5a821f7d9 started Firefox on it for a
    // changed browser test (2026-12-11, 10:22 AM Central).
    describe('never started here', () => {
      const PAGE = 'tests/integration/page.test.ts';
      const SIGNS = 'tests/integration/signs.test.ts';
      const HARNESS = 'tests/helpers/harness.ts';
      const graph: TestGraph = {
        drivesBrowser: (test) => test === PAGE,
        signsCode: (test) => test === SIGNS,
        onlyIntegration: (path) => (path === HARNESS ? [PAGE, UPLOAD] : []),
      };

      it('a browser test, changed: named, with where it runs, on any machine', () => {
        for (const platform of ['darwin', 'linux'] as const) {
          const chosen = selection([PAGE, UPLOAD], all, { graph, platform });
          expect([chosen.integration, chosen.vitest]).toEqual([[UPLOAD], []]);
          expect(verdict([], chosen.notRun)).toEqual([
            `test:affected: NOT RUN: ${PAGE} changed, and it drives a browser, which this command never starts (the owner: none on the Mac outside asha's VM, headless included): the gate on the studio runs it`,
            'test:affected: passed, but for 1 file not run, named above',
          ]);
        }
      });

      it('a fixed guard that came to drive one, for a changed source: named too', () => {
        const chosen = selection(['src/daemon/server.ts'], all, {
          graph: { ...graph, drivesBrowser: (test) => test === DAEMON_TEST },
        });
        expect(chosen.integration).toEqual([]);
        expect(verdict([], chosen.notRun)[0]).toBe(
          `test:affected: NOT RUN: ${DAEMON_TEST} guards a changed path, and it drives a browser, which this command never starts (the owner: none on the Mac outside asha's VM, headless included): the gate on the studio runs it`,
        );
      });

      it('one that signs code: run on a Mac, named elsewhere', () => {
        expect(selection([SIGNS], all, { graph, platform: 'darwin' }).integration).toEqual([SIGNS]);
        const chosen = selection([SIGNS], all, { graph, platform: 'linux' });
        expect(chosen.integration).toEqual([]);
        expect(verdict([], chosen.notRun)[0]).toBe(
          `test:affected: NOT RUN: ${SIGNS} changed, and it signs code, which only macOS does: run it on a Mac, npx vitest run --config vitest.integration.config.mts ${SIGNS}`,
        );
      });

      it('a helper integration tests alone use: named with them, the browser ones apart', () => {
        const chosen = selection([HARNESS], all, { graph });
        expect([chosen.integration, chosen.vitest]).toEqual([[], [HARNESS]]);
        expect(verdict([], chosen.notRun)).toEqual([
          `test:affected: NOT RUN: ${HARNESS} changed, and only integration tests use it: run npx vitest run --config vitest.integration.config.mts ${UPLOAD}; the gate on the studio runs ${PAGE}, which drives a browser`,
          'test:affected: passed, but for 1 file not run, named above',
        ]);
      });

      // An empty run clause, `run npx vitest run --config vitest.integration.config.mts ` with no file, followed on the Mac
      // runs every integration test, the browser ones included (the short review of 2041259a6, R1-SEM-001).
      it('a helper two browser tests alone use: no run clause, and "which drive"', () => {
        const OTHER_PAGE = 'tests/integration/other-page.test.ts';
        const browserOnly: TestGraph = {
          ...graph,
          drivesBrowser: (test) => test === PAGE || test === OTHER_PAGE,
          onlyIntegration: (path) => (path === HARNESS ? [PAGE, OTHER_PAGE] : []),
        };
        const chosen = selection([HARNESS], all, { graph: browserOnly });
        expect(verdict([], chosen.notRun)).toEqual([
          `test:affected: NOT RUN: ${HARNESS} changed, and only integration tests use it: the gate on the studio runs ${PAGE}, ${OTHER_PAGE}, which drive a browser`,
          'test:affected: passed, but for 1 file not run, named above',
        ]);
      });

      it('a helper plain integration tests alone use: the run clause, and no studio clause', () => {
        const OTHER = 'tests/integration/other.test.ts';
        const plainOnly: TestGraph = { ...graph, onlyIntegration: (path) => (path === HARNESS ? [UPLOAD, OTHER] : []) };
        const chosen = selection([HARNESS], all, { graph: plainOnly });
        expect(verdict([], chosen.notRun)).toEqual([
          `test:affected: NOT RUN: ${HARNESS} changed, and only integration tests use it: run npx vitest run --config vitest.integration.config.mts ${UPLOAD} ${OTHER}`,
          'test:affected: passed, but for 1 file not run, named above',
        ]);
      });

      it('that helper, when each test that uses it runs all the same: not named', () => {
        const uploadOnly: TestGraph = { ...graph, onlyIntegration: (path) => (path === HARNESS ? [UPLOAD] : []) };
        const chosen = selection([HARNESS, UPLOAD], all, { graph: uploadOnly });
        expect([chosen.integration, chosen.notRun]).toEqual([[UPLOAD], []]);
      });

      it('a setup of the integration config alone: named, with the whole suite', () => {
        const SETUP = 'tests/helpers/page-build.global.ts';
        const chosen = selection([SETUP], all, { graph, integrationSetup: [SETUP] });
        expect(verdict([], chosen.notRun)[0]).toBe(
          `test:affected: NOT RUN: ${SETUP} changed, and it sets up every integration test, and no unit test: the gate on the studio runs them`,
        );
      });

      it('reads the setups of the integration config that the unit config does not share', () => {
        expect(affectedInputs(join(import.meta.dirname, '..', '..')).integrationSetup).toEqual([
          'tests/helpers/portal-build.global.ts',
        ]);
      });

      it('over the real tree, as run.mts reads it: every browser test named, none run', () => {
        const root = join(import.meta.dirname, '..', '..');
        const inputs = affectedInputs(root);
        const tests = readdirSync(join(root, 'tests', 'integration'))
          .filter((file) => file.endsWith('.test.ts'))
          .map((file) => `tests/integration/${file}`);
        const browser = tests.filter((test) => /\blaunchBrowser\(/.test(readFileSync(join(root, test), 'utf8')));
        const chosen = selection(tests, (path) => existsSync(join(root, path)), { ...inputs, platform: 'darwin' });
        expect(browser).not.toEqual([]);
        expect(chosen.notRun.map(({ path }) => path)).toEqual(browser);
        expect(chosen.integration).toEqual(tests.filter((test) => !browser.includes(test)).sort(byCodeUnit));
      });
    });

    it('reads the unit files left out from the unit config itself', () => {
      const root = join(import.meta.dirname, '..', '..');
      // Each line of its exclude list that names a file, read as text: empty once debt D216 is paid.
      const named = [
        ...readFileSync(join(root, 'vitest.config.mts'), 'utf8').matchAll(/^ +'(tests\/unit\/[^'*]+\.test\.ts)',$/gm),
      ].map((m) => m[1]);
      expect(affectedInputs(root).unitLeftOut).toEqual(named);
    });

    it('says so in the last lines, the verdict with them', () => {
      expect(verdict([], [])).toEqual(['test:affected: passed']);
      const named = (...paths: string[]) => selection(paths, all, { unitLeftOut: ['tests/unit/b.test.ts'] }).notRun;
      expect(verdict([], named('tests/agents/a.test.ts'))).toEqual([
        'test:affected: NOT RUN: tests/agents/a.test.ts changed, and test:affected does not run it; run it by its own command (package.json), on the studio when it loads a model (rules/gate-and-tests.md)',
        'test:affected: passed, but for 1 file not run, named above',
      ]);
      expect(verdict([], named('tests/agents/a.test.ts', 'tests/unit/b.test.ts')).slice(1)).toEqual([
        'test:affected: NOT RUN: tests/unit/b.test.ts changed, and vitest.config.mts leaves it out (its comment says why)',
        'test:affected: passed, but for 2 files not run, named above',
      ]);
      expect(verdict(['eslint (exit 1)'], named('tests/agents/a.test.ts', 'tests/eval/b.test.ts')).at(-1)).toBe(
        'test:affected: failed: eslint (exit 1)',
      );
      expect(verdict(['eslint (exit 1)'], named('tests/agents/a.test.ts', 'tests/eval/b.test.ts'))).toHaveLength(3);
    });
  });

  it('plans both integration tests as one run of the integration config', () => {
    expect(DAEMON_TEST).toBe('tests/integration/daemon.test.ts');
    const steps = plan(selection(['src/daemon/cloud/a.ts', 'src/daemon/server.ts'], exists));
    expect(steps.find((step) => step.name === 'vitest:integration')).toEqual({
      name: 'vitest:integration',
      file: 'node',
      args: [
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        'vitest.integration.config.mts',
        'tests/integration/cloud-relay-paths.test.ts',
        'tests/integration/daemon.test.ts',
      ],
    });
  });

  it('plans it as a run of the integration config on that file alone, after vitest related', () => {
    expect(RELAY_PATHS_TEST).toBe('tests/integration/cloud-relay-paths.test.ts');
    const steps = plan(
      selection(['src/shared/abort.ts'], (path) => path === 'src/shared/abort.ts' || path === RELAY_PATHS_TEST, {
        treeReads: READS,
      }),
    );
    expect(steps.map((step) => step.name)).toEqual([
      'vitest',
      'vitest:integration',
      'vitest:guards',
      'eslint',
      'lint:unused',
      'prettier',
      'typecheck',
      'scan:secrets',
    ]);
    expect(steps[1]).toEqual({
      name: 'vitest:integration',
      file: 'node',
      args: [
        'node_modules/vitest/vitest.mjs',
        'run',
        '--config',
        'vitest.integration.config.mts',
        'tests/integration/cloud-relay-paths.test.ts',
      ],
    });
  });

  // The short review of 2026-12-06 (.qa/reviews/2026-12-06-short-review-oss-export.md, M1): the public export leaves the
  // relay's test out (tools/oss/manifest.json), and the published clone's test:affected planned it anyway: alone, vitest
  // exits 1 on "No test files found"; beside the daemon's, the absent filter is dropped without a word. The published
  // tree's view (each path the export leaves out absent), read from the real manifest: the relay's test is noted, not
  // run. tests/unit/test-affected-tree.test.ts asserts this tree, which holds it and runs it.
  describe("the published tree's integration guards", () => {
    const ROOT = join(import.meta.dirname, '..', '..');
    const published = (path: string): boolean => !internalOnly(path) && existsSync(join(ROOT, path));

    it('notes the relay test the export leaves out and runs the daemon test for a change to src/daemon/compose.ts', () => {
      const chosen = selection(['src/daemon/compose.ts'], published, affectedInputs(ROOT));
      expect([chosen.integration, chosen.notes]).toEqual([[DAEMON_TEST], [leftOutNote(RELAY_PATHS_TEST)]]);
      expect(leftOutNote(RELAY_PATHS_TEST)).toBe(
        'test:affected: tests/integration/cloud-relay-paths.test.ts guards a changed path and is not in this tree: ' +
          'the public export leaves it out (tools/oss/manifest.json), so it is not run',
      );
    });

    it('plans no integration run for a change to src/shared/abort.ts', () => {
      const chosen = selection(['src/shared/abort.ts'], published, affectedInputs(ROOT));
      expect([chosen.integration, chosen.notes]).toEqual([[], [leftOutNote(RELAY_PATHS_TEST)]]);
      expect(plan(chosen).map((step) => step.name)).not.toContain('vitest:integration');
    });

    // The export guard's short review (.qa/reviews/2026-12-06-short-review-export-guard.md, M3): the real manifest's
    // answer, so that an absent guard the export ships fails rather than being noted as left out.
    it('reads leftOut from the real manifest: the daemon test shipped, the relay test left out, a path in neither refused', () => {
      const { leftOut } = affectedInputs(ROOT);
      expect([leftOut(DAEMON_TEST), leftOut(RELAY_PATHS_TEST)]).toEqual([false, true]);
      expect(() => leftOut('nowhere/x.ts')).toThrow('nowhere/x.ts is in neither list of tools/oss/manifest.json');
      expect(() => selection(['src/daemon/server.ts'], () => false, affectedInputs(ROOT))).toThrow(
        'test:affected: tests/integration/daemon.test.ts guards a changed path and is not in this tree, ' +
          'though tools/oss/manifest.json ships it',
      );
    });
  });

  it('fails loudly when an integration guard is absent and the manifest ships it', () => {
    expect(() => selection(['src/daemon/server.ts'], () => false, { leftOut: () => false })).toThrow(
      'test:affected: tests/integration/daemon.test.ts guards a changed path and is not in this tree, ' +
        'though tools/oss/manifest.json ships it',
    );
  });

  it('selects nothing when nothing changed', () => {
    expect(selection([], exists)).toEqual({
      vitest: [],
      integration: [],
      eslint: [],
      prettier: [],
      secrets: [],
      source: [],
      guards: [],
      typecheck: false,
      unused: false,
      notRun: [],
      notes: [],
    });
  });

  it('names each src/ file no test imports', () => {
    const related = new Map([
      ['src/a.ts', 3],
      ['src/c.mts', 0],
    ]);
    expect(missingTests(['src/a.ts', 'src/c.mts'], (f) => related.get(f) ?? 0)).toEqual(['src/c.mts']);
  });

  it("plans vitest related, the guards, eslint, knip, prettier, the typecheck and the secret scan, each the repository's own program", () => {
    const chosen = selection(['docs/b.md', 'src/a.ts'], exists, { treeReads: READS });
    expect(plan(chosen)).toEqual([
      {
        name: 'vitest',
        file: 'node',
        args: [
          'node_modules/vitest/vitest.mjs',
          'related',
          '--run',
          '--passWithNoTests',
          '--config',
          'vitest.config.mts',
          'src/a.ts',
        ],
      },
      {
        name: 'vitest:guards',
        file: 'node',
        args: ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.config.mts', 'tests/unit/docs.test.ts'],
      },
      {
        name: 'eslint',
        file: 'node',
        args: [
          '--max-old-space-size=8192',
          'node_modules/eslint/bin/eslint.js',
          '--max-warnings',
          '0',
          '--no-warn-ignored',
          'src/a.ts',
        ],
      },
      { name: 'lint:unused', file: 'npm', args: ['run', '--silent', 'lint:unused'] },
      {
        name: 'prettier',
        file: 'node',
        args: ['node_modules/prettier/bin/prettier.cjs', '--check', '--ignore-unknown', 'docs/b.md', 'src/a.ts'],
      },
      { name: 'typecheck', file: 'npm', args: ['run', '--silent', 'typecheck'] },
      {
        name: 'scan:secrets',
        file: 'node',
        args: [
          '--experimental-transform-types',
          '--disable-warning=ExperimentalWarning',
          '--import',
          './tools/demos/register.mjs',
          'tools/oss/scan-secrets.mts',
          'docs/b.md',
          'src/a.ts',
        ],
      },
    ]);
  });

  // `git ls-files` names tracked files alone: without it a guard that lists the tree passes over a file not yet added
  // (tests/unit/new-files-index.test.ts).
  it('gives the guards, and no other step, the index that lists the new files', () => {
    const chosen = selection(['docs/b.md', 'src/a.ts'], exists, { treeReads: READS });
    const steps = plan(chosen, '/scratch/index');
    expect(steps.map((step) => [step.name, step.env])).toEqual(
      plan(chosen).map((step) => [
        step.name,
        step.name === 'vitest:guards' ? { ASHA_NEW_FILES_INDEX: '/scratch/index' } : undefined,
      ]),
    );
  });

  it('plans nothing for an empty selection', () => {
    expect(plan(selection([], exists))).toEqual([]);
  });
});

// The process review of 2026-12-06, opportunity 4: eight commits since 2026-11-20 repaired a check an earlier commit
// left red at head (42dc47c29 format, b0dcb13fe docs-plans, and knip in 9e051f4cc, c50067fbf, 3580c71b7, 3a21c9c22,
// 24761cfe0), since test:affected ran no typecheck, no knip and no docs guard. Each change shape's exact steps.
describe('the whole-repository checks each change shape runs (test:affected)', () => {
  // A plan's path built here, so this file's text holds no citation for plan-citations.test.ts to read.
  const planPath = ['docs', 'plans', 'p.md'].join('/');
  const present = new Set([
    'src/a.ts',
    'tools/x.mts',
    'docs/b.md',
    planPath,
    'README.md',
    'rules/r.md',
    'decisions/queue.json',
    'package.json',
    'package-lock.json',
    'knip.jsonc',
    'tsconfig.json',
    'images/x/Dockerfile',
    'images/default-image/src/main.ts',
    'tests/unit/new.test.ts',
    'tests/unit/nested/new.test.ts',
    'modules/image_generation/module.json',
    'tests/agents/patterns/demos.json',
    'tools/oss/manifest.json',
  ]);
  const exists = (path: string): boolean => present.has(path);
  const steps = (paths: readonly string[]): readonly string[] =>
    plan(selection(paths, exists, { treeReads: READS })).map((step) => step.name);

  it('a TypeScript change: the related tests, the docs guards, eslint, knip, prettier, the typecheck and the scan', () => {
    expect(steps(['src/a.ts'])).toEqual([
      'vitest',
      'vitest:guards',
      'eslint',
      'lint:unused',
      'prettier',
      'typecheck',
      'scan:secrets',
    ]);
    expect(steps(['tools/x.mts'])).toEqual([
      'vitest',
      'vitest:guards',
      'eslint',
      'lint:unused',
      'prettier',
      'typecheck',
      'scan:secrets',
    ]);
  });

  it('a deleted TypeScript file: the docs guards, knip and the typecheck, since an importer may still name it', () => {
    expect(steps(['src/gone.ts'])).toEqual(['vitest:guards', 'lint:unused', 'typecheck']);
  });

  it('a docs-only change: the docs guards, prettier and the scan', () => {
    expect(steps(['docs/b.md'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
    expect(steps([planPath])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
    expect(steps(['docs/gone.html'])).toEqual(['vitest:guards']);
    expect(selection(['docs/b.md'], exists, { treeReads: READS }).guards).toEqual(WHOLE);
  });

  it('a root or guidance Markdown file the docs guards read: the docs guards, prettier and the scan', () => {
    expect(steps(['README.md'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
    expect(steps(['rules/r.md'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
  });

  it('a change to the decision queue: the guards (the queue test among the whole-tree ones), prettier and the scan', () => {
    expect(steps(['decisions/queue.json'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
  });

  it('a package.json change: the docs guards (engines.node), knip, prettier, the typecheck (types come from dependencies) and the scan', () => {
    expect(steps(['package.json'])).toEqual(['vitest:guards', 'lint:unused', 'prettier', 'typecheck', 'scan:secrets']);
  });

  it('a lockfile change: the docs guards (the toolchain versions they read), prettier, the typecheck and the scan', () => {
    expect(steps(['package-lock.json'])).toEqual(['vitest:guards', 'prettier', 'typecheck', 'scan:secrets']);
  });

  it('a knip config change: the docs guards, knip, prettier and the scan, and no typecheck', () => {
    expect(steps(['knip.jsonc'])).toEqual(['vitest:guards', 'lint:unused', 'prettier', 'scan:secrets']);
  });

  it('a tsconfig change: the docs guards, the typecheck and knip, prettier and the scan', () => {
    expect(steps(['tsconfig.json'])).toEqual(['vitest:guards', 'lint:unused', 'prettier', 'typecheck', 'scan:secrets']);
  });

  // tests/unit/docs.test.ts reads each from disk, and no test imports it, so vitest related never reaches the guards.
  it('a new unit test file alone: its own run, the docs guards (the Testing page lists every one), and the rest', () => {
    expect(steps(['tests/unit/new.test.ts'])).toEqual([
      'vitest',
      'vitest:guards',
      'eslint',
      'lint:unused',
      'prettier',
      'typecheck',
      'scan:secrets',
    ]);
    expect(selection(['tests/unit/nested/new.test.ts'], exists, { treeReads: READS }).guards).toEqual(WHOLE);
  });

  it('a deleted unit test file: the docs guards, whose page may still list it', () => {
    expect(steps(['tests/unit/gone.test.ts'])).toEqual(['vitest:guards', 'lint:unused', 'typecheck']);
  });

  it("a module's manifest: the docs guards (its module page), prettier and the scan", () => {
    expect(steps(['modules/image_generation/module.json'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
  });

  it("the pattern demos' list: the docs guards (the demo pages and the reel), prettier and the scan", () => {
    expect(steps(['tests/agents/patterns/demos.json'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
  });

  it("the export's manifest and a file a docs page copies whole: the docs guards", () => {
    expect(selection(['tools/oss/manifest.json'], exists, { treeReads: READS }).guards).toEqual(WHOLE);
    expect(selection(['images/default-image/src/main.ts'], exists, { treeReads: READS }).guards).toEqual([
      'tests/unit/docs.test.ts',
      'tests/unit/vm-warm.test.ts',
    ]);
  });

  it('any other file, which the hidden-character scan of every tracked file reads: the docs guards, prettier and the scan', () => {
    expect(steps(['images/x/Dockerfile'])).toEqual(['vitest:guards', 'prettier', 'scan:secrets']);
    expect(steps(['images/gone/Dockerfile'])).toEqual(['vitest:guards']);
  });

  it('nothing changed: nothing runs', () => {
    expect(steps([])).toEqual([]);
  });

  it('plans the typecheck and knip as the npm scripts the gate runs, whole-project', () => {
    const planned = plan(selection(['src/a.ts'], exists));
    expect(planned.find((step) => step.name === 'typecheck')).toEqual({
      name: 'typecheck',
      file: 'npm',
      args: ['run', '--silent', 'typecheck'],
    });
    expect(planned.find((step) => step.name === 'lint:unused')).toEqual({
      name: 'lint:unused',
      file: 'npm',
      args: ['run', '--silent', 'lint:unused'],
    });
  });
});

// The gate at 0501a43 failed on ten guards no affected run had chosen, and the short review of 2026-12-06 (R1-DESIGN-001,
// R1-DESIGN-002) found more than 40 the reading of the tests' text missed: each reads the tree from disk, and no import
// shows what it reads. The guards now come from what each test was seen to read (tools/affected/tree-reads.mts).
describe('the guards each changed path selects (test:affected)', () => {
  const exists = (): boolean => true;

  it('runs each test whose recorded reads hold a changed path, present or deleted, and the marked ones for any', () => {
    const marked = ['tests/unit/queue.test.ts'];
    expect(selection(['README.md'], exists, { treeReads: READS, marked }).guards).toEqual([
      'tests/unit/docs.test.ts',
      'tests/unit/queue.test.ts',
      'tests/unit/readme.test.ts',
    ]);
    expect(selection(['images/gone/Dockerfile'], () => false, { treeReads: READS }).guards).toEqual([
      'tests/unit/docs.test.ts',
      'tests/unit/vm-warm.test.ts',
    ]);
    expect(selection(['docs/patterns-old.md'], exists, { treeReads: READS }).guards).toEqual(WHOLE);
    expect(selection([], exists, { treeReads: READS, marked }).guards).toEqual([]);
  });

  it('runs a changed guard once, with the guards, not again under vitest related; a changed test no change selects, under vitest related', () => {
    const changed = selection(['src/a.ts', 'tests/unit/vm-warm.test.ts', 'tests/unit/docs.test.ts'], exists, {
      treeReads: READS,
    });
    expect(changed.vitest).toEqual(['src/a.ts', 'tests/unit/vm-warm.test.ts']);
    expect(changed.guards).toEqual(['tests/unit/docs.test.ts']);
    expect(changed.eslint).toEqual(['src/a.ts', 'tests/unit/vm-warm.test.ts', 'tests/unit/docs.test.ts']);
  });

  // run.mts's wiring (R1-TEST-007): the real record, ladders and markers, read by inputs.mts as run.mts reads them, give
  // each change the review found escaping its guards. Each pair is a path and a test that reads it from disk; the pairs
  // only this repository holds are tests/unit/test-affected-tree.test.ts's (tests/helpers/affected-wiring.ts). The real
  // inputs are given the tree's own existence: told that every path is there, the selection read the relay test the export
  // leaves out, and the published clone failed (the release 0.2.14's oss:check of 398589f55).
  const ROOT = join(import.meta.dirname, '..', '..');
  const onDisk = (path: string): boolean => existsSync(join(ROOT, path));
  it.each(wiring('shipped'))('a change to %s runs %s', (path, test) => {
    const inputs = affectedInputs(ROOT);
    expect(onDisk(path)).toBe(true);
    expect(selection([path], onDisk, inputs).guards).toContain(`tests/unit/${test}.test.ts`);
  });
});

describe('the steps that failed (test:affected)', () => {
  const chosen = selection(['docs/b.md', 'src/a.ts'], (path) => path === 'docs/b.md' || path === 'src/a.ts', {
    treeReads: READS,
  });
  const passed: StepResult = { status: 0, signal: null };

  it('fails the run when the secret scan finds a secret (exit 1), after running every step in order', () => {
    const ran: string[] = [];
    const failed = failedSteps(plan(chosen), (step) => {
      ran.push(step.name);
      return step.name === 'scan:secrets' ? { status: 1, signal: null } : passed;
    });
    expect(failed).toEqual(['scan:secrets (exit 1)']);
    expect(ran).toEqual(['vitest', 'vitest:guards', 'eslint', 'lint:unused', 'prettier', 'typecheck', 'scan:secrets']);
  });

  it('runs the secret scan after a step failed, and names both', () => {
    const failed = failedSteps(plan(chosen), (step) => ({ status: step.name === 'eslint' ? 2 : 0, signal: null }));
    expect(failed).toEqual(['eslint (exit 2)']);
    const both = failedSteps(plan(chosen), (step) => ({ status: step.name === 'vitest' ? 1 : 3, signal: null }));
    expect(both).toEqual([
      'vitest (exit 1)',
      'vitest:guards (exit 3)',
      'eslint (exit 3)',
      'lint:unused (exit 3)',
      'prettier (exit 3)',
      'typecheck (exit 3)',
      'scan:secrets (exit 3)',
    ]);
  });

  it('names a step that could not start, and one that was killed at its bound', () => {
    const failed = failedSteps(plan(chosen), (step) => {
      if (step.name === 'scan:secrets')
        return { status: null, signal: 'SIGTERM', error: new Error('spawnSync node ETIMEDOUT') };
      if (step.name === 'prettier') return { status: null, signal: 'SIGKILL' };
      return passed;
    });
    expect(failed).toEqual(['prettier (exit SIGKILL)', 'scan:secrets (spawnSync node ETIMEDOUT)']);
  });

  it('passes when every step passes, and runs nothing for nothing changed', () => {
    expect(failedSteps(plan(chosen), () => passed)).toEqual([]);
    const ran: string[] = [];
    expect(failedSteps(plan(selection([], () => true)), (step) => (ran.push(step.name), passed))).toEqual([]);
    expect(ran).toEqual([]);
  });
});

// What each unit test reads of the tree (tools/affected/tree-reads.mts): what a read names, what a child process reads,
// the record's shape, and its modes.

/** A checkout's root, for the pure reads below. */
const CHECKOUT = '/r/asha';

describe('what a read names (tree reads)', () => {
  it.each([
    ['an absolute path in the tree', '/r/asha/docs/a.md', 'docs/a.md'],
    ['a path relative to the cwd', 'docs/a.md', 'docs/a.md'],
    ['a path with .. that stays inside', '/r/asha/src/../docs/a.md', 'docs/a.md'],
    ['the root itself', '/r/asha', WHOLE_TREE],
    ['a file URL', new URL('file:///r/asha/images/x/Dockerfile'), 'images/x/Dockerfile'],
    ['a Buffer', Buffer.from('/r/asha/README.md'), 'README.md'],
    ['a path outside', '/tmp/x', undefined],
    ['a sibling whose name begins alike', '/r/asha-other/a', undefined],
    ['a path relative that leaves the tree', '../x', undefined],
    ['the installed packages', '/r/asha/node_modules/vitest/package.json', undefined],
    ['the installed packages folder', '/r/asha/node_modules', undefined],
    ['a folder whose name begins alike', '/r/asha/node_modules_x/a', 'node_modules_x/a'],
    ['a file descriptor', 3, undefined],
    ['an http URL', new URL('https://example.com/a'), undefined],
  ])('%s', (_name, target, expected) => {
    expect(repoPath(CHECKOUT, CHECKOUT, target)).toBe(expected);
  });
});

describe('what a child process reads (tree reads)', () => {
  const present = ['/r/asha', '/r/asha/tools/x.mts', '/r/asha/docs', '/r/asha/-n', '/tmp'];
  const exists = (path: string): boolean => present.includes(path);
  const reads = (start: Parameters<typeof childReads>[3], env: Record<string, string> = {}): readonly string[] =>
    childReads(CHECKOUT, CHECKOUT, env, start, exists);

  it.each([
    ['git in the checkout, from the parent cwd', { command: 'git', args: ['ls-files', '-z'] }, [WHOLE_TREE]],
    ['git by its full path', { command: '/usr/bin/git', args: ['status'] }, [WHOLE_TREE]],
    [
      'git -C the root, from elsewhere',
      { command: 'git', args: ['-C', '/r/asha', 'grep', 'x'], cwd: '/tmp' },
      [WHOLE_TREE],
    ],
    ['git -C a scratch repository', { command: 'git', args: ['-C', '/tmp/repo', 'commit', '-qm', 'x'] }, []],
    ['git -C a scratch repository, given .', { command: 'git', args: ['-C', '/tmp/repo', 'add', '.'] }, []],
    ['git with cwd a scratch repository', { command: 'git', args: ['add', '-A'], cwd: '/tmp/repo' }, []],
    [
      'git through env, in the checkout',
      { command: '/usr/bin/env', args: ['-i', 'PATH=/bin', 'git', 'log'] },
      [WHOLE_TREE],
    ],
    [
      'git through env -u, in the checkout: -u takes the name after it',
      { command: 'env', args: ['-u', 'HOME', 'git', 'log'] },
      [WHOLE_TREE],
    ],
    [
      'git through env -u, in a scratch folder',
      { command: 'env', args: ['-u', 'HOME', 'git', 'log'], cwd: '/tmp' },
      [],
    ],
    [
      'a program given a script by its path',
      { command: 'node', args: ['/r/asha/evals/p/x.mjs', '/tmp/o'] },
      [WHOLE_TREE],
    ],
    [
      'a program naming the tree in its code',
      { command: 'python3', args: ['-c', 'sys.path.insert(0, "/r/asha/m")'] },
      [WHOLE_TREE],
    ],
    ['a program given the root', { command: 'zsh', args: ['/tmp/s.sh', '/r/asha'] }, [WHOLE_TREE]],
    [
      'a program given a file URL in the tree',
      { command: 'node', args: ['-e', 'import("file:///r/asha/src/a.ts")'] },
      [WHOLE_TREE],
    ],
    ['a program given a relative path that exists', { command: 'node', args: ['tools/x.mts'] }, [WHOLE_TREE]],
    ['a program given a relative path that does not', { command: 'node', args: ['tools/gone.mts'] }, []],
    ['a program given a flag that is also a path in the checkout', { command: 'cat', args: ['-n', '/tmp/a'] }, []],
    [
      'a program with cwd a Buffer in the checkout',
      { command: 'grep', args: ['x', '.'], cwd: Buffer.from('/r/asha') },
      [WHOLE_TREE],
    ],
    ['a program given . in the checkout', { command: 'grep', args: ['-rn', 'x', '.'] }, [WHOLE_TREE]],
    ['a program given . elsewhere', { command: 'grep', args: ['-rn', 'x', '.'], cwd: '/tmp' }, []],
    ['a program with only scratch paths', { command: 'zsh', args: ['-c', 'echo hi > /tmp/o'], cwd: '/tmp' }, []],
    [
      'a program whose PATH names the packages',
      { command: 'tar', args: ['-xf', '/tmp/a.tar'], env: { PATH: '/r/asha/node_modules/.bin' } },
      [],
    ],
    [
      'a program given the tree in a new variable',
      { command: 'sh', args: ['/tmp/s'], env: { ASHA_ROOT: '/r/asha' } },
      [WHOLE_TREE],
    ],
  ])('%s', (_name, start, expected) => {
    expect(reads(start)).toEqual(expected);
  });

  it("reads none of the parent's own environment, which names the checkout as npm's cwd", () => {
    expect(reads({ command: 'sh', args: ['/tmp/s'], env: { INIT_CWD: '/r/asha' } }, { INIT_CWD: '/r/asha' })).toEqual(
      [],
    );
  });

  it('fails loudly on a cwd that is neither a string, a Buffer nor a URL', () => {
    expect(() => reads({ command: 'git', args: [], cwd: 3 })).toThrow(
      "tree reads: a child's cwd is neither a string, a Buffer nor a URL: 3",
    );
  });
});

describe('the record (tree reads)', () => {
  it('holds a path under a folder entry, the entry itself, and every path under the whole tree', () => {
    expect([within('docs/a.md', 'docs'), within('docs', 'docs'), within('docs-x/a', 'docs'), within('a', '.')]).toEqual(
      [true, true, false, true],
    );
  });

  it('compacts entries: sorted, duplicates and every entry within another dropped', () => {
    expect(compact(['docs/a.md', 'b', 'docs', 'docs-x', 'b'])).toEqual(['b', 'docs', 'docs-x']);
    expect(compact(['docs', WHOLE_TREE])).toEqual([WHOLE_TREE]);
  });

  it('names the observed reads the record does not hold', () => {
    expect(uncovered(['docs', 'README.md'], ['docs/a.md', 'README.md', 'src/b.ts', 'src/c.ts'])).toEqual([
      'src/b.ts',
      'src/c.ts',
    ]);
    expect(uncovered(undefined, ['src/b.ts'])).toEqual(['src/b.ts']);
    expect(uncovered([WHOLE_TREE], ['src/b.ts'])).toEqual([]);
  });

  it('selects each test whose reads hold a changed path, sorted', () => {
    const record = { 'tests/unit/b.test.ts': ['docs'], 'tests/unit/a.test.ts': ['.'], 'tests/unit/c.test.ts': ['x'] };
    expect(readersOf(record, ['docs/p.md'])).toEqual(['tests/unit/a.test.ts', 'tests/unit/b.test.ts']);
    expect(readersOf(record, [])).toEqual([]);
  });

  it('replaces each observed line, drops one that read nothing and one whose test is gone, and keeps the rest', () => {
    const record = { 'tests/unit/a.test.ts': ['a'], 'tests/unit/b.test.ts': ['b'], 'tests/unit/gone.test.ts': ['g'] };
    const observed = new Map([
      ['tests/unit/a.test.ts', ['a2/x', 'a2']],
      ['tests/unit/b.test.ts', []],
      ['tests/unit/new.test.ts', ['n']],
    ]);
    expect(mergeTreeReads(record, observed, (test) => test !== 'tests/unit/gone.test.ts')).toEqual({
      'tests/unit/a.test.ts': ['a2'],
      'tests/unit/new.test.ts': ['n'],
    });
  });

  it('writes the record as JSON, and reads it back', () => {
    const record = { 'tests/unit/a.test.ts': ['a', 'b/c'] };
    expect(formatTreeReads(record)).toBe('{\n  "tests/unit/a.test.ts": [\n    "a",\n    "b/c"\n  ]\n}\n');
    expect(parseTreeReads(formatTreeReads(record))).toEqual(record);
    expect(TREE_READS_FILE).toBe('tests/unit/tree-reads.json');
  });

  it.each([
    ['[]', `tree reads: ${TREE_READS_FILE} is not an object`],
    [
      '{"tests/unit/b.test.ts":["b"],"tests/unit/a.test.ts":["a"]}',
      `tree reads: ${TREE_READS_FILE}'s tests are not sorted`,
    ],
    ['{"src/a.ts":["a"]}', 'tree reads: src/a.ts is not a unit test file'],
    ['{"tests/unit/a.test.ts":[]}', "tree reads: tests/unit/a.test.ts's entry is not a non-empty list of paths"],
    ['{"tests/unit/a.test.ts":[1]}', "tree reads: tests/unit/a.test.ts's entry is not a non-empty list of paths"],
    ['{"tests/unit/a.test.ts":["b","a"]}', "tree reads: tests/unit/a.test.ts's paths are not sorted and compact"],
    ['{"tests/unit/a.test.ts":["a","a/b"]}', "tree reads: tests/unit/a.test.ts's paths are not sorted and compact"],
  ])('refuses %s', (text, message) => {
    expect(() => parseTreeReads(text)).toThrow(message);
  });

  it("leaves each test's own snapshot file out, and selects the test when it changed while the test is there", () => {
    expect(ownSnapshot('tests/unit/a.test.ts')).toBe('tests/unit/__snapshots__/a.test.ts.snap');
    expect(ownSnapshot('tests/unit/n/b.test.ts')).toBe('tests/unit/n/__snapshots__/b.test.ts.snap');
    expect(snapshotOwner('tests/unit/__snapshots__/a.test.ts.snap')).toBe('tests/unit/a.test.ts');
    expect(snapshotOwner('tests/unit/n/__snapshots__/b.test.ts.snap')).toBe('tests/unit/n/b.test.ts');
    expect(snapshotOwner('tests/unit/__snapshots__/a.snap')).toBeUndefined();
    expect(snapshotOwner('tests/agents/__snapshots__/a.test.ts.snap')).toBeUndefined();
    const snap = 'tests/unit/__snapshots__/a.test.ts.snap';
    expect(selection([snap], () => true, { treeReads: {} }).guards).toEqual(['tests/unit/a.test.ts']);
    expect(selection([snap], (path) => path === snap, { treeReads: {} }).guards).toEqual([]);
  });

  it('finds the tests that carry the whole-tree marker at a line start, sorted', () => {
    expect(WHOLE_TREE_MARKER).toBe('// whole-tree guard:');
    expect(
      markedWholeTree([
        { path: 'tests/unit/z.test.ts', text: `// x\n${WHOLE_TREE_MARKER} the cited sources.\n` },
        { path: 'tests/unit/s.test.ts', text: `const s = '${WHOLE_TREE_MARKER} no';` },
        { path: 'tests/unit/a.test.ts', text: `${WHOLE_TREE_MARKER} y` },
      ]),
    ).toEqual(['tests/unit/a.test.ts', 'tests/unit/z.test.ts']);
  });

  // The record on disk: every line a unit test that is there, so a selection never names a file vitest cannot find. The
  // lines of the tests the public export leaves out are tests/unit/test-affected-tree.test.ts's (R2-EXPORT-004).
  it('names only unit test files on disk, of those the export ships, and parses', () => {
    const root = join(import.meta.dirname, '..', '..');
    const record = affectedInputs(root).treeReads;
    const gone = Object.keys(record).filter((test) => !internalOnly(test) && !existsSync(join(root, test)));
    expect(gone, GONE_TESTS).toEqual([]);
  });
});

describe("the record's modes (tree reads)", () => {
  it('checks by default, writes with ASHA_TREE_READS=write, and refuses any other value', () => {
    expect(treeReadsMode({})).toBeUndefined();
    expect(treeReadsMode({ ASHA_TREE_READS: '' })).toBeUndefined();
    expect(treeReadsMode({ ASHA_TREE_READS: 'write' })).toBe(TREE_READS_MODE);
    expect(() => treeReadsMode({ ASHA_TREE_READS: 'yes' })).toThrow(
      'tree reads: ASHA_TREE_READS is yes; it is unset, or write',
    );
  });

  it("writes a test's observation in the run's temporary folder, one file a test", () => {
    expect(observationFile('/t', 'tests/unit/a/b.test.ts')).toBe(
      '/t/asha-tree-reads/tests%2Funit%2Fa%2Fb.test.ts.json',
    );
  });
});
