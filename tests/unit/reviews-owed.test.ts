// `npm run reviews:owed` (tools/reviews/owed.mts, AGENTS.md §5, debt D167): every code commit since the marker of
// sdlc/long-reviews.json whose long review loops are owed, read from a fixture repository built in the run's temporary
// folder with fixed authors and dates.

import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { GIT_BOUND_MS, runGit } from '../helpers/bounded-git.js';

import {
  RecordInvalid,
  codeLoops,
  formatText,
  gitRunner,
  groupPaths,
  isCodePath,
  outputFailed,
  owedReviews,
  parseRecord,
  runCommand,
  type GitRunner,
  type LongReviews,
} from '../../tools/reviews/owed.mjs';

/** A subject of 93 characters, past the text form's 72. */
const LONG_SUBJECT = `${'a long subject '.repeat(6)}end`;

/** A clean git environment: nothing of the caller's, a fixed author, the commit's own dates. */
function env(home: string, date: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'fixture',
    GIT_AUTHOR_EMAIL: 'fixture@asha.invalid',
    GIT_COMMITTER_NAME: 'fixture',
    GIT_COMMITTER_EMAIL: 'fixture@asha.invalid',
    GIT_AUTHOR_DATE: `${date}T12:00:00+0000`,
    GIT_COMMITTER_DATE: `${date}T12:00:00+0000`,
  };
}

/** The fixture's commits by name: their full shas. */
interface Fixture {
  readonly dir: string;
  /** The fixture's HOME, for a git run beside the command's own. */
  readonly home: string;
  readonly git: GitRunner;
  readonly sha: Readonly<Record<string, string>>;
}

/**
 * marker (src/a.ts) → docs (docs/x.md) → mixed (src/a.ts, docs/y.md) → unit (tests/unit/a.test.ts) → [side branch:
 * side (tools/t.mts)] main (package.json) → merge of side → roots (asha, tsconfig.apps.json, vitest.config.mts,
 * images/x/Dockerfile, docs/tsconfig.json, src/daemon/cloud/deep/b.ts) → rename (src/a.ts renamed to lib/a.ts).
 * And `stray`, on a branch never merged, a code commit.
 */
function buildFixture(): Fixture {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'asha-reviews-owed-')));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'asha-reviews-owed-home-')));
  const sha: Record<string, string> = {};
  const g = (args: readonly string[], date = '2026-11-01'): string => runGit(dir, args, { env: env(home, date) });
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (name: string, date: string, subject: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, text] of Object.entries(files)) write(path, text);
    g(['add', '-A'], date);
    g(['commit', '-q', '-m', subject], date);
    sha[name] = g(['rev-parse', 'HEAD']).trim();
  };
  g(['init', '-q', '-b', 'main']);
  commit('marker', '2026-11-01', 'the marker: a code commit itself', { 'src/a.ts': 'a\n' });
  commit('docs', '2026-11-02', 'docs only', { 'docs/x.md': 'x\n' });
  commit('mixed', '2026-11-03', 'code and docs', { 'src/a.ts': 'a2\n', 'docs/y.md': 'y\n' });
  commit('unit', '2026-11-04', 'a unit test', { 'tests/unit/a.test.ts': 't\n' });
  g(['checkout', '-q', '-b', 'side']);
  commit('side', '2026-11-05', 'a tool on a side branch', { 'tools/t.mts': 't\n' });
  g(['checkout', '-q', 'main']);
  commit('main', '2026-11-06', 'the package file', { 'package.json': '{}\n' });
  g(['merge', '-q', '--no-ff', '-m', 'merge side', 'side'], '2026-11-07');
  sha['merge'] = g(['rev-parse', 'HEAD']).trim();
  commit('roots', '2026-11-08', LONG_SUBJECT, {
    asha: '#!/bin/sh\n',
    'tsconfig.apps.json': '{}\n',
    'vitest.config.mts': 'x\n',
    'images/x/Dockerfile': 'FROM x\n',
    'docs/tsconfig.json': '{}\n',
    'src/daemon/cloud/deep/b.ts': 'b\n',
  });
  mkdirSync(join(dir, 'lib'), { recursive: true });
  g(['mv', 'src/a.ts', 'lib/a.ts'], '2026-11-09');
  g(['commit', '-q', '-m', 'a source moved out of src'], '2026-11-09');
  sha['rename'] = g(['rev-parse', 'HEAD']).trim();
  g(['checkout', '-q', '-b', 'stray', sha['unit'] ?? '']);
  commit('stray', '2026-11-10', 'never merged', { 'src/stray.ts': 's\n' });
  g(['checkout', '-q', 'main']);
  // The command's own runner, in the fixture's clean environment.
  const git = gitRunner(dir, GIT_BOUND_MS, (file, args, options) =>
    spawnSync(file, [...args], { ...options, env: env(home, '2026-11-01') }),
  );
  return { dir, home, git, sha };
}

