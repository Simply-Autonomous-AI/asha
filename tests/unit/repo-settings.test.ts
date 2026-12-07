// The folder setting (docs/plans/archive/coding-agent.md R10, A10): every refusal R10 lists, named; a folder that is not the
// top of a git work tree refused as a security violation, by the host's real git under the shape; folders.json at
// mode 0600; the launch's folder and the launch lock. The CLI's `--set-folder` and `--unset-folder`, which call these,
// are wired later (step 5's wiring waits for model-ladder and asha-vm).

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SECOND_TASK } from '../../images/coding-team-director/src/protocol.js';
import { oneTask } from '../../images/coding-team-director/src/task.js';
import type { AgentContext } from '../../src/agent-sdk/index.js';
import { Definitions } from '../../src/daemon/definitions/index.js';
import { folderTarget } from '../../src/daemon/repo/folder-target.js';
import { checkRepositoryTop, NOT_A_REPOSITORY, preflight } from '../../src/daemon/repo/preflight.js';
import {
  checkFolder,
  DataFolderGate,
  FOLDERS_LOCK_WAIT_MS,
  FolderGate,
  FolderLocks,
  FoldersLocked,
  launchFolder,
  readFolders,
  setDataFolder,
  setFolder,
  unsetDataFolder,
  unsetFolder,
  type FolderPlaces,
  type FolderTarget,
  type Folders,
  type FoldersLock,
} from '../../src/daemon/repo/settings.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  excludesIn,
  makeRepo,
  plainGit,
  RecordingRunner,
  shapeGit,
  shapeHome,
  tempFolder,
} from '../helpers/git-repos.js';
import { persistenceRoot } from '../helpers/persistence.js';

const CASE_MS = 20_000;
const CODING: FolderTarget = { kind: 'recipe', id: 'coding', folderImage: true, localChatModels: true };

interface World {
  readonly places: FolderPlaces;
  readonly logger: RecordingLogger;
  readonly checkTop: (folder: string) => ReturnType<typeof checkRepositoryTop>;
  readonly lock: FoldersLock;
}

/** A stand-in home holding asha's own folders, a team's root, and a stand-in os.tmpdir() outside it. */
function world(): World {
  const home = tempFolder('asha-user-home-');
  const ashaRoot = join(home, 'asha');
  const ashaHome = join(home, 'asha-home');
  const teamRoot = join(home, 'packs', 'teams', 'coding_docs');
  for (const folder of [ashaRoot, ashaHome, teamRoot]) mkdirSync(folder, { recursive: true });
  const place = shapeHome();
  const logger = new RecordingLogger();
  const runner = new RecordingRunner();
  const git = shapeGit(place, runner);
  return {
    places: {
      home,
      ashaHome,
      ashaRoot,
      tmpdir: tempFolder('asha-tmpdir-'),
      definitionRoots: [{ name: 'team coding_docs', path: teamRoot }],
    },
    logger,
    // The real clock and pause: two writers racing (below) each wait for the other for real.
    lock: {
      pid: process.pid,
      isAlive: () => true,
      logger,
      waitMs: FOLDERS_LOCK_WAIT_MS,
      now: () => Date.now(),
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    },
    checkTop: (folder) =>
      checkRepositoryTop({
        git,
        folder,
        lookupExcludes: excludesIn(place, home, runner),
        logger,
        where: { recipe: 'coding' },
      }),
  };
}

/** A repository at `path`, made by plain git. */
function repoAt(path: string): string {
  mkdirSync(path, { recursive: true });
  plainGit(path, ['init', '-q', '-b', 'main']);
  plainGit(path, ['commit', '-q', '--allow-empty', '-m', 'base']);
  return path;
}

async function refusedFor(w: World, path: string, target = CODING, folders: Folders = { recipes: {}, teams: {} }) {
  return checkFolder({ target, path, places: w.places, folders, checkTop: w.checkTop });
}

