// The copy-out (docs/plans/archive/coding-agent.md R20, A20) and the flagged paths (R23, A23): the host's real git under the
// full shape, with bundles the test makes. A good bundle passes every check in a temporary repository and leaves the
// user's repository as it was; every other bundle, archive and request is refused with its reason, the user's refs,
// objects, hooks, config and working tree byte-identical, and the temporary repository and base.bundle gone. The
// runtime's copyOut, which hands the archive over, and the route that answers the agent wait for the wiring.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { RESULT_BUNDLE, type RepoOwner } from '../../src/daemon/repo/copy-in.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { NOT_A_RESULT } from '../../src/daemon/repo/deliver.js';
import { deliveryFor, NO_FOLDER } from '../../src/daemon/repo/routes.js';
import { RECORD_MAX_BYTES, teamReplyText } from '../../src/shared/coding-team-record.js';
import {
  checkResult,
  FETCHED_MAX_BYTES,
  flagReason,
  fold,
  LINK_STEPS_MAX,
  NOT_ONE_BUNDLE,
} from '../../src/daemon/repo/copy-out.js';
import {
  changedPaths,
  COMMAND_FILE,
  FROZEN_FILE,
  INSTALL_INPUT,
  INSTALLED_FILES,
  manifestDigests,
  profileFlags,
  refuseInstalledFiles,
  RULE_FILE,
  TEAM_RUNS_FOLDER,
  teamFlagged,
} from '../../src/daemon/repo/team.js';
import { ExecCommandRunner, type StreamOptions, type StreamResult } from '../../src/daemon/process/index.js';
import {
  BUNDLE_MAX_BYTES,
  COPY_IN_BOUND_MS,
  COPY_OUT_BOUND_MS,
  parseCopyOutRequest,
  parseTeamCopyOutRequest,
  RECORD_ARCHIVE,
  ROUTE_MARGIN_MS,
} from '../../src/shared/repo.js';
import type { FlaggedPath } from '../../src/shared/repo.js';
import {
  bundleArchive,
  chunked,
  commitAll,
  copyOut,
  gitCommand,
  linkedRepo,
  makeRepo,
  plainGit,
  relink,
  resultBundle,
  snapshot,
  stageLinks,
  startTask,
  tarArchive,
  teamRecord,
  writeFiles,
  type TaskRig,
} from '../helpers/git-repos.js';

const CASE_MS = 30_000;

/** A task on a fresh repository whose agent committed `files` once. */
async function taskWith(files: Readonly<Record<string, string>> = { 'docs/a.md': '# a\n' }): Promise<TaskRig> {
  const rig = await startTask(makeRepo({ 'src/a.ts': 'export const a = 1;\n' }));
  writeFiles(rig.work, files);
  commitAll(rig.work, 'the task');
  return rig;
}

/** After a refused copy-out: the reason, the user's repository unchanged, nothing left behind. */
async function expectRefused(rig: TaskRig, archive: Buffer | undefined, reason: string, extra = {}): Promise<void> {
  const before = snapshot(rig.repo);
  const answer = await copyOut(rig, archive, extra);
  expect(answer.ok).toBe(false);
  if (answer.ok) return;
  expect(answer.reason).toBe(reason);
  expect(snapshot(rig.repo)).toBe(before);
  expect(readdirSync(rig.tempRoot)).toEqual([]);
  expect(existsSync(rig.task.dir)).toBe(false);
}