/** A record with this marker and these runs. */
function record(marker: string, runs: LongReviews['runs'] = []): LongReviews {
  return { marker: { sha: marker, reason: 'the fixture' }, runs };
}

let fx: Fixture;

/** What `fn` throws; a function that returns is a failure of the test. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('nothing was thrown');
}

/** Git's own standard error for `args` in the fixture, trimmed: what the runner's message ends with. */
function gitStderr(args: readonly string[]): string {
  return spawnSync('git', [...args], { cwd: fx.dir, encoding: 'utf8', env: env(fx.home, '2026-11-01') }).stderr.trim();
}
const short = (name: string): string => (fx.sha[name] ?? '').slice(0, 9);
const full = (name: string): string => fx.sha[name] ?? '';

beforeAll(() => {
  fx = buildFixture();
});

describe('isCodePath and codeLoops: the paths AGENTS.md §5 names', () => {
  it('names each code root and the root files, and nothing else', () => {
    const code = [
      'src/a.ts',
      'images/x/Dockerfile',
      'harness-images/b/Dockerfile',
      'modules/m/module.json',
      'portal/index.html',
      'decider/x.py',
      'tools/t.mts',
      'tests/unit/a.test.ts',
      'evals/e.ts',
      'asha',
      'package.json',
      'tsconfig.json',
      'tsconfig.apps.json',
      'vitest.config.mts',
      'vitest.agents.config.mts',
    ];
    const other = [
      'docs/x.md',
      'docs/tsconfig.json',
      'docs/src/a.ts',
      'package-lock.json',
      'ashaa',
      'asha/x',
      'tsconfig.json.bak',
      'vitest.config.ts',
      'sdlc/long-reviews.json',
      'AGENTS.md',
      'srcx/a.ts',
    ];
    expect(code.filter((p) => !isCodePath(p))).toEqual([]);
    expect(other.filter((p) => isCodePath(p))).toEqual([]);
  });

  it('owes the code review for any code path, and the unit-test review only when tests/unit/ changed', () => {
    expect(codeLoops(['src/a.ts'])).toEqual(['code']);
    expect(codeLoops(['tests/unit/a.test.ts', 'src/a.ts'])).toEqual(['code', 'unit-tests']);
    expect(codeLoops(['tests/integration/a.test.ts'])).toEqual(['code']);
    expect(codeLoops([])).toEqual([]);
  });

  it('groups paths by their folder, at most three deep, in code-unit order', () => {
    expect(
      groupPaths([
        'tests/unit/b.test.ts',
        'src/daemon/cloud/deep/x.ts',
        'src/daemon/cloud/a.ts',
        'asha',
        'tests/unit/a.test.ts',
      ]),
    ).toEqual([
      { group: 'asha', files: 1 },
      { group: 'src/daemon/cloud', files: 2 },
      { group: 'tests/unit', files: 2 },
    ]);
  });
});