describe('the folder setting (R10)', () => {
  it(
    'refuses each place R10 lists, naming its rule',
    async () => {
      const w = world();
      const { home, ashaHome, ashaRoot, tmpdir } = w.places;
      const other = repoAt(join(home, 'other'));
      const realParent = join(home, 'real');
      repoAt(join(realParent, 'repo'));
      symlinkSync(realParent, join(home, 'link'));
      const outside = repoAt(join(tempFolder('asha-outside-'), 'repo'));
      const config = repoAt(join(home, '.config', 'x'));
      const library = repoAt(join(home, 'Library', 'x'));
      const misnamed = repoAt(join(tmpdir, 'not-a-test-folder'));
      const teamRoot = join(home, 'packs', 'teams', 'coding_docs');
      const folders: Folders = { recipes: { other }, teams: {} };
      const cases: readonly (readonly [string, string])[] = [
        [home, `${home} is the home folder itself`],
        [config, `${config} lies inside ${join(home, '.config')}, a folder whose name begins with "."`],
        [library, `${library} lies inside ~/Library`],
        [
          outside,
          `${outside} is not inside the home folder ${home}, nor a folder asha-coding-test-* directly inside ${tmpdir}`,
        ],
        [ashaRoot, `${ashaRoot} is, contains or lies inside the folder asha runs from (${ashaRoot})`],
        [ashaHome, `${ashaHome}: it is, contains or lies inside ASHA_HOME (${ashaHome})`],
        [other, `${other} is, contains or lies inside the folder of recipe other (${other})`],
        [teamRoot, `${teamRoot} is, contains or lies inside the root of team coding_docs (${teamRoot})`],
        [
          join(home, 'link', 'repo'),
          `${join(home, 'link', 'repo')} is reached through a symbolic link (${join(home, 'link')} is ${realParent})`,
        ],
        [
          tmpdir,
          `${tmpdir} is not inside the home folder ${home}, nor a folder asha-coding-test-* directly inside ${tmpdir}`,
        ],
        [
          misnamed,
          `${misnamed} is not inside the home folder ${home}, nor a folder asha-coding-test-* directly inside ${tmpdir}`,
        ],
      ];
      for (const [path, reason] of cases)
        expect(await refusedFor(w, path, CODING, folders)).toEqual({ ok: false, reason });
      const repo = repoAt(join(home, 'work', 'repo'));
      expect(
        await refusedFor(w, repo, { kind: 'recipe', id: 'plain', folderImage: false, localChatModels: true }),
      ).toEqual({
        ok: false,
        reason: 'recipe plain\'s image does not say "folder": true, so it may have no folder',
      });
      expect(
        await refusedFor(w, repo, { kind: 'recipe', id: 'hosted', folderImage: true, localChatModels: false }),
      ).toEqual({
        ok: false,
        reason:
          'recipe hosted names a model that is not a catalogue chat model served locally, so it may have no folder',
      });
      expect(await refusedFor(w, repo, { kind: 'team', id: 'two', folderMembers: ['a', 'b'] })).toEqual({
        ok: false,
        reason: 'team two has 2 members whose images say "folder": true; exactly one may have its folder',
      });
      // None of these reached git: only the place rules refused them.
      expect(w.logger.entries).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'refuses a plain folder and a subfolder of a repository as not a git repository, at error',
    async () => {
      const w = world();
      const plain = join(w.places.home, 'plain');
      mkdirSync(plain);
      const repo = repoAt(join(w.places.home, 'repo'));
      mkdirSync(join(repo, 'sub'));
      for (const path of [plain, join(repo, 'sub')])
        expect(await refusedFor(w, path)).toEqual({ ok: false, reason: NOT_A_REPOSITORY });
      expect(w.logger.entries.map((e) => [e.level, e.event, e.fields['violation'], e.fields['recipe']])).toEqual([
        ['error', 'repo.preflight_refused', 'not-a-repository', 'coding'],
        ['error', 'repo.preflight_refused', 'not-a-repository', 'coding'],
      ]);
    },
    CASE_MS,
  );

  it(
    'stores a repository in folders.json at mode 0600, unsets it, and a launch with none names --set-folder',
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      const test = makeRepo();
      const testFolder = join(w.places.tmpdir, 'asha-coding-test-abc');
      plainGit(test, ['clone', '-q', test, testFolder]);
      expect(
        await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual({
        ok: true,
        folder: repo,
      });
      const team: FolderTarget = { kind: 'team', id: 'coding_docs', folderMembers: ['coder'] };
      expect(
        await setFolder({ target: team, path: testFolder, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual({
        ok: true,
        folder: testFolder,
      });
      const file = join(w.places.ashaHome, 'folders.json');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
        recipes: { coding: repo },
        teams: { coding_docs: testFolder },
      });
      const folders = await readFolders(w.places.ashaHome);
      expect(launchFolder(folders, CODING)).toEqual({ ok: true, folder: repo });
      expect(await unsetFolder(w.places.ashaHome, CODING, w.lock)).toBe(true);
      expect(await unsetFolder(w.places.ashaHome, CODING, w.lock)).toBe(false);
      expect(await readFolders(w.places.ashaHome)).toEqual({ recipes: {}, teams: { coding_docs: testFolder } });
      expect(launchFolder(await readFolders(w.places.ashaHome), CODING)).toEqual({
        ok: false,
        reason: 'recipe coding has no folder: set one with asha --set-folder recipe=coding path=<path>',
      });
      expect(w.logger.entries).toEqual([]);
    },
    CASE_MS,
  );

  it('refuses a second launch naming a held folder, naming the first, until it is released', () => {
    const locks = new FolderLocks();
    const first = locks.hold('/u/repo', 'recipe coding (launch 1)');
    expect(first.ok).toBe(true);
    expect(locks.hold('/u/repo', 'recipe coding (launch 2)')).toEqual({
      ok: false,
      reason: 'the folder /u/repo is held by the launch recipe coding (launch 1)',
    });
    if (first.ok) first.release();
    expect(locks.hold('/u/repo', 'recipe coding (launch 2)').ok).toBe(true);
  });

  it('refuses a folders.json that is not R10 shape', async () => {
    const w = world();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(w.places.ashaHome, 'folders.json'), '{"recipes": {"a": 1}, "teams": {}}');
    await expect(readFolders(w.places.ashaHome)).rejects.toThrow(
      `${join(w.places.ashaHome, 'folders.json')} is not {"recipes": {...}, "teams": {...}, "dataFolders"?: {...}} of paths`,
    );
  });
});

// A28 (R10, Answered 14): folders.json's third key, dataFolders, model-training-team R21's, read and kept unchanged;
// and the owner's answer to model-training-data-folder-overlap, (a): a coding folder that is, contains or lies inside
// a data folder is refused naming it, at the set and again at each launch.
describe('dataFolders in folders.json (R10, A28)', () => {
  const TEAM: FolderTarget = { kind: 'team', id: 'coding_docs', folderMembers: ['coder'] };
  const file = (w: World): string => join(w.places.ashaHome, 'folders.json');
  const writeFile = (w: World, value: unknown): void => {
    writeFileSync(file(w), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  };

  it(
    'dataFolders: reads the three keys, finds a launch folder from teams as before, and keeps dataFolders through a set and an unset',
    async () => {
      const w = world();
      const data = join(w.places.home, 'datasets', 'run');
      mkdirSync(data, { recursive: true });
      const team = repoAt(join(w.places.home, 'work', 'team'));
      const other = repoAt(join(w.places.home, 'work', 'other'));
      writeFile(w, { recipes: {}, teams: { coding_docs: team }, dataFolders: { model_training: data } });
      const read = await readFolders(w.places.ashaHome);
      expect(read).toEqual({ recipes: {}, teams: { coding_docs: team }, dataFolders: { model_training: data } });
      expect(launchFolder(read, { kind: 'team', id: 'coding_docs' })).toEqual({ ok: true, folder: team });
      expect(
        await setFolder({ target: TEAM, path: other, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual({
        ok: true,
        folder: other,
      });
      expect(JSON.parse(readFileSync(file(w), 'utf8'))).toStrictEqual({
        recipes: {},
        teams: { coding_docs: other },
        dataFolders: { model_training: data },
      });
      expect(await unsetFolder(w.places.ashaHome, { kind: 'team', id: 'coding_docs' }, w.lock)).toBe(true);
      expect(JSON.parse(readFileSync(file(w), 'utf8'))).toStrictEqual({
        recipes: {},
        teams: {},
        dataFolders: { model_training: data },
      });
      expect(statSync(file(w)).mode & 0o777).toBe(0o600);
    },
    CASE_MS,
  );

  it('dataFolders: refuses a fourth key, and a dataFolders that is not of paths, naming the file', async () => {
    const w = world();
    const shape = `${file(w)} is not {"recipes": {...}, "teams": {...}, "dataFolders"?: {...}} of paths`;
    writeFile(w, { recipes: {}, teams: {}, dataFolders: {}, other: {} });
    await expect(readFolders(w.places.ashaHome)).rejects.toThrow(shape);
    writeFile(w, { recipes: {}, teams: {}, other: {} });
    await expect(readFolders(w.places.ashaHome)).rejects.toThrow(shape);
    writeFile(w, { recipes: {}, teams: {}, dataFolders: { model_training: 1 } });
    await expect(readFolders(w.places.ashaHome)).rejects.toThrow(shape);
  });

  it(
    'dataFolders: refuses a coding folder that is, contains or lies inside a data folder, naming it, with nothing stored',
    async () => {
      const w = world();
      const outer = repoAt(join(w.places.home, 'data'));
      const data = repoAt(join(outer, 'set'));
      const inner = repoAt(join(data, 'sub'));
      const before = { recipes: {}, teams: {}, dataFolders: { model_training: data } };
      writeFile(w, before);
      for (const path of [data, outer, inner])
        expect(await setFolder({ target: CODING, path, places: w.places, checkTop: w.checkTop, lock: w.lock })).toEqual(
          {
            ok: false,
            reason: `${path} is, contains or lies inside the data folder of team model_training (${data})`,
          },
        );
      expect(JSON.parse(readFileSync(file(w), 'utf8'))).toStrictEqual(before);
      // A folder beside the data folder is not refused.
      const beside = repoAt(join(w.places.home, 'work', 'beside'));
      expect(
        await setFolder({ target: CODING, path: beside, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual({
        ok: true,
        folder: beside,
      });
      expect(w.logger.entries).toEqual([]);
    },
    CASE_MS,
  );
});

// R10's overlaps compare real paths, resolved at the check on both sides (the review's R1-DESIGN-001): a stored data
// folder with a trailing slash, in another case on a case-insensitive filesystem, through a link, or not there yet.
describe('overlaps by real path (R10, A28)', () => {
  const file = (w: World): string => join(w.places.ashaHome, 'folders.json');
  const withData = (w: World, data: string): void => {
    writeFileSync(file(w), `${JSON.stringify({ recipes: {}, teams: {}, dataFolders: { model_training: data } })}\n`);
  };
  const refusal = (repo: string, data: string): { ok: false; reason: string } => ({
    ok: false,
    reason: `${repo} is, contains or lies inside the data folder of team model_training (${data})`,
  });

  it(
    'refuses a coding folder inside a data folder stored with a trailing slash, in other case, through a link, or not there yet, at the set and the launch',
    async () => {
      const w = world();
      const parent = join(w.places.home, 'cs');
      const repo = repoAt(join(parent, 'Data', 'repo'));
      const link = join(w.places.home, 'data-link');
      symlinkSync(join(parent, 'Data'), link);
      const caseFolds = existsSync(join(parent, 'data'));
      const stored = [`${join(parent, 'Data')}/`, link, join(repo, 'not-yet')];
      for (const data of stored) {
        withData(w, data);
        expect(
          await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock }),
        ).toEqual(refusal(repo, data));
      }
      // Another case: the same folder on a case-insensitive filesystem (APFS's default), another one where case counts.
      withData(w, join(parent, 'data'));
      expect(
        await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual(caseFolds ? refusal(repo, join(parent, 'data')) : { ok: true, folder: repo });
      // At the launch: a folder set before a data folder around it was stored with a trailing slash.
      writeFileSync(
        file(w),
        JSON.stringify({ recipes: { coding: repo }, teams: {}, dataFolders: { model_training: `${parent}/` } }),
      );
      const g = new FolderGate({
        ashaHome: w.places.ashaHome,
        locks: new FolderLocks(),
        target: () => Promise.resolve(CODING),
        places: () => Promise.resolve(w.places),
        preflight: () => Promise.reject(new Error('R11 must not run on a folder R10 refuses')),
        settled: () => Promise.resolve(),
      });
      expect(await g.check({ kind: 'recipe', id: 'coding' })).toEqual(refusal(repo, `${parent}/`));
      expect(w.logger.entries).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'refuses a coding folder given through a link that points into a data folder, naming its real path',
    async () => {
      const w = world();
      const data = join(w.places.home, 'datasets');
      const repo = repoAt(join(data, 'repo'));
      const shortcut = join(w.places.home, 'shortcut');
      symlinkSync(repo, shortcut);
      withData(w, data);
      expect(
        await setFolder({ target: CODING, path: shortcut, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual(refusal(repo, data));
      expect(JSON.parse(readFileSync(file(w), 'utf8'))).toStrictEqual({
        recipes: {},
        teams: {},
        dataFolders: { model_training: data },
      });
    },
    CASE_MS,
  );

  it('refuses a folders.json whose data folder is relative or empty, naming it', async () => {
    const w = world();
    for (const path of ['datasets/run', ''] as const) {
      withData(w, path);
      await expect(readFolders(w.places.ashaHome)).rejects.toThrow(
        `${file(w)} has the data folder of team model_training as ${JSON.stringify(path)}, not an absolute path`,
      );
    }
  });
});

// Every writer of folders.json holds its lock around the read-modify-write and re-checks the overlaps inside it (the
// review's R1-RELIABILITY-001): neither of two racing writers' entries is lost, and no overlapping pair is stored.
describe("a team's data folder (model-training-team R21, A19's store half)", () => {
  const file = (w: World): string => join(w.places.ashaHome, 'folders.json');
  const stored = (w: World): unknown => JSON.parse(readFileSync(file(w), 'utf8'));
  const set = (w: World, path: string) =>
    setDataFolder({ team: 'model_training', path, places: w.places, lock: w.lock });

  it(
    'stores an accepted real path under dataFolders at mode 0600, leaving recipes and teams as they were, and runs no git',
    async () => {
      const w = world();
      const team = repoAt(join(w.places.home, 'work', 'team'));
      await setFolder({
        target: { kind: 'team', id: 'pair', folderMembers: ['coder'] },
        path: team,
        places: w.places,
        checkTop: w.checkTop,
        lock: w.lock,
      });
      const data = join(w.places.home, 'training');
      mkdirSync(data);
      // Not a git repository: the data folder's rules are the roots rules alone.
      expect(await set(w, data)).toEqual({ ok: true, folder: data });
      expect(stored(w)).toStrictEqual({ recipes: {}, teams: { pair: team }, dataFolders: { model_training: data } });
      expect(statSync(file(w)).mode & 0o777).toBe(0o600);
      expect(existsSync(join(w.places.ashaHome, 'folders.json.lock'))).toBe(false);
    },
    CASE_MS,
  );

  it('refuses /, the home folder, ASHA_HOME, a folder under ~/Library and a path through a link, each naming the rule', async () => {
    const w = world();
    const { home, ashaHome } = w.places;
    const library = join(home, 'Library', 'Data');
    mkdirSync(library, { recursive: true });
    const real = join(home, 'real');
    mkdirSync(join(real, 'inner'), { recursive: true });
    symlinkSync(real, join(home, 'linked'));
    expect(await set(w, '/')).toEqual({ ok: false, reason: '/: it is /' });
    expect(await set(w, home)).toEqual({ ok: false, reason: `${home}: it is or contains the home folder ${home}` });
    expect(await set(w, ashaHome)).toEqual({
      ok: false,
      reason: `${ashaHome}: it is, contains or lies inside ASHA_HOME (${ashaHome})`,
    });
    expect(await set(w, library)).toEqual({ ok: false, reason: `${library}: it is or lies under ~/Library` });
    const through = join(home, 'linked', 'inner');
    expect(await set(w, through)).toEqual({
      ok: false,
      reason: `${through} is reached through a symbolic link (it is ${join(real, 'inner')})`,
    });
    expect(await set(w, join(home, 'missing'))).toEqual({ ok: false, reason: `${join(home, 'missing')} is not there` });
    // A plain file is no folder (the short review's R1-DESIGN-002).
    writeFileSync(join(home, 'rows.jsonl'), '{}\n');
    expect(await set(w, join(home, 'rows.jsonl'))).toEqual({
      ok: false,
      reason: `${join(home, 'rows.jsonl')} is not a folder`,
    });
    expect(existsSync(file(w))).toBe(false);
  });

  it(
    'refuses a path that is, contains or lies inside a coding folder, naming it, and is not stored',
    async () => {
      const w = world();
      const coding = repoAt(join(w.places.home, 'work', 'coding'));
      mkdirSync(join(coding, 'data'));
      await setFolder({ target: CODING, path: coding, places: w.places, checkTop: w.checkTop, lock: w.lock });
      const named = (path: string) => `${path} is, contains or lies inside the folder of recipe coding (${coding})`;
      expect(await set(w, coding)).toEqual({ ok: false, reason: named(coding) });
      expect(await set(w, join(coding, 'data'))).toEqual({ ok: false, reason: named(join(coding, 'data')) });
      expect(await set(w, join(w.places.home, 'work'))).toEqual({
        ok: false,
        reason: named(join(w.places.home, 'work')),
      });
      expect(stored(w)).toStrictEqual({ recipes: { coding }, teams: {} });
    },
    CASE_MS,
  );

  it(
    'checks the overlap again under the lock: a coding folder set while the data folder waits for it is named',
    async () => {
      const w = world();
      const coding = repoAt(join(w.places.home, 'work', 'coding'));
      // The data folder's set reads the file before the coding folder is stored, then waits on the lock for its write.
      writeFileSync(join(w.places.ashaHome, 'folders.json.lock'), '999999\n');
      let released = false;
      const lock: FoldersLock = {
        ...w.lock,
        isAlive: () => !released,
        sleep: async (ms) => {
          if (!released) {
            released = true;
            writeFileSync(file(w), `${JSON.stringify({ recipes: { coding }, teams: {} })}\n`, { mode: 0o600 });
          }
          // Resolved at once: the poll's wait is the injected clock's, never the real one (the short review's R1-LAT-002).
          await Promise.resolve(ms);
        },
      };
      expect(await setDataFolder({ team: 'model_training', path: coding, places: w.places, lock })).toEqual({
        ok: false,
        reason: `${coding} is, contains or lies inside the folder of recipe coding (${coding})`,
      });
      expect(stored(w)).toStrictEqual({ recipes: { coding }, teams: {} });
    },
    CASE_MS,
  );

  it("--unset-data-folder removes the team's data folder alone; one with none answers false", async () => {
    const w = world();
    const data = join(w.places.home, 'training');
    mkdirSync(data);
    writeFileSync(
      file(w),
      `${JSON.stringify({ recipes: { coding: '/x' }, teams: {}, dataFolders: { model_training: data, other: data } })}\n`,
      { mode: 0o600 },
    );
    expect(await unsetDataFolder(w.places.ashaHome, 'model_training', w.lock)).toBe(true);
    expect(stored(w)).toStrictEqual({ recipes: { coding: '/x' }, teams: {}, dataFolders: { other: data } });
    expect(await unsetDataFolder(w.places.ashaHome, 'model_training', w.lock)).toBe(false);
  });
});

describe("a data folder team's launch (model-training-team R21, A19's launch half)", () => {
  const file = (w: World): string => join(w.places.ashaHome, 'folders.json');
  const write = (w: World, folders: Folders): void => {
    writeFileSync(file(w), `${JSON.stringify(folders)}\n`, { mode: 0o600 });
  };
  const gate = (w: World) =>
    new DataFolderGate({ ashaHome: w.places.ashaHome, home: w.places.home, locks: new FolderLocks() });
  const LAUNCH = 'team model_training on channel a';

  it('refuses a team with no data folder set, naming --set-data-folder', async () => {
    const w = world();
    expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
      ok: false,
      reason:
        'team model_training has no data folder: set one with asha --set-data-folder team=model_training path=<path>',
    });
    write(w, { recipes: {}, teams: {}, dataFolders: { other: join(w.places.home, 'other') } });
    expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
      ok: false,
      reason:
        'team model_training has no data folder: set one with asha --set-data-folder team=model_training path=<path>',
    });
  });

  it('holds the folder, makes run/ in it, refuses a second launch naming the first, and holds again once released', async () => {
    const w = world();
    const data = join(w.places.home, 'training');
    mkdirSync(data);
    write(w, { recipes: {}, teams: {}, dataFolders: { model_training: data, twin: data } });
    const g = gate(w);
    const held = await g.hold('model_training', LAUNCH);
    expect(held).toEqual({ ok: true, folder: data, release: expect.any(Function) as unknown });
    expect(statSync(join(data, 'run')).isDirectory()).toBe(true);
    // Another channel's launch, and another team's whose data folder is the same: one folder, one run.
    expect(await g.hold('model_training', 'team model_training on channel b')).toEqual({
      ok: false,
      reason: `the folder ${data} is held by the launch ${LAUNCH}`,
    });
    expect(await g.hold('twin', 'team twin on channel c')).toEqual({
      ok: false,
      reason: `the folder ${data} is held by the launch ${LAUNCH}`,
    });
    if (!held.ok) throw new Error('held');
    held.release();
    expect(await g.hold('model_training', 'team model_training on channel b')).toEqual({
      ok: true,
      folder: data,
      release: expect.any(Function) as unknown,
    });
  });

  it('keeps a run/ already there, and refuses one that is a link, holding nothing', async () => {
    const w = world();
    const data = join(w.places.home, 'training');
    mkdirSync(join(data, 'run', 'datasets'), { recursive: true });
    write(w, { recipes: {}, teams: {}, dataFolders: { model_training: data } });
    const g = gate(w);
    const held = await g.hold('model_training', LAUNCH);
    expect(held.ok).toBe(true);
    expect(existsSync(join(data, 'run', 'datasets'))).toBe(true);
    const linked = join(w.places.home, 'linked-run');
    mkdirSync(join(linked, 'elsewhere'), { recursive: true });
    symlinkSync(join(linked, 'elsewhere'), join(linked, 'run'));
    write(w, { recipes: {}, teams: {}, dataFolders: { model_training: linked } });
    const g2 = gate(w);
    expect(await g2.hold('model_training', LAUNCH)).toEqual({
      ok: false,
      reason: `${join(linked, 'run')} is not a folder (a link?): the daemon stages into the data folder alone`,
    });
    // The refusal held nothing: the same folder, its run/ now a real one, is held again on the same locks.
    rmSync(join(linked, 'run'));
    mkdirSync(join(linked, 'run'));
    expect(await g2.hold('model_training', LAUNCH)).toEqual({
      ok: true,
      folder: linked,
      release: expect.any(Function) as unknown,
    });
  });

  it(
    "checks the set's rules again: a coding folder overlapping it, a link now on its path, or a folder gone, each named",
    async () => {
      const w = world();
      const coding = repoAt(join(w.places.home, 'work', 'coding'));
      const inside = join(coding, 'data');
      mkdirSync(inside);
      write(w, { recipes: { coding }, teams: {}, dataFolders: { model_training: inside } });
      expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
        ok: false,
        reason: `${inside} is, contains or lies inside the folder of recipe coding (${coding})`,
      });
      write(w, { recipes: {}, teams: { pair: inside }, dataFolders: { model_training: coding } });
      expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
        ok: false,
        reason: `${coding} is, contains or lies inside the folder of team pair (${inside})`,
      });
      const real = join(w.places.home, 'real');
      mkdirSync(real);
      symlinkSync(real, join(w.places.home, 'linked'));
      write(w, { recipes: {}, teams: {}, dataFolders: { model_training: join(w.places.home, 'linked') } });
      expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
        ok: false,
        reason: `${join(w.places.home, 'linked')} is reached through a symbolic link (it is ${real})`,
      });
      write(w, { recipes: {}, teams: {}, dataFolders: { model_training: w.places.ashaHome } });
      expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
        ok: false,
        reason: `${w.places.ashaHome}: it is, contains or lies inside ASHA_HOME (${w.places.ashaHome})`,
      });
      write(w, { recipes: {}, teams: {}, dataFolders: { model_training: join(w.places.home, 'gone') } });
      expect(await gate(w).hold('model_training', LAUNCH)).toEqual({
        ok: false,
        reason: `${join(w.places.home, 'gone')} is not there`,
      });
    },
    CASE_MS,
  );
});

