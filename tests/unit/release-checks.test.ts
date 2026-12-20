// The release's checks as plain functions (tools/release/checks.mts; the owner's record review-coverage-scope):
// Homebrew's trust of the local tap (debt-paydown-2 R9), the tag's match with HEAD, and what the finished tarball holds
// (brew-install R2, R12; portal R17). Each child process a check runs is a fake spawnSync's, its whole call list
// compared, so each bound is asserted without waiting it out. The release run for real, against a temporary
// repository: tests/integration/release.test.ts and tests/integration/release-tap.test.ts.

import { spawn, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ReleaseRefused,
  checkEnginesVerified,
  checkTagMatchesHead,
  engineVerifier,
  checkTapTrust,
  run,
  runGroupBounded,
  tapTrustRefusal,
  tarballProblem,
  testApplicationPaths,
} from '../../tools/release/checks.mjs';
import type { EngineVerdict } from '../../tools/release/checks.mjs';
import type { HeldBackPaths } from '../../tools/release/held-back.mjs';

import { present } from '../../src/shared/assert-present.js';

/** What a release holds back, for the tests of the rules that are no held list's: none. */
const NOTHING_HELD: HeldBackPaths = { held: [], dist: [] };

/** The fake spawnSync's answers, taken in order, and every call it was given. */
const spawned = vi.hoisted(() => ({
  answers: [] as SpawnSyncReturns<string>[],
  calls: [] as unknown[][],
}));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: (command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => {
    spawned.calls.push([command, args, options]);
    const answer = spawned.answers.shift();
    if (answer === undefined) throw new Error(`spawnSync ${command} was called with no answer armed`);
    return answer;
  },
}));

afterEach(() => {
  spawned.answers.length = 0;
  spawned.calls.length = 0;
});

const ROOT = '/repo';
/** What every git and tar of the release is run with: the bound is 600 s. */
const BOUNDED = { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 600_000 };
const TAG_CALL = ['git', ['rev-parse', '--verify', '--quiet', 'refs/tags/v1.2.3^{commit}'], BOUNDED];
const HEAD_CALL = ['git', ['rev-parse', 'HEAD'], BOUNDED];

/** A child that ran to its end. */
function exited(status: number | null, stdout: string, stderr = '', signal: NodeJS.Signals | null = null) {
  return { pid: 4242, output: [null, stdout, stderr], stdout, stderr, status, signal } as SpawnSyncReturns<string>;
}