describe('owedReviews over the fixture repository', () => {
  it('lists every non-merge code commit after the marker, newest first, with its code paths and loops', () => {
    const owed = owedReviews(fx.git, record(full('marker')));
    expect(owed.marker).toEqual({ sha: full('marker'), short: short('marker'), date: '2026-11-01' });
    expect(owed.commits.map((c) => [c.short, c.date, c.subject, c.paths, c.loops])).toEqual([
      [short('rename'), '2026-11-09', 'a source moved out of src', ['src/a.ts'], ['code']],
      [
        short('roots'),
        '2026-11-08',
        LONG_SUBJECT,
        ['asha', 'images/x/Dockerfile', 'src/daemon/cloud/deep/b.ts', 'tsconfig.apps.json', 'vitest.config.mts'],
        ['code'],
      ],
      [short('main'), '2026-11-06', 'the package file', ['package.json'], ['code']],
      [short('side'), '2026-11-05', 'a tool on a side branch', ['tools/t.mts'], ['code']],
      [short('unit'), '2026-11-04', 'a unit test', ['tests/unit/a.test.ts'], ['code', 'unit-tests']],
      [short('mixed'), '2026-11-03', 'code and docs', ['src/a.ts'], ['code']],
    ]);
    expect(owed.commits.map((c) => c.sha)).toEqual(['rename', 'roots', 'main', 'side', 'unit', 'mixed'].map(full));
  });

  it('never lists the marker itself, the merge, a docs-only commit or one on an unmerged branch', () => {
    const listed = owedReviews(fx.git, record(full('marker'))).commits.map((c) => c.sha);
    for (const name of ['marker', 'merge', 'docs', 'stray']) expect(listed).not.toContain(full(name));
  });

  it('starts after a later marker, named by an abbreviated sha', () => {
    const owed = owedReviews(fx.git, record(short('main')));
    expect(owed.marker.sha).toBe(full('main'));
    expect(owed.commits.map((c) => c.sha)).toEqual(['rename', 'roots', 'side'].map(full));
  });

  it('excludes a commit whose owed loops a converged or capped run covers, and keeps a loop no run covers', () => {
    const owed = owedReviews(
      fx.git,
      record(full('marker'), [
        {
          loop: 'code-review',
          commits: [short('mixed'), full('unit')],
          date: '2026-11-20',
          result: 'converged',
          report: '.qa/a',
        },
        {
          loop: 'code-review',
          range: `${full('main')}..${full('roots')}`,
          date: '2026-11-21',
          result: 'capped',
          report: '.qa/b',
        },
        { loop: 'unit-tests', commits: [full('rename')], date: '2026-11-22', result: 'not converged', report: '.qa/c' },
        {
          loop: 'code-review',
          commits: [full('rename')],
          date: '2026-11-22',
          result: 'not converged',
          report: '.qa/d',
        },
      ]),
    );
    expect(owed.commits.map((c) => [c.short, c.loops])).toEqual([
      [short('rename'), ['code']],
      [short('main'), ['code']],
      [short('unit'), ['unit-tests']],
    ]);
  });

  it('reads a range run as its commits a merge brought in too', () => {
    const owed = owedReviews(
      fx.git,
      record(full('marker'), [
        {
          loop: 'code-review',
          range: `${full('unit')}..${full('merge')}`,
          date: '2026-11-21',
          result: 'converged',
          report: '.qa/b',
        },
      ]),
    );
    expect(owed.commits.map((c) => c.short)).toEqual([short('rename'), short('roots'), short('unit'), short('mixed')]);
  });

  it('pays only the unit-test review with a unit-tests run: the code review stays owed until a code-review run pays it', () => {
    const unitRun = (name: string): LongReviews['runs'][number] => ({
      loop: 'unit-tests',
      commits: [full(name)],
      date: '2026-11-20',
      result: 'converged',
      report: '.qa/u',
    });
    const listed = (runs: LongReviews['runs']): unknown[] =>
      owedReviews(fx.git, record(full('marker'), runs)).commits.map((c) => [c.short, c.loops]);
    const others = [
      [short('rename'), ['code']],
      [short('roots'), ['code']],
      [short('main'), ['code']],
      [short('side'), ['code']],
    ];
    expect(listed([unitRun('unit')])).toEqual([...others, [short('unit'), ['code']], [short('mixed'), ['code']]]);
    expect(
      listed([
        unitRun('unit'),
        { loop: 'code-review', commits: [full('unit')], date: '2026-11-21', result: 'capped', report: '.qa/c' },
      ]),
    ).toEqual([...others, [short('mixed'), ['code']]]);
    // A commit that owes no unit-test review: a unit-tests run naming it pays nothing it owes.
    expect(listed([unitRun('mixed')])).toEqual([
      ...others,
      [short('unit'), ['code', 'unit-tests']],
      [short('mixed'), ['code']],
    ]);
  });

  it('fails loudly on a commit header or a quoted path it cannot read, from a git that gave them', () => {
    const marker = 'a'.repeat(40);
    const sha = 'b'.repeat(40);
    // The marker shown and found an ancestor of HEAD; then the log as given.
    const stub =
      (log: string): GitRunner =>
      (args) => {
        if (args[0] === 'show') return `${marker}\x1faaaaaaaaa\x1f2026-11-01\n`;
        if (args[0] === 'merge-base') return `${marker}\n`;
        return log;
      };
    expect(
      thrownBy(() => owedReviews(stub(`\x1e${sha}\x1fbbbbbbbbb\x1f2026-11-02\n\nsrc/a.ts\n`), record(marker))),
    ).toStrictEqual(
      new Error(`git log gave a commit header this tool cannot read: "${sha}\\u001fbbbbbbbbb\\u001f2026-11-02"`),
    );
    expect(
      thrownBy(() =>
        owedReviews(stub(`\x1e${sha}\x1fbbbbbbbbb\x1f2026-11-02\x1fa tab\n\n"src/a\\tb.ts"\n`), record(marker)),
      ),
    ).toStrictEqual(new Error(`git log quoted the path "src/a\\tb.ts" of ${sha}, which this tool cannot read`));
  });

  it('fails loudly on a marker git cannot find, one HEAD does not contain, and a run naming no commit', () => {
    const missing = '0123456789abcdef0123456789abcdef01234567';
    const show = ['show', '-s', '--abbrev=9', '--format=%H\x1f%h\x1f%cs', '--end-of-options', `${missing}^{commit}`];
    expect(thrownBy(() => owedReviews(fx.git, record(missing)))).toStrictEqual(
      new Error(`git ${show.join(' ')} exited 128: ${gitStderr(show)}`),
    );
    expect(thrownBy(() => owedReviews(fx.git, record(full('stray'))))).toStrictEqual(
      new Error(`the marker ${full('stray')} is not an ancestor of HEAD`),
    );
    const revParse = ['rev-parse', '--verify', '--end-of-options', 'fedcba9876^{commit}'];
    expect(
      thrownBy(() =>
        owedReviews(
          fx.git,
          record(full('marker'), [
            { loop: 'code-review', commits: ['fedcba9876'], date: '2026-11-20', result: 'converged', report: '.qa/a' },
          ]),
        ),
      ),
    ).toStrictEqual(new Error(`git ${revParse.join(' ')} exited 128: fatal: Needed a single revision`));
    expect(gitStderr(revParse)).toBe('fatal: Needed a single revision');
  });

  it('formats the list as text: a summary line, then a line per commit with its loops, subject and groups', () => {
    const text = formatText(owedReviews(fx.git, record(short('main'))));
    expect(text).toBe(
      [
        `reviews:owed: 3 commits since ${short('main')} (2026-11-06) owe a long loop: 3 code review, 0 unit-test review`,
        `${short('rename')} 2026-11-09 code       a source moved out of src | src 1`,
        `${short('roots')} 2026-11-08 code       a long subject a long subject a long subject a long subject a long subj… | asha 1, images/x 1, src/daemon/cloud 1, tsconfig.apps.json 1, vitest.config.mts 1`,
        `${short('side')} 2026-11-05 code       a tool on a side branch | tools 1`,
        '',
      ].join('\n'),
    );
  });

  it('labels a commit owing both loops code+unit, and counts the unit-test reviews owed', () => {
    expect(formatText(owedReviews(fx.git, record(full('marker'))))).toBe(
      [
        `reviews:owed: 6 commits since ${short('marker')} (2026-11-01) owe a long loop: 6 code review, 1 unit-test review`,
        `${short('rename')} 2026-11-09 code       a source moved out of src | src 1`,
        `${short('roots')} 2026-11-08 code       a long subject a long subject a long subject a long subject a long subj… | asha 1, images/x 1, src/daemon/cloud 1, tsconfig.apps.json 1, vitest.config.mts 1`,
        `${short('main')} 2026-11-06 code       the package file | package.json 1`,
        `${short('side')} 2026-11-05 code       a tool on a side branch | tools 1`,
        `${short('unit')} 2026-11-04 code+unit  a unit test | tests/unit 1`,
        `${short('mixed')} 2026-11-03 code       code and docs | src 1`,
        '',
      ].join('\n'),
    );
  });

  it('labels a commit owing the unit-test review alone unit, and says one commit in the singular', () => {
    const owed = owedReviews(
      fx.git,
      record(full('mixed'), [
        { loop: 'code-review', commits: [full('unit')], date: '2026-11-20', result: 'converged', report: '.qa/a' },
        {
          loop: 'code-review',
          range: `${full('unit')}..${full('rename')}`,
          date: '2026-11-21',
          result: 'capped',
          report: '.qa/b',
        },
      ]),
    );
    expect(formatText(owed)).toBe(
      [
        `reviews:owed: 1 commit since ${short('mixed')} (2026-11-03) owes a long loop: 0 code review, 1 unit-test review`,
        `${short('unit')} 2026-11-04 unit       a unit test | tests/unit 1`,
        '',
      ].join('\n'),
    );
  });

  it('says so when nothing is owed', () => {
    expect(formatText(owedReviews(fx.git, record(full('rename'))))).toBe(
      `reviews:owed: no commit since ${short('rename')} (2026-11-09) owes a long loop\n`,
    );
  });
});