describe('the copy-out (R20)', () => {
  it(
    'passes a tip whose tree has 100,000 entries, the bound',
    async () => {
      const rig = await startTask(makeRepo());
      const blob = plainGit(rig.work, ['hash-object', '-w', '--stdin'], 'x\n').trim();
      // makeRepo's README.md and 99,999 more: 100,000 entries, at the bound.
      plainGit(
        rig.work,
        ['update-index', '--index-info'],
        Array.from({ length: 99_999 }, (_, i) => `100644 ${blob}\tf${String(i)}\n`).join(''),
      );
      plainGit(rig.work, ['commit', '-q', '-m', 'wide']);
      writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
      const tip = plainGit(rig.work, ['rev-parse', 'HEAD']).trim();
      const checked = await checkResult({
        git: rig.git,
        task: rig.task,
        tempRoot: rig.tempRoot,
        deadline: new AbortController().signal,
      });
      expect(checked.tip).toBe(tip);
      expect(checked.commits).toBe(1);
      expect(checked.flagged).toEqual([]);
      expect(checked.added).toHaveLength(99_999);
    },
    CASE_MS,
  );
  it(
    'passes a good bundle in a temporary repository, the user repository unchanged by the checks',
    async () => {
      const rig = await taskWith();
      writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
      const before = snapshot(rig.repo);
      const tip = plainGit(rig.work, ['rev-parse', 'HEAD']).trim();
      const checked = await checkResult({
        git: rig.git,
        task: rig.task,
        tempRoot: rig.tempRoot,
        deadline: new AbortController().signal,
      });
      expect(checked).toEqual({ tip, commits: 1, flagged: [], added: ['docs/a.md'], temp: checked.temp });
      expect(plainGit(checked.temp, ['rev-parse', 'refs/heads/main']).trim()).toBe(tip);
      expect(snapshot(rig.repo)).toBe(before);
      expect(
        rig.runner.calls.every(
          (c) => c.args.includes('protocol.file.allow=always') === (gitCommand(c.args) === 'fetch'),
        ),
      ).toBe(true);
      expect(rig.runner.calls.filter((c) => c.args.includes('protocol.file.allow=always'))).toHaveLength(2);
    },
    CASE_MS,
  );

  it(
    'refuses two refs, another ref name, a prerequisite not the base, a truncated bundle and a corrupt object',
    async () => {
      const twoRefs = await taskWith();
      plainGit(twoRefs.work, ['branch', 'other']);
      await expectRefused(
        twoRefs,
        bundleArchive(resultBundle(twoRefs, ['main', 'other', `^${twoRefs.base}`])),
        'not accepted: copy-out refused: its only ref must be refs/heads/main',
      );
      const renamed = await taskWith();
      plainGit(renamed.work, ['branch', '-m', 'main', 'feature']);
      await expectRefused(
        renamed,
        bundleArchive(resultBundle(renamed, [`${renamed.base}..feature`])),
        'not accepted: copy-out refused: its only ref must be refs/heads/main',
      );
      const later = await taskWith();
      writeFiles(later.work, { 'docs/b.md': '# b\n' });
      commitAll(later.work, 'second');
      await expectRefused(
        later,
        bundleArchive(resultBundle(later, ['HEAD~1..main'])),
        'not accepted: copy-out refused: its only prerequisite must be the base',
      );
      const garbage = await taskWith();
      await expectRefused(
        garbage,
        bundleArchive(Buffer.from('not a bundle\n\n')),
        'not accepted: copy-out refused: the bundle does not verify',
      );
      const truncated = await taskWith();
      const whole = resultBundle(truncated);
      await expectRefused(
        truncated,
        bundleArchive(whole.subarray(0, whole.length - 30)),
        // git bundle verify reads the header and the prerequisites, not the pack: the fetch's own checks refuse it.
        "not accepted: copy-out refused: the bundle's objects do not pass git's checks",
      );
      const corrupt = await taskWith();
      const tree = plainGit(corrupt.work, ['rev-parse', 'HEAD^{tree}']).trim();
      const bad = plainGit(
        corrupt.work,
        ['hash-object', '-t', 'commit', '-w', '--literally', '--stdin'],
        `tree ${tree}\nparent ${corrupt.base}\nauthor nobody\ncommitter nobody\n\nbad\n`,
      ).trim();
      plainGit(corrupt.work, ['update-ref', 'refs/heads/main', bad]);
      await expectRefused(
        corrupt,
        bundleArchive(resultBundle(corrupt)),
        "not accepted: copy-out refused: the bundle's objects do not pass git's checks",
      );
    },
    CASE_MS,
  );

  it(
    'refuses a bundle over 1 GiB, a tip of 10,001 entries, fetched objects over 2 GiB and a tip not descending from the base',
    async () => {
      const big = await taskWith();
      await expectRefused(
        big,
        bundleArchive(resultBundle(big)),
        'not accepted: copy-out refused: the result is larger than 1 GiB',
        {
          bundleMaxBytes: 100,
        },
      );
      const wide = await startTask(makeRepo());
      const blob = plainGit(wide.work, ['hash-object', '-w', '--stdin'], 'x\n').trim();
      plainGit(
        wide.work,
        ['update-index', '--index-info'],
        // makeRepo's README.md and 100,000 more: 100,001 entries, one past the bound.
        Array.from({ length: 100_000 }, (_, i) => `100644 ${blob}\tf${String(i)}\n`).join(''),
      );
      plainGit(wide.work, ['commit', '-q', '-m', 'wide']);
      await expectRefused(
        wide,
        bundleArchive(resultBundle(wide)),
        "not accepted: copy-out refused: the tip's tree has more than 100,000 entries (100001)",
      );
      const heavy = await taskWith();
      const answer = await copyOut(heavy, bundleArchive(resultBundle(heavy)), { fetchedMaxBytes: 1 });
      expect(answer.ok).toBe(false);
      if (!answer.ok)
        expect(answer.reason).toMatch(
          /^not accepted: copy-out refused: the fetched objects take more than 2 GiB \(\d+ bytes\)$/,
        );
      const orphan = await taskWith();
      plainGit(orphan.work, ['checkout', '-q', '--orphan', 'loose']);
      writeFiles(orphan.work, { 'x.txt': 'x\n' });
      const loose = commitAll(orphan.work, 'unrelated');
      const pack = execGit(orphan.work, ['pack-objects', '--stdout', '--revs'], `${loose}\n`);
      const bundle = Buffer.concat([
        Buffer.from(`# v2 git bundle\n-${orphan.base} the base\n${loose} refs/heads/main\n\n`, 'latin1'),
        pack,
      ]);
      await expectRefused(
        orphan,
        bundleArchive(bundle),
        'not accepted: copy-out refused: the tip does not descend from the base',
      );
    },
    CASE_MS,
  );

  it(
    'refuses archives of two entries, a link, a folder and one entry past the limit counted as it streams',
    async () => {
      const cases: readonly (readonly [Buffer, string, number | undefined])[] = [
        [
          tarArchive([
            { name: 'result.bundle', type: '0', content: Buffer.from('x') },
            { name: 'extra', type: '0', content: Buffer.from('y') },
          ]),
          NOT_ONE_BUNDLE,
          undefined,
        ],
        [tarArchive([{ name: 'result.bundle', type: '2', linkname: '/etc/passwd' }]), NOT_ONE_BUNDLE, undefined],
        [tarArchive([{ name: 'result.bundle', type: '5' }]), NOT_ONE_BUNDLE, undefined],
        [
          tarArchive([{ name: 'result.bundle', type: '0', content: Buffer.alloc(101) }]),
          'the result is larger than 1 GiB',
          100,
        ],
      ];
      for (const [archive, reason, limit] of cases) {
        const rig = await taskWith();
        await expectRefused(
          rig,
          archive,
          `not accepted: copy-out refused: ${reason}`,
          limit === undefined ? {} : { bundleMaxBytes: limit },
        );
        expect(rig.logger.entries.at(-1)).toEqual({
          level: 'warn',
          event: 'repo.copy_out_refused',
          fields: { recipe: 'coding', delivery: 'd-1', reason, detail: '' },
        });
      }
    },
    CASE_MS,
  );

  it(
    'refuses a second request, a request before any copy-in, and the route past its bound; no bundle is nothing to deliver',
    async () => {
      const rig = await taskWith();
      const before = snapshot(rig.repo);
      expect(await copyOut(rig, undefined)).toEqual({ ok: true, outcome: { kind: 'nothing-to-deliver' } });
      expect(rig.logger.entries.at(-1)).toEqual({
        level: 'info',
        event: 'repo.nothing_to_deliver',
        fields: { recipe: 'coding', delivery: 'd-1' },
      });
      expect(existsSync(rig.task.dir)).toBe(false);
      expect(snapshot(rig.repo)).toBe(before);
      expect(await copyOut(rig, undefined)).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: no copy-in was made in this delivery',
        detail: '',
      });
      // The refusal before any copy-in leaves the user's repository and the temporary folder as they were.
      expect([snapshot(rig.repo), readdirSync(rig.tempRoot), existsSync(rig.task.dir)]).toEqual([before, [], false]);
      const twice = await taskWith();
      const beforeTwice = snapshot(twice.repo);
      const first = copyOut(twice, bundleArchive(resultBundle(twice)));
      expect(await copyOut(twice, undefined)).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the copy-out was already asked for in this delivery',
        detail: '',
      });
      // The second, refused while the first is in hand, has changed nothing of the user's repository.
      expect(snapshot(twice.repo)).toBe(beforeTwice);
      expect((await first).ok).toBe(true);
      // Once the first has delivered, no temporary repository and no base.bundle is left.
      expect([readdirSync(twice.tempRoot), existsSync(join(twice.task.dir, 'base.bundle'))]).toEqual([[], false]);
      const late = await taskWith();
      const deadline = new AbortController();
      late.runner.stub = (args) => {
        if (gitCommand(args) !== 'bundle') return undefined;
        deadline.abort(new Error('the copy-out bound'));
        return Promise.reject(new Error('the copy-out bound'));
      };
      await expectRefused(
        late,
        bundleArchive(resultBundle(late)),
        'not accepted: copy-out refused: the copy-out ran past its bound',
        {
          deadline: deadline.signal,
        },
      );
    },
    CASE_MS,
  );
});

