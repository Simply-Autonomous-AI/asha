// The delivery (docs/plans/coding-agent.md R24, A24; R25's daemon half, A25; R16's copy-out records): the host's real
// git under the full shape. An accepted, unflagged result on an unchanged folder fast-forwards the user's branch and
// nothing else; each broken check keeps the result outside the repository, every ref, object and file as it was, with
// its reason and the next step from R24's table, which the test then follows to bring the commits home. A fetch or
// merge once begun is never stopped; work before it is abandoned at its next step. The 20 newest results are kept.

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BASE_BUNDLE, RESULT_BUNDLE, TEAM_RUNS_FOLDER, type RepoOwner } from '../../src/daemon/repo/copy-in.js';
import { notAccepted, pruneResults, RESULTS_KEPT } from '../../src/daemon/repo/deliver.js';
import { CommandTimedOut } from '../../src/daemon/process/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  FLAGGED_SENTENCE,
  outcomeText,
  RECORD_ARCHIVE,
  reviewSentence,
  type CopyOutAnswer,
  type OpencodeEnd,
  type RepoRefusal,
} from '../../src/shared/repo.js';
import {
  appendConfig,
  bundleArchive,
  chunked,
  commitAll,
  copyOut,
  ended,
  gitCommand,
  makeRepo,
  mark,
  plainGit,
  resultBundle,
  sentinelFolder,
  sentinels,
  snapshot,
  startTask,
  statDirty,
  tarArchive,
  teamRecord,
  tempFolder,
  writeFiles,
  type TaskRig,
} from '../helpers/git-repos.js';
import { present } from '../../src/shared/assert-present.js';

const CASE_MS = 30_000;

/** A task on a repository holding `docs/a.md`, whose agent changed it and added `docs/b.md`. */
async function task(repoFiles: Readonly<Record<string, string>> = {}, userHome?: string): Promise<TaskRig> {
  const rig = await startTask(makeRepo({ 'docs/a.md': '# a\n', ...repoFiles }), userHome);
  writeFiles(rig.work, { 'docs/a.md': '# a, documented\n', 'docs/b.md': '# b\n' });
  commitAll(rig.work, 'the task');
  return rig;
}

const tipOf = (rig: TaskRig): string => plainGit(rig.work, ['rev-parse', 'HEAD']).trim();
const headOf = (repo: string): string => plainGit(repo, ['rev-parse', 'HEAD']).trim();

/** A kept answer's outcome, or a failure. */
function kept(answer: CopyOutAnswer | RepoRefusal): Extract<CopyOutAnswer['outcome'], { kind: 'kept' }> {
  if (!answer.ok || answer.outcome.kind !== 'kept') throw new Error(`not kept: ${JSON.stringify(answer)}`);
  return answer.outcome;
}

/** Runs the copy-out, expecting the result kept for `reason` with `next`, the folder as it was before. */
/** The outcome of the last expectKept, as the copy-out answered it. */
let lastKept: Extract<CopyOutAnswer['outcome'], { kind: 'kept' }> | undefined;

async function expectKept(
  rig: TaskRig,
  reason: string,
  next: (bundle: string) => string,
  extra: Parameters<typeof copyOut>[2] = {},
  objects = true,
): Promise<string> {
  const before = snapshot(rig.repo, { objects });
  const outcome = kept(await copyOut(rig, bundleArchive(resultBundle(rig)), extra));
  lastKept = outcome;
  const bundle = join(rig.task.dir, RESULT_BUNDLE);
  expect(outcome.reason).toBe(reason);
  expect(outcome.bundle).toBe(bundle);
  expect(outcome.nextStep).toBe(next(bundle));
  expect(snapshot(rig.repo, { objects })).toBe(before);
  expect(readdirSync(rig.task.dir)).toEqual([RESULT_BUNDLE]);
  expect(readdirSync(rig.tempRoot)).toEqual([]);
  expect(rig.logger.entries.at(-1)).toEqual({
    level: 'info',
    event: 'repo.kept_in_record',
    fields: { recipe: 'coding', delivery: 'd-1', reason, bundle },
  });
  return bundle;
}

/** The task's commits are on the user's branch: the tip is HEAD or an ancestor of it. */
function expectHome(rig: TaskRig, tip: string): void {
  plainGit(rig.repo, ['merge-base', '--is-ancestor', tip, 'HEAD']);
  expect(plainGit(rig.repo, ['show', 'HEAD:docs/b.md'])).toBe('# b\n');
}