describe('parseRecord: sdlc/long-reviews.json', () => {
  const marker = { sha: 'abcdef1', reason: 'why' };
  const run = { loop: 'code-review', commits: ['abcdef1'], date: '2026-11-20', result: 'converged', report: '.qa/x' };
  const parse = (value: unknown): LongReviews => parseRecord(JSON.stringify(value));

  it('reads a marker and its runs, a debt id optional', () => {
    expect(parse({ marker, runs: [{ ...run, debt: 'D400' }] })).toEqual({ marker, runs: [{ ...run, debt: 'D400' }] });
    expect(parse({ marker, runs: [] })).toEqual({ marker, runs: [] });
  });

  it('refuses every malformed record, naming what is wrong', () => {
    const cases: [unknown, string][] = [
      [[], 'the record is not an object'],
      [{ marker, runs: [], extra: 1 }, 'the record has an unknown key "extra"'],
      [{ runs: [] }, 'the record has no marker'],
      [
        { marker: { sha: 'xyz', reason: 'r' }, runs: [] },
        'the marker\'s sha "xyz" is not 7 to 40 lowercase hex digits',
      ],
      [{ marker: { sha: 'abcdef1' }, runs: [] }, 'the marker has no reason'],
      [{ marker }, 'the record has no runs list'],
      [{ marker, runs: [{ ...run, loop: 'both' }] }, 'run 1: loop "both" is not code-review or unit-tests'],
      [{ marker, runs: [{ ...run, range: 'a..b' }] }, 'run 1: names both commits and a range'],
      [
        { marker, runs: [{ loop: 'code-review', date: '2026-11-20', result: 'converged', report: '.qa/x' }] },
        'run 1: names neither commits nor a range',
      ],
      [
        { marker, runs: [{ ...run, commits: [] }] },
        'run 1: commits is not a non-empty list of 7 to 40 lowercase hex digits',
      ],
      [
        { marker, runs: [{ ...run, commits: undefined, range: 'abcdef1...abcdef2' }] },
        'run 1: range "abcdef1...abcdef2" is not <sha>..<sha>',
      ],
      [{ marker, runs: [{ ...run, date: '20 Nov' }] }, 'run 1: date "20 Nov" is not YYYY-MM-DD'],
      [
        { marker, runs: [{ ...run, result: 'pass' }] },
        'run 1: result "pass" is not converged, capped or not converged',
      ],
      [{ marker, runs: [{ ...run, report: '' }] }, 'run 1: has no report path'],
      [{ marker, runs: [{ ...run, debt: 'd1' }] }, 'run 1: debt "d1" is not D<number>'],
      [{ marker, runs: [{ ...run, by: 'x' }] }, 'run 1: has an unknown key "by"'],
      [{ marker: { ...marker, by: 1 }, runs: [] }, 'the marker has an unknown key "by"'],
      [{ marker, runs: [7] }, 'run 1: is not an object'],
    ];
    for (const [value, message] of cases)
      expect(
        thrownBy(() => parse(value)),
        message,
      ).toStrictEqual(new RecordInvalid(message));
    // JSON.parse's own words for "{" differ between Node versions; the record's message carries them whole.
    const notJson = thrownBy(() => JSON.parse('{'));
    expect(notJson).toBeInstanceOf(SyntaxError);
    expect(thrownBy(() => parseRecord('{'))).toStrictEqual(
      new RecordInvalid(`the record is not JSON: ${(notJson as SyntaxError).message}`),
    );
  });

  it('reads the committed record', async () => {
    const { readFileSync } = await import('node:fs');
    const committed = parseRecord(
      readFileSync(join(import.meta.dirname, '..', '..', 'sdlc', 'long-reviews.json'), 'utf8'),
    );
    expect(committed.marker.sha).toBe('b4a94a9b41ff655ae06f9f27a3b1b0164ef3434b');
  });
});