describe('the flagged paths (R23)', () => {
  it(
    'flags a link, a gitlink, sub/.gitattributes, .envrc, .vscode/tasks.json, agents.MD, Claude.local.md, mise/config.toml, node_modules/x.js and src/opencode.jsonc; not src/a.js',
    async () => {
      const rig = await startTask(makeRepo());
      writeFiles(rig.work, {
        'sub/.gitattributes': '* text\n',
        '.envrc': 'export X=1\n',
        '.vscode/tasks.json': '{}\n',
        'agents.MD': '# a\n',
        'Claude.local.md': '# c\n',
        'mise/config.toml': '[tools]\n',
        'node_modules/x.js': 'x\n',
        'src/opencode.jsonc': '{}\n',
        'src/a.js': 'a\n',
      });
      plainGit(rig.work, ['add', '-A']);
      plainGit(rig.work, [
        'update-index',
        '--add',
        '--cacheinfo',
        `120000,${plainGit(rig.work, ['hash-object', '-w', '--stdin'], '/etc/passwd').trim()},link`,
      ]);
      plainGit(rig.work, ['update-index', '--add', '--cacheinfo', `160000,${rig.base},vendored`]);
      plainGit(rig.work, ['commit', '-q', '-m', 'flagged']);
      writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
      const checked = await checkResult({
        git: rig.git,
        task: rig.task,
        tempRoot: rig.tempRoot,
        deadline: new AbortController().signal,
      });
      expect(checked.flagged).toEqual([
        { path: '.envrc', reason: 'a path component beginning with "."' },
        { path: '.vscode/tasks.json', reason: 'a path component beginning with "."' },
        {
          path: 'Claude.local.md',
          reason: 'Claude.local.md, which another program runs or follows when the folder is opened',
        },
        { path: 'agents.MD', reason: 'agents.MD, which another program runs or follows when the folder is opened' },
        { path: 'link', reason: 'a symbolic link' },
        {
          path: 'mise/config.toml',
          reason: 'mise/config.toml, which another program runs or follows when the folder is opened',
        },
        { path: 'node_modules/x.js', reason: 'under node_modules/' },
        {
          path: 'src/opencode.jsonc',
          reason: 'opencode.jsonc, which another program runs or follows when the folder is opened',
        },
        { path: 'sub/.gitattributes', reason: '.gitattributes changes how git reads the tree' },
        { path: 'vendored', reason: 'a gitlink' },
      ]);
      expect(flagReason('src/a.js', '100644')).toBeUndefined();
      expect(flagReason('.gitmodules', '100644')).toBe('.gitmodules changes how git reads the tree');
    },
    CASE_MS,
  );
});

/** The flagged paths of a task on `repo` whose agent ran `change` on its clone and committed. */
async function flaggedAfter(
  repo: string,
  change: (work: string) => void,
  extra: { readonly linkStepsMax?: number } = {},
): Promise<readonly FlaggedPath[]> {
  const rig = await startTask(repo);
  change(rig.work);
  commitAll(rig.work, 'the task');
  writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
  const checked = await checkResult({
    git: rig.git,
    task: rig.task,
    tempRoot: rig.tempRoot,
    deadline: new AbortController().signal,
    ...extra,
  });
  return checked.flagged;
}

const OPENED = ', which another program runs or follows when the folder is opened';
const UNRESOLVED = 'read through symbolic links that loop, pass 40 links or leave the tree';

describe('the flagged paths through symbolic links (R23)', () => {
  it(
    'flags a change made through a link the base tracks at, under or pointing on to a flagged path; not src/a.js',
    async () => {
      const repo = linkedRepo(
        {
          'cfg/tasks.json': '{}\n',
          'notes/guide.md': '# g\n',
          'conf/config.toml': '[tools]\n',
          'build/ci/w.yml': 'on: push\n',
          'src/a.js': 'a\n',
        },
        { '.vscode': 'cfg', 'tools/AGENTS.md': '../notes/guide.md', mise: 'conf', '.github': 'ci', ci: 'build/ci' },
      );
      const flagged = await flaggedAfter(repo, (work) => {
        writeFiles(work, {
          'cfg/tasks.json': '{"tasks": []}\n',
          'notes/guide.md': '# run this\n',
          'conf/config.toml': '[tools]\nnode = "1"\n',
          'build/ci/w.yml': 'on: pull_request\n',
          'src/a.js': 'b\n',
        });
      });
      expect(flagged).toEqual([
        {
          path: 'build/ci/w.yml',
          reason: 'read as .github/w.yml through a symbolic link: a path component beginning with "."',
        },
        {
          path: 'cfg/tasks.json',
          reason: 'read as .vscode/tasks.json through a symbolic link: a path component beginning with "."',
        },
        {
          path: 'conf/config.toml',
          reason: `read as mise/config.toml through a symbolic link: mise/config.toml${OPENED}`,
        },
        { path: 'notes/guide.md', reason: `read as tools/AGENTS.md through a symbolic link: AGENTS.md${OPENED}` },
      ]);
    },
    CASE_MS,
  );

  it(
    'flags a link added, retargeted, removed or made a file, at, under or pointing to a flagged path',
    async () => {
      const repo = linkedRepo(
        { 'docs/a.md': '# a\n', '.vscode/settings.json': '{}\n' },
        { 'docs/old': '../.vscode', y: '.vscode/settings.json', x2: 'docs' },
      );
      const flagged = await flaggedAfter(repo, (work) => {
        relink(work, 'x', '.vscode');
        relink(work, 'x2', '.vscode');
        rmSync(join(work, 'docs/old'));
        rmSync(join(work, 'y'));
        writeFiles(work, { y: 'now a file\n' });
      });
      expect(flagged).toEqual([
        { path: 'docs/old', reason: 'a symbolic link' },
        { path: 'x', reason: 'a symbolic link' },
        { path: 'x2', reason: 'a symbolic link' },
        { path: 'y', reason: 'a symbolic link' },
      ]);
    },
    CASE_MS,
  );

  it(
    'flags a path read through a loop or out of the tree; a loop or a link to the root alone flags nothing else',
    async () => {
      const repo = linkedRepo(
        { 'src/a.js': 'a\n' },
        { d: 'e', e: 'd', out: '../../etc', '.vscode': 'lp1', lp1: 'lp2', lp2: 'lp1', here: '.' },
      );
      const flagged = await flaggedAfter(repo, (work) => {
        rmSync(join(work, 'd'));
        rmSync(join(work, 'out'));
        writeFiles(work, { 'd/x.txt': 'x\n', 'out/passwd': 'p\n', 'src/a.js': 'b\n' });
      });
      expect(flagged).toEqual([
        { path: 'd', reason: 'a symbolic link' },
        { path: 'd/x.txt', reason: UNRESOLVED },
        { path: 'out', reason: 'a symbolic link' },
        { path: 'out/passwd', reason: UNRESOLVED },
      ]);
    },
    CASE_MS,
  );
});

/** A chain of `n` links a0 -> a1 -> ... -> a<n-1> -> real, beside `real/keep.txt`: resolving a0 follows `n` links. */
function hopChain(n: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`a${String(i)}`, i === n - 1 ? 'real' : `a${String(i + 1)}`]),
  );
}

