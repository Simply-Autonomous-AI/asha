// A workspace team's launch and copy-in (docs/plans/coding-team.md R2, R3; A2, A3): the launch runs coding-agent R11
// in full on the team's folder before any container is created, refused in its words; and the director, the team's
// one folder member, asks the copy-in, which runs R11 again and copies base.bundle from the run's folder
// ASHA_HOME/coding-team-runs/<run id>/ into the director's container alone, never a model member's and never the
// workspace volume. The supervisor runs against the fake Docker; the folder gate, the preflight and the copy-in run the
// host's real git under the invocation shape on the fake project's repository (R28).

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { TeamLaunchFailed } from '../../src/daemon/agents/index.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { TEAM_RUNS_FOLDER } from '../../src/daemon/repo/copy-in.js';
import { folderTarget } from '../../src/daemon/repo/folder-target.js';
import { preflight } from '../../src/daemon/repo/preflight.js';
import { NO_FOLDER, RepoRoutes } from '../../src/daemon/repo/routes.js';
import { FolderGate, FolderLocks } from '../../src/daemon/repo/settings.js';
import { WorkspaceVolumes } from '../../src/daemon/workspace/volumes.js';
import { present } from '../../src/shared/assert-present.js';
import { parseTraceparent } from '../../src/shared/protocol.js';
import { DEMO_REPO, demoRepository } from '../helpers/coding-demo-repo.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { drawing, RecordingLogger } from '../helpers/fakes.js';
import { excludesIn, gitArguments, plainGit, RecordingRunner, shapeGit, shapeHome } from '../helpers/git-repos.js';
import { harness, persistenceRoot, until, type Harness } from '../helpers/persistence.js';

/** The launch's run id and the volumes' creation mark, 8 bytes each, as the volumes ask for them. */
const RUN = '0123456789abcdef';
const MARK = 'fedcba9876543210';
const WORKSPACE = `asha-abcd1234-run-${RUN}-workspace`;
/** Real git spawns a few dozen processes a case: a bound well past the slowest seen, never tight. */
const CASE_MS = 30_000;
/** The director's and the analyst's bounds, and the analyst's memberTask: any the recipe checks admit. */
const DIRECTOR_TIMEOUT_MS = 120_000;
const MEMBER_TASK = { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 2, cpus: 1 } as const;
const MEMBER_TIMEOUT_MS = MEMBER_TASK.opencodeBoundMs + 30_000;

/** coding-agent A11's clean case: R11's calls, in the order 1, 2, 3, 8, 9, 5, 6, 7, 4 (repo-preflight.test.ts). */
const CLEAN_PREFLIGHT = [
  ['--version'],
  ['rev-parse', '--is-bare-repository'],
  ['rev-parse', '--show-toplevel'],
  ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'],
  ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
  ['rev-parse', '--symbolic-full-name', 'HEAD'],
  ['config', '--file', '.git/config', '--no-includes', '--list', '--null'],
  ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'],
  [
    'rev-parse',
    '--git-path',
    'MERGE_HEAD',
    '--git-path',
    'CHERRY_PICK_HEAD',
    '--git-path',
    'REVERT_HEAD',
    '--git-path',
    'BISECT_LOG',
    '--git-path',
    'rebase-merge',
    '--git-path',
    'rebase-apply',
    '--git-path',
    'sequencer',
  ],
  ['rev-parse', '--is-shallow-repository'],
  ['check-attr', '--cached', '--stdin', '-z', 'filter'],
  ['config', '--global', '--get', '--path', 'core.excludesFile'],
  ['status', '--porcelain=v2', '--untracked-files=all', '-z'],
  ['ls-files', '-v', '-z'],
];

/** The preflight's calls at the launch and at the copy-in, back to back. */
const TWICE = 2 * CLEAN_PREFLIGHT.length;

/** The team: the director on a `"folder": true` image, its one folder member, and one model member on a workspace image. */
const TREE = {
  'images/director-image/Dockerfile': 'FROM scratch\n',
  'images/director-image/image.json': JSON.stringify({ tools: [], folder: true }),
  'dist/images/director-image/src/main.js': '// director\n',
  'images/member-image/Dockerfile': 'FROM scratch\n',
  'images/member-image/image.json': JSON.stringify({
    tools: [],
    workspace: true,
    loopTools: [{ name: 'read', class: 'files' }],
  }),
  'images/member-image/opencode.json': '{}\n',
  'dist/images/member-image/src/main.js': '// member\n',
  'teams/coding_team/team.json': JSON.stringify({
    id: 'coding_team',
    description: 'Codes, tests and reviews in a workspace.',
    entry: 'director',
    workspace: { path: '/repo' },
    members: [
      { name: 'director', recipe: 'director.json', workspace: 'read-write' },
      { name: 'analyst', recipe: 'analyst.json', workspace: 'read-only' },
    ],
  }),
  'teams/coding_team/director.json': JSON.stringify({
    ...FIXTURE_RECIPE,
    id: 'director',
    image: 'director-image',
    messageTimeoutMs: DIRECTOR_TIMEOUT_MS,
  }),
  'teams/coding_team/analyst.json': JSON.stringify({
    ...FIXTURE_RECIPE,
    id: 'analyst',
    image: 'member-image',
    messageTimeoutMs: MEMBER_TIMEOUT_MS,
    memberTask: MEMBER_TASK,
  }),
};