const pull = (bundle: string): string => `git pull --ff-only ${bundle} main`;

describe('the fast-forward (R24)', () => {
  it(
    'moves the user branch to the tip of an accepted, unflagged result and creates no other ref',
    async () => {
      const rig = await task();
      const tip = tipOf(rig);
      const refs = plainGit(rig.repo, ['for-each-ref', '--format=%(refname)']);
      const answer = await copyOut(rig, bundleArchive(resultBundle(rig)));
      expect(answer).toEqual({ ok: true, outcome: { kind: 'fast-forwarded', base: rig.base, tip, commits: 1 } });
      expect(headOf(rig.repo)).toBe(tip);
      expect(plainGit(rig.repo, ['for-each-ref', '--format=%(refname)'])).toBe(refs);
      expect(plainGit(rig.repo, ['status', '--porcelain'])).toBe('');
      expect(readdirSync(rig.tempRoot)).toEqual([]);
      expect(existsSync(rig.task.dir)).toBe(false);
      expect(rig.logger.entries.slice(-2)).toEqual([
        {
          level: 'info',
          event: 'repo.copied_out',
          fields: { recipe: 'coding', delivery: 'd-1', tip, commits: 1, flagged: [] },
        },
        {
          level: 'info',
          event: 'repo.fast_forwarded',
          fields: { recipe: 'coding', delivery: 'd-1', base: rig.base, tip },
        },
      ]);
      if (answer.ok)
        expect(outcomeText(answer.outcome)).toBe(
          `Fast-forwarded the branch from ${rig.base} to ${tip} (1 commits).\n${reviewSentence(rig.base)}`,
        );
      expect(reviewSentence('abc')).toBe(
        'Review these commits before you run anything in the folder; `git reset --keep abc` undoes them.',
      );
      const fetches = rig.runner.calls.filter((c) => c.args.includes('protocol.file.allow=always'));
      expect(fetches.map((c) => gitCommand(c.args))).toEqual(['fetch', 'fetch', 'fetch']);
    },
    CASE_MS,
  );

  it(
    'keeps a result not accepted, and one with a flagged path listed first; the next step brings it home',
    async () => {
      const refused = await task();
      const bundle = await expectKept(refused, 'not accepted: opencode exited 1', pull, {
        request: { bundle: true, opencode: ended({ exit: 1 }) },
      });
      plainGit(refused.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
      expectHome(refused, tipOf(refused));
      const flagged = await startTask(makeRepo({ 'docs/a.md': '# a\n' }));
      writeFiles(flagged.work, { '.envrc': 'export X=1\n', 'docs/b.md': '# b\n' });
      commitAll(flagged.work, 'flagged');
      const flaggedBundle = await expectKept(flagged, 'a flagged path', pull);
      const answer = await copyOut(flagged, undefined).catch(() => undefined);
      expect(answer).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: no copy-in was made in this delivery',
        detail: '',
      });
      // The copy-out's own answer: the flagged path listed first, with R24's sentence.
      expect(outcomeText(present(lastKept, 'the kept outcome'))).toBe(
        [
          `${FLAGGED_SENTENCE}:`,
          '- .envrc: a path component beginning with "."',
          '',
          'Kept outside the repository: a flagged path.',
          `The result: ${flaggedBundle}`,
          `Next step: ${pull(flaggedBundle)}`,
        ].join('\n'),
      );
      plainGit(flagged.repo, ['pull', '-q', '--ff-only', flaggedBundle, 'main']);
      expectHome(flagged, tipOf(flagged));
    },
    CASE_MS,
  );

  it(
    'keeps a result when the branch moved on, or another branch is checked out',
    async () => {
      const moved = await task();
      writeFiles(moved.repo, { 'docs/c.md': '# c\n' });
      commitAll(moved.repo, 'meanwhile');
      const bundle = await expectKept(
        moved,
        'the branch has moved on since the task began',
        (b) => `git pull --no-rebase ${b} main, which merges`,
      );
      plainGit(moved.repo, ['pull', '-q', '--no-rebase', '--no-edit', bundle, 'main']);
      expectHome(moved, tipOf(moved));
      const switched = await task();
      plainGit(switched.repo, ['switch', '-q', '-c', 'other']);
      const other = await expectKept(
        switched,
        'another branch is checked out',
        (b) => `git switch main, then ${pull(b)}`,
      );
      plainGit(switched.repo, ['switch', '-q', 'main']);
      plainGit(switched.repo, ['pull', '-q', '--ff-only', other, 'main']);
      expectHome(switched, tipOf(switched));
    },
    CASE_MS,
  );

  it(
    'keeps a result for an untracked file added meanwhile, and for an ignored host file where the tip adds one',
    async () => {
      const untracked = await task();
      writeFileSync(join(untracked.repo, 'new.txt'), 'mine\n');
      const bundle = await expectKept(
        untracked,
        'changed or untracked files in the folder: new.txt',
        (b) => `commit or move away new.txt first; then ${pull(b)}`,
      );
      rmSync(join(untracked.repo, 'new.txt'));
      plainGit(untracked.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
      expectHome(untracked, tipOf(untracked));
      const ignored = await task({ '.gitignore': 'docs/b.md\n' });
      plainGit(ignored.work, ['add', '-f', 'docs/b.md']);
      plainGit(ignored.work, ['commit', '-q', '--amend', '--no-edit']);
      writeFileSync(join(ignored.repo, 'docs', 'b.md'), 'my own, ignored\n');
      const inTheWay = await expectKept(
        ignored,
        'a file where the task adds one: docs/b.md',
        (b) => `commit or move away docs/b.md first; then ${pull(b)}`,
      );
      rmSync(join(ignored.repo, 'docs', 'b.md'));
      plainGit(ignored.repo, ['pull', '-q', '--ff-only', inTheWay, 'main']);
      expect(headOf(ignored.repo)).toBe(tipOf(ignored));
    },
    CASE_MS,
  );

  it(
    "fast-forwards an accepted result running no filter, though the tree names one and the user's own git settings define it",
    async () => {
      const folder = sentinelFolder();
      const userHome = tempFolder('asha-user-');
      const driver = `[filter "x"]\n\tclean = ${mark(folder, 'clean')}\n\tsmudge = ${mark(folder, 'smudge')}\n`;
      writeFileSync(join(userHome, '.gitconfig'), driver);
      const rig = await task({ '.gitattributes': '*.md filter=x\n' }, userHome);
      const answer = await copyOut(rig, bundleArchive(resultBundle(rig)));
      expect(answer.ok && answer.outcome.kind).toBe('fast-forwarded');
      expect([headOf(rig.repo), sentinels(folder)]).toEqual([tipOf(rig), []]);
      // The control: the user's own git, with those settings, runs the filter on the same files.
      execFileSync('git', ['-C', rig.repo, 'checkout', '-q', 'HEAD~1', '--', 'docs/a.md'], {
        env: { ...process.env, HOME: userHome, GIT_CONFIG_NOSYSTEM: '1' },
        timeout: 30_000,
      });
      expect(sentinels(folder)).toContain('smudge');
    },
    CASE_MS,
  );

  it(
    'keeps a result when a filter is added to .git/config meanwhile, running nothing',
    async () => {
      const folder = sentinelFolder();
      const rig = await task({ '.gitattributes': '*.txt filter=x\n', 'a.txt': 'one\n' });
      appendConfig(rig.repo, `[filter "x"]\n\tclean = ${mark(folder, 'filter.x.clean')}\n`);
      statDirty(rig.repo, ['a.txt']);
      const bundle = await expectKept(
        rig,
        "a setting R11's check 8 refuses was added meanwhile: filter.x.clean",
        (b) => `remove the setting filter.x.clean first; then ${pull(b)}`,
      );
      expect(sentinels(folder)).toEqual([]);
      plainGit(rig.repo, ['config', '--unset', 'filter.x.clean']);
      plainGit(rig.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
      expectHome(rig, tipOf(rig));
    },
    CASE_MS,
  );

  it(
    'fast-forwards with an untracked .DS_Store ignored only by the user global ignore file',
    async () => {
      const user = tempFolder('asha-user-');
      writeFiles(user, { '.config/git/ignore': '.DS_Store\n' });
      const rig = await task({}, user);
      writeFileSync(join(rig.repo, '.DS_Store'), 'x');
      expect((await copyOut(rig, bundleArchive(resultBundle(rig)))).ok).toBe(true);
      expect(headOf(rig.repo)).toBe(tipOf(rig));
    },
    CASE_MS,
  );

  it(
    'keeps a result when the merge refuses, every ref and file as they were',
    async () => {
      const rig = await task();
      chmodSync(join(rig.repo, 'docs'), 0o555);
      try {
        const bundle = await expectKept(rig, 'the fast-forward failed', pull, {}, false);
        expect(headOf(rig.repo)).toBe(rig.base);
        // The fetched objects stay, referenced by nothing.
        expect(plainGit(rig.repo, ['cat-file', '-t', tipOf(rig)])).toBe('commit\n');
        expect(plainGit(rig.repo, ['rev-list', '--all'])).not.toContain(tipOf(rig));
        // The cause the user removes first: the folder git could not write.
        chmodSync(join(rig.repo, 'docs'), 0o755);
        plainGit(rig.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
        expectHome(rig, tipOf(rig));
      } finally {
        chmodSync(join(rig.repo, 'docs'), 0o755);
      }
    },
    CASE_MS,
  );

  it(
    'keeps a merge cut by its bound as interrupted, its ref unmoved and its index.lock named, not removed',
    async () => {
      const rig = await task();
      const lock = join(rig.repo, '.git', 'index.lock');
      rig.runner.stub = (args) => {
        if (gitCommand(args) !== 'merge') return undefined;
        // What a merge killed mid-write leaves: its lock, and a file it had written.
        writeFileSync(lock, '');
        writeFileSync(join(rig.repo, 'docs', 'b.md'), '# b\n');
        return Promise.reject(new CommandTimedOut('/usr/bin/env', args, 120_000));
      };
      const before = headOf(rig.repo);
      const outcome = kept(await copyOut(rig, bundleArchive(resultBundle(rig))));
      const bundle = join(rig.task.dir, RESULT_BUNDLE);
      expect(outcome.reason).toBe(`the fast-forward was interrupted (git left ${lock}, which asha does not remove)`);
      // The result is kept in the task's folder, and the answer names it.
      expect([outcome.bundle, existsSync(bundle)]).toEqual([bundle, true]);
      expect(outcome.nextStep).toBe(
        `git status, then git stash push --include-untracked to set the partly written files aside, losing nothing; then ${pull(bundle)}`,
      );
      expect(headOf(rig.repo)).toBe(before);
      expect(existsSync(lock)).toBe(true);
      // The step as written cannot run while the lock is there: git names it, and the user removes it first.
      rmSync(lock);
      plainGit(rig.repo, ['status']);
      plainGit(rig.repo, ['stash', 'push', '-q', '--include-untracked']);
      plainGit(rig.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
      expectHome(rig, tipOf(rig));
    },
    CASE_MS,
  );

  it(
    'waits for a fetch a stop came during, and abandons at its next step a stop during the checks',
    async () => {
      const during = await task();
      const stopFetch = new AbortController();
      let fetches = 0;
      during.runner.stub = (args) => {
        if (gitCommand(args) === 'fetch' && args.includes(during.repo) && (fetches += 1) === 1)
          stopFetch.abort(new Error('the daemon stopping'));
        return undefined;
      };
      const answer = await copyOut(during, bundleArchive(resultBundle(during)), { stop: stopFetch.signal });
      expect(answer).toEqual({
        ok: true,
        outcome: { kind: 'fast-forwarded', base: during.base, tip: tipOf(during), commits: 1 },
      });
      const checks = await task();
      const stopChecks = new AbortController();
      checks.runner.stub = (args) => {
        if (gitCommand(args) === 'rev-parse' && args.includes(checks.repo))
          stopChecks.abort(new Error('the daemon stopping'));
        return undefined;
      };
      const before = snapshot(checks.repo);
      expect(await copyOut(checks, bundleArchive(resultBundle(checks)), { stop: stopChecks.signal })).toEqual({
        ok: false,
        reason: 'the copy-out was abandoned: the daemon stopping',
        detail: '',
      });
      expect(snapshot(checks.repo)).toBe(before);
      expect(readdirSync(checks.task.dir)).toEqual([RESULT_BUNDLE]);
      expect(checks.logger.entries.at(-1)).toEqual({
        level: 'warn',
        event: 'repo.abandoned',
        fields: {
          recipe: 'coding',
          delivery: 'd-1',
          step: 'the re-check of checks 8 and 4',
          reason: 'the daemon stopping',
          deleted: [join(checks.task.dir, BASE_BUNDLE)],
          kept: [join(checks.task.dir, RESULT_BUNDLE)],
        },
      });
    },
    CASE_MS,
  );

  it(
    "keeps a checked result when the copy-out's bound passes in R24's re-checks, with the reason and the git pull (Answered 16)",
    async () => {
      const rig = await task();
      const deadline = new AbortController();
      // The bundle's own checks have passed; the bound passes at the folder's first re-check, before any fetch.
      rig.runner.stub = (args) => {
        if (gitCommand(args) === 'rev-parse' && args.includes(rig.repo))
          deadline.abort(new Error('the copy-out bound'));
        return undefined;
      };
      const bundle = await expectKept(rig, 'the copy-out ran past its bound', pull, { deadline: deadline.signal });
      expect(existsSync(bundle)).toBe(true);
      expect(rig.logger.entries.map((e) => [e.level, e.event, e.fields['reason']])).toEqual([
        ['info', 'repo.copied_in', undefined],
        ['info', 'repo.copied_out', undefined],
        ['info', 'repo.kept_in_record', 'the copy-out ran past its bound'],
      ]);
      // The folder's git calls, whole: its copy-in's, the bundle's checks, then one re-check, and no fetch.
      expect(rig.runner.calls.filter((c) => c.args.includes(rig.repo)).map((c) => gitCommand(c.args))).toEqual([
        '--version',
        'rev-parse',
        'rev-parse',
        'rev-parse',
        'rev-parse',
        'rev-parse',
        'config',
        'ls-tree',
        'rev-parse',
        'rev-parse',
        'check-attr',
        'status',
        'ls-files',
        'bundle',
        'log',
        'rev-parse',
        'rev-parse',
      ]);
      rig.runner.stub = undefined;
      plainGit(rig.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
      expectHome(rig, tipOf(rig));
    },
    CASE_MS,
  );

  it(
    'keeps the 20 newest results per recipe: the 21st removes the oldest',
    async () => {
      const rig = await task();
      const owner = join(rig.resultsRoot, 'coding');
      const old = Date.now() / 1000 - 1000;
      for (let i = 0; i < RESULTS_KEPT; i += 1) {
        const dir = join(owner, `old-${String(i).padStart(2, '0')}`);
        mkdirSync(dir);
        writeFileSync(join(dir, RESULT_BUNDLE), 'x');
        utimesSync(dir, old + i, old + i);
      }
      // A dead task's folder: a base.bundle no delivery in flight holds (a daemon killed after its copy-in).
      mkdirSync(join(owner, 'dead-1'));
      writeFileSync(join(owner, 'dead-1', BASE_BUNDLE), 'x');
      await expectKept(rig, 'not accepted: opencode ran past its bound', pull, {
        request: { bundle: true, opencode: ended({ exit: null, signal: 'SIGKILL', pastBound: true }) },
      });
      const left = readdirSync(owner).sort(byCodeUnit);
      expect(left).toHaveLength(RESULTS_KEPT);
      expect(left).not.toContain('old-00');
      expect(left).not.toContain('dead-1');
      expect(left).toContain('d-1');
      expect(RESULTS_KEPT).toBe(20);
      expect(await pruneResults(owner, () => false)).toEqual([]);
    },
    CASE_MS,
  );

  it("removes a dead task's folder whole, keeps a live one and counts neither among the 20", async () => {
    const owner = tempFolder('cafix-prune-');
    const old = Date.now() / 1000 - 1000;
    for (let i = 0; i <= RESULTS_KEPT; i += 1) {
      const dir = join(owner, `old-${String(i).padStart(2, '0')}`);
      mkdirSync(dir);
      writeFileSync(join(dir, RESULT_BUNDLE), 'x');
      utimesSync(dir, old + i, old + i);
    }
    for (const name of ['dead-1', 'live-1']) {
      mkdirSync(join(owner, name));
      writeFileSync(join(owner, name, BASE_BUNDLE), 'x');
      writeFileSync(join(owner, name, RESULT_BUNDLE), 'x');
    }
    const asked: string[] = [];
    const inFlight = (delivery: string): boolean => {
      asked.push(delivery);
      return delivery === 'live-1';
    };
    expect(await pruneResults(owner, inFlight)).toEqual([join(owner, 'dead-1'), join(owner, 'old-00')]);
    expect(asked.toSorted(byCodeUnit)).toEqual(['dead-1', 'live-1']);
    const left = readdirSync(owner).sort(byCodeUnit);
    expect(left).toHaveLength(RESULTS_KEPT + 1);
    expect([left.includes('dead-1'), left.includes('live-1'), left.includes('old-00')]).toEqual([false, true, false]);
    expect(readdirSync(join(owner, 'live-1')).sort(byCodeUnit)).toEqual([BASE_BUNDLE, RESULT_BUNDLE]);
  });
});

describe('what accepts a result (R25)', () => {
  it('accepts only exit 0 inside the bound', () => {
    expect(notAccepted(ended())).toBeUndefined();
    expect(notAccepted(ended({ exit: 1 }))).toBe('not accepted: opencode exited 1');
    expect(notAccepted(ended({ exit: null, signal: 'SIGTERM' }))).toBe('not accepted: opencode exited SIGTERM');
    for (const exit of [0, 1, null])
      expect(notAccepted(ended({ exit, signal: exit === null ? 'SIGKILL' : null, pastBound: true }))).toBe(
        'not accepted: opencode ran past its bound',
      );
  });

  it('fast-forwards only exit 0 inside the bound with the copy-out passed, and spawns no test command in any case', async () => {
    const exits: readonly { readonly exit: number | null; readonly signal: string | null }[] = [
      { exit: 0, signal: null },
      { exit: 1, signal: null },
      { exit: null, signal: 'SIGTERM' },
    ];
    for (const { exit, signal } of exits)
      for (const pastBound of [false, true])
        for (const passed of [true, false]) await acceptanceCase({ exit, signal, pastBound }, passed);
  }, 120_000);
});

/** Every git command a copy-in and a copy-out run: none is a test command of the repository's. */
const GIT_COMMANDS = [
  '--version',
  'rev-parse',
  'config',
  'ls-tree',
  'check-attr',
  'status',
  'ls-files',
  'bundle',
  'log',
  'rev-list',
  'cat-file',
  'init',
  'fetch',
  'count-objects',
  'merge-base',
  'diff',
  'merge',
];

/** One of A25's combinations: how opencode ended, and whether the copy-out passes. */
async function acceptanceCase(opencode: OpencodeEnd, passed: boolean): Promise<void> {
  const rig = await task();
  const archive = passed ? bundleArchive(resultBundle(rig)) : bundleArchive(Buffer.from('not a bundle\n\n'));
  const answer = await copyOut(rig, archive, { request: { bundle: true, opencode } });
  const accepted = notAccepted(opencode) === undefined && passed;
  if (accepted) expect(answer.ok && answer.outcome.kind).toBe('fast-forwarded');
  else if (passed) expect(kept(answer).reason).toBe(notAccepted(opencode));
  else
    expect(answer).toEqual({
      ok: false,
      reason: 'not accepted: copy-out refused: the bundle does not verify',
      detail: 'its first line is "not a bundle"',
    });
  if (!accepted) expect(headOf(rig.repo)).toBe(rig.base);
  expect(GIT_COMMANDS).toEqual(expect.arrayContaining([...new Set(rig.runner.commands())]));
  expect(rig.runner.calls.every((c) => c.command === '/usr/bin/env')).toBe(true);
}

/** A workspace team's run (coding-team R3, R7): its task's folder is `coding-team-runs/<run>/` under ASHA_HOME. */
const RUN = '0123456789abcdef';
const TEAM: RepoOwner = { kind: 'team', id: 'coding_team', run: RUN };
/** The director's record of a run with no install, its profile naming no file the team flags (R6, R21). */
const TEAM_RECORD = {
  'task.txt': 'Add notes.\n',
  'profile.json': JSON.stringify({
    rules: [],
    frozen: [],
    commands: {
      test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 1 } },
      install: null,
      lint: null,
      typecheck: null,
      coverage: null,
    },
  }),
  'install/manifest.json': '{"entries":[]}',
};

/** The team's task on a repository holding `docs/a.md`: its coder changed it and added `docs/b.md`. */
async function teamTask(): Promise<TaskRig> {
  const rig = await startTask(makeRepo({ 'docs/a.md': '# a\n' }), undefined, TEAM);
  writeFiles(rig.work, { 'docs/a.md': '# a, documented\n', 'docs/b.md': '# b\n' });
  commitAll(rig.work, 'coder: the task');
  return rig;
}

/** The director's copy-out (coding-team R5): its result line beside a good bundle, its record handed over by copyOut. */
async function teamCopyOut(rig: TaskRig, result: string): Promise<CopyOutAnswer | RepoRefusal> {
  const record = await teamRecord(TEAM_RECORD);
  return copyOut(rig, bundleArchive(resultBundle(rig)), {
    request: { bundle: true, result, record: RECORD_ARCHIVE },
    record: () => chunked(tarArchive([{ name: 'record.tar', type: '0', content: record }])),
  });
}

describe("the coding team's delivery (coding-team R7, R21, A7)", () => {
  it.each([
    'accepted: converged',
    'accepted: converged with 2 lows listed',
    'accepted: capped at round 3 with 1 mediums and 0 lows listed',
  ])(
    'fast-forwards the user branch to the tip of a result %s, keeping only the record',
    async (result) => {
      const rig = await teamTask();
      const tip = tipOf(rig);
      const refs = plainGit(rig.repo, ['for-each-ref', '--format=%(refname)']);
      const runDir = join(rig.place.ashaHome, TEAM_RUNS_FOLDER, RUN);
      expect(await teamCopyOut(rig, result)).toEqual({
        ok: true,
        outcome: { kind: 'fast-forwarded', base: rig.base, tip, commits: 1 },
        record: join(runDir, 'record'),
      });
      expect(headOf(rig.repo)).toBe(tip);
      expect(plainGit(rig.repo, ['for-each-ref', '--format=%(refname)'])).toBe(refs);
      expect(readdirSync(runDir)).toEqual(['record']);
      expect(rig.logger.entries.at(-1)).toEqual({
        level: 'info',
        event: 'repo.fast_forwarded',
        fields: { team: 'coding_team', run: RUN, delivery: 'd-1', base: rig.base, tip },
      });
    },
    CASE_MS,
  );

  it(
    "keeps a not accepted result with result.bundle in coding-team-runs/<run id>/ and the first row's next step, which brings it home",
    async () => {
      const rig = await teamTask();
      const before = snapshot(rig.repo);
      const runDir = join(rig.place.ashaHome, TEAM_RUNS_FOLDER, RUN);
      const bundle = join(runDir, RESULT_BUNDLE);
      const reason = 'not accepted: the coder did not make the tests pass in 5 sessions';
      expect(await teamCopyOut(rig, reason)).toEqual({
        ok: true,
        outcome: { kind: 'kept', reason, bundle, nextStep: pull(bundle), flagged: [] },
        record: join(runDir, 'record'),
      });
      expect(snapshot(rig.repo)).toBe(before);
      expect(readdirSync(runDir).sort(byCodeUnit)).toEqual(['record', RESULT_BUNDLE]);
      expect(rig.logger.entries.at(-1)).toEqual({
        level: 'info',
        event: 'repo.kept_in_record',
        fields: { team: 'coding_team', run: RUN, delivery: 'd-1', reason, bundle },
      });
      plainGit(rig.repo, ['pull', '-q', '--ff-only', bundle, 'main']);
      expectHome(rig, tipOf(rig));
    },
    CASE_MS,
  );

  it(
    'removes the oldest of 21 records holding no result.bundle at the copy-out, and never one holding it',
    async () => {
      const rig = await teamTask();
      const runs = join(rig.place.ashaHome, TEAM_RUNS_FOLDER);
      const old = (name: string, at: number, bundle = false): void => {
        mkdirSync(join(runs, name, 'record'), { recursive: true });
        if (bundle) writeFileSync(join(runs, name, RESULT_BUNDLE), 'b');
        utimesSync(join(runs, name), at, at);
      };
      // 20 earlier records without a bundle, and this run's own: 21; one older record holding a bundle.
      for (let i = 0; i < 20; i += 1) old(`old-${String(i).padStart(2, '0')}`, 1_000 + i);
      old('kept-bundle', 1, true);
      expect((await teamCopyOut(rig, 'accepted: converged')).ok).toBe(true);
      expect(readdirSync(runs).sort(byCodeUnit)).toEqual(
        [RUN, 'kept-bundle', ...Array.from({ length: 19 }, (_, i) => `old-${String(i + 1).padStart(2, '0')}`)].sort(
          byCodeUnit,
        ),
      );
      expect(readdirSync(join(runs, 'kept-bundle')).sort(byCodeUnit)).toEqual(['record', RESULT_BUNDLE]);
    },
    CASE_MS,
  );
});