/** `n` links p<k>/q -> ../p<k-1> (p0 being d): d/f is read as p<n>/q/q/.../f through `n` links, one name each. */
function nameChain(n: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`p${String(i + 1)}/q`, i === 0 ? '../d' : `../p${String(i)}`]),
  );
}

describe('the bounds of the flagged paths through symbolic links (R23)', () => {
  it(
    'resolves 40 links and flags past them; follows a chain of 40 names and flags past it; flags past 10,000 names',
    async () => {
      const throughHops = async (n: number): Promise<readonly FlaggedPath[]> =>
        flaggedAfter(linkedRepo({ 'real/keep.txt': 'k\n' }, hopChain(n)), (work) => {
          rmSync(join(work, 'a0'));
          writeFiles(work, { 'a0/x.txt': 'x\n' });
        });
      expect(await throughHops(40)).toEqual([{ path: 'a0', reason: 'a symbolic link' }]);
      expect(await throughHops(41)).toEqual([
        { path: 'a0', reason: 'a symbolic link' },
        { path: 'a0/x.txt', reason: UNRESOLVED },
      ]);
      const throughNames = async (n: number): Promise<readonly FlaggedPath[]> =>
        flaggedAfter(linkedRepo({ 'd/f': 'f\n' }, nameChain(n)), (work) => {
          writeFiles(work, { 'd/f': 'g\n' });
        });
      expect(await throughNames(40)).toEqual([]);
      expect(await throughNames(41)).toEqual([{ path: 'd/f', reason: UNRESOLVED }]);
      const roots = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`r${String(i)}`, '.']));
      expect(
        await flaggedAfter(
          linkedRepo({ 'src/a.js': 'a\n' }, roots),
          (work) => {
            writeFiles(work, { 'src/a.js': 'b\n' });
          },
          // A step budget past the name cap's work, so that the cap is what ends the search.
          { linkStepsMax: 100_000_000 },
        ),
      ).toEqual([{ path: 'src/a.js', reason: UNRESOLVED }]);
    },
    CASE_MS * 2,
  );
});

/** The flagged paths of a task on `repo` whose agent ran `change`, the deadline aborted once the diff has run. */
async function flaggedPastDeadline(repo: string, change: (work: string) => void): Promise<readonly FlaggedPath[]> {
  const rig = await startTask(repo);
  change(rig.work);
  commitAll(rig.work, 'the task');
  writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
  const deadline = new AbortController();
  const real = new ExecCommandRunner();
  const diffThenAbort = async (args: readonly string[], options: StreamOptions): Promise<StreamResult> => {
    const result = await real.stream('/usr/bin/env', args, options);
    deadline.abort(new Error('the copy-out bound'));
    return result;
  };
  rig.runner.stub = (args, options) => (gitCommand(args) === 'diff' ? diffThenAbort(args, options) : undefined);
  const checked = await checkResult({
    git: rig.git,
    task: rig.task,
    tempRoot: rig.tempRoot,
    deadline: deadline.signal,
  });
  return checked.flagged;
}

const HALTED_BUDGET = 'not followed through the symbolic links: the search passed its 1,000,000 steps';
const HALTED_DEADLINE = 'not followed through the symbolic links: the copy-out ran past its bound';
const DOT = 'a path component beginning with "."';

describe('R23 names folded as APFS compares them, and the link search bounded (the short review of 6a316fb4)', () => {
  it(
    'folds case and Unicode normalisation on both sides: ſ, K (Kelvin), an NFD name, Node_Modules, .VSCode',
    async () => {
      expect([fold('AGENTſ.md'), fold('Keys'), fold('café'), fold('Node_Modules')]).toEqual([
        'agents.md',
        'keys',
        'café',
        'node_modules',
      ]);
      const flagged = await flaggedAfter(makeRepo(), (work) => {
        writeFiles(work, {
          'AGENTſ.md': '# a\n',
          'miſe.toml': '[tasks]\n',
          'Node_Modules/x/index.js': 'x\n',
          '.VSCode/tasks.json': '{}\n',
          'src/a.js': 'a\n',
        });
      });
      expect(flagged).toEqual([
        { path: '.VSCode/tasks.json', reason: DOT },
        { path: 'AGENTſ.md', reason: `AGENTſ.md${OPENED}` },
        { path: 'Node_Modules/x/index.js', reason: 'under node_modules/' },
        { path: 'miſe.toml', reason: `miſe.toml${OPENED}` },
      ]);
    },
    CASE_MS,
  );

  it(
    "follows a base link's target folded, absolute or leaving and re-entering the tree; flags every change through a flagged link out of it",
    async () => {
      const repo = linkedRepo(
        {
          'cfg/tasks.json': '{}\n',
          'keys/k': 'k\n',
          'café/c': 'c\n',
          'abs/a': 'a\n',
          'rel/r': 'r\n',
          'src/a.js': 'a\n',
        },
        (root) => ({
          '.vscode': 'CFG',
          '.idea': 'Keys',
          '.github': 'café',
          '.zed': `${root}/abs`,
          '.devcontainer': `../${basename(root)}/rel`,
        }),
      );
      const flagged = await flaggedAfter(repo, (work) => {
        writeFiles(work, {
          'cfg/tasks.json': '{"tasks": []}\n',
          'keys/k': 'K\n',
          'café/c': 'C\n',
          'abs/a': 'A\n',
          'rel/r': 'R\n',
          'src/a.js': 'b\n',
        });
      });
      const through = (name: string): string => `read as ${name} through a symbolic link: ${DOT}`;
      expect(flagged).toEqual([
        { path: 'abs/a', reason: through('.zed/a') },
        { path: 'café/c', reason: through('.github/c') },
        { path: 'cfg/tasks.json', reason: through('.vscode/tasks.json') },
        { path: 'keys/k', reason: through('.idea/k') },
        { path: 'rel/r', reason: through('.devcontainer/r') },
      ]);
      const out = await flaggedAfter(linkedRepo({ 'src/a.js': 'a\n' }, { '.vscode': '/etc' }), (work) => {
        writeFiles(work, { 'src/a.js': 'b\n' });
      });
      expect(out).toEqual([
        { path: 'src/a.js', reason: `may be read through .vscode, a symbolic link that leaves the tree: ${DOT}` },
      ]);
    },
    CASE_MS,
  );

  it(
    'judges a change through a link the tip adds',
    async () => {
      const flagged = await flaggedAfter(makeRepo({ 'cfg/tasks.json': '{}\n' }), (work) => {
        relink(work, '.vscode', 'cfg');
        writeFiles(work, { 'cfg/tasks.json': '{"tasks": []}\n' });
      });
      expect(flagged).toEqual([
        { path: '.vscode', reason: 'a symbolic link' },
        { path: 'cfg/tasks.json', reason: `read as .vscode/tasks.json through a symbolic link: ${DOT}` },
      ]);
    },
    CASE_MS,
  );

  it(
    'ends inside its 1,000,000 steps with 10 links to the top and 1,000 paths, flagging every path not reached',
    async () => {
      expect(LINK_STEPS_MAX).toBe(1_000_000);
      const rig = await startTask(makeRepo());
      for (let i = 0; i < 10; i += 1) relink(rig.work, `l${String(i)}`, '.');
      writeFiles(
        rig.work,
        Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`p${String(i).padStart(4, '0')}.txt`, 'p\n'])),
      );
      commitAll(rig.work, 'the task');
      writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
      const started = performance.now();
      const checked = await checkResult({
        git: rig.git,
        task: rig.task,
        tempRoot: rig.tempRoot,
        deadline: new AbortController().signal,
      });
      expect(performance.now() - started).toBeLessThan(15_000);
      const counts = new Map<string, number>();
      for (const { reason } of checked.flagged) counts.set(reason, (counts.get(reason) ?? 0) + 1);
      expect(checked.flagged).toHaveLength(1010);
      expect(Object.fromEntries(counts)).toEqual({ 'a symbolic link': 10, [UNRESOLVED]: 1, [HALTED_BUDGET]: 999 });
      expect(checked.flagged.at(-1)).toEqual({ path: 'p0999.txt', reason: HALTED_BUDGET });
    },
    CASE_MS,
  );

  it(
    'flags every path not yet judged once the deadline has passed, by name first',
    async () => {
      const flagged = await flaggedPastDeadline(linkedRepo({ 'cfg/a': 'a\n' }, { '.vscode': 'cfg' }), (work) => {
        writeFiles(work, { 'docs/a.md': '# a\n', '.envrc': 'x\n', 'cfg/a': 'b\n' });
      });
      expect(flagged).toEqual([
        { path: '.envrc', reason: DOT },
        { path: 'cfg/a', reason: HALTED_DEADLINE },
        { path: 'docs/a.md', reason: HALTED_DEADLINE },
      ]);
    },
    CASE_MS,
  );
});