/** A child that could not run, or (ETIMEDOUT) was killed at its bound, as spawnSync reports each. */
function failed(error: Error) {
  const killed = (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
  return {
    pid: 0,
    output: [null, '', ''],
    stdout: '',
    stderr: '',
    status: null,
    signal: killed ? 'SIGTERM' : null,
    error,
  } as SpawnSyncReturns<string>;
}

function errno(code: string): Error {
  return Object.assign(new Error(`spawnSync git ${code}`), { code });
}

function thrown(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('nothing was thrown');
}

describe('the tag v<version> names HEAD: checkTagMatchesHead', () => {
  it("returns HEAD's commit when the tag names it, each of its two git calls bounded at 600 s", () => {
    spawned.answers.push(exited(0, 'abc123\n'), exited(0, 'abc123\n'));
    expect(checkTagMatchesHead(ROOT, '1.2.3')).toBe('abc123');
    expect(spawned.calls).toEqual([TAG_CALL, HEAD_CALL]);
  });

  it("throws when the tag's rev-parse outlives its bound, naming the command and the bound; nothing else runs", () => {
    const timedOut = errno('ETIMEDOUT');
    spawned.answers.push(failed(timedOut));
    expect(thrown(() => checkTagMatchesHead(ROOT, '1.2.3'))).toStrictEqual(
      new Error('git rev-parse --verify --quiet refs/tags/v1.2.3^{commit} did not finish within 600000 ms', {
        cause: timedOut,
      }),
    );
    expect(spawned.calls).toEqual([TAG_CALL]);
  });

  it("throws when HEAD's rev-parse outlives its bound, naming the command and the bound", () => {
    const timedOut = errno('ETIMEDOUT');
    spawned.answers.push(exited(0, 'abc123\n'), failed(timedOut));
    expect(thrown(() => checkTagMatchesHead(ROOT, '1.2.3'))).toStrictEqual(
      new Error('git rev-parse HEAD did not finish within 600000 ms', { cause: timedOut }),
    );
    expect(spawned.calls).toEqual([TAG_CALL, HEAD_CALL]);
  });

  it('throws when git cannot run, naming the command', () => {
    const missing = errno('ENOENT');
    spawned.answers.push(failed(missing));
    expect(thrown(() => checkTagMatchesHead(ROOT, '1.2.3'))).toStrictEqual(
      new Error('git rev-parse --verify --quiet refs/tags/v1.2.3^{commit} could not run', { cause: missing }),
    );
    expect(spawned.calls).toEqual([TAG_CALL]);
  });

  it('refuses when there is no tag v<version>, naming it and the version; nothing else runs', () => {
    spawned.answers.push(exited(1, ''));
    expect(thrown(() => checkTagMatchesHead(ROOT, '1.2.3'))).toStrictEqual(
      new ReleaseRefused('there is no tag v1.2.3 (package.json version 1.2.3)'),
    );
    expect(spawned.calls).toEqual([TAG_CALL]);
  });

  it('refuses when the tag names another commit than HEAD, naming both', () => {
    spawned.answers.push(exited(0, 'def456\n'), exited(0, 'abc123\n'));
    expect(thrown(() => checkTagMatchesHead(ROOT, '1.2.3'))).toStrictEqual(
      new ReleaseRefused('HEAD (abc123) is not the commit tagged v1.2.3 (def456)'),
    );
    expect(spawned.calls).toEqual([TAG_CALL, HEAD_CALL]);
  });

  it("throws any other end of the tag's rev-parse, an exit or a signal, with its stderr", () => {
    spawned.answers.push(exited(128, '', 'fatal: not a git repository\n'), exited(null, '', '', 'SIGKILL'));
    expect([
      thrown(() => checkTagMatchesHead(ROOT, '1.2.3')),
      thrown(() => checkTagMatchesHead(ROOT, '1.2.3')),
    ]).toStrictEqual([
      new Error('git rev-parse v1.2.3 exited 128:\nfatal: not a git repository\n'),
      new Error('git rev-parse v1.2.3 exited SIGKILL:\n'),
    ]);
    expect(spawned.calls).toEqual([TAG_CALL, TAG_CALL]);
  });
});

// model-builds R5, A6: the release runs tools/engines/verify.mts for every engine the harness ships, and refuses when
// one fails or the network does not answer; the gate, which uses no network, never runs it for real.
describe('the engines verified against upstream: checkEnginesVerified and engineVerifier (model-builds R5, A6)', () => {
  const VERIFY = [
    process.execPath,
    [
      '--experimental-strip-types',
      '--disable-warning=ExperimentalWarning',
      '/repo/tools/engines/verify.mts',
      'llama-cpp-1.0.0',
    ],
    BOUNDED,
  ];

  it('engines: every engine verified, in order, refuses nothing', () => {
    const asked: string[] = [];
    checkEnginesVerified(['a-1.0.0', 'b-1.0.0'], (id) => {
      asked.push(id);
      return { kind: 'verified' };
    });
    expect(asked).toEqual(['a-1.0.0', 'b-1.0.0']);
  });

  it('engines: a verifier answering a failure refuses, naming the engine and what differs; nothing after it is asked', () => {
    const asked: string[] = [];
    const verdicts: Record<string, EngineVerdict> = {
      'a-1.0.0': { kind: 'failed', detail: 'license.sha256: LICENSE at the commit has sha256 00' },
      'b-1.0.0': { kind: 'verified' },
    };
    const error = thrown(() => {
      checkEnginesVerified(['a-1.0.0', 'b-1.0.0'], (id) => {
        asked.push(id);
        return present(verdicts[id], id);
      });
    });
    expect(error).toStrictEqual(
      new ReleaseRefused(
        'the engine a-1.0.0 does not verify against upstream (npm run engines:verify -- a-1.0.0): license.sha256: LICENSE at the commit has sha256 00',
      ),
    );
    expect(asked).toEqual(['a-1.0.0']);
  });

  it('engines: a verifier answering that the network did not answer refuses, naming the engine', () => {
    const error = thrown(() => {
      checkEnginesVerified(['a-1.0.0'], () => ({
        kind: 'network',
        detail: 'network: https://api.github.com/repos/ggml-org/llama.cpp answered 403',
      }));
    });
    expect(error).toStrictEqual(
      new ReleaseRefused(
        'the engine a-1.0.0 cannot be verified, the network did not answer (npm run engines:verify -- a-1.0.0): network: https://api.github.com/repos/ggml-org/llama.cpp answered 403',
      ),
    );
  });

  it("engines: engineVerifier runs verify.mts by node's own path, bounded at 600 s; exit 0 is verified", () => {
    spawned.answers.push(exited(0, 'llama-cpp-1.0.0 b1b770d9 verified 2026-11-26\n'));
    expect(engineVerifier(ROOT)('llama-cpp-1.0.0')).toEqual({ kind: 'verified' });
    expect(spawned.calls).toEqual([VERIFY]);
  });

  it("engines: engineVerifier reads verify.mts's stderr: a network line is network, any other exit failed, a run past 600 s network", () => {
    spawned.answers.push(
      exited(1, '', 'llama-cpp-1.0.0: network: git -C V fetch did not finish within 120000 ms\n'),
      exited(1, '', 'llama-cpp-1.0.0: tag: refs/tags/v1.0.0 is 01, not a6\n'),
      exited(2, '', 'usage: node --experimental-strip-types tools/engines/verify.mts <id> [--write]\n'),
      failed(errno('ETIMEDOUT')),
    );
    const verify = engineVerifier(ROOT);
    expect([1, 2, 3, 4].map(() => verify('llama-cpp-1.0.0'))).toEqual([
      { kind: 'network', detail: 'network: git -C V fetch did not finish within 120000 ms' },
      { kind: 'failed', detail: 'tag: refs/tags/v1.0.0 is 01, not a6' },
      {
        kind: 'failed',
        detail: 'exited 2: usage: node --experimental-strip-types tools/engines/verify.mts <id> [--write]',
      },
      { kind: 'network', detail: 'verify.mts did not finish within 600000 ms' },
    ]);
    expect(spawned.calls).toEqual([VERIFY, VERIFY, VERIFY, VERIFY]);
  });

  it('engines: a node that cannot run is thrown, not read as a verdict', () => {
    spawned.answers.push(failed(errno('ENOENT')));
    expect(thrown(() => engineVerifier(ROOT)('llama-cpp-1.0.0'))).toStrictEqual(
      new Error(`${process.execPath} /repo/tools/engines/verify.mts llama-cpp-1.0.0 could not run`),
    );
  });
});

describe('a git or tar of the release: run', () => {
  it('returns the stdout of a command run within 600 s, in the folder and environment given', () => {
    const env = { PATH: '/bin', COPYFILE_DISABLE: '1' };
    spawned.answers.push(exited(0, 'listed\n'));
    expect(run('tar', ['-tzf', 'asha-1.2.3.tar.gz'], ROOT, env)).toBe('listed\n');
    expect(spawned.calls).toEqual([
      ['tar', ['-tzf', 'asha-1.2.3.tar.gz'], { cwd: ROOT, env, encoding: 'utf8', timeout: 600_000 }],
    ]);
  });

  it('throws a non-zero exit, naming the command, its exit and its stderr', () => {
    spawned.answers.push(exited(2, '', 'tar: Error opening archive\n'));
    expect(thrown(() => run('tar', ['-tzf', 'asha-1.2.3.tar.gz'], ROOT))).toStrictEqual(
      new Error('tar -tzf asha-1.2.3.tar.gz exited 2:\ntar: Error opening archive\n'),
    );
    expect(spawned.calls).toEqual([['tar', ['-tzf', 'asha-1.2.3.tar.gz'], BOUNDED]]);
  });
});

describe("Homebrew's trust of the local tap: checkTapTrust and tapTrustRefusal (debt-paydown-2 R9; debt D12)", () => {
  const FOLDER = '/opt/homebrew/library/taps/simplyautonomous/homebrew-tap';
  const store = (taps: string[], formulae: string[] = []): string =>
    JSON.stringify({ taps, formulae, casks: [], commands: [] });
  const answered = (stdout: string) => tapTrustRefusal(exited(0, stdout));
  const FIX_TAIL =
    '  git -C "$(brew --repository simplyautonomous/tap)" remote add origin "$(brew --repository simplyautonomous/tap)"   # once, when the tap has no remote yet\n' +
    '  HOMEBREW_NO_AUTO_UPDATE=1 brew trust --tap simplyautonomous/tap';
  const TRUST_CALL = [
    'brew',
    ['trust', '--json=v1'],
    {
      cwd: ROOT,
      env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ANALYTICS: '1', HOMEBREW_NO_ENV_HINTS: '1' },
      encoding: 'utf8',
      timeout: 30_000,
    },
  ];
  const BY_NAME =
    'a same-name tap cloned from GitHub would be trusted too (debt D12). Trust it by its folder instead (docs/deployments/index.md#release):\n';

  it("reads brew trust --json=v1 once, bounded at 30 s, with Homebrew's auto-update, analytics and hints off; a store not naming the tap passes", () => {
    spawned.answers.push(exited(0, store([FOLDER])));
    checkTapTrust(ROOT);
    expect(spawned.calls).toEqual([TRUST_CALL]);
  });

  it("refuses with tapTrustRefusal's reason, as a refusal of the release", () => {
    spawned.answers.push(failed(errno('ETIMEDOUT')));
    expect(
      thrown(() => {
        checkTapTrust(ROOT);
      }),
    ).toStrictEqual(
      new ReleaseRefused("the local tap's trust cannot be read: brew trust --json=v1 did not answer within 30000 ms"),
    );
    expect(spawned.calls).toEqual([TRUST_CALL]);
  });

  it('passes a store of folders only, of other taps and formulae, or an empty one', () => {
    expect([
      answered(store([FOLDER], [`${FOLDER}/asha`])),
      answered(store(['someone/tap', 'simplyautonomous/tapx'], ['someone/tap/asha', 'simplyautonomous/tapx/asha'])),
      answered(store([])),
    ]).toEqual([undefined, undefined, undefined]);
  });

  it('refuses the tap trusted by name, naming it and the commands that fix it', () => {
    expect(answered(store(['someone/tap', 'simplyautonomous/tap']))).toBe(
      `Homebrew trusts the local tap by name (simplyautonomous/tap): ${BY_NAME}` +
        '  HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --tap simplyautonomous/tap\n' +
        FIX_TAIL,
    );
  });

  it('refuses a formula of the tap trusted by name; the tap and a formula at once name both, the tap first', () => {
    expect([
      answered(store([FOLDER], ['simplyautonomous/tap/asha'])),
      answered(store(['simplyautonomous/tap'], ['simplyautonomous/tap/other'])),
    ]).toEqual([
      `Homebrew trusts the local tap by name (simplyautonomous/tap/asha): ${BY_NAME}` +
        '  HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --formula simplyautonomous/tap/asha\n' +
        FIX_TAIL,
      `Homebrew trusts the local tap by name (simplyautonomous/tap, simplyautonomous/tap/other): ${BY_NAME}` +
        '  HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --tap simplyautonomous/tap\n' +
        '  HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --formula simplyautonomous/tap/other\n' +
        FIX_TAIL,
    ]);
  });

  it('refuses a brew it cannot read, naming the cause: missing, past 30 s, unable to run, failing or killed', () => {
    expect([
      tapTrustRefusal(failed(errno('ENOENT'))),
      tapTrustRefusal(failed(errno('ETIMEDOUT'))),
      tapTrustRefusal(failed(errno('EACCES'))),
      tapTrustRefusal(exited(1, '', 'Error: broken\n')),
      tapTrustRefusal(exited(null, '', '', 'SIGKILL')),
    ]).toEqual([
      "the local tap's trust cannot be read: brew was not found on PATH (brew trust --json=v1); the release is a Homebrew release and needs it",
      "the local tap's trust cannot be read: brew trust --json=v1 did not answer within 30000 ms",
      "the local tap's trust cannot be read: brew trust --json=v1 could not run: spawnSync git EACCES",
      "the local tap's trust cannot be read: brew trust --json=v1 exited 1:\nError: broken",
      "the local tap's trust cannot be read: brew trust --json=v1 exited SIGKILL:\n",
    ]);
  });

  it('refuses an answer that is not JSON, or JSON of another shape, quoting its first 200 characters', () => {
    const shape =
      'the local tap\'s trust cannot be read: brew trust --json=v1 printed JSON of another shape than {"taps":[…],"formulae":[…],"casks":[…],"commands":[…]}: ';
    const long = JSON.stringify(['a'.repeat(250)]);
    expect([
      answered('not json\n'),
      answered('{"taps":"simplyautonomous/tap"}'),
      answered('null'),
      answered('[]'),
      answered(JSON.stringify({ taps: [], formulae: [], casks: [] })),
      answered(JSON.stringify({ taps: [], formulae: [], casks: [], commands: [], extra: [] })),
      answered(JSON.stringify({ taps: [], formulae: [1], casks: [], commands: [] })),
      answered(long),
    ]).toEqual([
      'the local tap\'s trust cannot be read: brew trust --json=v1 printed something that is not JSON (Unexpected token \'o\', "not json\n" is not valid JSON): "not json\\n"',
      `${shape}"{\\"taps\\":\\"simplyautonomous/tap\\"}"`,
      `${shape}"null"`,
      `${shape}"[]"`,
      `${shape}"{\\"taps\\":[],\\"formulae\\":[],\\"casks\\":[]}"`,
      `${shape}"{\\"taps\\":[],\\"formulae\\":[],\\"casks\\":[],\\"commands\\":[],\\"extra\\":[]}"`,
      `${shape}"{\\"taps\\":[],\\"formulae\\":[1],\\"casks\\":[],\\"commands\\":[]}"`,
      `${shape}"[\\"${'a'.repeat(198)}"`,
    ]);
  });
});