describe("folders.json's writers (R10)", () => {
  const TEAM: FolderTarget = { kind: 'team', id: 'pair', folderMembers: ['coder'] };
  const file = (w: World): string => join(w.places.ashaHome, 'folders.json');
  const stored = (w: World): unknown => JSON.parse(readFileSync(file(w), 'utf8'));

  /** A checkTop that lets no caller past until `n` have reached it, so each writer's read precedes every write. */
  function together(w: World, n: number): (folder: string) => ReturnType<typeof checkRepositoryTop> {
    let reached = 0;
    let open!: () => void;
    const all = new Promise<void>((resolve) => (open = resolve));
    return async (folder) => {
      reached += 1;
      if (reached === n) open();
      await all;
      return w.checkTop(folder);
    };
  }

  it(
    'keeps both entries of two writers racing, the lock gone after',
    async () => {
      const w = world();
      const one = repoAt(join(w.places.home, 'work', 'one'));
      const two = repoAt(join(w.places.home, 'work', 'two'));
      const checkTop = together(w, 2);
      expect(
        await Promise.all([
          setFolder({ target: CODING, path: one, places: w.places, checkTop, lock: w.lock }),
          setFolder({ target: TEAM, path: two, places: w.places, checkTop, lock: w.lock }),
        ]),
      ).toEqual([
        { ok: true, folder: one },
        { ok: true, folder: two },
      ]);
      expect(stored(w)).toStrictEqual({ recipes: { coding: one }, teams: { pair: two } });
      expect(statSync(file(w)).mode & 0o777).toBe(0o600);
      expect(existsSync(join(w.places.ashaHome, 'folders.json.lock'))).toBe(false);
    },
    CASE_MS,
  );

  it(
    'stores one of two racing writers whose folders overlap, refusing the other naming it',
    async () => {
      const w = world();
      const outer = repoAt(join(w.places.home, 'work', 'outer'));
      const inner = repoAt(join(outer, 'inner'));
      const checkTop = together(w, 2);
      const results = await Promise.all([
        setFolder({ target: CODING, path: outer, places: w.places, checkTop, lock: w.lock }),
        setFolder({ target: TEAM, path: inner, places: w.places, checkTop, lock: w.lock }),
      ]);
      // Which writer takes the lock first is not fixed: either way exactly one is stored, the other refused naming it.
      const outerWon = [
        { ok: true, folder: outer },
        { ok: false, reason: `${inner} is, contains or lies inside the folder of recipe coding (${outer})` },
      ];
      const innerWon = [
        { ok: false, reason: `${outer} is, contains or lies inside the folder of team pair (${inner})` },
        { ok: true, folder: inner },
      ];
      expect([outerWon, innerWon]).toContainEqual(results);
      expect(stored(w)).toStrictEqual(
        results[0].ok ? { recipes: { coding: outer }, teams: {} } : { recipes: {}, teams: { pair: inner } },
      );
    },
    CASE_MS,
  );

  it(
    "keeps a data folder another writer stored during the set's git checks, and refuses a set it now overlaps",
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      const elsewhere = join(w.places.home, 'datasets');
      const inside = join(repo, 'datasets');
      for (const [data, result] of [
        [elsewhere, { ok: true, folder: repo }],
        [
          inside,
          {
            ok: false,
            reason: `${repo} is, contains or lies inside the data folder of team model_training (${inside})`,
          },
        ],
      ] as const) {
        writeFileSync(file(w), JSON.stringify({ recipes: {}, teams: {} }));
        const checkTop = (folder: string): ReturnType<typeof checkRepositoryTop> => {
          writeFileSync(file(w), JSON.stringify({ recipes: {}, teams: {}, dataFolders: { model_training: data } }));
          return w.checkTop(folder);
        };
        expect(await setFolder({ target: CODING, path: repo, places: w.places, checkTop, lock: w.lock })).toEqual(
          result,
        );
        expect(stored(w)).toStrictEqual({
          recipes: result.ok ? { coding: repo } : {},
          teams: {},
          dataFolders: { model_training: data },
        });
      }
    },
    CASE_MS,
  );

  it(
    'refuses a set and an unset while another live writer holds the lock past the bound, naming it, the file unchanged',
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      const before = JSON.stringify({ recipes: { coding: repo }, teams: {} });
      writeFileSync(file(w), before);
      const lockFile = join(w.places.ashaHome, 'folders.json.lock');
      writeFileSync(lockFile, '424242');
      const alive: number[] = [];
      // A fake clock the pause moves on: the wait is measured exactly, in no real time (the evening review's R1-LAT-001).
      let clock = 0;
      const slept: number[] = [];
      const lock: FoldersLock = {
        ...w.lock,
        isAlive: (pid) => {
          alive.push(pid);
          return true;
        },
        waitMs: 100,
        now: () => clock,
        sleep: (ms) => {
          slept.push(ms);
          clock += ms;
          return Promise.resolve();
        },
      };
      const held = new FoldersLocked(lockFile, 424_242, 100);
      expect(held.message).toBe(`${lockFile} is held by live process 424242; waited 100 ms for it`);
      const other = repoAt(join(w.places.home, 'work', 'other'));
      await expect(
        setFolder({ target: TEAM, path: other, places: w.places, checkTop: w.checkTop, lock }),
      ).rejects.toEqual(held);
      expect([slept, clock]).toEqual([[25, 25, 25, 25], 100]);
      clock = 0;
      await expect(unsetFolder(w.places.ashaHome, CODING, lock)).rejects.toEqual(held);
      expect([slept.length, clock]).toEqual([8, 100]);
      expect(new Set(alive)).toEqual(new Set([424242]));
      expect(readFileSync(file(w), 'utf8')).toBe(before);
      expect(readFileSync(lockFile, 'utf8')).toBe('424242');
    },
    CASE_MS,
  );
});