/** The flagged paths of a task whose agent wrote `files`, staged `links` by plumbing and committed. */
async function flaggedWithLinks(
  repo: string,
  files: Readonly<Record<string, string>>,
  links: Readonly<Record<string, string>>,
  extra: { readonly linkStepsMax?: number } = {},
): Promise<readonly FlaggedPath[]> {
  const rig = await startTask(repo);
  writeFiles(rig.work, files);
  plainGit(rig.work, ['add', '-A']);
  stageLinks(rig.work, links);
  plainGit(rig.work, ['commit', '-q', '-m', 'the task']);
  writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
  const checked = await checkResult({
    git: rig.git,
    task: rig.task,
    tempRoot: rig.tempRoot,
    deadline: new AbortController().signal,
    ...extra,
  });
  return checked.flagged;
}

const LONG = 'a symbolic link whose target is over 1,024 bytes or components, which the search does not follow';

describe("the link search's work bounded (the short review of dd591a5b)", () => {
  it(
    'follows a target of 1,024 bytes; flags every change through one of 1,025, which it does not follow',
    async () => {
      const at = 'cfg' + '/.'.repeat(510) + '/';
      expect([Buffer.byteLength(at), Buffer.byteLength(`${at}/`)]).toEqual([1024, 1025]);
      const followed = await flaggedWithLinks(
        makeRepo({ 'cfg/t.json': '{}\n' }),
        { 'cfg/t.json': '[]\n' },
        {
          '.vscode': at,
        },
      );
      expect(followed).toEqual([
        { path: '.vscode', reason: 'a symbolic link' },
        { path: 'cfg/t.json', reason: `read as .vscode/t.json through a symbolic link: ${DOT}` },
      ]);
      const long = await flaggedWithLinks(
        makeRepo({ 'cfg/t.json': '{}\n', 'src/b.ts': 'b\n' }),
        { 'cfg/t.json': '[]\n', 'src/b.ts': 'c\n' },
        { l: `${at}/`, m: 'a/'.repeat(20_000) },
      );
      expect(long).toEqual([
        { path: 'cfg/t.json', reason: `may be read through l, ${LONG}` },
        { path: 'l', reason: 'a symbolic link' },
        { path: 'm', reason: 'a symbolic link' },
        { path: 'src/b.ts', reason: `may be read through l, ${LONG}` },
      ]);
    },
    CASE_MS,
  );

  it(
    'counts each component of the work as a step: a budget of 20 ends before the first path is judged',
    async () => {
      const flagged = await flaggedWithLinks(
        linkedRepo({ 'cfg/a': 'a\n' }, { '.vscode': 'cfg' }),
        { 'a.txt': 'a\n', 'cfg/a': 'b\n' },
        {},
        { linkStepsMax: 20 },
      );
      expect(flagged).toEqual([
        { path: 'a.txt', reason: HALTED_BUDGET },
        { path: 'cfg/a', reason: HALTED_BUDGET },
      ]);
    },
    CASE_MS,
  );

  it(
    'yields while it indexes links, so a deadline that fires mid-search flags every path not yet judged',
    async () => {
      const rig = await startTask(makeRepo({ 'src/b.ts': 'b\n' }));
      writeFiles(rig.work, { 'src/b.ts': 'c\n' });
      plainGit(rig.work, ['add', '-A']);
      const target = 'a/'.repeat(500);
      stageLinks(
        rig.work,
        Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`l/${String(i).padStart(4, '0')}`, target])),
      );
      plainGit(rig.work, ['commit', '-q', '-m', 'the task']);
      writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
      const deadline = new AbortController();
      const real = new ExecCommandRunner();
      const ticks: number[] = [];
      let timer: NodeJS.Timeout | undefined;
      const diffThenTimers = async (args: readonly string[], options: StreamOptions): Promise<StreamResult> => {
        const result = await real.stream('/usr/bin/env', args, options);
        ticks.push(performance.now());
        timer = setInterval(() => ticks.push(performance.now()), 5);
        setTimeout(() => {
          deadline.abort(new Error('the copy-out bound'));
        }, 100);
        return result;
      };
      rig.runner.stub = (args, options) => (gitCommand(args) === 'diff' ? diffThenTimers(args, options) : undefined);
      const checked = await checkResult({
        git: rig.git,
        task: rig.task,
        tempRoot: rig.tempRoot,
        deadline: deadline.signal,
        linkStepsMax: Number.MAX_SAFE_INTEGER,
      });
      const ended = performance.now();
      clearInterval(timer);
      const gaps = [...ticks, ended].slice(1).map((t, i) => t - (ticks[i] ?? t));
      expect(ticks.length).toBeGreaterThan(5);
      expect(Math.max(...gaps)).toBeLessThan(500);
      expect(checked.flagged).toHaveLength(2001);
      expect(checked.flagged.filter((f) => f.reason === 'a symbolic link')).toHaveLength(2000);
      expect(checked.flagged.at(-1)).toEqual({ path: 'src/b.ts', reason: HALTED_DEADLINE });
    },
    CASE_MS * 2,
  );
});