describe('what the finished tarball holds: tarballProblem (brew-install R2, R12; portal R17)', () => {
  /** A whole release's listing, as `tar -tzf` prints it, with near misses each guard must let pass. */
  const WHOLE = [
    'asha-1.2.3/',
    'asha-1.2.3/LICENSE',
    'asha-1.2.3/asha',
    'asha-1.2.3/dist/',
    'asha-1.2.3/dist/images/agent/index.js',
    'asha-1.2.3/dist/portal-build/src/portal/app.js',
    'asha-1.2.3/images/agent/Dockerfile',
    'asha-1.2.3/images/agent-suite-x/Dockerfile',
    'asha-1.2.3/node_modules/dep/index.js',
    'asha-1.2.3/node_modules/playwright-extra/index.js',
    'asha-1.2.3/portal/index.html',
    'asha-1.2.3/recipes/hello.json',
    'asha-1.2.3/teams/demo/team.json',
    'asha-1.2.3/teams/demo/suite-notes.json',
  ];

  it('passes the folder of exactly the entries ENTRIES names, the portal whole, and no suite path or test-only package', () => {
    expect(tarballProblem(WHOLE, 'asha-1.2.3', NOTHING_HELD, [])).toBeUndefined();
  });

  it("names every entry outside ENTRIES or outside the release's folder, by its first two segments, once each", () => {
    expect(
      tarballProblem(
        [...WHOLE, 'asha-1.2.3/src/index.ts', 'asha-1.2.3/src/other.ts', 'asha-1.2.3/.DS_Store', 'stray.txt'],
        'asha-1.2.3',
        NOTHING_HELD,
        [],
      ),
    ).toBe('holds unexpected entries: asha-1.2.3/src, asha-1.2.3/.DS_Store, stray.txt');
  });

  it('names every agent-suite path: images/, dist/images/, teams/ and recipes/ suite-*', () => {
    const suite = [
      'asha-1.2.3/images/suite-fixture/Dockerfile',
      'asha-1.2.3/dist/images/suite-fixture/index.js',
      'asha-1.2.3/teams/suite-fixture/team.json',
      'asha-1.2.3/recipes/suite-fixture.json',
    ];
    expect(tarballProblem([...WHOLE, ...suite], 'asha-1.2.3', NOTHING_HELD, [])).toBe(
      "holds the agent suite's test-only files: asha-1.2.3/images/suite-fixture/Dockerfile, asha-1.2.3/dist/images/suite-fixture/index.js, asha-1.2.3/teams/suite-fixture/team.json, asha-1.2.3/recipes/suite-fixture.json",
    );
  });

  it("names each of the portal's files missing: its page and its compiled modules", () => {
    const without = (...paths: string[]) => WHOLE.filter((entry) => !paths.includes(entry));
    expect([
      tarballProblem(without('asha-1.2.3/dist/portal-build/src/portal/app.js'), 'asha-1.2.3', NOTHING_HELD, []),
      tarballProblem(
        without('asha-1.2.3/portal/index.html', 'asha-1.2.3/dist/portal-build/src/portal/app.js'),
        'asha-1.2.3',
        NOTHING_HELD,
        [],
      ),
    ]).toEqual([
      "lacks the portal's dist/portal-build/src/portal/app.js",
      "lacks the portal's portal/index.html, dist/portal-build/src/portal/app.js",
    ]);
  });

  it('names every browser-test package: playwright and playwright-core', () => {
    expect(
      tarballProblem(
        [
          ...WHOLE,
          'asha-1.2.3/node_modules/playwright/index.js',
          'asha-1.2.3/node_modules/playwright-core/lib/server.js',
        ],
        'asha-1.2.3',
        NOTHING_HELD,
        [],
      ),
    ).toBe(
      'holds a test-only package: asha-1.2.3/node_modules/playwright/index.js, asha-1.2.3/node_modules/playwright-core/lib/server.js',
    );
  });
});