// A10's launch half (R10, R11): a launch with no folder fails naming --set-folder; R11 in full runs on its folder before
// any container starts; and while a launch holds a folder, a second launch naming it is refused naming the first.
describe('the launch of a folder member (R10, R11, A10)', () => {
  /** The gate on `w`'s places, the target read through `target` at each launch, and the routes' work on a folder `settled`. */
  function gate(
    w: World,
    over: {
      readonly target?: () => FolderTarget;
      readonly settled?: (folder: string) => Promise<void>;
    } = {},
  ) {
    const place = shapeHome();
    const runner = new RecordingRunner();
    const git = shapeGit(place, runner);
    const logger = new RecordingLogger();
    const locks = new FolderLocks();
    const targets: unknown[] = [];
    const g = new FolderGate({
      ashaHome: w.places.ashaHome,
      locks,
      target: (owner) => {
        targets.push(owner);
        return Promise.resolve((over.target ?? (() => CODING))());
      },
      places: () => Promise.resolve(w.places),
      preflight: (folder, where) =>
        preflight({ git, folder, lookupExcludes: excludesIn(place, tempFolder('asha-user-'), runner), logger, where }),
      settled: over.settled ?? (() => Promise.resolve()),
    });
    return { g, logger, locks, targets };
  }
  const RECIPE = { kind: 'recipe', id: 'coding' } as const;

  it('fails a launch with no folder set, naming --set-folder, at the check and at the hold', async () => {
    const { g } = gate(world());
    const reason = 'recipe coding has no folder: set one with asha --set-folder recipe=coding path=<path>';
    expect(await g.check(RECIPE)).toEqual({ ok: false, reason });
    expect(await g.hold(RECIPE, 'recipe coding on main')).toEqual({ ok: false, reason });
  });

  it(
    'runs R11 in full on the folder at the check, refusing a folder that fails it',
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      expect(
        await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock }),
      ).toEqual({
        ok: true,
        folder: repo,
      });
      const { g, logger, targets } = gate(w);
      expect(await g.check(RECIPE)).toEqual({ ok: true, folder: repo });
      expect(targets).toEqual([RECIPE]);
      writeFileSync(join(repo, 'untracked.txt'), 'x\n');
      expect(await g.check(RECIPE)).toEqual({
        ok: false,
        reason: 'the folder has changed or untracked files: untracked.txt',
      });
      expect(logger.events()).toEqual(['repo.preflight_refused']);
    },
    CASE_MS,
  );

  it(
    'dataFolders: refuses at the launch a folder a data folder set since now overlaps, naming it (A28)',
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock });
      const data = join(repo, 'datasets');
      mkdirSync(data);
      const file = join(w.places.ashaHome, 'folders.json');
      const folders = JSON.parse(readFileSync(file, 'utf8')) as Folders;
      writeFileSync(file, JSON.stringify({ ...folders, dataFolders: { model_training: data } }));
      const { g, logger } = gate(w);
      expect(await g.check(RECIPE)).toEqual({
        ok: false,
        reason: `${repo} is, contains or lies inside the data folder of team model_training (${data})`,
      });
      // Refused by R10's rule before R11 ran on it.
      expect(logger.entries).toEqual([]);
    },
    CASE_MS,
  );

  it(
    'refuses a second launch naming a held folder, naming the first, at the check and the hold, until released',
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock });
      // The routes' work on the folder, in hand until `settle` is called.
      let settle!: () => void;
      const work = new Promise<void>((resolve) => (settle = resolve));
      const asked: string[] = [];
      const { g, locks } = gate(w, {
        settled: (folder) => {
          asked.push(folder);
          return work;
        },
      });
      const first = await g.hold(RECIPE, 'recipe coding on main');
      expect(first.ok && first.folder).toBe(repo);
      const reason = `the folder ${repo} is held by the launch recipe coding on main`;
      expect(await g.check(RECIPE)).toEqual({ ok: false, reason });
      expect(await g.hold(RECIPE, 'recipe coding on lab')).toEqual({ ok: false, reason });
      if (first.ok) first.release();
      // Released at its agent's end, but held while a copy-out of it is still writing.
      expect(asked).toEqual([repo]);
      expect(await g.check(RECIPE)).toEqual({ ok: false, reason });
      settle();
      await work;
      await Promise.resolve();
      expect(locks.holder(repo)).toBeUndefined();
      expect(await g.check(RECIPE)).toEqual({ ok: true, folder: repo });
    },
    CASE_MS,
  );

  it(
    "runs R10's checks again at the launch: a recipe moved to a provider model since its folder was set is refused by R10's rule",
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock });
      const { g, logger } = gate(w, { target: () => ({ ...CODING, localChatModels: false }) });
      expect(await g.check(RECIPE)).toEqual({
        ok: false,
        reason:
          'recipe coding names a model that is not a catalogue chat model served locally, so it may have no folder',
      });
      // Refused before R11 ran: nothing logged.
      expect(logger.events()).toEqual([]);
    },
    CASE_MS,
  );

  it(
    "runs R10's places at the launch: a folder that now lies inside a recipe's root is refused naming it",
    async () => {
      const w = world();
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      await setFolder({ target: CODING, path: repo, places: w.places, checkTop: w.checkTop, lock: w.lock });
      const rooted: World = {
        ...w,
        places: {
          ...w.places,
          definitionRoots: [{ name: "recipes/reader.json's root work", path: join(w.places.home, 'work') }],
        },
      };
      const { g } = gate(rooted);
      expect(await g.check(RECIPE)).toEqual({
        ok: false,
        reason: `${repo} is, contains or lies inside the root of recipes/reader.json's root work (${join(w.places.home, 'work')})`,
      });
    },
    CASE_MS,
  );
});

