// The release's preconditions (tools/release/preconditions.mts, which `npm run release`, tools/release/pack.mts, runs
// first), in-process over a scripted spawnSync and filesystem, each refusal with its exact call list; the formula; and
// the guard that src/ has no install-mode branch. Plan: docs/plans/archive/brew-install.md, R2–R4, R6, R8–R12, R14; A9, A11.
// The release and its build run for real, against a temporary git repository, in
// tests/integration/release.test.ts (the unit-test review's R1-LAT-004: they need the real npm, git and tar); the
// check of the local tap's trust run for real is in tests/integration/release-tap.test.ts.

import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { DECIDER_PYTHON_FORMULA } from '../../src/daemon/decider/layout.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ENTRIES as PACKED, ReleaseRefused, tarballProblem } from '../../tools/release/checks.mjs';
import type { SpawnText } from '../../tools/release/checks.mjs';
import { unappliedDecisionsRefusal } from '../../tools/release/decisions.mjs';
import { PUBLIC_FORMULA, PUBLIC_REPOSITORY, publicTarballUrl, renderFormula } from '../../tools/release/formula.mjs';
import { checkPreconditions } from '../../tools/release/preconditions.mjs';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { ENTRIES, REPO_ROOT } from '../helpers/release-fixture.js';

const ROOT = '/repo';
const HEAD = 'c0ffee0000000000000000000000000000000001';
const TAGGED = 'c0ffee0000000000000000000000000000000002';
/** Every git the preconditions run: bounded at 600 s, in the root, with the caller's environment. */
const GIT = { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 600_000 };
/** Homebrew's trust, read-only and bounded at 30 s (debt-paydown-2 R9). */
const BREW_CALL = [
  'brew',
  ['trust', '--json=v1'],
  {
    cwd: ROOT,
    env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ANALYTICS: '1', HOMEBREW_NO_ENV_HINTS: '1' },
    encoding: 'utf8',
    timeout: 30_000,
  },
];
const STATUS_CALL = ['git', ['status', '--porcelain'], GIT];
const TAG_CALL = ['git', ['rev-parse', '--verify', '--quiet', 'refs/tags/v1.2.3^{commit}'], GIT];
const HEAD_CALL = ['git', ['rev-parse', 'HEAD'], GIT];
const LS_FILES_CALL = [
  'git',
  [
    'ls-files',
    '--',
    'modules/*/module.json',
    'src/daemon/licences/index.ts',
    ':(exclude)teams/suite-*',
    ':(exclude)images/suite-*',
    ':(exclude)recipes/suite-*',
    ':(exclude)modules/suite_*',
  ],
  GIT,
];
const showCall = (path: string): unknown[] => ['git', ['show', `HEAD:${path}`], GIT];
/** The engines the harness ships, each verified against upstream by verify.mts (model-builds R5). */
const ENGINES_CALL = ['git', ['ls-files', '--', ':(glob)engines/*.json'], GIT];
const VERIFY_ARGS = [
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
  '/repo/tools/engines/verify.mts',
  'llama-cpp-1.0.0',
];
const VERIFY_CALL = [process.execPath, VERIFY_ARGS, GIT];
const VERIFY_LINE = [process.execPath, ...VERIFY_ARGS].join(' ');
const PACKAGE_READ = ['read', '/repo/package.json'];
const QUEUE_READ = ['read', '/repo/decisions/queue.json'];
const OUT_EXISTS = ['exists', '/repo/build/release/v1.2.3'];

function exited(status: number, stdout: string): SpawnSyncReturns<string> {
  return { pid: 4242, output: [null, stdout, ''], stdout, stderr: '', status, signal: null };
}

/** A tree every precondition passes: nothing trusted by name, clean, tagged at HEAD, no queue, one pack, no release. */
const PASSING: Readonly<Record<string, SpawnSyncReturns<string>>> = {
  'brew trust --json=v1': exited(0, '{"taps":[],"formulae":[],"casks":[],"commands":[]}'),
  'git status --porcelain': exited(0, ''),
  'git rev-parse --verify --quiet refs/tags/v1.2.3^{commit}': exited(0, `${HEAD}\n`),
  'git rev-parse HEAD': exited(0, `${HEAD}\n`),
  'git ls-files -- modules/*/module.json src/daemon/licences/index.ts :(exclude)teams/suite-* :(exclude)images/suite-* :(exclude)recipes/suite-* :(exclude)modules/suite_*':
    exited(0, 'modules/tavily/module.json\n'),
  'git show HEAD:modules/tavily/module.json': exited(0, '{ "id": "tavily" }\n'),
  'git ls-files -- :(glob)engines/*.json': exited(0, 'engines/llama-cpp-1.0.0.json\n'),
  [VERIFY_LINE]: exited(0, 'llama-cpp-1.0.0 b1b770d9 verified 2026-11-26\n'),
};