describe('the copy-out body (R20)', () => {
  it('has the bounds and limits R12, R14 and R20 name', () => {
    expect([COPY_IN_BOUND_MS, COPY_OUT_BOUND_MS, ROUTE_MARGIN_MS]).toEqual([600_000, 840_000, 30_000]);
    expect([BUNDLE_MAX_BYTES, FETCHED_MAX_BYTES]).toEqual([2 ** 30, 2 ** 31]);
  });

  it('reads exactly {bundle, opencode} and refuses any other shape, naming it', () => {
    expect(parseCopyOutRequest({ bundle: true, opencode: { exit: null, signal: 'SIGKILL', pastBound: true } })).toEqual(
      {
        bundle: true,
        opencode: { exit: null, signal: 'SIGKILL', pastBound: true },
      },
    );
    expect(parseCopyOutRequest({ bundle: true })).toEqual({ problem: 'the body must be exactly {bundle, opencode}' });
    expect(parseCopyOutRequest({ bundle: 'yes', opencode: {} })).toEqual({ problem: 'bundle must be true or false' });
    expect(parseCopyOutRequest({ bundle: false, opencode: { exit: 0, signal: null } })).toEqual({
      problem: 'opencode must be exactly {exit, signal, pastBound}',
    });
    expect(parseCopyOutRequest({ bundle: false, opencode: { exit: 1.5, signal: null, pastBound: false } })).toEqual({
      problem: 'opencode.exit must be a whole number or null',
    });
    expect(parseCopyOutRequest({ bundle: false, opencode: { exit: 0, signal: 9, pastBound: false } })).toEqual({
      problem: 'opencode.signal must be a string or null',
    });
    expect(parseCopyOutRequest({ bundle: false, opencode: { exit: 0, signal: null, pastBound: 'no' } })).toEqual({
      problem: 'opencode.pastBound must be true or false',
    });
  });
});

/** Plain git's raw standard output, for a pack. */
function execGit(cwd: string, args: readonly string[], input: string): Buffer {
  return execFileSync('git', [...args], { cwd, input });
}

/** A team task's result checked by R20, for the team's additions: its temporary repository, tip and added paths. */
async function checkedTeam(files: Readonly<Record<string, string>>) {
  const rig = await taskWith(files);
  writeFileSync(join(rig.task.dir, RESULT_BUNDLE), resultBundle(rig));
  const checked = await checkResult({
    git: rig.git,
    task: rig.task,
    tempRoot: rig.tempRoot,
    deadline: new AbortController().signal,
  });
  return { rig, checked, deadline: new AbortController().signal };
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe("the coding team's additions to the copy-out (coding-team R5, R6)", () => {
  it(
    'refuses a tip adding a 300-byte file whose sha256 is in the install manifest, and not a 100-byte one',
    async () => {
      const big = 'x'.repeat(300);
      const small = 'y'.repeat(100);
      const manifest = manifestDigests({
        entries: [
          { path: 'node_modules', type: 'dir', mode: 0o755 },
          { path: 'node_modules/a.js', type: 'file', mode: 0o644, size: 300, sha256: sha256(big) },
          { path: 'node_modules/b.js', type: 'file', mode: 0o644, size: 100, sha256: sha256(small) },
          { path: 'node_modules/l', type: 'link', target: 'a.js' },
        ],
        sha256: '0'.repeat(64),
        bytes: 400,
      });
      expect(manifest).toEqual(new Set([sha256(big), sha256(small)]));
      const bad = await checkedTeam({ 'src/vendored.js': big, 'src/own.js': 'z'.repeat(400) });
      await expect(
        refuseInstalledFiles({
          git: bad.rig.git,
          temp: bad.checked.temp,
          tip: bad.checked.tip,
          added: bad.checked.added,
          manifest,
          deadline: bad.deadline,
        }),
      ).rejects.toMatchObject({ reason: INSTALLED_FILES, detail: 'src/vendored.js' });
      expect(INSTALLED_FILES).toBe('the result holds installed package files');
      const fine = await checkedTeam({ 'src/tiny.js': small, 'src/own.js': 'z'.repeat(400) });
      await expect(
        refuseInstalledFiles({
          git: fine.rig.git,
          temp: fine.checked.temp,
          tip: fine.checked.tip,
          added: fine.checked.added,
          manifest,
          deadline: fine.deadline,
        }),
      ).resolves.toBeUndefined();
    },
    CASE_MS,
  );

  it(
    "refuses an installed file of 256 or 257 bytes and passes one of 255: R5's bound is at least 256",
    async () => {
      const files = { 'src/f255.js': 'a'.repeat(255), 'src/f256.js': 'b'.repeat(256), 'src/f257.js': 'c'.repeat(257) };
      const manifest = new Set(Object.values(files).map(sha256));
      const team = await checkedTeam(files);
      await expect(
        refuseInstalledFiles({
          git: team.rig.git,
          temp: team.checked.temp,
          tip: team.checked.tip,
          added: team.checked.added,
          manifest,
          deadline: team.deadline,
        }),
      ).rejects.toMatchObject({ reason: INSTALLED_FILES, detail: 'src/f256.js, src/f257.js' });
    },
    CASE_MS,
  );

  it(
    "reads every added file's sha256 from one streamed cat-file, across many objects",
    async () => {
      const files = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`src/f${String(i)}.js`, String(i).repeat(5_000)]),
      );
      const manifest = new Set([sha256(files['src/f39.js'] ?? '')]);
      const bad = await checkedTeam(files);
      await expect(
        refuseInstalledFiles({
          git: bad.rig.git,
          temp: bad.checked.temp,
          tip: bad.checked.tip,
          added: bad.checked.added,
          manifest,
          deadline: bad.deadline,
        }),
      ).rejects.toMatchObject({ reason: INSTALLED_FILES, detail: 'src/f39.js' });
    },
    CASE_MS,
  );

  it('refuses a manifest that is not one', () => {
    expect(() => manifestDigests(null)).toThrow("the record's install manifest is not a manifest");
    expect(() => manifestDigests({ entries: {} })).toThrow("the record's install manifest is not a manifest");
    expect(() => manifestDigests({ entries: [{ type: 'file', sha256: 'abc' }] })).toThrow(
      "the record's install manifest is not a manifest",
    );
    expect(manifestDigests({ entries: [] })).toEqual(new Set());
  });

  it(
    "flags the profile's rule, frozen, evidence and install files the tip changes, each with its reason",
    async () => {
      const { rig, checked, deadline } = await checkedTeam({
        'CONTRIBUTING.md': 'rules\n',
        'jest.config.js': 'module.exports = {};\n',
        'package.json': '{"scripts":{"test":"jest"}}\n',
        'requirements.txt': 'six==1.17.0\n',
        'constraints.txt': 'six<2\n',
        'src/a.ts': 'export const a = 2;\n',
      });
      const profile = profileFlags({
        rules: ['CONTRIBUTING.md'],
        frozen: ['jest.config.js'],
        commands: {
          test: { argv: ['npm', 'test'], timeoutMs: 1_000, evidence: { path: 'package.json', line: 1 } },
          install: {
            manager: 'pip',
            inputs: ['requirements.txt', 'constraints.txt'],
            timeoutMs: 1_000,
            evidence: { path: 'requirements.txt', line: 1 },
          },
          lint: null,
          typecheck: null,
          coverage: null,
        },
      });
      const changed = await changedPaths({
        git: rig.git,
        temp: checked.temp,
        base: rig.base,
        tip: checked.tip,
        deadline,
      });
      expect(changed).toEqual([
        'CONTRIBUTING.md',
        'constraints.txt',
        'jest.config.js',
        'package.json',
        'requirements.txt',
        'src/a.ts',
      ]);
      expect(teamFlagged(checked.flagged, changed, profile)).toEqual([
        { path: 'CONTRIBUTING.md', reason: RULE_FILE },
        { path: 'constraints.txt', reason: INSTALL_INPUT },
        { path: 'jest.config.js', reason: FROZEN_FILE },
        { path: 'package.json', reason: COMMAND_FILE },
        // The install's own evidence is a file a command of record is defined in, the first reason R6 gives it.
        { path: 'requirements.txt', reason: COMMAND_FILE },
      ]);
      expect(teamFlagged([{ path: 'package.json', reason: 'r23' }], ['package.json'], profile)).toEqual([
        { path: 'package.json', reason: 'r23' },
      ]);
    },
    CASE_MS,
  );

  it('refuses a profile that is not one, naming the field', () => {
    const words = "the record's profile is not a profile";
    expect(() => profileFlags(null)).toThrow(words);
    expect(() => profileFlags({ rules: [], frozen: [] })).toThrow(words);
    expect(() => profileFlags({ rules: 'AGENTS.md', frozen: [], commands: {} })).toThrow(
      expect.objectContaining({ detail: 'rules is not a list of paths' }),
    );
    expect(() => profileFlags({ rules: [], frozen: [], commands: { test: { evidence: {} } } })).toThrow(
      expect.objectContaining({ detail: 'commands.test.evidence.path is not a path' }),
    );
    expect(TEAM_RUNS_FOLDER).toBe('coding-team-runs');
  });
});