describe('gitRunner: the bounded git the command runs', () => {
  const answer = (over: Partial<SpawnSyncReturns<string>>): SpawnSyncReturns<string> => ({
    pid: 1,
    output: [],
    stdout: 'out',
    stderr: '',
    status: 0,
    signal: null,
    ...over,
  });

  it('runs git in the root with the bound and returns its output', () => {
    const calls: unknown[] = [];
    const git = gitRunner('/repo', 5000, (file, args, options) => {
      calls.push([file, args, options]);
      return answer({});
    });
    expect(git(['log'])).toBe('out');
    expect(calls).toEqual([
      [
        'git',
        ['log'],
        { cwd: '/repo', encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 536_870_912 },
      ],
    ]);
  });

  it('throws on a timeout, a signal and a non-zero exit, naming the command', () => {
    const timedOut = Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });
    const late = thrownBy(() =>
      gitRunner('/repo', 5000, () => answer({ error: timedOut, status: null, signal: 'SIGKILL' }))(['log']),
    );
    expect(late).toStrictEqual(new Error('git log ran past its 5000 ms bound and was killed', { cause: timedOut }));
    expect(late instanceof Error ? late.cause : undefined).toBe(timedOut);
    expect(
      thrownBy(() => gitRunner('/repo', 5000, () => answer({ status: null, signal: 'SIGTERM' }))(['log'])),
    ).toStrictEqual(new Error('git log was killed by SIGTERM'));
    expect(
      thrownBy(() => gitRunner('/repo', 5000, () => answer({ status: 128, stderr: 'fatal: bad\n' }))(['log'])),
    ).toStrictEqual(new Error('git log exited 128: fatal: bad'));
  });

  it('throws on a spawn that failed other than by its bound, naming the command and keeping the cause', () => {
    const enoent = Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' });
    const git = gitRunner('/repo', 5000, () => answer({ error: enoent, status: null }));
    const thrown = thrownBy(() => git(['log']));
    expect(thrown).toStrictEqual(new Error('git log failed: spawnSync git ENOENT', { cause: enoent }));
    expect(thrown instanceof Error ? thrown.cause : undefined).toBe(enoent);
  });
});