/**
 * checkPreconditions over a scripted spawnSync (its answers by command line, PASSING's unless overridden), files and
 * existing paths: what it returned or the ReleaseRefused message it threw, every child it ran, and every read. Its
 * collaborators can only run and read, so a refusal's lists are all it did: no build ran and nothing was written.
 */
function preconditions(
  script: {
    readonly answers?: Readonly<Record<string, SpawnSyncReturns<string>>>;
    readonly files?: Readonly<Record<string, string>>;
    readonly existing?: readonly string[];
  } = {},
): { outcome: unknown; calls: unknown[][]; reads: string[][] } {
  const answers = { ...PASSING, ...script.answers };
  const files: Record<string, string> = {
    '/repo/package.json': '{ "name": "x", "version": "1.2.3" }\n',
    ...script.files,
  };
  const calls: unknown[][] = [];
  const reads: string[][] = [];
  const spawn: SpawnText = (command, args, options) => {
    calls.push([command, args, options]);
    const line = [command, ...args].join(' ');
    const answer = answers[line];
    if (answer === undefined) throw new Error(`no answer scripted for ${line}`);
    return answer;
  };
  const readFile = (path: string): string => {
    reads.push(['read', path]);
    const text = files[path];
    if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return text;
  };
  const exists = (path: string): boolean => {
    reads.push(['exists', path]);
    return (script.existing ?? []).includes(path);
  };
  let outcome: unknown;
  try {
    outcome = { returned: checkPreconditions(ROOT, { spawn, readFile, exists }) };
  } catch (error) {
    if (!(error instanceof ReleaseRefused)) throw error;
    outcome = { refused: error.message };
  }
  return { outcome, calls, reads };
}

/** The calls and reads of every precondition up to the existing-output check, in order. */
const ALL_CALLS = [
  BREW_CALL,
  STATUS_CALL,
  TAG_CALL,
  HEAD_CALL,
  LS_FILES_CALL,
  showCall('modules/tavily/module.json'),
  ENGINES_CALL,
  VERIFY_CALL,
];
const ALL_READS = [PACKAGE_READ, QUEUE_READ, OUT_EXISTS];