interface Rig {
  readonly h: Harness;
  readonly repo: string;
  readonly runner: RecordingRunner;
  readonly routes: RepoRoutes;
}

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.h.supervisor.stopAll('the test is over');
  if (rig !== undefined) rmSync(rig.repo, { recursive: true, force: true });
  rig = undefined;
});

/**
 * The supervisor with the real folder gate and the real routes over one recording git runner: folders.json names the
 * fake project's fresh repository as coding_team's folder, a test folder directly inside the real os.tmpdir().
 */
async function launchRig(): Promise<Rig> {
  const root = await persistenceRoot(TREE);
  const home = await realpath(await mkdtemp(join(tmpdir(), 'asha-home-')));
  const repo = demoRepository(DEMO_REPO);
  await writeFile(join(home, 'folders.json'), JSON.stringify({ recipes: {}, teams: { coding_team: repo } }));
  const place = shapeHome();
  const runner = new RecordingRunner();
  const git = shapeGit(place, runner);
  const userHome = await realpath(await mkdtemp(join(tmpdir(), 'asha-user-')));
  const lookupExcludes = excludesIn(place, userHome, runner);
  const definitions = new Definitions(root);
  const holder: { h?: Harness } = {};
  const tempRoot = join(home, 'repo', 'tmp');
  mkdirSync(tempRoot, { recursive: true });
  const routes = new RepoRoutes({
    agent: (token) => present(holder.h, 'the harness').supervisor.repoAgent(token),
    git,
    preflight: (folder, where, signal) =>
      preflight({ git, folder, lookupExcludes, logger: present(holder.h, 'the harness').logger, where, signal }),
    lookupExcludes,
    resultsRoot: join(home, 'folder-results'),
    tempRoot,
    ashaHome: home,
    secrets: () => [],
    scanner: () => ({ found: false, push: () => undefined }),
    runtime: {
      copyBundleIn: (name, bundle) => present(holder.h, 'the harness').runtime.copyBundleIn(name, bundle),
      copyOut: (name, path, onChunk, signal) =>
        present(holder.h, 'the harness').runtime.copyOut(name, path, onChunk, signal),
    },
    logger: new RecordingLogger(),
    now: () => 0,
  });
  const folders = new FolderGate({
    ashaHome: home,
    locks: new FolderLocks(),
    target: (owner) => folderTarget(definitions, owner),
    places: async () => ({
      home: userHome,
      ashaHome: home,
      ashaRoot: await realpath(root),
      tmpdir: await realpath(tmpdir()),
      definitionRoots: [],
    }),
    preflight: (folder, where) =>
      preflight({ git, folder, lookupExcludes, logger: present(holder.h, 'the harness').logger, where }),
    settled: (folder) => routes.settled(folder),
  });
  const h = await harness({
    root,
    home,
    folders,
    workspaces: (runtime, logger) =>
      new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: drawing(RUN, MARK) }),
  });
  holder.h = h;
  return { h, repo, runner, routes };
}

/** The git arguments of every recorded call, the shape's environment and overrides cut off. */
const gitCalls = (runner: RecordingRunner): readonly (readonly string[])[] =>
  runner.calls.map((c) => gitArguments(c.args));