describe("outputFailed: the command's standard output failing", () => {
  it('exits 0 when the reader closed the pipe (EPIPE), and throws any other error as it is', () => {
    const exits: number[] = [];
    const exit = (code: number): void => {
      exits.push(code);
    };
    outputFailed(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }), exit);
    expect(exits).toEqual([0]);
    const other = Object.assign(new Error('write EIO'), { code: 'EIO' });
    expect(
      thrownBy(() => {
        outputFailed(other, exit);
      }),
    ).toBe(other);
    expect(exits).toEqual([0]);
  });
});

describe('runCommand: the command line of `npm run reviews:owed`', () => {
  const owed = {
    marker: { sha: 'a'.repeat(40), short: 'aaaaaaaaa', date: '2026-11-01' },
    commits: [
      {
        sha: 'b'.repeat(40),
        short: 'bbbbbbbbb',
        date: '2026-11-02',
        subject: 'a change',
        paths: ['src/a.ts'],
        groups: [{ group: 'src', files: 1 }],
        loops: ['code' as const],
      },
    ],
  };
  /** The command over a fixed list: what it wrote to each stream, how often it asked for the list, and its exit. */
  const run = (args: readonly string[]): { out: string[]; err: string[]; asked: number; code: number } => {
    const seen = { out: [] as string[], err: [] as string[], asked: 0 };
    const code = runCommand(args, {
      owed: () => {
        seen.asked += 1;
        return owed;
      },
      out: (text) => seen.out.push(text),
      err: (text) => seen.err.push(text),
    });
    return { ...seen, code };
  };

  it('writes the text form with no argument, and exits 0', () => {
    expect(run([])).toEqual({ out: [formatText(owed)], err: [], asked: 1, code: 0 });
  });

  it('writes the list as indented JSON and a newline with --json, and exits 0', () => {
    expect(run(['--json'])).toEqual({ out: [`${JSON.stringify(owed, null, 2)}\n`], err: [], asked: 1, code: 0 });
  });

  it('refuses any other argument with exit 2, naming every unknown one, before the list is read', () => {
    expect(run(['--jsn', '--json', 'x'])).toEqual({
      out: [],
      err: ['reviews:owed: unknown argument --jsn x; the only one is --json'],
      asked: 0,
      code: 2,
    });
  });
});