describe('npm run release (tools/release/pack.mts)', () => {
  // The release's own flags load every module pack.mts reaches (the short review of 2628cc30d, R1-DESIGN-001: the
  // notices check's import of src/shared/modules.ts, whose parameter properties strip-only mode rejects, crashed
  // `npm run release` before any check): node is run with package.json's `release` command as written, on pack.mts's
  // own imports — preconditions.mts and the modules it pulls in — and must load them and exit 0.
  it("loads with package.json's own release flags", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const words = present(pkg.scripts['release'], 'the release script').split(' ');
    expect([words[0], words.at(-1)]).toEqual(['node', 'tools/release/pack.mts']);
    const flags = words.slice(1, -1);
    const run = spawnSync(
      process.execPath,
      [
        ...flags,
        '--input-type=module',
        '--eval',
        // pack.mts's own preamble: its TypeScript hooks, then its imports.
        [
          "const { registerTsHooks } = await import('./tools/demos/ts-hooks-register.mjs');",
          "await registerTsHooks('../demos/ts-hooks.mjs', new URL('./tools/release/pack.mts', `file://${process.cwd()}/`).href);",
          "await import('./tools/release/checks.mjs');",
          "await import('./tools/release/preconditions.mjs');",
          "await import('./tools/release/formula.mjs');",
        ].join('\n'),
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60_000 },
    );
    expect([run.status, run.stderr.includes('ERR_INVALID_TYPESCRIPT_SYNTAX')]).toEqual([0, false]);
  });

  it('ships every directory the daemon reads its definitions from (Definitions in src/daemon/definitions/index.ts, the packs in packs.ts)', () => {
    const sources = ['index.ts', 'packs.ts'].map((f) =>
      readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'daemon', 'definitions', f),
        'utf8',
      ),
    );
    const read = [
      ...new Set(
        sources.flatMap((source) =>
          [...source.matchAll(/join\((?:this\.)?root(?:Dir)?, '([a-z]+)'/g)].map((m) =>
            present(m[1], "the directory name's group"),
          ),
        ),
      ),
    ].sort(byCodeUnit);
    // Found by the same pattern that would find a new one: a directory added there and not shipped fails here.
    expect(read).toEqual(['catalogue', 'engines', 'images', 'ladders', 'modules', 'recipes', 'teams']);
    expect(read.filter((dir) => !ENTRIES.includes(dir))).toEqual([]);
  });

  it('checks the tap trust, the tree, the tag, the decisions, the notices, the engines and the output in that order, returning the version, commit and where to write', () => {
    expect(preconditions()).toEqual({
      outcome: {
        returned: {
          version: '1.2.3',
          commit: HEAD,
          releases: '/repo/build/release',
          out: '/repo/build/release/v1.2.3',
        },
      },
      calls: ALL_CALLS,
      reads: ALL_READS,
    });
  });

  it('refuses a tap Homebrew trusts by name before any other check, writing nothing', () => {
    const result = preconditions({
      answers: {
        'brew trust --json=v1': exited(0, '{"taps":["simplyautonomous/tap"],"formulae":[],"casks":[],"commands":[]}'),
      },
    });
    expect(result).toEqual({
      outcome: {
        refused: [
          'Homebrew trusts the local tap by name (simplyautonomous/tap): a same-name tap cloned from GitHub would be trusted too (debt D12). Trust it by its folder instead (docs/deployments/index.md#release):',
          '  HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --tap simplyautonomous/tap',
          '  git -C "$(brew --repository simplyautonomous/tap)" remote add origin "$(brew --repository simplyautonomous/tap)"   # once, when the tap has no remote yet',
          '  HOMEBREW_NO_AUTO_UPDATE=1 brew trust --tap simplyautonomous/tap',
        ].join('\n'),
      },
      calls: [BREW_CALL],
      reads: [],
    });
  });

  it('refuses a dirty working tree, writing nothing', () => {
    expect(preconditions({ answers: { 'git status --porcelain': exited(0, '?? stray.txt\n') } })).toEqual({
      outcome: { refused: 'the working tree is not clean (git status --porcelain):\n?? stray.txt' },
      calls: [BREW_CALL, STATUS_CALL],
      reads: [PACKAGE_READ],
    });
  });

  it('refuses a modified tracked file, writing nothing', () => {
    expect(preconditions({ answers: { 'git status --porcelain': exited(0, ' M LICENSE\n') } })).toEqual({
      outcome: { refused: 'the working tree is not clean (git status --porcelain):\n M LICENSE' },
      calls: [BREW_CALL, STATUS_CALL],
      reads: [PACKAGE_READ],
    });
  });

  it('refuses when HEAD is not the commit tagged v<version>, writing nothing', () => {
    expect(
      preconditions({
        answers: { 'git rev-parse --verify --quiet refs/tags/v1.2.3^{commit}': exited(0, `${TAGGED}\n`) },
      }),
    ).toEqual({
      outcome: { refused: `HEAD (${HEAD}) is not the commit tagged v1.2.3 (${TAGGED})` },
      calls: [BREW_CALL, STATUS_CALL, TAG_CALL, HEAD_CALL],
      reads: [PACKAGE_READ],
    });
  });

  it('refuses when there is no tag v<version>, writing nothing', () => {
    expect(
      preconditions({ answers: { 'git rev-parse --verify --quiet refs/tags/v1.2.3^{commit}': exited(1, '') } }),
    ).toEqual({
      outcome: { refused: 'there is no tag v1.2.3 (package.json version 1.2.3)' },
      calls: [BREW_CALL, STATUS_CALL, TAG_CALL],
      reads: [PACKAGE_READ],
    });
  });

  // The v0.2.7 escape's earliest check (PRINCIPLES §21): it shipped decider/ with the owner's answer to
  // `decider-release` answered and not applied. The decision itself is tested below, as a plain function.
  it('refuses while the committed decision queue holds an answered record, naming it, writing nothing', () => {
    const queue = JSON.stringify({
      schemaVersion: 1,
      decisions: [
        { id: 'ship-it', priority: 1, question: 'Ship?', status: 'answered', answer: { choice: 'a' } },
        { id: 'done', priority: 2, question: 'Done?', status: 'applied', answer: { choice: 'a' }, appliedNote: 'x' },
      ],
    });
    expect(preconditions({ files: { '/repo/decisions/queue.json': queue } })).toEqual({
      outcome: {
        refused:
          'decisions/queue.json holds owner decisions answered and not applied: ship-it. Apply each to its plan or page and mark it applied first (docs/project/workflows.md#decisions)',
      },
      calls: [BREW_CALL, STATUS_CALL, TAG_CALL, HEAD_CALL],
      reads: [PACKAGE_READ, QUEUE_READ],
    });
  });

  it("throws a queue's read failure other than a missing file as it is, running nothing after it", () => {
    const denied = Object.assign(new Error('EACCES: /repo/decisions/queue.json'), { code: 'EACCES' });
    const calls: unknown[][] = [];
    const spawn: SpawnText = (command, args, options) => {
      calls.push([command, args, options]);
      return present(PASSING[[command, ...args].join(' ')], `an answer for ${command}`);
    };
    // Each read and existence check recorded, as preconditions() records them: the failing read is the queue's.
    const reads: string[][] = [];
    const readFile = (path: string): string => {
      reads.push(['read', path]);
      if (path === '/repo/package.json') return '{ "version": "1.2.3" }';
      throw denied;
    };
    const exists = (path: string): boolean => {
      reads.push(['exists', path]);
      return false;
    };
    let thrown: unknown;
    try {
      checkPreconditions(ROOT, { spawn, readFile, exists });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(denied);
    expect(calls).toEqual([BREW_CALL, STATUS_CALL, TAG_CALL, HEAD_CALL]);
    expect(reads).toEqual([PACKAGE_READ, QUEUE_READ]);
  });

  // A pack with a notice ships with the licence agreement that shows it (tools/oss/notices.mts; licence-agreement R2;
  // text-to-image R11): a suite pack, which no release ships, is left out of the listing by the exclude pathspecs git is
  // given (LS_FILES_CALL), so it is never read; the agreement's file is listed beside the manifests, and read never.
  const NOTICED = `${JSON.stringify({
    id: 'pack_x',
    kind: 'TeamPack',
    version: '0.1.0',
    files: { 'team.json': 'a'.repeat(64) },
    licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0', read: '2026-12-07' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [],
    commands: [],
    notice: 'unscreened',
  })}\n`;
  const LS_KEY =
    'git ls-files -- modules/*/module.json src/daemon/licences/index.ts :(exclude)teams/suite-* :(exclude)images/suite-* :(exclude)recipes/suite-* :(exclude)modules/suite_*';

  it('releases a shipped pack with a notice when the tree ships the licence agreement that shows it', () => {
    const result = preconditions({
      answers: {
        [LS_KEY]: exited(0, 'modules/pack_x/module.json\nmodules/tavily/module.json\nsrc/daemon/licences/index.ts\n'),
        'git show HEAD:modules/pack_x/module.json': exited(0, NOTICED),
      },
    });
    expect(result).toEqual({
      outcome: {
        returned: {
          version: '1.2.3',
          commit: HEAD,
          releases: '/repo/build/release',
          out: '/repo/build/release/v1.2.3',
        },
      },
      // The agreement's file is listed, never read; each manifest read once, in order.
      calls: [
        BREW_CALL,
        STATUS_CALL,
        TAG_CALL,
        HEAD_CALL,
        LS_FILES_CALL,
        showCall('modules/pack_x/module.json'),
        showCall('modules/tavily/module.json'),
        ENGINES_CALL,
        VERIFY_CALL,
      ],
      reads: ALL_READS,
    });
  });

  it('refuses a shipped pack with a notice when the tree leaves out the licence agreement, naming it, writing nothing', () => {
    expect(
      preconditions({
        answers: {
          [LS_KEY]: exited(0, 'modules/pack_x/module.json\nmodules/tavily/module.json\n'),
          'git show HEAD:modules/pack_x/module.json': exited(0, NOTICED),
        },
      }),
    ).toEqual({
      outcome: {
        refused:
          'the pack(s) pack_x carry a notice the licence agreement must show at the first launch that uses them (docs/plans/licence-agreement.md R2), and the tree shipped leaves out src/daemon/licences/index.ts: ship it, or leave each pack out',
      },
      calls: [
        BREW_CALL,
        STATUS_CALL,
        TAG_CALL,
        HEAD_CALL,
        LS_FILES_CALL,
        showCall('modules/pack_x/module.json'),
        showCall('modules/tavily/module.json'),
      ],
      reads: [PACKAGE_READ, QUEUE_READ],
    });
  });

  it('refuses a shipped pack whose notice the agreement could not show, naming it, writing nothing', () => {
    expect(
      preconditions({
        answers: {
          [LS_KEY]: exited(0, 'modules/pack_x/module.json\nsrc/daemon/licences/index.ts\n'),
          'git show HEAD:modules/pack_x/module.json': exited(0, '{ "id": "pack_x", "notice": "unscreened" }\n'),
        },
      }),
    ).toEqual({
      outcome: {
        refused:
          'modules/pack_x/module.json: its notice cannot be shown by the licence agreement: module pack_x: kind: must be "ToolModule", "ModelProvider", "CommandTool", "TeamPack" or "Application"',
      },
      calls: [BREW_CALL, STATUS_CALL, TAG_CALL, HEAD_CALL, LS_FILES_CALL, showCall('modules/pack_x/module.json')],
      reads: [PACKAGE_READ, QUEUE_READ],
    });
  });

  // model-builds R5, A6: verify.mts run for every engine the harness ships, after the notices; a failure, or a network
  // that does not answer, refuses the release naming the engine, before the output is looked for.
  it('engines: refuses when verify.mts reports an engine that differs, or a network that did not answer, naming it', () => {
    const refusals = [
      'llama-cpp-1.0.0: commit: b1b770d9 is not a commit of ggml-org/llama.cpp\n',
      'llama-cpp-1.0.0: network: https://api.github.com/repos/ggml-org/llama.cpp did not answer: fetch failed\n',
    ].map((stderr) => {
      const verify = { pid: 4242, output: [null, '', stderr], stdout: '', stderr, status: 1, signal: null };
      return preconditions({ answers: { [VERIFY_LINE]: verify } });
    });
    expect(refusals).toEqual([
      {
        outcome: {
          refused:
            'the engine llama-cpp-1.0.0 does not verify against upstream (npm run engines:verify -- llama-cpp-1.0.0): commit: b1b770d9 is not a commit of ggml-org/llama.cpp',
        },
        calls: ALL_CALLS,
        reads: [PACKAGE_READ, QUEUE_READ],
      },
      {
        outcome: {
          refused:
            'the engine llama-cpp-1.0.0 cannot be verified, the network did not answer (npm run engines:verify -- llama-cpp-1.0.0): network: https://api.github.com/repos/ggml-org/llama.cpp did not answer: fetch failed',
        },
        calls: ALL_CALLS,
        reads: [PACKAGE_READ, QUEUE_READ],
      },
    ]);
  });

  // The in-process form of the second release's refusal, which runs for real in tests/integration/release.test.ts.
  it('refuses when build/release/v<version> already exists, after every other check, writing nothing', () => {
    expect(preconditions({ existing: ['/repo/build/release/v1.2.3'] })).toEqual({
      outcome: { refused: '/repo/build/release/v1.2.3 already exists; a release is never overwritten' },
      calls: ALL_CALLS,
      reads: ALL_READS,
    });
  });
});