describe("a workspace team's launch runs R11 before any container (coding-team R2, A2)", () => {
  it(
    "refuses a launch on a repository with a modified file in R11's words for check 4, creating no container (preflight)",
    async () => {
      rig = await launchRig();
      writeFileSync(join(rig.repo, 'README.md'), 'changed\n');
      const failed = await rig.h.supervisor
        .launchTeam('coding_team', rig.h.main, rig.h.teamSink)
        .catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(TeamLaunchFailed);
      expect(((failed as TeamLaunchFailed).cause as Error).message).toBe(
        `${join(rig.h.root, 'teams', 'coding_team', 'director.json')}: the folder has changed or untracked files: README.md`,
      );
      expect(rig.h.runtime.calls.filter((c) => c.startsWith('create') || c.startsWith('start '))).toEqual([]);
      expect(rig.h.runtime.starts).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "runs A11's clean calls at the launch, and again at the copy-in before the bundle is made (preflight)",
    async () => {
      rig = await launchRig();
      await rig.h.supervisor.launchTeam('coding_team', rig.h.main, rig.h.teamSink);
      expect(gitCalls(rig.runner)).toEqual(CLEAN_PREFLIGHT);
      const director = present(rig.h.runtime.starts[0], "the director's start");
      rig.h.input('Make sum([]) return 0.');
      await until(() => {
        expect(rig?.h.inbox.get(director.name)?.length).toBe(1);
      });
      const delivery = present(rig.h.inbox.get(director.name)?.[0], "the director's delivery");
      const token = present(director.env['ASHA_AGENT_TOKEN'], "the director's token");
      const answer = await rig.routes.copyIn(
        token,
        present(parseTraceparent(delivery.traceparent), 'the traceparent'),
        new AbortController().signal,
      );
      expect(answer).toEqual({ ok: true, base: plainGit(rig.repo, ['rev-parse', 'HEAD']).trim(), branch: 'main' });
      const calls = gitCalls(rig.runner);
      expect(calls.slice(0, CLEAN_PREFLIGHT.length)).toEqual(CLEAN_PREFLIGHT);
      expect(calls.slice(CLEAN_PREFLIGHT.length, TWICE)).toEqual(CLEAN_PREFLIGHT);
      // The copy-in's own calls after its preflight: the bundle of the branch into the run's folder, then its scan.
      expect(calls.slice(TWICE)).toEqual([
        ['bundle', 'create', '-q', join(rig.h.home, TEAM_RUNS_FOLDER, RUN, 'base.bundle'), 'refs/heads/main'],
        [
          'log',
          '--no-ext-diff',
          '--no-textconv',
          '-z',
          '--name-status',
          '--no-renames',
          '-m',
          '--format=%H',
          'refs/heads/main',
        ],
      ]);
    },
    CASE_MS,
  );
});

describe("a workspace team's copy-in is the director's (coding-team R3, A3)", () => {
  it(
    "answers the director with the base and the branch, keeps base.bundle in the run's folder and copies it into the director's container alone (copy-in)",
    async () => {
      rig = await launchRig();
      await rig.h.supervisor.launchTeam('coding_team', rig.h.main, rig.h.teamSink);
      const [director, analyst] = rig.h.runtime.starts;
      const directorName = present(director, "the director's start").name;
      rig.h.input('Make sum([]) return 0.');
      await until(() => {
        expect(rig?.h.inbox.get(directorName)?.length).toBe(1);
      });
      const delivery = present(rig.h.inbox.get(directorName)?.[0], "the director's delivery");
      const parent = present(parseTraceparent(delivery.traceparent), 'the traceparent');
      const base = plainGit(rig.repo, ['rev-parse', 'HEAD']).trim();
      const bundle = join(rig.h.home, TEAM_RUNS_FOLDER, RUN, 'base.bundle');
      expect(
        await rig.routes.copyIn(
          present(director?.env['ASHA_AGENT_TOKEN'], "the director's token"),
          parent,
          new AbortController().signal,
        ),
      ).toEqual({ ok: true, base, branch: 'main' });
      expect(plainGit(rig.repo, ['bundle', 'verify', '-q', bundle])).toBe('');
      expect(rig.h.runtime.calls.filter((c) => c.startsWith('copyBundleIn '))).toEqual([
        `copyBundleIn ${directorName} ${bundle}`,
      ]);
      // Nothing is copied into the workspace volume from the host, and no model member is given the bundle.
      expect(rig.h.runtime.calls.filter((c) => c.includes(WORKSPACE) && !c.startsWith('volumeLabel '))).toEqual([
        `createVolume ${WORKSPACE}`,
      ]);
      expect(
        await rig.routes.copyIn(
          present(analyst?.env['ASHA_AGENT_TOKEN'], "the analyst's token"),
          parent,
          new AbortController().signal,
        ),
      ).toEqual({ ok: false, reason: NO_FOLDER, detail: '' });
      expect(rig.h.runtime.calls.filter((c) => c.startsWith('copyBundleIn '))).toHaveLength(1);
    },
    CASE_MS,
  );
});

describe("a workspace team's director's container is R4's (coding-team R4, A4)", () => {
  it(
    "starts the folder member with R4's spec and the workspace read-write, and the model member with its memberTask's limits",
    async () => {
      rig = await launchRig();
      await rig.h.supervisor.launchTeam('coding_team', rig.h.main, rig.h.teamSink);
      expect(rig.h.runtime.starts.map((s) => [s.director, s.workspace, s.folder])).toEqual([
        [true, { volume: WORKSPACE, path: '/repo', readOnly: false }, undefined],
        [
          undefined,
          { volume: WORKSPACE, path: '/repo', readOnly: true },
          { memoryGiB: MEMBER_TASK.memoryGiB, cpus: MEMBER_TASK.cpus },
        ],
      ]);
    },
    CASE_MS,
  );
});
