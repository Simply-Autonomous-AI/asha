// `asha --set-folder` and `asha --unset-folder` (docs/plans/archive/coding-agent.md R10; A10's CLI half): the CLI alone writes
// ASHA_HOME/folders.json, never through the daemon (the lead's call of 2026-11-26, following --set-secret). The
// target is read from the tree's definitions: a recipe's image's "folder", its model or ladder rungs, a team's folder
// members; the places from the CLI's own home, ASHA_HOME and root; every recipe's and team's roots; and R11's checks
// 1 and 2a by the host's real git. Each refusal is one ✗ line and exit 1, with nothing stored.
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli, type CliContext } from '../../src/cli/commands.js';
import { FOLDERS_LOCK_WAIT_MS, launchFolder, readFolders } from '../../src/daemon/repo/settings.js';
import { EXIT } from '../../src/shared/lines.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { plainGit } from '../helpers/git-repos.js';

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'ladders');
const SET_USAGE = 'usage: asha --set-folder recipe=<id>|team=<id> path=<path>\n';
const UNSET_USAGE = 'usage: asha --unset-folder recipe=<id>|team=<id>\n';
/** A pid the test's liveness probe calls live: another writer holding folders.json's lock. */
const LIVE_WRITER = 424_242;
/**
 * The lock case's timeout: its clock is fake, but each of its 401 tries at the lock is real file work (a pid file
 * written, linked, read and removed: pid-lock.ts), so its time is the disk's and the CPU's. 575 ms alone; under load
 * 2026-11-30 (four copies of it, the persistence files and the audio probe at once) 8.1 s to 14.9 s with no try stuck,
 * past vitest's 5 s, at which whole-suite runs failed it. 40 s is 2.7 times the slowest.
 */
const LOCK_CASE_TIMEOUT_MS = 40_000;

interface World {
  readonly root: string;
  readonly home: string;
  readonly ashaHome: string;
  readonly cwd: string;
  readonly made: string[];
}

let w: World;
/** The CLI's clock and pause, faked: folders.json's lock wait is measured exactly, in no real time (R1-LAT-001). */
let clock = 0;
const slept: number[] = [];

/** A recipe of the tree, on the small fixture model unless `over` says otherwise. */
const recipe = (id: string, image: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id,
    image,
    description: `The ${id}.`,
    prompt: 'You code.',
    model: 'small-model',
    startupTimeoutMs: 60_000,
    messageTimeoutMs: 600_000,
    chat: {},
    tools: [],
    ...over,
  });

function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}

/** A git work tree's top, made with the host's git, none of the user's global or system git settings read. */
function repository(path: string): string {
  mkdirSync(path, { recursive: true });
  plainGit(path, ['init', '-q']);
  return realpathSync(path);
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'asha-cli-folders-root-'));
  cpSync(FIXTURE, root, { recursive: true });
  // The ladder fixture's coder names `default-image`; give it a folder image, and a plain one beside it.
  write(join(root, 'images', 'default-image', 'image.json'), JSON.stringify({ tools: [], folder: true }));
  write(join(root, 'images', 'plain-image', 'image.json'), JSON.stringify({ tools: [] }));
  for (const image of ['default-image', 'plain-image'])
    write(join(root, 'images', image, 'Dockerfile'), 'FROM scratch\n');
  write(join(root, 'recipes', 'solo.json'), recipe('solo', 'default-image'));
  write(join(root, 'recipes', 'plain.json'), recipe('plain', 'plain-image'));
  write(join(root, 'recipes', 'hosted.json'), recipe('hosted', 'default-image', { model: 'cloud/big' }));
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'asha-cli-folders-home-')));
  const docs = join(home, 'docs');
  mkdirSync(docs);
  write(
    join(root, 'recipes', 'reader.json'),
    recipe('reader', 'plain-image', { roots: [{ name: 'docs', path: docs, mode: 'read' }] }),
  );
  const team = (id: string, members: readonly { name: string; recipe: string }[]) => {
    write(
      join(root, 'teams', id, 'team.json'),
      JSON.stringify({ id, description: `The ${id}.`, entry: members[0]?.name, members }),
    );
  };
  team('pair', [
    { name: 'coder', recipe: 'coder.json' },
    { name: 'reviewer', recipe: 'reviewer.json' },
  ]);
  write(join(root, 'teams', 'pair', 'coder.json'), recipe('coder', 'default-image'));
  write(join(root, 'teams', 'pair', 'reviewer.json'), recipe('reviewer', 'plain-image'));
  team('twins', [
    { name: 'one', recipe: 'one.json' },
    { name: 'two', recipe: 'two.json' },
  ]);
  write(join(root, 'teams', 'twins', 'one.json'), recipe('one', 'default-image'));
  write(join(root, 'teams', 'twins', 'two.json'), recipe('two', 'default-image'));
  // A team that takes a data folder (model-training-team R21, Answered 34).
  write(
    join(root, 'teams', 'trainer', 'team.json'),
    JSON.stringify({
      id: 'trainer',
      description: 'The trainer.',
      entry: 'lead',
      members: [{ name: 'lead', recipe: 'lead.json' }],
      dataFolder: true,
    }),
  );
  write(join(root, 'teams', 'trainer', 'lead.json'), recipe('lead', 'plain-image'));
  const ashaHome = mkdtempSync(join(tmpdir(), 'asha-cli-folders-asha-'));
  w = { root, home, ashaHome, cwd: home, made: [root, home, ashaHome] };
});