describe('the decision the release waits on: unappliedDecisionsRefusal (tools/release/decisions.mts)', () => {
  const queue = (...decisions: unknown[]): string => JSON.stringify({ schemaVersion: 1, decisions });

  it('needs no wait with no queue (the public export holds none), an empty one, or no record answered', () => {
    expect([
      unappliedDecisionsRefusal(undefined),
      unappliedDecisionsRefusal(queue()),
      unappliedDecisionsRefusal(
        queue(
          { id: 'a', status: 'pending' },
          { id: 'b', status: 'applied' },
          { id: 'c' },
          { id: 'd', status: 'other' },
        ),
      ),
    ]).toEqual([undefined, undefined, undefined]);
  });

  it("names every answered record, in the file's order, and says to apply each first", () => {
    expect(
      unappliedDecisionsRefusal(
        queue({ id: 'one', status: 'answered' }, { id: 'two', status: 'applied' }, { id: 'three', status: 'answered' }),
      ),
    ).toBe(
      'decisions/queue.json holds owner decisions answered and not applied: one, three. Apply each to its plan or page and mark it applied first (docs/project/workflows.md#decisions)',
    );
  });

  it('refuses a queue it cannot read, naming what is wrong: a check that cannot read the queue never passes', () => {
    const notAQueue = 'decisions/queue.json cannot be read: it is not {"schemaVersion": 1, "decisions": [...]}';
    expect([
      unappliedDecisionsRefusal('{"schemaVersion": 1,'),
      unappliedDecisionsRefusal('null'),
      unappliedDecisionsRefusal('[]'),
      unappliedDecisionsRefusal(JSON.stringify({ schemaVersion: 2, decisions: [] })),
      unappliedDecisionsRefusal(JSON.stringify({ schemaVersion: 1, decisions: {} })),
      unappliedDecisionsRefusal(queue({ id: 'a', status: 'applied' }, null)),
      unappliedDecisionsRefusal(queue({ id: 'a' }, { id: '', status: 'answered' })),
      unappliedDecisionsRefusal(queue({ status: 'answered' })),
    ]).toEqual([
      'decisions/queue.json cannot be read: it is not JSON',
      notAQueue,
      notAQueue,
      notAQueue,
      notAQueue,
      'decisions/queue.json cannot be read: its record 1 has no id',
      'decisions/queue.json cannot be read: its record 1 has no id',
      'decisions/queue.json cannot be read: its record 0 has no id',
    ]);
  });
});

