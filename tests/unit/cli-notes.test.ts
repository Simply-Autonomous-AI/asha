// `asha --notes` (docs/plans/archive/team-notes.md R17; A22): R17's exact lines for two server and two user notes on two
// channels, through a fake daemon answering what the real store lists and offline over a temporary home under the
// daemon's lock; `no notes for team <team>`; each malformed argument exit 2 naming it, before anything is asked; and
// GET /v1/notes refusing a team that is no team's id, 400 naming it, before any path is formed.

import { access, mkdir, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { TeamNotesStore, userKey } from '../../src/daemon/notes/index.js';
import { TeamNotesService } from '../../src/daemon/notes/service.js';
import { nodeStateFs } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { TEAM_NOTE_SCOPES } from '../../src/shared/notes.js';
import { Routes, type NoteScope } from '../../src/shared/protocol.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, json } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { outsideGitTree } from '../helpers/state-fakes.js';

const CREDENTIAL = 'c'.repeat(64);
const health = {
  ok: true,
  pid: 222,
  version: '9.9.9',
  build: 'cli-build-01',
  startedAt: '2026-12-07T00:00:00.000Z',
  agents: [],
};

type ContextOverride = Partial<CliContext> & { lines?: string[]; inputTerminal?: boolean };

/** `over` minus its two test-only fields, for the final `...rest` spread onto `ctx`. */
function withoutTestFields(over: ContextOverride): Partial<CliContext> {
  const rest: ContextOverride = { ...over };
  delete rest.lines;
  delete rest.inputTerminal;
  return rest;
}

async function context(over: ContextOverride = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-notes-'));
  const out: string[] = [];
  const err: string[] = [];
  const logger = new RecordingLogger();
  const lines = over.lines ?? [];
  const rest = withoutTestFields(over);
  const ctx: CliContext = {
    env: { ASHA_HOME: home },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: new FakeFetch(() => {
      throw new TypeError('connect ECONNREFUSED');
    }).fetch,
    root: '/repo',
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    createLogger: () => logger,
    dependencies: () => {
      throw new Error('dependencies not expected');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => {
      throw new Error('exitWhenHeld not expected');
    },
    spawnServer: () => Promise.reject(new Error('spawnServer not expected')),
    kill: () => undefined,
    isAlive: () => false,
    // Nothing here sets ASHA_EXIT_WITH_PID, the one thing this answers (--server's, idle-shutdown R6).
    processRunning: () => {
      throw new Error('processRunning not expected');
    },
    // The real clock, which these bounds have always read.
    now: () => Date.now(),
    sleep: () => Promise.resolve(),
    // No process holds any pid a test names: a stopping lookup finds no asha daemon (debt-paydown R15).
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    input: {
      lines: { [Symbol.asyncIterator]: () => lines[Symbol.iterator]() as unknown as AsyncIterator<string> },
      isTerminal: over.inputTerminal === true,
    },
    loginName: () => 'olga',
    // The folder asha runs in, and the home ~/ names: the test's temporary home (agent-files R1, R12a).
    cwd: () => home,
    homeDir: () => home,
    ...rest,
  };
  return { ctx, home, out, err, logger };
}

async function daemonFile(home: string): Promise<void> {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'daemon.json'), JSON.stringify({ pid: 222, port: 5555, credential: CREDENTIAL }));
}

/** The bytes of every notes file of `team` under `home`: what --notes totals. */
async function bytesUnder(home: string, team: string): Promise<number> {
  const dir = join(home, 'state/teams', team, 'notes');
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const sizes = await Promise.all(
    entries.filter((e) => e.isFile()).map(async (e) => (await stat(join(e.parentPath, e.name))).size),
  );
  return sizes.reduce((a, b) => a + b, 0);
}

/** Two server notes and two user notes (alice on main, bob on lab) of team t1, at fixed times; one note of t2. */
async function seed(home: string): Promise<TeamNotesStore> {
  let ms = Date.parse('2026-12-07T00:00:00.000Z');
  const store = new TeamNotesStore({
    guard: outsideGitTree,
    dir: join(home, 'state'),
    fs: nodeStateFs,
    clock: () => {
      ms += 1000;
      return new Date(ms);
    },
    logger: new RecordingLogger(),
  });
  const write = (
    team: string,
    scope: NoteScope,
    channel: string,
    user: string,
    key: string,
    text: string,
    evidence: string[],
  ) =>
    store.write({
      team,
      scope,
      kind: scope === 'server' ? 'fact' : 'pref',
      key,
      text,
      evidence,
      author: 'a',
      origin: { channel, conversation: 'c1' },
      user,
    });
  await write('t1', 'server', 'main', 'alice', 'edit.rung-x', 'outcome=missed', ['b7', 'c2']);
  await write('t1', 'user', 'main', 'alice', 'style', 'photoreal "glossy"', []);
  await write('t1', 'user', 'lab', 'bob', 'style', 'watercolour', ['b9']);
  await write('t1', 'server', 'lab', 'bob', 'edit.rung-y', 'outcome=held', []);
  await write('t2', 'server', 'main', 'alice', 'k', 'a=b', []);
  return store;
}