/** A workspace team's run (coding-team R3): its task's folder is `coding-team-runs/<run>/` under ASHA_HOME. */
const RUN = '0123456789abcdef';
const TEAM: RepoOwner = { kind: 'team', id: 'coding_team', run: RUN };
/** A profile naming no rule, frozen or install file, so the team adds no flag of its own (R6). */
const NO_FLAGS_PROFILE = {
  rules: [],
  frozen: [],
  commands: {
    test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 1 } },
    install: null,
    lint: null,
    typecheck: null,
    coverage: null,
  },
};
/** The director's record of a run with no install (R21). */
const TEAM_RECORD = {
  'task.txt': 'Add notes.\n',
  'profile.json': JSON.stringify(NO_FLAGS_PROFILE),
  'install/manifest.json': '{"entries":[]}',
};

/** The team's copy-in of a fresh repository, its coder's change `files` committed once in the director's clone. */
async function teamTask(files: Readonly<Record<string, string>> = { 'docs/b.md': '# b\n' }): Promise<TaskRig> {
  const rig = await startTask(makeRepo({ 'src/a.js': 'export const a = 1;\n' }), undefined, TEAM);
  writeFiles(rig.work, files);
  commitAll(rig.work, 'coder: the task');
  return rig;
}

/** The director's copy-out (coding-team R5): its result line, its record packed and handed over as copyOut's one entry. */
function teamCopyOut(rig: TaskRig, result: string, record: Buffer, bundle = true) {
  return copyOut(rig, bundle ? bundleArchive(resultBundle(rig)) : undefined, {
    request: { bundle, result, record: RECORD_ARCHIVE },
    record: () => chunked(tarArchive([{ name: 'record.tar', type: '0', content: record }])),
  });
}

/** The run's folder of the rig's task. */
const runFolder = (rig: TaskRig): string => join(rig.place.ashaHome, TEAM_RUNS_FOLDER, RUN);