describe('the formula template (tools/release/asha.rb.in)', () => {
  const TEMPLATE = join(REPO_ROOT, 'tools', 'release', 'asha.rb.in');

  // Against ENTRIES itself, the list the release packs (tools/release/checks.mts), not a copy of it: an entry added
  // there and left out of the formula fails here. decider/, which the daemon reads from the package root
  // (src/daemon/decider/layout.ts), was packed and never installed until 2026-10-23 (the cleanup review's R2-SEM-038).
  it('installs into libexec every top-level entry the release packs, each once, and nothing else', () => {
    const INSTALL = /^ {4}libexec\.install ((?:"[^"]+", )*"[^"]+")$/;
    const COPY = /^ {4}cp "([^"]+)", libexec$/;
    const lines = readFileSync(TEMPLATE, 'utf8').split('\n');
    const installed = lines.flatMap((line) => {
      const names = INSTALL.exec(line)?.[1];
      if (names !== undefined) return names.split(', ').map((name) => name.slice(1, -1));
      const copied = COPY.exec(line)?.[1];
      return copied === undefined ? [] : [copied];
    });
    // A line that installs into libexec in another form is not read above, so it is named instead.
    const unread = lines.filter(
      (line) =>
        (line.includes('libexec.install') || line.endsWith(', libexec')) && !INSTALL.test(line) && !COPY.test(line),
    );
    expect({ installed: installed.toSorted(byCodeUnit), unread }).toEqual({
      installed: [...PACKED].sort(byCodeUnit),
      unread: [],
    });
  });

  // The Add a server finding (2026-12-07): `asha --start` installs every pack in the tree, and a pack's host Python
  // environment needs Homebrew's interpreter (src/daemon/python/venv.ts: HOST_PYTHONS), as a container environment's
  // wheel download (src/daemon/decider/layout.ts: DECIDER_PYTHON) and the decider do. 0.2.10's formula did not bring it.
  it('depends on exactly cmake, colima, docker, llama.cpp, node@24 and python@3.14, in that order', () => {
    // A dependency line, its formula captured: matches `  depends_on "node@24"`; rejects `  # depends_on "x"`. Tester:
    // https://regex101.com/?regex=%5E%20%7B2%7Ddepends_on%20%22(%5B%5E%22%5D%2B)%22%24&testString=%20%20depends_on%20%22node%4024%22
    const DEPENDS_ON = /^ {2}depends_on "([^"]+)"$/;
    const deps = readFileSync(TEMPLATE, 'utf8')
      .split('\n')
      .flatMap((line) => {
        const name = DEPENDS_ON.exec(line)?.[1];
        return name === undefined ? [] : [name];
      });
    expect(deps).toEqual(['cmake', 'colima', 'docker', 'llama.cpp', 'node@24', 'python@3.14']);
  });

  // Against the shipped tree's packs' manifests themselves (modules/suite_* left out, as the release leaves them), not a copy
  // of their versions: a pack with an environment naming another Python, and no formula dependency bringing it, fails
  // here; and the decider's formula too. The pairs read are asserted, so a read that finds nothing cannot pass.
  it("depends on the Homebrew Python of every tree pack's environment and of the decider", () => {
    const template = readFileSync(TEMPLATE, 'utf8');
    const modules = join(REPO_ROOT, 'modules');
    const pairs = readdirSync(modules)
      // The packs the published tree holds, which the formula installs: the video pack stays out with the film crew
      // (tools/oss/manifest.json), so this case reads nothing the export leaves out and passes in the published clone.
      .filter(
        (name) =>
          !name.startsWith('suite_') &&
          shipsPublicly(`modules/${name}/`) &&
          existsSync(join(modules, name, 'module.json')),
      )
      .sort(byCodeUnit)
      .flatMap((name) => {
        const text = readFileSync(join(modules, name, 'module.json'), 'utf8');
        const manifest = JSON.parse(text) as { python?: readonly { python: string }[] };
        return (manifest.python ?? []).map((env) => [name, env.python]);
      });
    expect(pairs).toEqual([['image_generation', '3.14']]);
    const formulas = [...new Set([...pairs.map(([, v]) => `python@${String(v)}`), DECIDER_PYTHON_FORMULA])];
    expect(formulas.filter((f) => !template.split('\n').includes(`  depends_on "${f}"`))).toEqual([]);
  });

  // model-builds R21, A23: an engine is compiled on the machine that needs it, so the one build tool Homebrew
  // provides, cmake, arrives with the installation, and the release generates no formula for an engine. The formula
  // the release writes is this template with only its {{key}} placeholders replaced (tools/release/pack.mts).
  it('engine formula: depends on cmake exactly once, names no asha-engine-, and tools/release/ holds no engine template', () => {
    const template = readFileSync(TEMPLATE, 'utf8');
    expect(template.split('\n').filter((line) => line === '  depends_on "cmake"')).toHaveLength(1);
    expect(template.match(/depends_on "cmake"/g)).toHaveLength(1);
    expect(template.includes('asha-engine-')).toBe(false);
    const templates = readdirSync(join(REPO_ROOT, 'tools', 'release')).filter((name) => name.endsWith('.rb.in'));
    expect(templates).toEqual(['asha.rb.in']);
  });

  // brew audit --strict rejects a line over 118 characters. A 119-character comment passed every test here and
  // failed the audit of the v0.1.0 release (2026-09-27), so the limit is checked where it is cheapest.
  it('has no line longer than brew audit --strict allows (118 characters)', () => {
    const lines = readFileSync(TEMPLATE, 'utf8').split('\n');
    const long = lines
      .map((line, i) => `${String(i + 1)}: ${String(line.length)}`)
      .filter((_, i) => present(lines[i], `lines[${String(i)}]`).length > 118);
    expect(long).toEqual([]);
  });
});