describe('what the finished tarball holds of a test application (chat P2 T5c; R69, R99, R180)', () => {
  const NAME = 'asha-1.2.3';
  /** What a test application's manifest and folder give: its folder, its bundle's slug, its module id and its teams. */
  const COUNTER = { folder: 'counter', slug: 'suite-counter', id: 'app_suite_counter', teams: ['suite_counter'] };
  const PATHS = testApplicationPaths([COUNTER]);
  const SHIPPED = [
    `${NAME}/`,
    `${NAME}/dist/apps/image-generation/bundle.json`,
    `${NAME}/dist/apps/image-generation/ui/app.js`,
    `${NAME}/dist/apps/shell.json`,
    `${NAME}/dist/apps-build/modules/app_image_generation/src/app.js`,
    `${NAME}/dist/portal-build/src/portal/app.js`,
    `${NAME}/modules/app_image_generation/module.json`,
    `${NAME}/portal/index.html`,
    // Near misses of the test application's names, which a release holds: a slug and a module id that only begin with them.
    `${NAME}/dist/apps/suite-counterpart/bundle.json`,
    `${NAME}/modules/app_suite_counterpart/module.json`,
    `${NAME}/teams/suite_counterpart/team.json`,
  ];

  it('names the places a test application owns in a release: its bundle, its module and each of its teams', () => {
    expect(
      testApplicationPaths([
        COUNTER,
        { folder: 'second', slug: 'suite-notes', id: 'app_suite_notes', teams: ['suite_notes', 'other'] },
      ]),
    ).toEqual([
      'dist/apps/suite-counter/',
      'modules/app_suite_counter/',
      'teams/suite_counter/',
      'dist/tests/fixtures/apps/counter/',
      'dist/apps/suite-notes/',
      'modules/app_suite_notes/',
      'teams/suite_notes/',
      'teams/other/',
      'dist/tests/fixtures/apps/second/',
    ]);
    expect(testApplicationPaths([])).toEqual([]);
  });

  it('passes the listing of a release that holds the shipped application and none of a test one', () => {
    expect(tarballProblem(SHIPPED, NAME, NOTHING_HELD, PATHS)).toBeUndefined();
  });

  // A folder of the list is anchored at the release's top: the same words deeper in a path are another file's (the
  // review of T5c, P6: `includes` for `startsWith` refused a right release).
  it('takes the same words deeper in a path, which are another file of the release, and names only a path that begins with a folder', () => {
    const deeper = [
      `${NAME}/node_modules/x/dist/apps/suite-counter/index.js`,
      `${NAME}/dist/images/agent/dist/apps/suite-counter/bundle.json`,
      `${NAME}/modules/tavily/modules/app_suite_counter/module.json`,
      `${NAME}/teams/demo/teams/suite_counter/team.json`,
      `${NAME}/dist/images/agent/dist/tests/fixtures/apps/counter/src/app.js`,
    ];
    expect(tarballProblem([...SHIPPED, ...deeper], NAME, NOTHING_HELD, PATHS)).toBeUndefined();
  });

  it('refuses a folder listed as an entry of its own, with no slash: a link or a file named for a test application', () => {
    const bare = [
      'dist/apps/suite-counter',
      'modules/app_suite_counter',
      'teams/suite_counter',
      'dist/tests/fixtures/apps/counter',
    ];
    bare.forEach((path) => {
      expect(tarballProblem([...SHIPPED, `${NAME}/${path}`], NAME, NOTHING_HELD, PATHS), path).toBe(
        `holds a test application's files (R69, R99, R180): ${NAME}/${path}`,
      );
    });
  });

  // `dist/tests/` is a place a build can reach: a type-only import from src/ of a test page makes the compiler emit it there.
  it("refuses a test application's page compiled into dist/tests/, where a release's build can leave one", () => {
    const entry = `${NAME}/dist/tests/fixtures/apps/counter/src/app.js`;
    expect(tarballProblem([...SHIPPED, entry], NAME, NOTHING_HELD, PATHS)).toBe(
      `holds a test application's files (R69, R99, R180): ${entry}`,
    );
  });

  it('needs the list of test applications: a call that leaves it out is refused, not taken for a release that holds none', () => {
    const listing = [...SHIPPED, `${NAME}/dist/apps/suite-counter/bundle.json`];
    const withoutTheList = (): string | undefined =>
      // @ts-expect-error the fourth argument is required: this line fails the type-check if it is optional again
      tarballProblem(listing, NAME, NOTHING_HELD);
    expect(withoutTheList).toThrow();
  });

  it.each([
    'dist-fixtures/apps/suite-counter/bundle.json',
    'dist-fixtures/apps/suite-counter/ui/app.js',
    'dist-fixtures/build/src/app-kit/contract.js',
    'dist/apps-build/tests/fixtures/apps/counter/src/app.js',
    'dist/apps/suite-counter/bundle.json',
    'dist/apps/suite-counter/ui/kit/contract.js',
    'modules/app_suite_counter/module.json',
    'teams/suite_counter/team.json',
    'teams/suite_counter/counter.json',
  ])('refuses a listing in which %s is planted, naming it', (planted) => {
    const entry = `${NAME}/${planted}`;
    expect(tarballProblem([...SHIPPED, entry], NAME, NOTHING_HELD, PATHS)).toBe(
      `holds a test application's files (R69, R99, R180): ${entry}`,
    );
  });

  it('refuses the folder outside dist/ and the compiled pages with no application named, as a release is checked by the bytes it holds', () => {
    const planted = [
      `${NAME}/dist-fixtures/apps/suite-counter/bundle.json`,
      `${NAME}/dist/apps-build/tests/fixtures/apps/x/src/app.js`,
    ];
    expect(tarballProblem([...SHIPPED, ...planted], NAME, NOTHING_HELD, [])).toBe(
      `holds a test application's files (R69, R99, R180): ${planted.join(', ')}`,
    );
    expect(
      tarballProblem([...SHIPPED, `${NAME}/dist/apps/suite-counter/bundle.json`], NAME, NOTHING_HELD, []),
    ).toBeUndefined();
  });
});