afterEach(() => {
  for (const dir of w.made) rmSync(dir, { recursive: true, force: true });
});

/** Runs `asha <argv>` with the world's home, ASHA_HOME, root and working folder. */
async function asha(argv: readonly string[], logger = new RecordingLogger()) {
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    env: { ASHA_HOME: w.ashaHome, PATH: process.env['PATH'] ?? '' },
    root: w.root,
    cwd: () => w.cwd,
    homeDir: () => w.home,
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => err.push(text),
    terminal: { stdout: false, stderr: false },
    createLogger: () => logger,
    pid: process.pid,
    isAlive: (pid: number) => pid === process.pid || pid === LIVE_WRITER,
    now: () => clock,
    sleep: (ms: number) => {
      slept.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  } as unknown as CliContext;
  const code = await runCli(argv, ctx);
  return { code, out: out.join(''), err: err.join(''), logger };
}

async function stored(): Promise<unknown> {
  return JSON.parse(await readFile(join(w.ashaHome, 'folders.json'), 'utf8'));
}

function noFile(): boolean {
  try {
    statSync(join(w.ashaHome, 'folders.json'));
    return false;
  } catch {
    return true;
  }
}

describe('asha --set-folder and --unset-folder (coding-agent R10, A10)', () => {
  it("stores a recipe's repository, its real path, in folders.json at mode 0600, and a team's for its one folder member", async () => {
    const repo = repository(join(w.home, 'work', 'app'));
    const ladder = repository(join(w.home, 'work', 'ladder'));
    const team = repository(join(w.home, 'work', 'team'));
    // The path as given, relative to the working folder.
    w = { ...w, cwd: join(w.home, 'work') };
    expect(await asha(['--set-folder', 'recipe=solo', 'path=app'])).toMatchObject({
      code: EXIT.ok,
      out: `folder of recipe solo set: ${repo}\n`,
      err: '',
    });
    // A ladder whose every rung is a catalogue chat model (the fixture's three).
    expect(await asha(['--set-folder', 'recipe=coder', `path=${ladder}`])).toMatchObject({
      code: EXIT.ok,
      out: `folder of recipe coder set: ${ladder}\n`,
      err: '',
    });
    expect(await asha(['--set-folder', 'team=pair', `path=${team}`])).toMatchObject({
      code: EXIT.ok,
      out: `folder of team pair set: ${team}\n`,
      err: '',
    });
    expect(await stored()).toStrictEqual({ recipes: { solo: repo, coder: ladder }, teams: { pair: team } });
    expect(statSync(join(w.ashaHome, 'folders.json')).mode & 0o777).toBe(0o600);
  });

  it('removes a folder, and says so when there is none', async () => {
    const repo = repository(join(w.home, 'app'));
    await asha(['--set-folder', 'recipe=solo', `path=${repo}`]);
    expect(await asha(['--unset-folder', 'recipe=solo'])).toMatchObject({
      code: EXIT.ok,
      out: 'folder of recipe solo removed\n',
      err: '',
    });
    expect(await stored()).toStrictEqual({ recipes: {}, teams: {} });
    expect(await asha(['--unset-folder', 'team=pair'])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: '✗ team pair has no folder set\n',
    });
  });

  it.each([
    ['plain', `recipe plain's image does not say "folder": true, so it may have no folder`],
    [
      'hosted',
      'recipe hosted names a model that is not a catalogue chat model served locally, so it may have no folder',
    ],
  ])('refuses recipe %s, naming the rule, with nothing stored', async (id, reason) => {
    const repo = repository(join(w.home, 'app'));
    expect(await asha(['--set-folder', `recipe=${id}`, `path=${repo}`])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: `✗ ${reason}\n`,
    });
    expect(noFile()).toBe(true);
  });

  it('refuses a team of two folder members', async () => {
    const repo = repository(join(w.home, 'app'));
    expect(await asha(['--set-folder', 'team=twins', `path=${repo}`])).toMatchObject({
      code: EXIT.failed,
      err: '✗ team twins has 2 members whose images say "folder": true; exactly one may have its folder\n',
    });
    expect(noFile()).toBe(true);
  });

  it("refuses the folder asha runs from, ASHA_HOME and a recipe's root, each by its rule", async () => {
    const inRoot = realpathSync(w.root);
    const docs = join(w.home, 'docs');
    const ashaHome = realpathSync(w.ashaHome);
    // The root and ASHA_HOME lie outside the home here, so the test folder rule is the one that refuses them; a
    // folder under the home that holds either is refused by its own rule.
    const results = [
      await asha(['--set-folder', 'recipe=solo', `path=${docs}`]),
      await asha(['--set-folder', 'recipe=solo', `path=${inRoot}`]),
      await asha(['--set-folder', 'recipe=solo', `path=${ashaHome}`]),
    ];
    expect(results.map((r) => [r.code, r.err])).toEqual([
      [EXIT.failed, `✗ ${docs} is, contains or lies inside the root of recipes/reader.json's root docs (${docs})\n`],
      [
        EXIT.failed,
        `✗ ${inRoot} is not inside the home folder ${w.home}, nor a folder asha-coding-test-* directly inside ${realpathSync(tmpdir())}\n`,
      ],
      [
        EXIT.failed,
        `✗ ${ashaHome} is not inside the home folder ${w.home}, nor a folder asha-coding-test-* directly inside ${realpathSync(tmpdir())}\n`,
      ],
    ]);
    expect(noFile()).toBe(true);
  });

  it('refuses the folder asha runs from when it lies in the home', async () => {
    const root = join(w.home, 'asha');
    cpSync(w.root, root, { recursive: true });
    w = { ...w, root };
    expect(await asha(['--set-folder', 'recipe=solo', `path=${join(root, 'recipes')}`])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: `✗ ${join(root, 'recipes')} is, contains or lies inside the folder asha runs from (${root})\n`,
    });
    expect(noFile()).toBe(true);
  });

  it('refuses a folder reached through a link', async () => {
    repository(join(w.home, 'real', 'app'));
    symlinkSync(join(w.home, 'real'), join(w.home, 'link'));
    expect(await asha(['--set-folder', 'recipe=solo', `path=${join(w.home, 'link', 'app')}`])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: `✗ ${join(w.home, 'link', 'app')} is reached through a symbolic link (${join(w.home, 'link')} is ${join(w.home, 'real')})\n`,
    });
    expect(noFile()).toBe(true);
  });

  it.each([
    ['{not json', "is not JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)"],
    ['{"recipes": {}}', 'is not {"recipes": {...}, "teams": {...}, "dataFolders"?: {...}} of paths'],
  ])(
    'answers a folders.json of %j with one ✗ line naming it, at the set and the unset, and leaves it',
    async (text, problem) => {
      const repo = repository(join(w.home, 'app'));
      const file = join(w.ashaHome, 'folders.json');
      writeFileSync(file, text);
      // The set reads the file through ASHA_HOME's real path, the unset through ASHA_HOME as given.
      const runs = [
        await asha(['--set-folder', 'recipe=solo', `path=${repo}`]),
        await asha(['--unset-folder', 'recipe=solo']),
      ];
      expect(runs.map((run) => [run.code, run.out, run.err])).toEqual([
        [EXIT.failed, '', `✗ ${join(realpathSync(w.ashaHome), 'folders.json')} ${problem}\n`],
        [EXIT.failed, '', `✗ ${file} ${problem}\n`],
      ]);
      expect(await readFile(file, 'utf8')).toBe(text);
    },
  );

  it('refuses through asha --set-folder each place R10 lists, naming its rule, with nothing stored (A10)', async () => {
    const { home } = w;
    const tmp = realpathSync(tmpdir());
    // ASHA_HOME under the home, so its own rule, not the home rule, is the one that refuses it.
    const ashaHome = join(home, 'asha-home');
    mkdirSync(ashaHome);
    w = { ...w, ashaHome };
    const config = repository(join(home, '.config', 'x'));
    const library = repository(join(home, 'Library', 'x'));
    const repo = repository(join(home, 'app'));
    mkdirSync(join(repo, 'sub'));
    const misnamed = repository(join(mkdtempSync(join(tmpdir(), 'asha-cli-folders-misnamed-')), 'repo'));
    w.made.push(dirname(misnamed));
    // A team whose member names a root under the home.
    const teamRoot = join(home, 'shared');
    mkdirSync(teamRoot);
    write(
      join(w.root, 'teams', 'rooted', 'team.json'),
      JSON.stringify({
        id: 'rooted',
        description: 'The rooted.',
        entry: 'r',
        members: [{ name: 'r', recipe: 'r.json' }],
      }),
    );
    write(
      join(w.root, 'teams', 'rooted', 'r.json'),
      recipe('r', 'plain-image', { roots: [{ name: 'shared', path: teamRoot, mode: 'read' }] }),
    );
    // Another recipe's folder, and a team's: recipe coder's and team pair's, set first.
    const theirs = repository(join(home, 'theirs'));
    const coders = repository(join(home, 'coders'));
    expect((await asha(['--set-folder', 'team=pair', `path=${theirs}`])).code).toBe(EXIT.ok);
    expect((await asha(['--set-folder', 'recipe=coder', `path=${coders}`])).err).toBe('');
    const notInHome = (path: string) =>
      `${path} is not inside the home folder ${home}, nor a folder asha-coding-test-* directly inside ${tmp}`;
    const cases: readonly (readonly [string, string])[] = [
      [home, `${home} is the home folder itself`],
      [config, `${config} lies inside ${join(home, '.config')}, a folder whose name begins with "."`],
      [library, `${library} lies inside ~/Library`],
      // A folder outside the home that is not there: refused before any other rule, whether or not /opt/homebrew is.
      ['/opt/homebrew/x', '/opt/homebrew/x is not there'],
      [ashaHome, `${ashaHome}: it is, contains or lies inside ASHA_HOME (${ashaHome})`],
      [coders, `${coders} is, contains or lies inside the folder of recipe coder (${coders})`],
      [theirs, `${theirs} is, contains or lies inside the folder of team pair (${theirs})`],
      [teamRoot, `${teamRoot} is, contains or lies inside the root of teams/rooted/r.json's root shared (${teamRoot})`],
      [tmp, notInHome(tmp)],
      [misnamed, notInHome(misnamed)],
    ];
    const runs = [];
    for (const [path] of cases) runs.push(await asha(['--set-folder', 'recipe=solo', `path=${path}`]));
    expect(runs.map((r) => [r.code, r.out, r.err])).toEqual(
      cases.map(([, reason]) => [EXIT.failed, '', `✗ ${reason}\n`]),
    );
    // The subfolder of a repository: R11's check 2a, the security words, at error.
    const sub = await asha(['--set-folder', 'recipe=solo', `path=${join(repo, 'sub')}`]);
    expect([sub.code, sub.out, sub.err]).toEqual([EXIT.failed, '', '✗ not a git repository: access denied\n']);
    expect(sub.logger.entries.map((e) => [e.level, e.event, e.fields['violation'], e.fields['recipe']])).toEqual([
      ['error', 'repo.preflight_refused', 'not-a-repository', 'solo'],
    ]);
    // Only the two folders set first are stored.
    expect(await stored()).toEqual({ recipes: { coder: coders }, teams: { pair: theirs } });
  });

  it('unsets a folder through asha --unset-folder, and the launch then fails naming --set-folder (A10)', async () => {
    const repo = repository(join(w.home, 'app'));
    expect((await asha(['--set-folder', 'recipe=solo', `path=${repo}`])).code).toBe(EXIT.ok);
    expect((await asha(['--unset-folder', 'recipe=solo'])).code).toBe(EXIT.ok);
    // The launch's own check, on the same ASHA_HOME (the supervisor's FolderGate reads folders.json there first).
    expect(launchFolder(await readFolders(w.ashaHome), { kind: 'recipe', id: 'solo' })).toEqual({
      ok: false,
      reason: 'recipe solo has no folder: set one with asha --set-folder recipe=solo path=<path>',
    });
  });

  it('refuses a plain folder as not a git repository, a security violation logged at error', async () => {
    const plain = join(w.home, 'plain');
    mkdirSync(plain);
    const run = await asha(['--set-folder', 'recipe=solo', `path=${plain}`]);
    expect([run.code, run.out, run.err]).toEqual([EXIT.failed, '', '✗ not a git repository: access denied\n']);
    expect(run.logger.entries.map((e) => [e.level, e.event, e.fields['violation'], e.fields['recipe']])).toEqual([
      ['error', 'repo.preflight_refused', 'not-a-repository', 'solo'],
    ]);
    expect(noFile()).toBe(true);
  });

  it('refuses a recipe or team the tree does not define', async () => {
    const repo = repository(join(w.home, 'app'));
    const runs = [
      await asha(['--set-folder', 'recipe=nobody', `path=${repo}`]),
      await asha(['--set-folder', 'team=nobody', `path=${repo}`]),
    ];
    expect(runs.map((r) => [r.code, r.out])).toEqual([
      [EXIT.failed, ''],
      [EXIT.failed, ''],
    ]);
    expect(runs.map((r) => r.err)).toEqual([
      '✗ no recipe named "nobody" (no recipes/nobody.json)\n',
      '✗ no team named "nobody" (no teams/nobody/team.json)\n',
    ]);
    expect(noFile()).toBe(true);
  });

  it('dataFolders: --set-folder and --unset-folder team= keep the data folders, and refuse a folder overlapping one (A28)', async () => {
    const data = realpathSync(mkdtempSync(join(w.home, 'data-')));
    const file = join(w.ashaHome, 'folders.json');
    writeFileSync(file, JSON.stringify({ recipes: {}, teams: {}, dataFolders: { model_training: data } }), {
      mode: 0o600,
    });
    const team = repository(join(w.home, 'work', 'team'));
    expect(await asha(['--set-folder', 'team=pair', `path=${team}`])).toMatchObject({
      code: EXIT.ok,
      out: `folder of team pair set: ${team}\n`,
      err: '',
    });
    expect(await stored()).toStrictEqual({ recipes: {}, teams: { pair: team }, dataFolders: { model_training: data } });
    expect(await asha(['--unset-folder', 'team=pair'])).toMatchObject({ code: EXIT.ok, err: '' });
    expect(await stored()).toStrictEqual({ recipes: {}, teams: {}, dataFolders: { model_training: data } });
    const inside = repository(join(data, 'repo'));
    expect(await asha(['--set-folder', 'recipe=solo', `path=${inside}`])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: `✗ ${inside} is, contains or lies inside the data folder of team model_training (${data})\n`,
    });
    expect(await stored()).toStrictEqual({ recipes: {}, teams: {}, dataFolders: { model_training: data } });
  });

  it(
    "answers folders.json's lock held by another live writer past the bound with one ✗ line naming it, and clears a dead one's",
    async () => {
      const repo = repository(join(w.home, 'app'));
      const before = JSON.stringify({ recipes: { solo: repo }, teams: {} });
      const file = join(w.ashaHome, 'folders.json');
      writeFileSync(file, before);
      const lock = join(w.ashaHome, 'folders.json.lock');
      writeFileSync(lock, String(LIVE_WRITER));
      clock = 0;
      slept.length = 0;
      const held = await asha(['--unset-folder', 'recipe=solo']);
      expect([held.code, held.out, held.err]).toEqual([
        EXIT.failed,
        '',
        `✗ ${lock} is held by live process ${String(LIVE_WRITER)}; waited ${String(FOLDERS_LOCK_WAIT_MS)} ms for it\n`,
      ]);
      // Tried every 25 ms of the CLI's clock until the 10,000 ms bound: 400 pauses, and the clock at the bound.
      expect([FOLDERS_LOCK_WAIT_MS, slept.length, new Set(slept), clock]).toEqual([10_000, 400, new Set([25]), 10_000]);
      expect(await readFile(file, 'utf8')).toBe(before);
      // A lock its dead holder left is cleared, logged, and the unset goes ahead.
      writeFileSync(lock, '999999');
      const cleared = await asha(['--unset-folder', 'recipe=solo']);
      expect([cleared.code, cleared.out, cleared.err]).toEqual([EXIT.ok, 'folder of recipe solo removed\n', '']);
      expect(cleared.logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
        ['warn', 'lock.stale_cleared', { file: lock, holder: 999_999 }],
      ]);
      expect(await stored()).toStrictEqual({ recipes: {}, teams: {} });
    },
    LOCK_CASE_TIMEOUT_MS,
  );

  it("a stored folder that cannot be resolved (EACCES) is one ✗ line naming it, not a stack, and nothing is stored (the evening review's R1-RELIABILITY-004)", async () => {
    // chmod 000 does not stop root, so the case would pass for the wrong reason: it says so instead.
    expect(process.getuid?.()).not.toBe(0);
    const shut = join(w.home, 'shut');
    const stuck = repository(join(shut, 'repo'));
    const before = JSON.stringify({ recipes: { solo: stuck }, teams: {} });
    const file = join(w.ashaHome, 'folders.json');
    writeFileSync(file, before);
    const team = repository(join(w.home, 'work', 'team'));
    chmodSync(shut, 0o000);
    try {
      const refused = await asha(['--set-folder', 'team=pair', `path=${team}`]);
      expect([refused.code, refused.out, refused.err]).toEqual([
        EXIT.failed,
        '',
        `✗ the stored folder ${stuck} cannot be resolved: EACCES: permission denied, realpath '${stuck}'\n`,
      ]);
    } finally {
      chmodSync(shut, 0o700);
    }
    expect(await readFile(file, 'utf8')).toBe(before);
  });

  it.each([
    [['--set-folder'], SET_USAGE, 'recipe= or team= is required'],
    [['--set-folder', 'recipe=solo'], SET_USAGE, 'path= is required'],
    [['--set-folder', 'recipe=solo', 'team=pair', 'path=x'], SET_USAGE, 'recipe= and team= are not given together'],
    [['--set-folder', 'recipe=solo', 'path=x', 'path=y'], SET_USAGE, 'path= given twice'],
    [['--set-folder', 'recipe=solo', 'path=x', 'extra'], SET_USAGE, 'unrecognized argument: extra'],
    [['--set-folder', 'recipe=', 'path=x'], SET_USAGE, 'recipe= is empty'],
    [['--unset-folder'], UNSET_USAGE, 'recipe= or team= is required'],
    [['--unset-folder', 'recipe=solo', 'path=x'], UNSET_USAGE, 'unrecognized argument: path=x'],
  ])('refuses %j as usage, running nothing', async (argv, usage, problem) => {
    expect(await asha(argv)).toMatchObject({ code: EXIT.usage, out: '', err: `${problem}\n${usage}` });
    expect(noFile()).toBe(true);
  });
});