// The public tap's formula (the owner's answer console-public-tap-release (a), 2026-11-27; oss-release R31 as amended):
// the same template as the local tap's, its url the GitHub Release's tarball, written beside the local one at the
// path the tap repository keeps it.
describe('the public formula (tools/release/formula.mts)', () => {
  it("names the published repository package.json names, the organization Simply-Autonomous-AI's asha", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { repository?: unknown };
    expect({ constant: PUBLIC_REPOSITORY, pkg: pkg.repository }).toEqual({
      constant: 'https://github.com/Simply-Autonomous-AI/asha',
      pkg: 'https://github.com/Simply-Autonomous-AI/asha',
    });
  });

  it('points at the tag v<version> Release asset asha-<version>.tar.gz', () => {
    expect(publicTarballUrl('0.2.8')).toBe(
      'https://github.com/Simply-Autonomous-AI/asha/releases/download/v0.2.8/asha-0.2.8.tar.gz',
    );
    expect(publicTarballUrl('10.0.12')).toBe(
      'https://github.com/Simply-Autonomous-AI/asha/releases/download/v10.0.12/asha-10.0.12.tar.gz',
    );
  });

  it('refuses a version that is not major.minor.patch, naming it', () => {
    expect(
      ['', '0.2', 'v0.2.8', '0.2.8-rc.1', '0.2.8/../x', '0.2.8 '].map((version) => {
        try {
          return publicTarballUrl(version);
        } catch (error) {
          return (error as Error).message;
        }
      }),
    ).toEqual([
      'the release version "" is not major.minor.patch, so it names no Release asset',
      'the release version "0.2" is not major.minor.patch, so it names no Release asset',
      'the release version "v0.2.8" is not major.minor.patch, so it names no Release asset',
      'the release version "0.2.8-rc.1" is not major.minor.patch, so it names no Release asset',
      'the release version "0.2.8/../x" is not major.minor.patch, so it names no Release asset',
      'the release version "0.2.8 " is not major.minor.patch, so it names no Release asset',
    ]);
  });

  it("is kept at the tap repository's own path, Formula/asha.rb, under the release's tap/ folder", () => {
    expect(PUBLIC_FORMULA).toBe('tap/Formula/asha.rb');
  });

  it('replaces every {{key}} with its value, and refuses a key the release does not supply, naming the template', () => {
    expect(renderFormula('url "{{url}}"\nsha256 "{{sha256}}" {{url}}\n', { url: 'u', sha256: 's' }, 't.rb.in')).toBe(
      'url "u"\nsha256 "s" u\n',
    );
    expect(() => renderFormula('{{url}} {{version}}', { url: 'u' }, 't.rb.in')).toThrow(
      new Error('t.rb.in names {{version}}, which the release does not supply'),
    );
  });
});