/** R17's lines for seed()'s t1, newest first, and the total. */
const LINES = (bytes: number) => [
  '2026-12-07T00:00:04.000Z server fact edit.rung-y a "outcome=held" []\n',
  '2026-12-07T00:00:03.000Z user lab/bob pref style a "watercolour" [b9]\n',
  '2026-12-07T00:00:02.000Z user main/alice pref style a "photoreal \\"glossy\\"" []\n',
  '2026-12-07T00:00:01.000Z server fact edit.rung-x a "outcome=missed" [b7,c2]\n',
  `total 4 notes, ${String(bytes)} bytes\n`,
];

let h: ServerHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('asha --notes (team-notes R17, A22)', () => {
  it("through a daemon: GET /v1/notes with the query, then R17's lines and the total", async () => {
    const { ctx, home, out, err } = await context();
    const listed = await (await seed(home)).listNotes('t1', {});
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health) : json(200, listed)));
    (ctx as { fetch: CliContext['fetch'] }).fetch = f.fetch;
    await daemonFile(home);
    expect(await runCli(['--notes', 'team=t1'], ctx)).toBe(EXIT.ok);
    expect([out, err]).toEqual([LINES(listed.bytes), []]);
    expect([listed.files, listed.bytes]).toEqual([3, await bytesUnder(home, 't1')]);
    expect(await runCli(['--notes', 'team=t1', 'kind=pref', 'channel=main', 'user=alice'], ctx)).toBe(EXIT.ok);
    // Each command: the daemon found, then one GET of the notes with daemon.json's credential, no body.
    const notesGet = (query: string) => ({
      method: 'GET',
      url: `http://127.0.0.1:5555/v1/notes?${query}`,
      authorization: `Bearer ${CREDENTIAL}`,
      body: undefined,
    });
    expect(
      f.requests.map((r) => ({
        method: r.init?.method ?? 'GET',
        url: r.url,
        authorization: new Headers(r.init?.headers).get('authorization'),
        body: r.init?.body,
      })),
    ).toEqual([
      expect.objectContaining({ url: 'http://127.0.0.1:5555/v1/health' }),
      notesGet('team=t1'),
      expect.objectContaining({ url: 'http://127.0.0.1:5555/v1/health' }),
      notesGet('team=t1&kind=pref&channel=main&user=alice'),
    ]);
  });

  it.each([
    [500, '{"error":"internal","detail":"x"}'],
    [400, '{"error":"team: \\"t1\\" is not a team\'s id"}'],
  ])("through a daemon answering %i: the daemon's refusal line, exit 1, nothing on stdout", async (status, body) => {
    const { ctx, home, out, err } = await context();
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health) : new Response(body, { status })));
    (ctx as { fetch: CliContext['fetch'] }).fetch = f.fetch;
    await daemonFile(home);
    expect(await runCli(['--notes', 'team=t1'], ctx)).toBe(EXIT.failed);
    expect([out, err]).toEqual([[], [`✗ the daemon refused the notes listing: HTTP ${String(status)}: ${body}\n`]]);
  });

  it('offline: the files read under daemon.lock, taken and released; one user narrowed; no notes for team t9, exit 0', async () => {
    const { ctx, home, out } = await context();
    await seed(home);
    expect(await runCli(['--notes', 'team=t1'], ctx)).toBe(EXIT.ok);
    expect(out.splice(0)).toEqual(LINES(await bytesUnder(home, 't1')));
    await expect(access(join(home, 'daemon.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    const bobFile = join(home, 'state/teams/t1/notes/user/lab', userKey('lab', 'bob') + '.json');
    const bobBytes = (await stat(bobFile)).size;
    expect(await runCli(['--notes', 'team=t1', 'channel=lab', 'user=bob'], ctx)).toBe(EXIT.ok);
    expect(out.splice(0)).toEqual([
      '2026-12-07T00:00:03.000Z user lab/bob pref style a "watercolour" [b9]\n',
      `total 1 notes, ${String(bobBytes)} bytes\n`,
    ]);
    expect(await runCli(['--notes', 'team=t9'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual(['no notes for team t9\n']);
  });

  it("R17's tie-breaks at one time: server before user, then channel, then user, then the later in its file", async () => {
    const { ctx, home, out } = await context();
    const store = new TeamNotesStore({
      guard: outsideGitTree,
      dir: join(home, 'state'),
      fs: nodeStateFs,
      clock: () => new Date('2026-12-07T00:00:00.000Z'),
      logger: new RecordingLogger(),
    });
    const write = (scope: NoteScope, channel: string, user: string, key: string) =>
      store.write({
        team: 't1',
        scope,
        kind: scope === 'server' ? 'fact' : 'pref',
        key,
        text: scope === 'server' ? 'a=b' : 'x',
        evidence: [],
        author: 'a',
        origin: { channel, conversation: 'c1' },
        user,
      });
    await write('user', 'main', 'bob', 'u1');
    await write('server', 'main', 'bob', 's1');
    await write('user', 'main', 'alice', 'u2');
    await write('user', 'lab', 'zed', 'u3');
    await write('server', 'lab', 'zed', 's2');
    await write('user', 'main', 'alice', 'u4');
    expect(await runCli(['--notes', 'team=t1'], ctx)).toBe(EXIT.ok);
    const at = '2026-12-07T00:00:00.000Z';
    expect(out).toEqual([
      `${at} server fact s2 a "a=b" []\n`,
      `${at} server fact s1 a "a=b" []\n`,
      `${at} user lab/zed pref u3 a "x" []\n`,
      `${at} user main/alice pref u4 a "x" []\n`,
      `${at} user main/alice pref u2 a "x" []\n`,
      `${at} user main/bob pref u1 a "x" []\n`,
      `total 6 notes, ${String(await bytesUnder(home, 't1'))} bytes\n`,
    ]);
  });

  it('offline with a live process holding daemon.lock: refused as --list-state is, exit 1', async () => {
    const { ctx, home, out, err } = await context({ isAlive: () => true });
    await seed(home);
    await writeFile(join(home, 'daemon.lock'), '4242');
    expect(await runCli(['--notes', 'team=t1'], ctx)).toBe(EXIT.failed);
    expect([out, err]).toEqual([[], [`✗ ${join(home, 'daemon.lock')} is held by live process 4242\n`]]);
  });

  it.each([
    [['channel=main'], '--notes takes team=<team> [kind=<kind>] [channel=<channel> user=<id>]'],
    [['team=t1', 'channel=main'], 'channel and user: given together, or neither'],
    [['team=../x'], 'team: "../x" is not a team\'s id'],
    [
      ['team=t1', 'kind=Bad'],
      'kind: "Bad" is not 1 to 32 lowercase letters, digits and hyphens, starting with a letter',
    ],
    [
      ['team=t1', 'channel=main', 'user=Alice'],
      'user: a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens',
    ],
    [['team=t1', 'team=t2'], '--notes takes team=<team> [kind=<kind>] [channel=<channel> user=<id>]'],
    [['team=t1', 'extra'], '--notes takes team=<team> [kind=<kind>] [channel=<channel> user=<id>]'],
    [[], '--notes takes team=<team> [kind=<kind>] [channel=<channel> user=<id>]'],
  ])('%j: exit 2 naming the argument, nothing asked or created', async (args, problem) => {
    const f = new FakeFetch(() => {
      throw new Error('no request expected');
    });
    const { ctx, home, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--notes', ...args], ctx)).toBe(EXIT.usage);
    expect(err).toEqual([`✗ ${problem}\n`]);
    expect(f.requests).toEqual([]);
    expect(await readdir(home)).toEqual(['daemon.json']);
  });
});

describe('GET /v1/notes (team-notes R17)', () => {
  it("answers the store's listing for a query; a team that is no team's id is 400 naming team, the store never asked", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-notes-route-'));
    const store = await seed(home);
    const asked: unknown[] = [];
    // The real service over the seeded store, as the supervisor's notesList calls it.
    const service = new TeamNotesService({ store, scopes: TEAM_NOTE_SCOPES, logger: new RecordingLogger() });
    const supervisor: Partial<AgentSupervisor> = {
      notesList: (query) => {
        asked.push(query);
        return service.list(query);
      },
    };
    h = await serverHarness(supervisor);
    const get = async (query: string) => {
      const response = await present(h, 'h').request(`${Routes.notes}?${query}`);
      return [response.status, await response.json()] as const;
    };
    expect(await get('team=t1&kind=pref')).toEqual([200, await store.listNotes('t1', { kind: 'pref' })]);
    expect(await get('team=..%2Fx')).toEqual([400, { error: 'team: "../x" is not a team\'s id' }]);
    expect(await get('kind=fact')).toEqual([400, { error: 'team: "" is not a team\'s id' }]);
    expect(await get('team=t1&channel=main')).toEqual([400, { error: 'channel and user: given together, or neither' }]);
    expect(await get('team=t1&channel=Bad&user=alice')).toEqual([
      400,
      { error: 'channel: "Bad" does not match /^[a-z][a-z0-9-]{0,31}$/' },
    ]);
    expect(await get('team=t1&channel=main&user=alice')).toEqual([
      200,
      await store.listNotes('t1', { channel: 'main', user: 'alice' }),
    ]);
    expect(asked).toEqual([
      { team: 't1', kind: 'pref' },
      { team: 't1', channel: 'main', user: 'alice' },
    ]);
  });
});