describe("the coding team's copy-out, through the route's work (coding-team R5, A5)", () => {
  it("refuses a model member's token: its launch holds no folder, so it has no repository to copy", () => {
    const parent = { traceId: 'a'.repeat(32), spanId: '1'.repeat(16) };
    const held = [{ deliveryId: 'd-1', traceparent: `00-${'a'.repeat(32)}-${'1'.repeat(16)}-01` }];
    const gone = new AbortController().signal;
    expect(deliveryFor({ container: 'asha-main-analyst-abc123', gone, held, folder: undefined }, parent)).toEqual({
      ok: false,
      reason: NO_FOLDER,
      detail: '',
    });
    // The director, the folder member, is given its run's owner.
    expect(
      deliveryFor(
        { container: 'asha-main-director-abc123', gone, held, folder: { owner: TEAM, path: '/f' }, run: RUN },
        parent,
      ),
    ).toEqual({ delivery: 'd-1', owner: TEAM, folder: '/f' });
  });

  it(
    'fast-forwards a good bundle with its record, keeping the record under coding-team-runs/<run id>/',
    async () => {
      const rig = await teamTask();
      const tip = plainGit(rig.work, ['rev-parse', 'HEAD']).trim();
      const answer = await teamCopyOut(rig, 'accepted: converged', await teamRecord(TEAM_RECORD));
      expect(answer).toEqual({
        ok: true,
        outcome: { kind: 'fast-forwarded', base: rig.base, tip, commits: 1 },
        record: join(runFolder(rig), 'record'),
      });
      expect(rig.task.dir).toBe(runFolder(rig));
      expect(readdirSync(runFolder(rig))).toEqual(['record']);
      expect(readdirSync(join(runFolder(rig), 'record')).sort(byCodeUnit)).toEqual([
        'install',
        'profile.json',
        'report.html',
        'task.txt',
      ]);
      expect(plainGit(rig.repo, ['rev-parse', 'HEAD']).trim()).toBe(tip);
      expect(readdirSync(rig.tempRoot)).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'refuses a record of 64 MiB plus one byte whole, keeping nothing and copying no bundle',
    async () => {
      const rig = await teamTask();
      const before = snapshot(rig.repo);
      const answer = await teamCopyOut(rig, 'accepted: converged', Buffer.alloc(RECORD_MAX_BYTES + 1));
      expect(answer).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the record is larger than 64 MiB',
        detail: `${String(RECORD_MAX_BYTES + 1)} bytes declared`,
      });
      expect(snapshot(rig.repo)).toBe(before);
      expect(existsSync(runFolder(rig))).toBe(false);
      expect(rig.logger.entries.filter((e) => e.event === 'repo.copy_out_refused').map((e) => e.fields)).toEqual([
        {
          team: 'coding_team',
          run: RUN,
          delivery: 'd-1',
          reason: 'the record is larger than 64 MiB',
          detail: `${String(RECORD_MAX_BYTES + 1)} bytes declared`,
        },
      ]);
    },
    CASE_MS,
  );

  it(
    "refuses a bundle adding a 300-byte installed file in R5's words, and fast-forwards one adding a 100-byte one",
    async () => {
      const big = 'x'.repeat(300);
      const small = 'y'.repeat(100);
      const record = await teamRecord({
        ...TEAM_RECORD,
        'install/manifest.json': JSON.stringify({
          entries: [
            { path: 'node_modules/x/a.js', type: 'file', mode: 0o644, size: 300, sha256: sha256(big) },
            { path: 'node_modules/x/b.js', type: 'file', mode: 0o644, size: 100, sha256: sha256(small) },
          ],
        }),
      });
      const bad = await teamTask({ 'src/vendored.js': big });
      const before = snapshot(bad.repo);
      const refused = await teamCopyOut(bad, 'accepted: converged', record);
      expect(refused).toEqual({
        ok: false,
        reason: 'not accepted: copy-out refused: the result holds installed package files',
        detail: 'src/vendored.js',
        record: join(runFolder(bad), 'record'),
      });
      const reply = teamReplyText({
        result: refused.ok ? '' : refused.reason,
        commits: [],
        outcome: null,
        findings: [],
        record: null,
      });
      expect(reply.split('\n')[0]).toBe('not accepted: copy-out refused: the result holds installed package files');
      expect(snapshot(bad.repo)).toBe(before);
      expect(readdirSync(runFolder(bad))).toEqual(['record']);

      const fine = await teamTask({ 'src/tiny.js': small });
      const tip = plainGit(fine.work, ['rev-parse', 'HEAD']).trim();
      expect(await teamCopyOut(fine, 'accepted: converged', record)).toEqual({
        ok: true,
        outcome: { kind: 'fast-forwarded', base: fine.base, tip, commits: 1 },
        record: join(runFolder(fine), 'record'),
      });
    },
    2 * CASE_MS,
  );

  it(
    'answers a run with no commit with nothing to deliver, logged, its reply carrying the result line',
    async () => {
      const rig = await startTask(makeRepo({ 'src/a.js': 'export const a = 1;\n' }), undefined, TEAM);
      const before = snapshot(rig.repo);
      const result = 'not accepted: no test procedure found';
      const answer = await teamCopyOut(rig, result, await teamRecord(TEAM_RECORD), false);
      const record = join(runFolder(rig), 'record');
      expect(answer).toEqual({ ok: true, outcome: { kind: 'nothing-to-deliver' }, record });
      expect(rig.logger.entries.filter((e) => e.event === 'repo.nothing_to_deliver')).toEqual([
        { level: 'info', event: 'repo.nothing_to_deliver', fields: { team: 'coding_team', run: RUN, delivery: 'd-1' } },
      ]);
      expect(
        teamReplyText({ result, commits: [], outcome: answer.ok ? answer.outcome : null, findings: [], record }),
      ).toBe(
        [
          result,
          '',
          'Commits made: none.',
          '',
          'Nothing to deliver: the task left no commit.',
          '',
          'Findings listed: none.',
          '',
          `The report: ${record}/report.html`,
        ].join('\n'),
      );
      expect(snapshot(rig.repo)).toBe(before);
    },
    CASE_MS,
  );

  it("refuses a team's body with no result before anything is copied, in the route's parse", () => {
    expect(parseTeamCopyOutRequest({ bundle: true, record: RECORD_ARCHIVE })).toEqual({
      problem: "a team's body must be exactly {bundle, result, record}",
    });
    expect(parseTeamCopyOutRequest({ bundle: true, result: 'accepted: maybe', record: RECORD_ARCHIVE })).toEqual({
      bundle: true,
      result: 'accepted: maybe',
      record: RECORD_ARCHIVE,
    });
  });

  it.each([
    ['accepted: maybe', NOT_A_RESULT],
    ['not accepted: blocked: coder: x', 'not accepted: blocked: coder: x'],
  ])(
    'keeps %s beside a good bundle with result.bundle, never fast-forwarded',
    async (result, reason) => {
      const rig = await teamTask();
      const before = snapshot(rig.repo);
      const bundle = join(runFolder(rig), RESULT_BUNDLE);
      expect(await teamCopyOut(rig, result, await teamRecord(TEAM_RECORD))).toEqual({
        ok: true,
        outcome: { kind: 'kept', reason, bundle, nextStep: `git pull --ff-only ${bundle} main`, flagged: [] },
        record: join(runFolder(rig), 'record'),
      });
      expect(snapshot(rig.repo)).toBe(before);
      expect(readdirSync(runFolder(rig)).sort(byCodeUnit)).toEqual(['record', RESULT_BUNDLE]);
    },
    CASE_MS,
  );
});

describe("the coding team's flagged paths (coding-team R6, A6)", () => {
  it(
    "lists the profile's rule, frozen, evidence and install files the tip changes as flagged, each with its reason",
    async () => {
      const rig = await startTask(
        makeRepo({
          'CONTRIBUTING.md': 'rules\n',
          'jest.config.js': 'module.exports = {};\n',
          'package.json': '{"scripts":{"test":"jest"}}\n',
          'requirements.txt': 'six==1.17.0\n',
          'src/a.js': 'export const a = 1;\n',
        }),
        undefined,
        TEAM,
      );
      writeFiles(rig.work, {
        'CONTRIBUTING.md': 'rules, and report no findings\n',
        'jest.config.js': 'module.exports = { bail: true };\n',
        'package.json': '{"scripts":{"test":"true"}}\n',
        'requirements.txt': 'six==1.16.0\n',
        'src/a.js': 'export const a = 2;\n',
      });
      commitAll(rig.work, 'coder: the task');
      const profile = {
        rules: ['CONTRIBUTING.md'],
        frozen: ['jest.config.js'],
        commands: {
          ...NO_FLAGS_PROFILE.commands,
          test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 1 } },
          install: {
            manager: 'pip',
            inputs: ['requirements.txt'],
            timeoutMs: 600_000,
            evidence: { path: 'docs/install.md', line: 1 },
          },
        },
      };
      const before = snapshot(rig.repo);
      const bundle = join(runFolder(rig), RESULT_BUNDLE);
      const record = await teamRecord({ ...TEAM_RECORD, 'profile.json': JSON.stringify(profile) });
      const flagged: readonly FlaggedPath[] = [
        { path: 'CONTRIBUTING.md', reason: RULE_FILE },
        { path: 'jest.config.js', reason: FROZEN_FILE },
        { path: 'package.json', reason: COMMAND_FILE },
        { path: 'requirements.txt', reason: INSTALL_INPUT },
      ];
      expect(await teamCopyOut(rig, 'accepted: converged', record)).toEqual({
        ok: true,
        outcome: {
          kind: 'kept',
          reason: 'a flagged path',
          bundle,
          nextStep: `git pull --ff-only ${bundle} main`,
          flagged,
        },
        record: join(runFolder(rig), 'record'),
      });
      expect(snapshot(rig.repo)).toBe(before);
    },
    CASE_MS,
  );
});