/** The coding team's real team.json: the director and the six model members, by name (coding-team R12). */
const CODING_TEAM = JSON.parse(readFileSync('modules/coding_team/team.json', 'utf8')) as {
  readonly members: readonly { readonly name: string; readonly recipe: string }[];
};
/** The real images' image.json: the director's says `"folder": true`, the members' `"workspace": true` (R1, R11). */
const DIRECTOR_IMAGE = JSON.parse(readFileSync('images/coding-team-director/image.json', 'utf8')) as {
  readonly folder?: boolean;
};
const MEMBER_IMAGE = JSON.parse(readFileSync('images/coding-team-member/image.json', 'utf8')) as {
  readonly workspace?: boolean;
  readonly loopTools: unknown;
};

/**
 * The coding team as the definitions load it, its members and modes the pack's: the director on a stand-in of the
 * director's image and the six on one of the member image, each image saying what the real one says; `folderMember`
 * names a model member whose image also says `"folder": true` (the variant), or none.
 */
async function codingTeamDefinitions(folderMember?: string): Promise<Definitions> {
  const recipe = (name: string): Record<string, unknown> =>
    name === 'director'
      ? { ...FIXTURE_RECIPE, id: name, image: 'director-image', messageTimeoutMs: 120_000 }
      : {
          ...FIXTURE_RECIPE,
          id: name,
          image: name === folderMember ? 'folder-member-image' : 'member-image',
          messageTimeoutMs: 450_000,
          memberTask: { callLimit: 40, opencodeBoundMs: 420_000, memoryGiB: 2, cpus: 3 },
        };
  const tree: Record<string, string> = {
    'images/director-image/Dockerfile': 'FROM scratch\n',
    'images/director-image/image.json': JSON.stringify({ tools: [], folder: DIRECTOR_IMAGE.folder }),
    'dist/images/director-image/src/main.js': '// director\n',
    'images/member-image/Dockerfile': 'FROM scratch\n',
    'images/member-image/image.json': JSON.stringify({
      tools: [],
      workspace: MEMBER_IMAGE.workspace,
      loopTools: MEMBER_IMAGE.loopTools,
    }),
    'images/member-image/opencode.json': '{}\n',
    'dist/images/member-image/src/main.js': '// member\n',
    'images/folder-member-image/Dockerfile': 'FROM scratch\n',
    'images/folder-member-image/image.json': JSON.stringify({ tools: [], folder: true }),
    'dist/images/folder-member-image/src/main.js': '// member\n',
    'teams/coding_team/team.json': readFileSync('modules/coding_team/team.json', 'utf8'),
  };
  for (const m of CODING_TEAM.members) tree[`teams/coding_team/${m.recipe}`] = JSON.stringify(recipe(m.name));
  return new Definitions(await persistenceRoot(tree));
}