describe('asha --set-data-folder and --unset-data-folder team (model-training-team R21, A19)', () => {
  const DATA_USAGE = 'usage: asha --set-data-folder team=<id> path=<path>\n';
  const UNDATA_USAGE = 'usage: asha --unset-data-folder team=<id>\n';

  it("stores a team's data folder under dataFolders at mode 0600, runs no git, and leaves recipes and teams as they were", async () => {
    const coding = repository(join(w.home, 'work', 'app'));
    await asha(['--set-folder', 'recipe=solo', `path=${coding}`]);
    const data = join(w.home, 'training');
    mkdirSync(data);
    const logger = new RecordingLogger();
    expect(await asha(['--set-data-folder', 'team=trainer', `path=${data}`], logger)).toMatchObject({
      code: EXIT.ok,
      out: `data folder of team trainer set: ${data}\n`,
      err: '',
    });
    expect(await stored()).toStrictEqual({ recipes: { solo: coding }, teams: {}, dataFolders: { trainer: data } });
    expect(statSync(join(w.ashaHome, 'folders.json')).mode & 0o777).toBe(0o600);
    expect(logger.events().filter((e) => e.startsWith('git.'))).toEqual([]);
    expect(await asha(['--unset-data-folder', 'team=trainer'])).toMatchObject({
      code: EXIT.ok,
      out: 'data folder of team trainer removed\n',
      err: '',
    });
    expect(await stored()).toStrictEqual({ recipes: { solo: coding }, teams: {}, dataFolders: {} });
    expect(await asha(['--unset-data-folder', 'team=trainer'])).toMatchObject({
      code: EXIT.failed,
      err: '✗ team trainer has no data folder set\n',
    });
  });

  it('refuses a team whose team.json does not say "dataFolder": true, and one the tree does not define, naming it', async () => {
    const data = join(w.home, 'training');
    mkdirSync(data);
    expect(await asha(['--set-data-folder', 'team=pair', `path=${data}`])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: '✗ team pair takes no data folder (its team.json does not say "dataFolder": true)\n',
    });
    expect(await asha(['--set-data-folder', 'team=nobody', `path=${data}`])).toMatchObject({
      code: EXIT.failed,
      out: '',
      err: '✗ no team named "nobody" (no teams/nobody/team.json)\n',
    });
    expect(noFile()).toBe(true);
  });

  it('refuses /, the home folder, ASHA_HOME, a folder under ~/Library and a path holding a link, each naming the rule', async () => {
    const library = join(w.home, 'Library', 'Data');
    mkdirSync(library, { recursive: true });
    const real = join(w.home, 'real');
    mkdirSync(real);
    symlinkSync(real, join(w.home, 'linked'));
    const ashaHome = realpathSync(w.ashaHome);
    const runs = [
      await asha(['--set-data-folder', 'team=trainer', 'path=/']),
      await asha(['--set-data-folder', 'team=trainer', `path=${w.home}`]),
      await asha(['--set-data-folder', 'team=trainer', `path=${ashaHome}`]),
      await asha(['--set-data-folder', 'team=trainer', `path=${library}`]),
      await asha(['--set-data-folder', 'team=trainer', `path=${join(w.home, 'linked')}`]),
    ];
    expect(runs.map((r) => [r.code, r.err])).toEqual([
      [EXIT.failed, '✗ /: it is /\n'],
      [EXIT.failed, `✗ ${w.home}: it is or contains the home folder ${w.home}\n`],
      [EXIT.failed, `✗ ${ashaHome}: it is, contains or lies inside ASHA_HOME (${ashaHome})\n`],
      [EXIT.failed, `✗ ${library}: it is or lies under ~/Library\n`],
      [EXIT.failed, `✗ ${join(w.home, 'linked')} is reached through a symbolic link (it is ${real})\n`],
    ]);
    expect(noFile()).toBe(true);
  });

  it('refuses a data folder that is, contains or lies inside a coding folder, naming it', async () => {
    const coding = repository(join(w.home, 'work', 'app'));
    await asha(['--set-folder', 'recipe=solo', `path=${coding}`]);
    for (const path of [coding, join(w.home, 'work')])
      expect(await asha(['--set-data-folder', 'team=trainer', `path=${path}`])).toMatchObject({
        code: EXIT.failed,
        err: `✗ ${path} is, contains or lies inside the folder of recipe solo (${coding})\n`,
      });
    expect(await stored()).toStrictEqual({ recipes: { solo: coding }, teams: {} });
  });

  it.each([
    [['--set-data-folder', 'team=trainer'], DATA_USAGE, 'path= is required'],
    [['--set-data-folder', 'path=/x'], DATA_USAGE, 'team= is required'],
    [['--set-data-folder', 'recipe=solo', 'path=/x'], DATA_USAGE, 'unrecognized argument: recipe=solo'],
    [['--unset-data-folder'], UNDATA_USAGE, 'team= is required'],
    [['--unset-data-folder', 'team=trainer', 'path=/x'], UNDATA_USAGE, 'unrecognized argument: path=/x'],
  ])('refuses %j as usage, running nothing', async (argv, usage, problem) => {
    expect(await asha(argv)).toMatchObject({ code: EXIT.usage, out: '', err: `${problem}\n${usage}` });
    expect(noFile()).toBe(true);
  });
});