describe('install mode (R3, R9)', () => {
  /**
   * The one line excepted, by file and exact text (the owner's answer to decision release-guard-decider-python, (a),
   * 2026-10-11): the decider's Python named by its Homebrew path, as decider-tool R2 requires. It is a host tool's fixed
   * path, the same however asha was installed, not a switch on that. Any other match, or a change to the line, fails;
   * so does the line's removal, so the exception goes with it.
   */
  // The decider's Python named by its path (decider-tool R2), and the host environments' interpreters named by
  // theirs (3d-modeler R7: a venv's interpreter is Homebrew's, named by path, never found on PATH) — the owner's
  // answer to decision release-guard-decider-python (a) covers the first; the second is 3d-modeler R7's own rule.
  // The keg-to-prefix lines are step 8's (3d-modeler P3's re-run): the sandbox's entitlements admit the Homebrew
  // prefix, not the keg alone — torch's stdlib imports dlopen sibling-keg dylibs — and the prefix is derived from
  // the venv's own keg, never a hardcoded path or a switch on it. The engine store's two lines are model-builds R8's
  // own rule: cmake named by its absolute path in Homebrew's prefix, and Homebrew's two prefixes passed to the
  // configure to be ignored — a host tool's fixed path and a build flag, the same however asha was installed.
  const EXCEPTED = [
    "src/daemon/python/venv.ts:const PYTHON_313_BIN = '/opt/homebrew/bin/python3.13';",
    "src/daemon/python/venv.ts:const PYTHON_314_BIN = '/opt/homebrew/bin/python3.14';",
    'src/daemon/python/bundle.ts:export function homebrewPrefixOf(keg: string): string {',
    "src/daemon/python/bundle.ts:  const at = keg.indexOf('/Cellar/');",
    'src/daemon/python/bundle.ts:  if (at <= 0) throw new Error(`${keg} is not a Homebrew Cellar keg, so no prefix can be derived`);',
    "src/daemon/decider/layout.ts:export const DECIDER_PYTHON = '/opt/homebrew/bin/python3.14';",
    // compose.ts's import names verifyBundle too (resource-scheduler R17), so it is one name a line; its entitlements
    // are one function for the servers and the jobs (R36).
    'src/daemon/compose.ts:  homebrewPrefixOf,',
    "src/daemon/compose.ts:        homebrewPrefixOf(await kegOfVenv(env.venv)) + '/',",
    "src/daemon/modules/install.ts:import { homebrewPrefixOf, hostBundleOf, kegOfVenv, realDir, renderEntitlements } from '../python/bundle.js';",
    "src/daemon/modules/install.ts:        homebrewPrefixOf(await kegOfVenv(venv)) + '/',",
    "src/daemon/engine-store/index.ts:  '-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local',",
    "src/daemon/engine-store/index.ts:const CMAKE_CANDIDATES: readonly string[] = ['/opt/homebrew/bin/cmake', '/usr/local/bin/cmake'];",
  ];

  it('src/ has no install-mode branch and no Homebrew path but the one excepted line: grep -rnE finds nothing else', () => {
    // grep exits 1 for no match, 0 for matches, 2 for an error: 2 fails.
    const result = spawnSync('grep', ['-rnE', 'HOMEBREW|homebrew|Cellar|brew --prefix|libexec', 'src'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    if (result.error) throw result.error;
    expect(result.stderr).toBe('');
    expect(result.status === 0 || result.status === 1, `grep exited ${String(result.status)}`).toBe(true);
    const matches = result.stdout.split('\n').filter((line) => line !== '');
    // Compared without the line number, so the line may move within its file; reported with it.
    const textOf = (line: string): string => line.replace(/^([^:]+):\d+:/, '$1:');
    expect(matches.filter((line) => !EXCEPTED.includes(textOf(line)))).toEqual([]);
    // Sorted: grep -r walks folders in the filesystem's order, which differs between checkouts.
    expect(
      matches.map(textOf).sort(byCodeUnit),
      'grep must find exactly the excepted line, once: none means remove its exception',
    ).toEqual([...EXCEPTED].sort(byCodeUnit));
  });
});

describe('the release tarball and the demo suite pack (3d-modeler R19, A17; image_generation since nonneural-3d-modeler-removal)', () => {
  const NAME = 'asha-1.0.0';

  it('a listing holding modules/suite_image_generation/ is refused: the demo suite pack never ships', () => {
    const problem = tarballProblem(
      [
        `${NAME}/modules/image_generation/module.json`,
        `${NAME}/modules/suite_image_generation/module.json`,
        `${NAME}/modules/suite_image_generation/checks/fixture.py`,
      ],
      NAME,
    );
    expect(problem).toBe(
      `holds the agent suite's test-only files: ${NAME}/modules/suite_image_generation/module.json, ${NAME}/modules/suite_image_generation/checks/fixture.py`,
    );
  });

  it("a listing holding the stage suite's stub team, modules/suite_app_stage/ or images/suite-app-stage/, is refused (the web plan stage-e2e.md, R12)", () => {
    const problem = tarballProblem(
      [
        `${NAME}/modules/image_generation/module.json`,
        `${NAME}/modules/suite_app_stage/module.json`,
        `${NAME}/modules/suite_app_stage/python/jobs/job.py`,
        `${NAME}/images/suite-app-stage/Dockerfile`,
        `${NAME}/dist/images/suite-app-stage/src/stage.js`,
      ],
      NAME,
    );
    expect(problem).toBe(
      `holds the agent suite's test-only files: ${NAME}/modules/suite_app_stage/module.json, ${NAME}/modules/suite_app_stage/python/jobs/job.py, ${NAME}/images/suite-app-stage/Dockerfile, ${NAME}/dist/images/suite-app-stage/src/stage.js`,
    );
  });

  it('a listing holding the reference pack modules/image_generation/ but no suite pack is fine', () => {
    expect(
      tarballProblem(
        [
          `${NAME}/modules/image_generation/module.json`,
          `${NAME}/modules/tavily/module.json`,
          `${NAME}/portal/index.html`,
          `${NAME}/dist/portal-build/src/portal/app.js`,
        ],
        NAME,
      ),
    ).toBeUndefined();
  });
});