describe("the coding team's folder (coding-team R1, A1)", () => {
  const TEAM_OWNER = { kind: 'team', id: 'coding_team' } as const;

  /** R11's check on a folder, its refusal logged with the team's name. */
  function teamCheckTop(w: World): (folder: string) => ReturnType<typeof checkRepositoryTop> {
    const place = shapeHome();
    const runner = new RecordingRunner();
    const git = shapeGit(place, runner);
    return (folder) =>
      checkRepositoryTop({
        git,
        folder,
        lookupExcludes: excludesIn(place, w.places.home, runner),
        logger: w.logger,
        where: { team: 'coding_team' },
      });
  }

  it(
    'loads the team with the director as its one folder member, the six members on workspace images',
    async () => {
      expect([DIRECTOR_IMAGE.folder, MEMBER_IMAGE.workspace]).toEqual([true, true]);
      expect(CODING_TEAM.members.map((m) => m.name)).toEqual([
        'director',
        'analyst',
        'tester',
        'coder',
        'code-reviewer',
        'test-reviewer',
        'skeptic',
      ]);
      expect(await folderTarget(await codingTeamDefinitions(), TEAM_OWNER)).toEqual({
        kind: 'team',
        id: 'coding_team',
        folderMembers: ['director'],
      });
    },
    CASE_MS,
  );

  it(
    'stores a repository as the team folder, and refuses a plain folder as not a git repository, at error',
    async () => {
      const w = world();
      const target = await folderTarget(await codingTeamDefinitions(), TEAM_OWNER);
      const checkTop = teamCheckTop(w);
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      const plain = join(w.places.home, 'plain');
      mkdirSync(plain);
      expect(await setFolder({ target, path: plain, places: w.places, checkTop, lock: w.lock })).toEqual({
        ok: false,
        reason: NOT_A_REPOSITORY,
      });
      expect(NOT_A_REPOSITORY).toBe('not a git repository: access denied');
      expect(w.logger.entries.map((e) => [e.level, e.event, e.fields['violation'], e.fields['team']])).toEqual([
        ['error', 'repo.preflight_refused', 'not-a-repository', 'coding_team'],
      ]);
      expect(await setFolder({ target, path: repo, places: w.places, checkTop, lock: w.lock })).toEqual({
        ok: true,
        folder: repo,
      });
      expect(JSON.parse(readFileSync(join(w.places.ashaHome, 'folders.json'), 'utf8'))).toEqual({
        recipes: {},
        teams: { coding_team: repo },
      });
    },
    CASE_MS,
  );

  it(
    'refuses the variant whose analyst image also says "folder": true, as R10 refuses two folder members',
    async () => {
      const w = world();
      const target = await folderTarget(await codingTeamDefinitions('analyst'), TEAM_OWNER);
      expect(target).toEqual({ kind: 'team', id: 'coding_team', folderMembers: ['director', 'analyst'] });
      const repo = repoAt(join(w.places.home, 'work', 'repo'));
      const reason = 'team coding_team has 2 members whose images say "folder": true; exactly one may have its folder';
      expect(
        await setFolder({ target, path: repo, places: w.places, checkTop: teamCheckTop(w), lock: w.lock }),
      ).toEqual({ ok: false, reason });
      // And at the launch, as the definitions are then, even with a folder already stored for the team.
      writeFileSync(
        join(w.places.ashaHome, 'folders.json'),
        JSON.stringify({ recipes: {}, teams: { coding_team: repo } }),
      );
      const gate = new FolderGate({
        ashaHome: w.places.ashaHome,
        locks: new FolderLocks(),
        target: () => Promise.resolve(target),
        places: () => Promise.resolve(w.places),
        preflight: () => Promise.resolve({ ok: true }),
        settled: () => Promise.resolve(),
      });
      expect(await gate.check(TEAM_OWNER)).toEqual({ ok: false, reason });
      expect(w.logger.entries).toEqual([]);
    },
    CASE_MS,
  );

  it('fails a launch of the team with no folder set, naming --set-folder', async () => {
    const w = world();
    const gate = new FolderGate({
      ashaHome: w.places.ashaHome,
      locks: new FolderLocks(),
      target: () => Promise.resolve({ kind: 'team', id: 'coding_team', folderMembers: ['director'] }),
      places: () => Promise.resolve(w.places),
      preflight: () => Promise.resolve({ ok: true }),
      settled: () => Promise.resolve(),
    });
    const reason = 'team coding_team has no folder: set one with asha --set-folder team=coding_team path=<path>';
    expect(await gate.check(TEAM_OWNER)).toEqual({ ok: false, reason });
    expect(await gate.hold(TEAM_OWNER, 'team coding_team on main')).toEqual({ ok: false, reason });
  });

  it("answers a second task message in the Requirements' words, starting no run and asking no consult", async () => {
    const posts: unknown[] = [];
    const consults: unknown[] = [];
    const context = {
      post: (request: unknown) => {
        posts.push(request);
        return Promise.resolve({});
      },
      consult: (request: unknown) => {
        consults.push(request);
        return Promise.resolve({ ok: false, reason: 'refused' });
      },
    } as unknown as AgentContext;
    const delivery = (id: string, text: string): Delivery =>
      ({ deliveryId: id, message: { conversation: `c-${id}`, text } }) as unknown as Delivery;
    const runs: string[] = [];
    let release!: () => void;
    const running = new Promise<void>((resolve) => (release = resolve));
    const hooks = oneTask({
      run: async (d) => {
        runs.push(d.message.text);
        await running;
      },
      gathered: (d) => d.deliveryId === 'gather',
    });
    const first = hooks.handler(delivery('d-1', 'Add clamp.'), context);
    // While the run goes on: a gather of its consult is the run's; a second task is answered, changing nothing.
    await hooks.whileBusy(delivery('gather', 'the analyst answered'), delivery('d-1', 'Add clamp.'), context);
    await hooks.whileBusy(delivery('d-2', 'Fix sum.'), delivery('d-1', 'Add clamp.'), context);
    release();
    await first;
    // After it: the handler answers the same.
    await hooks.handler(delivery('d-3', 'Add max.'), context);
    expect(SECOND_TASK).toBe('this run has its task; launch the team again');
    expect(runs).toEqual(['Add clamp.']);
    expect(posts).toEqual([
      { conversation: 'c-d-2', kind: 'output', text: SECOND_TASK },
      { conversation: 'c-d-3', kind: 'output', text: SECOND_TASK },
    ]);
    expect(consults).toEqual([]);
  });
});