describe("the release's build, bounded as a whole: runGroupBounded (the 3d-modeler code review, R3-RELIABILITY-001)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  /** A folder of its own, and the pid a script there wrote to `pid`. */
  const folder = () => {
    const dir = mkdtempSync(join(tmpdir(), 'asha-group-'));
    dirs.push(dir);
    return { dir, pid: () => Number(readFileSync(join(dir, 'pid'), 'utf8')) };
  };
  /** Whether a process with this pid is still running (signal 0 only asks). */
  const running = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
      throw error;
    }
  };
  /**
   * Whether the process is still there 2 s of real time after: a process killed is gone once init has reaped it, a
   * moment after the signal, so the check waits in event-loop turns that long at most (as tests/helpers/persistence.ts
   * `until` does), and a process left running answers true.
   */
  const alive = async (pid: number): Promise<boolean> => {
    const until = performance.now() + 2_000;
    while (running(pid)) {
      if (performance.now() > until) return true;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return false;
  };

  /**
   * The commands of the cases below that wait for a child, which write its pid to `pid` (and the shell's own to `group`).
   * Each must end only by its own signal: a command that ends when its child does can end by itself, with code 0, in the
   * moment between the group's signal reaching the child and reaching the shell (seen once under load: `{code: 0, signal:
   * null, timedOut: true}`), so after `wait` each goes on to something that lasts.
   */
  const CHILD_COMMAND = 'sleep 30 & echo $! > pid; wait; sleep 30';
  const GROUP_AND_CHILD_COMMAND = 'echo $$ > group; sleep 30 & echo $! > pid; wait; sleep 30';

  it.each([
    ['one that writes the child’s pid', CHILD_COMMAND],
    ['one that writes its own pid too', GROUP_AND_CHILD_COMMAND],
  ])(
    '%s goes on when its child alone is killed: it ends by its own signal and never by itself (the race of the cases below)',
    async (_label, command) => {
      const { dir, pid } = folder();
      const shell = spawn('sh', ['-c', command], { cwd: dir, detached: true, stdio: 'ignore' });
      const ended = new Promise<void>((resolve) => {
        shell.on('exit', () => {
          resolve();
        });
      });
      try {
        while (!existsSync(join(dir, 'pid')) || readFileSync(join(dir, 'pid'), 'utf8') === '')
          await new Promise((resolve) => setImmediate(resolve));
        // The child alone first, as the group's signal may reach it before the shell; then long enough for a shell that
        // would end by itself to have done so.
        process.kill(pid(), 'SIGKILL');
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect([shell.exitCode, shell.signalCode]).toEqual([null, null]);
      } finally {
        // The group goes whatever was found, unless the shell ended by itself, which is what a failure here says.
        if (shell.exitCode === null && shell.signalCode === null)
          process.kill(-present(shell.pid, 'the shell’s pid'), 'SIGKILL');
        await ended;
      }
    },
  );

  it('kills the whole group at its bound: the command and every process it started, never the command alone', async () => {
    const { dir, pid } = folder();
    const run = await runGroupBounded('sh', ['-c', CHILD_COMMAND], dir, 1_000);
    expect([run, await alive(pid())]).toEqual([{ code: null, signal: 'SIGKILL', timedOut: true }, false]);
  });

  it('gives a command that ends its exit code, and leaves nothing of its group running after it', async () => {
    const { dir, pid } = folder();
    const run = await runGroupBounded('sh', ['-c', 'sleep 30 & echo $! > pid; exit 3'], dir, 10_000);
    expect([run, await alive(pid())]).toEqual([{ code: 3, signal: null, timedOut: false }, false]);
  });

  it('passes a SIGINT, SIGTERM or SIGHUP the release gets on to the group while it runs, and listens no longer after', async () => {
    const { dir, pid } = folder();
    const before = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => process.listeners(s));
    const running = runGroupBounded('sh', ['-c', CHILD_COMMAND], dir, 10_000);
    const added = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s, i) =>
      process.listeners(s).filter((l) => !(before[i] ?? []).includes(l)),
    );
    while (!existsSync(join(dir, 'pid')) || readFileSync(join(dir, 'pid'), 'utf8') === '')
      await new Promise((resolve) => setImmediate(resolve));
    const [passOn] = present(added[1], 'the SIGTERM listener');
    present(passOn, 'the SIGTERM listener')('SIGTERM');
    const run = await running;
    const after = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map(
      (s, i) => process.listeners(s).length - (before[i] ?? []).length,
    );
    expect([added.map((l) => l.length), run, await alive(pid()), after]).toEqual([
      [1, 1, 1],
      { code: null, signal: 'SIGTERM', timedOut: false },
      false,
      [0, 0, 0],
    ]);
  });

  /** process.kill, its signals to a group (a negative pid) answered by throwing `failure`, the rest real. */
  const groupKillFails = (failure: Error) => {
    const real = process.kill.bind(process);
    return vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid < 0) throw failure;
      return real(pid, signal);
    });
  };
  /** What `act` threw, or undefined when it threw nothing. */
  const thrownBy = (act: () => void): unknown => {
    try {
      act();
    } catch (error) {
      return error;
    }
    return undefined;
  };

  it("takes EPERM from the group as a group already gone: on macOS, a group left with only exited, unreaped processes (the shuffled unit run's 'kill EPERM', 2026-11-03)", async () => {
    const { dir } = folder();
    const kill = groupKillFails(Object.assign(new Error('kill EPERM'), { code: 'EPERM' }));
    try {
      // `$$` is sh's own pid, which leads the group runGroupBounded made for it.
      const run = await runGroupBounded('sh', ['-c', 'echo $$ > group; exit 3'], dir, 10_000);
      const group = Number(readFileSync(join(dir, 'group'), 'utf8'));
      expect([run, kill.mock.calls]).toEqual([{ code: 3, signal: null, timedOut: false }, [[-group, 'SIGKILL']]]);
    } finally {
      kill.mockRestore();
    }
  });

  it('throws any other error the group signal gets: EINVAL from a passed-on SIGTERM reaches the caller', async () => {
    const { dir, pid } = folder();
    const before = process.listeners('SIGTERM');
    const running = runGroupBounded('sh', ['-c', GROUP_AND_CHILD_COMMAND], dir, 10_000);
    const passOn = present(
      process.listeners('SIGTERM').find((l) => !before.includes(l)),
      'the SIGTERM listener',
    );
    while (!existsSync(join(dir, 'pid')) || readFileSync(join(dir, 'pid'), 'utf8') === '')
      await new Promise((resolve) => setImmediate(resolve));
    const group = Number(readFileSync(join(dir, 'group'), 'utf8'));
    const failure = Object.assign(new Error('kill EINVAL'), { code: 'EINVAL' });
    const kill = groupKillFails(failure);
    try {
      const thrown = thrownBy(() => {
        passOn('SIGTERM');
      });
      expect([thrown, kill.mock.calls]).toEqual([failure, [[-group, 'SIGTERM']]]);
      expect(thrown).toBe(failure);
    } finally {
      // The group is ended for real whatever the assertions found, so a failing run leaves nothing running.
      kill.mockRestore();
      passOn('SIGTERM');
    }
    expect([await running, await alive(pid())]).toEqual([{ code: null, signal: 'SIGTERM', timedOut: false }, false]);
  });

  it('rejects when the command cannot start', async () => {
    const { dir } = folder();
    await expect(runGroupBounded('asha-no-such-command', [], dir, 1_000)).rejects.toThrow(
      'spawn asha-no-such-command ENOENT',
    );
  });
});
