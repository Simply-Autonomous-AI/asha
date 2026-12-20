// The CLI's side of agent persistence (docs/plans/archive/agent-persistence.md R5, R8, R9 (h), (i), R16; A4, A7, A8 test 11,
// A16): the resuming `--launch` — `followResent` to a daemon of its own build, one `› resuming your message from
// <savedAt>` per re-sent message, always, the replies on stdout, reading to the stream's end, bounded by its
// inactivity bound — `--list-state` and `--reset-state`, through the daemon or, with none, on the files under the
// daemon's own lock, and the per-user erase's streamed lines.

import { access, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import { acquirePidLock, LockHeld } from '../../src/daemon/process/pid-lock.js';
import { ASSET_BOUNDS, StateStore, nodeStateFs } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { ConversationMessage, PresenceMessage, StateListResponse } from '../../src/shared/protocol.js';
import { SSE_HEARTBEAT, sseEvent } from '../../src/shared/sse.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, json } from '../helpers/fakes.js';
import { assetTar } from '../helpers/persistence.js';
import { STDIN_RELEASED, terminalStdin } from '../helpers/terminal-stdin.js';

const CREDENTIAL = 'c'.repeat(64);
const SSE_OK = { status: 200, headers: { 'content-type': 'text/event-stream' } } as const;
const health = (build = 'cli-build-01') => ({
  ok: true,
  pid: 222,
  version: '9.9.9',
  build,
  startedAt: '2026-09-29T00:00:00.000Z',
  agents: [],
});
const stream = (events: unknown[]) => new Response(events.map((e) => sseEvent(e as { type: string })).join(''), SSE_OK);

const msg = (over: Partial<ConversationMessage>): ConversationMessage => ({
  id: 'r1',
  channel: 'main',
  conversation: 'c1',
  user: 'ivy',
  from: 'keep-1',
  to: 'ivy',
  kind: 'output',
  text: 'done',
  at: '2026-09-29T00:00:00.000Z',
  ...over,
});
const hi = (from: string): PresenceMessage => ({
  id: 'p1',
  channel: 'main',
  conversation: null,
  from,
  to: null,
  kind: 'status',
  text: 'Hi',
  at: '2026-09-29T00:00:00.000Z',
});
const agent = { handle: 'keep-1', channel: 'main', recipe: 'keeper', image: 'keeper-image' };

type ContextOverride = Partial<CliContext> & { lines?: string[]; inputTerminal?: boolean };

/** `over` minus its two test-only fields, for the final `...rest` spread onto `ctx`. */
function withoutTestFields(over: ContextOverride): Partial<CliContext> {
  const rest: ContextOverride = { ...over };
  delete rest.lines;
  delete rest.inputTerminal;
  return rest;
}

async function context(over: ContextOverride = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-p-'));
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

/** A fake daemon answering health with `build`, and the launch route with `launch`. */
function daemon(launch: () => Response, build?: string): FakeFetch {
  return new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health(build)) : launch()));
}

describe('the resuming --launch (R9 (h), (i); A8 test 11, A7)', () => {
  it.each([[[] as string[]], [['--verbose']]])(
    "asks to follow, prints the handle, one resuming line, the reply, and exits 0 at the stream's end: %j",
    async (flags) => {
      const f = daemon(() =>
        stream([
          { type: 'launched', agent },
          { type: 'resending', conversation: 'c1', savedAt: '2026-09-28T10:00:00.000Z' },
          { type: 'message', message: msg({}), working: ['keep-1'] },
          { type: 'status', conversation: 'c1', working: [] },
          { type: 'settled', conversation: 'c1' },
        ]),
      );
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--launch', 'recipe=keeper', ...flags], ctx)).toBe(EXIT.ok);
      const req = present(
        f.requests.find((r) => r.url.endsWith('/v1/agents')),
        "f.requests.find('/v1/agents')",
      );
      expect(JSON.parse(present(req.init, 'req.init').body as string)).toEqual({
        recipe: 'keeper',
        channel: 'main',
        followResent: true,
      });
      expect(out).toEqual(['keep-1\n', 'done\n']);
      expect(err.filter((l) => l.startsWith('› resuming'))).toEqual([
        '› resuming your message from 2026-09-28T10:00:00.000Z\n',
      ]);
      if (flags.length === 0) expect(err).toEqual(['› resuming your message from 2026-09-28T10:00:00.000Z\n']);
    },
  );

  it("prints the harness's reply when the re-sent conversation ended without an agent's, and exits 0 (the launch's exit is today's)", async () => {
    const f = daemon(() =>
      stream([
        { type: 'launched', agent },
        { type: 'resending', conversation: 'c1', savedAt: 't' },
        { type: 'message', message: msg({ from: 'asha', text: 'No agent could answer this.' }), working: [] },
        { type: 'settled', conversation: 'c1' },
      ]),
    );
    const { ctx, home, out } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--launch', 'recipe=keeper'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual(['keep-1\n', 'No agent could answer this.\n']);
  });

  it("another conversation's status and agent_left end nothing and print no reply", async () => {
    const f = daemon(() =>
      stream([
        { type: 'launched', agent },
        { type: 'resending', conversation: 'c1', savedAt: 't' },
        { type: 'status', conversation: 'c2', working: [] },
        { type: 'agent_left', conversation: 'c2', agent: 'x-1', detail: 'gone', working: [] },
        { type: 'message', message: msg({}), working: [] },
        { type: 'settled', conversation: 'c1' },
      ]),
    );
    const { ctx, home, out } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--launch', 'recipe=keeper'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual(['keep-1\n', 'done\n']);
  });

  it('fails when the stream goes silent after resending for its inactivity bound, and when it is cut', async () => {
    const silent = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                sseEvent({ type: 'launched', agent } as { type: string }) +
                  sseEvent({ type: 'resending', conversation: 'c1', savedAt: 't' } as { type: string }),
              ),
            );
            init?.signal?.addEventListener('abort', () => {
              controller.error(present(init.signal, 'init.signal').reason);
            });
          },
        }),
        SSE_OK,
      );
    });
    const a = await context({
      fetch: silent.fetch,
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 30,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await daemonFile(a.home);
    expect(await runCli(['--launch', 'recipe=keeper'], a.ctx)).toBe(EXIT.failed);
    expect(a.err.at(-1)).toBe('✗ no word from the daemon for 30 ms; see its log\n');
    const socketError = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
    let sent = false;
    const cut = daemon(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (!sent) {
                sent = true;
                controller.enqueue(
                  new TextEncoder().encode(
                    sseEvent({ type: 'launched', agent } as { type: string }) +
                      sseEvent({ type: 'resending', conversation: 'c1', savedAt: 't' } as { type: string }),
                  ),
                );
              } else controller.error(new TypeError('terminated', { cause: socketError }));
            },
          }),
          SSE_OK,
        ),
    );
    const b = await context({ fetch: cut.fetch });
    await daemonFile(b.home);
    expect(await runCli(['--launch', 'recipe=keeper'], b.ctx)).toBe(EXIT.failed);
    expect(b.err.at(-1)).toBe('✗ the daemon closed the launch before it finished; see its log (other side closed)\n');
  });

  // cli-interactive A8's other-build side: even a stream that goes on past launched with a resending event (which an
  // older daemon never sends, not being asked) is not read past launched, so no resuming line, with or without --verbose.
  it.each([[[] as string[]], [['--verbose']]])(
    'asks a daemon of another build nothing new, and returns at launched as ever, printing no resuming line: %j',
    async (flags) => {
      const f = daemon(
        () =>
          stream([
            { type: 'launched', agent },
            { type: 'resending', conversation: 'c1', savedAt: '2026-09-28T10:00:00.000Z' },
            { type: 'message', message: msg({}), working: [] },
            { type: 'settled', conversation: 'c1' },
          ]),
        'other-build',
      );
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--launch', 'recipe=keeper', ...flags], ctx)).toBe(EXIT.ok);
      const req = present(
        f.requests.find((r) => r.url.endsWith('/v1/agents')),
        "f.requests.find('/v1/agents')",
      );
      expect(JSON.parse(present(req.init, 'req.init').body as string)).toEqual({
        recipe: 'keeper',
        channel: 'main',
      });
      expect(out).toEqual(['keep-1\n']);
      expect(err.filter((l) => l.startsWith('› resuming'))).toEqual([]);
      // Without --verbose, only the stale-build warning.
      if (flags.length === 0) expect(err.map((l) => l.slice(0, 2))).toEqual(['⚠ ']);
    },
  );

  it("handles every new launch event without reaching its exhaustive default; the models' output on stderr only with --verbose", async () => {
    const events = [
      { type: 'launched', agent },
      { type: 'resending', conversation: 'c1', savedAt: 't' },
      {
        type: 'model_delta',
        handle: 'keep-1',
        conversation: 'c1',
        call: 'k1',
        seq: 0,
        part: 'text',
        text: 'thinking out loud',
      },
      { type: 'model_done', handle: 'keep-1', conversation: 'c1', call: 'k1', outcome: 'ok' },
      { type: 'status', conversation: 'c1', working: ['keep-1'] },
      { type: 'agent_left', conversation: 'c1', agent: 'x-1', detail: 'gone', working: ['keep-1'] },
      { type: 'message', message: msg({}), working: [] },
      { type: 'settled', conversation: 'c1' },
    ];
    for (const verbose of [false, true]) {
      const f = daemon(() => stream(events));
      const { ctx, home, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--launch', 'recipe=keeper', ...(verbose ? ['--verbose'] : [])], ctx)).toBe(EXIT.ok);
      expect(err.join('').includes('thinking out loud')).toBe(verbose);
    }
  });

  it('ends on an error after launched — slow_reader — with its ✗ line, exit 1', async () => {
    const f = daemon(() =>
      stream([
        { type: 'launched', agent },
        { type: 'resending', conversation: 'c1', savedAt: 't' },
        { type: 'error', reason: 'slow_reader', detail: 'the stream fell behind' },
      ]),
    );
    const { ctx, home, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--launch', 'recipe=keeper'], ctx)).toBe(EXIT.failed);
    expect(err.at(-1)).toBe('✗ slow_reader: the stream fell behind\n');
  });

  it('two re-sent conversations: two resuming lines, each with its time, in order; both replies; exit 0 — and 32', async () => {
    for (const n of [2, 32]) {
      const events: unknown[] = [{ type: 'launched', agent }];
      for (let i = 1; i <= n; i += 1)
        events.push({ type: 'resending', conversation: `c${String(i)}`, savedAt: `t${String(i)}` });
      for (let i = 1; i <= n; i += 1)
        events.push(
          { type: 'message', message: msg({ conversation: `c${String(i)}`, text: `reply ${String(i)}` }), working: [] },
          { type: 'settled', conversation: `c${String(i)}` },
        );
      const f = daemon(() => stream(events));
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--launch', 'recipe=keeper'], ctx)).toBe(EXIT.ok);
      expect(err).toEqual(Array.from({ length: n }, (_, i) => `› resuming your message from t${String(i + 1)}\n`));
      expect(out).toEqual(['keep-1\n', ...Array.from({ length: n }, (_, i) => `reply ${String(i + 1)}\n`)]);
    }
  });

  it("a team's launch follows too: its body, each handle, then the re-sent reply after team_launched; with nothing re-sent it ends after team_launched, exit 0", async () => {
    const summary = (h: string) => ({ ...agent, handle: h });
    const f = daemon(() =>
      stream([
        { type: 'member', name: 'ann', recipe: 'ann' },
        { type: 'launched', agent: summary('ann-1') },
        { type: 'team_launched', team: 'pair', agents: [summary('ann-1')] },
        { type: 'resending', conversation: 'c1', savedAt: 't1' },
        { type: 'message', message: msg({}), working: [] },
        { type: 'settled', conversation: 'c1' },
      ]),
    );
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--launch', 'team=pair'], ctx)).toBe(EXIT.ok);
    const req = present(
      f.requests.find((r) => r.url.endsWith('/v1/agents')),
      "f.requests.find('/v1/agents')",
    );
    expect(JSON.parse(present(req.init, 'req.init').body as string)).toEqual({
      team: 'pair',
      channel: 'main',
      followResent: true,
    });
    expect(out).toEqual(['ann-1\n', 'done\n']);
    expect(err).toEqual(['› resuming your message from t1\n']);
    const g = daemon(() =>
      stream([
        { type: 'member', name: 'ann', recipe: 'ann' },
        { type: 'launched', agent: summary('ann-1') },
        { type: 'team_launched', team: 'pair', agents: [summary('ann-1')] },
      ]),
    );
    const b = await context({ fetch: g.fetch });
    await daemonFile(b.home);
    expect(await runCli(['--launch', 'team=pair'], b.ctx)).toBe(EXIT.ok);
    expect(b.err).toEqual([]);
  });

  it("prints '› <handle> resumed from state saved <savedAt>' only with --verbose (R8)", async () => {
    for (const verbose of [false, true]) {
      const f = daemon(() =>
        stream([
          {
            type: 'announced',
            message: hi('keep-1'),
            resumed: { savedAt: '2026-09-22T00:00:00.000Z', previousHandle: 'keep-1' },
          },
          { type: 'launched', agent },
        ]),
      );
      const { ctx, home, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--launch', 'recipe=keeper', ...(verbose ? ['--verbose'] : [])], ctx)).toBe(EXIT.ok);
      expect(err.includes('› keep-1 resumed from state saved 2026-09-22T00:00:00.000Z\n')).toBe(verbose);
    }
  });

  it('a message command prints a harness ⚠ notice on stderr always, prints no resuming line, and settles on its own conversation (R6, R9 (h))', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health())
        : stream([
            {
              type: 'posted',
              message: msg({ id: 'c9', conversation: 'c9', from: 'ivy', to: null, kind: 'input', text: 'hi' }),
              working: ['keep-1'],
            },
            { type: 'message', message: msg({ conversation: 'c9', text: 'hello' }), working: ['keep-1'] },
            {
              type: 'message',
              message: {
                ...msg({ conversation: 'c9', from: 'asha', kind: 'status', to: null }),
                text: "⚠ keep-1's state is not being saved (over_bound); what it does from now on is lost when it stops",
              },
              working: ['keep-1'],
            },
            { type: 'status', conversation: 'c9', working: [] },
          ]),
    );
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['user=ivy', 'to=everyone', 'message=hi'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual(['hello\n']);
    expect(err).toEqual([
      "⚠ keep-1's state is not being saved (over_bound); what it does from now on is lost when it stops\n",
    ]);
  });
});

/** A home with saved state: the keeper's memory and workspace, a pending record, and a channel's board. */
async function savedHome(home: string): Promise<StateStore> {
  const state = new StateStore({
    dir: join(home, 'state'),
    fs: nodeStateFs,
    logger: new RecordingLogger(),
    clock: () => new Date('2026-09-29T10:00:00.000Z'),
    insideGitTree: () => Promise.resolve(false),
  });
  const feed = (tar: Buffer) => async (push: (c: Uint8Array) => Promise<unknown>) => {
    await push(tar);
  };
  const gen = await state.begin(state.agentDir({ channel: 'main', team: null, name: 'keeper' }));
  await gen.writeTar('memory', ASSET_BOUNDS.memory, feed(assetTar('memory', { 'a/f.json': 'x' })));
  await gen.promote(
    {
      kind: 'agent',
      recipe: 'keeper',
      image: 'keeper-image',
      source: 's',
      schema: '1',
      lastDelivery: null,
      handle: 'keep-1',
    } as never,
    'main/-/keeper',
  );
  const board = await state.begin(state.channelDir('main'));
  await board.writeJson('board', { session: 1, entries: [] }, 0);
  await board.promote({ kind: 'channel', team: 'solo', lastDelivery: null, memoryTainted: false } as never, 'main');
  return state;
}

describe('--list-state and --reset-state (R5; A4)', () => {
  const listed: StateListResponse = {
    assets: [
      {
        kind: 'agent',
        identity: 'main/-/keeper',
        asset: 'memory',
        bytes: 2048,
        savedAt: '2026-09-29T10:00:00.000Z',
        full: true,
        tainted: false,
      },
      {
        kind: 'channel',
        identity: 'main',
        asset: 'board',
        bytes: 40,
        savedAt: '2026-09-29T10:00:00.000Z',
        full: false,
        tainted: true,
      },
    ],
    pending: [{ identity: 'main/-/keeper', bytes: 300, savedAt: '2026-09-29T09:00:00.000Z' }],
    totalBytes: 2388,
  };

  it('lists through a running daemon, exactly', async () => {
    const f = new FakeFetch((url) => (url.endsWith('/v1/health') ? json(200, health()) : json(200, listed)));
    const { ctx, home, out } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--list-state'], ctx)).toBe(EXIT.ok);
    expect(present(f.requests.at(-1), 'f.requests.at(-1)').url).toBe('http://127.0.0.1:5555/v1/state');
    expect(out).toEqual([
      'agent main/-/keeper memory 2048 2026-09-29T10:00:00.000Z full\n',
      'channel main board 40 2026-09-29T10:00:00.000Z tainted\n',
      'agent main/-/keeper pending 300 2026-09-29T09:00:00.000Z\n',
      'total 2388 in 3 assets\n',
    ]);
  });

  it('says nothing saved, exit 0 — with no daemon and no home, creating nothing', async () => {
    const { ctx, home, out } = await context();
    expect(await runCli(['--list-state'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual(['nothing saved\n']);
    await expect(access(home)).resolves.toBeUndefined();
    expect(await readdir(home)).toEqual([]);
  });

  it('with no daemon, lists the files themselves under daemon.lock, taken and released', async () => {
    const { ctx, home, out, logger } = await context();
    await savedHome(home);
    expect(await runCli(['--list-state'], ctx)).toBe(EXIT.ok);
    const totalWords = present(out.at(-1), 'out.at(-1)').split(' ');
    expect(out.map((l) => l.split(' ').slice(0, 3).join(' '))).toEqual([
      'agent main/-/keeper memory',
      'channel main board',
      'total ' + present(totalWords[1], "out.at(-1)'s second word") + ' in',
    ]);
    await expect(access(join(home, 'daemon.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(logger.entries.filter((e) => e.level !== 'info')).toEqual([]);
  });

  it('refuses, removing nothing, when a live process holds daemon.lock and no daemon answers', async () => {
    const { ctx, home, err } = await context({ isAlive: () => true });
    await savedHome(home);
    await writeFile(join(home, 'daemon.lock'), '4242');
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper'], ctx)).toBe(EXIT.failed);
    expect(err).toEqual([`✗ ${join(home, 'daemon.lock')} is held by live process 4242\n`]);
    expect((await readdir(join(home, 'state', 'agents', 'main', '-'))).sort(byCodeUnit)).toEqual(['keeper']);
  });

  it('while the CLI holds daemon.lock (waiting for its confirmation), a daemon start is refused LockHeld', async () => {
    let answer!: (line: string) => void;
    const typed = new Promise<string>((r) => (answer = r));
    const { ctx, home, out } = await context({ inputTerminal: true });
    const lines = {
      [Symbol.asyncIterator]: () => ({ next: async () => ({ done: false as const, value: await typed }) }),
    };
    (ctx as { input: unknown }).input = { lines, isTerminal: true };
    await savedHome(home);
    const running = runCli(['--reset-state', 'all'], ctx);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expect(
      acquirePidLock({
        file: join(home, 'daemon.lock'),
        pid: 999,
        isAlive: (pid) => pid === 111,
        logger: new RecordingLogger(),
      }),
    ).rejects.toThrow(LockHeld);
    answer('reset');
    expect(await running).toBe(EXIT.ok);
    expect(out.filter((l) => l.startsWith('removed'))).toEqual([
      expect.stringMatching(/^removed agent main\/-\/keeper memory \(\d+ bytes\)\n$/),
      expect.stringMatching(/^removed channel main board \(\d+ bytes\)\n$/),
    ]);
  });

  it('on a terminal, anything but the word reset cancels, removing nothing; off one, --yes is required', async () => {
    for (const [terminal, args, lines] of [
      [true, ['--reset-state', 'channel=main'], ['no']],
      [false, ['--reset-state', 'channel=main'], []],
    ] as const) {
      const { ctx, home, out, err } = await context({ inputTerminal: terminal, lines: [...lines] });
      await savedHome(home);
      expect(await runCli([...args], ctx)).toBe(EXIT.failed);
      expect(out.filter((l) => l.startsWith('removed'))).toEqual([]);
      expect(err.at(-1)).toBe('✗ reset cancelled\n');
      expect(out.at(-1)).toMatch(/^total \d+ in 2 assets\n$/);
    }
    const { ctx, home, out } = await context({});
    await savedHome(home);
    expect(await runCli(['--reset-state', 'channel=main', '--yes'], ctx)).toBe(EXIT.ok);
    expect(out.filter((l) => l.startsWith('removed'))).toHaveLength(2);
  });

  // R1-RELIABILITY-002 (the round-1 code review of 2026-11-05): the typed word's read was left open, and a terminal's
  // stdin, still listened to, kept asha from exiting after the reset, or after its cancel.
  it.each([
    ['reset', 'reset', EXIT.ok, ['type reset to remove them: '], 2],
    ['no', 'no', EXIT.failed, ['type reset to remove them: ', '✗ reset cancelled\n'], 0],
    ['the end of input', undefined, EXIT.failed, ['type reset to remove them: ', '✗ reset cancelled\n'], 0],
  ])(
    'on a terminal, after %s, releases standard input, so asha can exit',
    async (_, typed, code, errLines, removed) => {
      const stdin = terminalStdin(typed);
      const { ctx, home, out, err } = await context({ input: stdin.input });
      await savedHome(home);
      expect(await runCli(['--reset-state', 'all'], ctx)).toBe(code);
      expect({
        err,
        removed: out.filter((l) => l.startsWith('removed')).length,
        stdin: stdin.left(),
      }).toEqual({ err: errLines, removed, stdin: STDIN_RELEASED });
    },
  );

  it('through a daemon: one agent with no confirmation, its removals printed; online and nothing_matches refused, exit 1', async () => {
    const answers = [
      json(200, {
        removed: [
          { kind: 'agent', identity: 'main/-/keeper', asset: 'memory', bytes: 2048 },
          { kind: 'agent', identity: 'main/-/keeper', asset: 'pending', bytes: 300 },
        ],
      }),
      json(409, { error: 'main/-/keeper is online; stop it first (asha --stop)', reason: 'online' }),
      json(409, { error: 'nothing saved matches channel=main name=nobody', reason: 'nothing_matches' }),
    ];
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health') ? json(200, health()) : present(answers.shift(), 'answers.shift()'),
    );
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper'], ctx)).toBe(EXIT.ok);
    const last = present(f.requests.at(-1), 'f.requests.at(-1)');
    expect(JSON.parse(present(last.init, 'last.init').body as string)).toEqual({ channel: 'main', name: 'keeper' });
    expect(out).toEqual([
      'removed agent main/-/keeper memory (2048 bytes)\n',
      'removed agent main/-/keeper pending (300 bytes)\n',
    ]);
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper'], ctx)).toBe(EXIT.failed);
    expect(await runCli(['--reset-state', 'channel=main', 'name=nobody'], ctx)).toBe(EXIT.failed);
    expect(err).toEqual([
      '✗ main/-/keeper is online; stop it first (asha --stop)\n',
      '✗ nothing saved matches channel=main name=nobody\n',
    ]);
  });

  it.each([
    [['channel=../x'], 'channel=../x is not a valid channel name'],
    [['channel=main', 'name=a/b'], 'name=a/b is not a valid agent name'],
    [['channel=main', 'name=a', 'team=.x'], 'team=.x is not a valid team name'],
    [[`channel=${'c'.repeat(33)}`], `channel=${'c'.repeat(33)} is not a valid channel name`],
  ])(
    'refuses %j with exit 2, before any daemon or file is touched, creating and removing nothing',
    async (selector, problem) => {
      for (const online of [false, true]) {
        const f = new FakeFetch(() => {
          throw new Error('no request expected');
        });
        const { ctx, home, err } = await context({ fetch: f.fetch });
        if (online) await daemonFile(home);
        await savedHome(home);
        const before = JSON.stringify(await readdir(home, { recursive: true }));
        expect(await runCli(['--reset-state', ...selector], ctx)).toBe(EXIT.usage);
        expect(err).toEqual([`✗ ${problem}\n`]);
        expect(f.requests).toEqual([]);
        expect(JSON.stringify(await readdir(home, { recursive: true }))).toBe(before);
      }
    },
  );
});

describe('--reset-state … user=<id> (R16; A16)', () => {
  const erase = (events: unknown[]) =>
    new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state'))
        return json(200, {
          assets: [
            {
              kind: 'agent',
              identity: 'main/-/keeper',
              asset: 'memory',
              bytes: 10,
              savedAt: 't',
              full: false,
              tainted: false,
            },
          ],
          pending: [],
          totalBytes: 10,
        });
      return stream(events);
    });

  it("prints each identity's line, the pending line, the kept lines, and exits 0 when every identity succeeded", async () => {
    const f = erase([
      { type: 'erased', identity: 'main/-/keeper', files: 2, bytes: 25, pendingMessages: 1 },
      { type: 'kept', kind: 'agent', identity: 'main/-/keeper', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], ctx)).toBe(EXIT.ok);
    const last = present(f.requests.at(-1), 'f.requests.at(-1)');
    expect(JSON.parse(present(last.init, 'last.init').body as string)).toEqual({
      channel: 'main',
      name: 'keeper',
      user: 'ivy',
    });
    expect(out).toEqual([
      'erased user ivy from agent main/-/keeper memory (2 files, 25 bytes)\n',
      'erased user ivy from agent main/-/keeper pending (1 messages)\n',
      'kept agent main/-/keeper workspace: shared by every user of the channel, not erased\n',
    ]);
    expect(err).toEqual([]);
  });

  it('prints no memory and a failure line with the pending messages already removed, goes on, and exits 1', async () => {
    const f = erase([
      { type: 'no_memory', identity: 'main/-/a', pendingMessages: 0 },
      { type: 'erase_failed', identity: 'main/-/b', reason: 'erase_not_subset', pendingMessages: 2 },
      { type: 'kept', kind: 'channel', identity: 'main', asset: 'board' },
      { type: 'erase_done' },
    ]);
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'user=ivy', '--yes'], ctx)).toBe(EXIT.failed);
    expect(out).toEqual([
      'agent main/-/keeper memory 10 t\n',
      'total 10 in 1 assets\n',
      'no memory of user ivy in agent main/-/a\n',
      'erased user ivy from agent main/-/b pending (2 messages)\n',
      'kept channel main board: shared by every user of the channel, not erased\n',
    ]);
    expect(err).toEqual(['✗ could not erase user ivy from agent main/-/b: erase_not_subset\n']);
  });

  it.each([
    [['all', 'user=ivy'], 'user= needs channel=: a user ID names a person only on one channel'],
    [
      ['channel=main', 'user=Ivy'],
      'a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens',
    ],
    [['channel=main', 'user=asha'], '"asha" is the harness\'s own name'],
  ])('refuses %j with exit 2', async (args, reason) => {
    const { ctx, err } = await context();
    expect(await runCli(['--reset-state', ...args], ctx)).toBe(EXIT.usage);
    expect(err).toEqual([`✗ ${reason}\n`]);
  });

  // R1-RELIABILITY-002: the same question, asked before an erase without name=, released its input as the reset's.
  it.each([
    ['reset', 'reset', EXIT.ok, ['type reset to remove them: '], true],
    ['no', 'no', EXIT.failed, ['type reset to remove them: ', '✗ reset cancelled\n'], false],
    ['the end of input', undefined, EXIT.failed, ['type reset to remove them: ', '✗ reset cancelled\n'], false],
  ])(
    'an erase on a terminal, after %s, releases standard input, so asha can exit',
    async (_, typed, code, errLines, posted) => {
      const f = erase([{ type: 'erase_done' }]);
      const stdin = terminalStdin(typed);
      const { ctx, home, err } = await context({ fetch: f.fetch, input: stdin.input });
      await daemonFile(home);
      expect(await runCli(['--reset-state', 'channel=main', 'user=ivy'], ctx)).toBe(code);
      expect({ err, requests: f.requests.map((r) => r.url), stdin: stdin.left() }).toEqual({
        err: errLines,
        // The daemon found, then the listing the question shows.
        requests: [
          'http://127.0.0.1:5555/v1/health',
          'http://127.0.0.1:5555/v1/health',
          'http://127.0.0.1:5555/v1/state',
          ...(posted ? ['http://127.0.0.1:5555/v1/state/reset'] : []),
        ],
        stdin: STDIN_RELEASED,
      });
    },
  );

  it('an online identity is refused, exit 1, nothing erased', async () => {
    const f = new FakeFetch((url) =>
      url.endsWith('/v1/health')
        ? json(200, health())
        : json(409, { error: 'main/-/keeper is online; stop it first (asha --stop)', reason: 'online' }),
    );
    const { ctx, home, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], ctx)).toBe(EXIT.failed);
    expect(err).toEqual(['✗ main/-/keeper is online; stop it first (asha --stop)\n']);
  });

  it('stays attached while heartbeats come — longer than its inactivity bound — and gives up when they stop', async () => {
    const beating = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      let n = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            n += 1;
            controller.enqueue(new TextEncoder().encode(n < 10 ? SSE_HEARTBEAT : sseEvent({ type: 'erase_done' })));
            if (n >= 10) controller.close();
          },
        }),
        SSE_OK,
      );
    });
    const a = await context({
      fetch: beating.fetch,
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 60,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await daemonFile(a.home);
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], a.ctx)).toBe(EXIT.ok);
    const silent = new FakeFetch((url, init) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (c) =>
            init?.signal?.addEventListener('abort', () => {
              c.error(present(init.signal, 'init.signal').reason);
            }),
        }),
        SSE_OK,
      );
    });
    const b = await context({
      fetch: silent.fetch,
      timing: {
        serverStartMs: 20,
        serverStopMs: 20,
        streamIdleMs: 60,
        pollMs: 1,
        uploadAnswerMs: 260_000,
        downloadIdleMs: 30_000,
      },
    });
    await daemonFile(b.home);
    expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], b.ctx)).toBe(EXIT.failed);
    expect(b.err.at(-1)).toBe('✗ no word from the daemon for 60 ms; see its log\n');
    await readFile(join(b.home, 'daemon.json'));
  });
});

// The round-1 code review of 2026-11-05, R1-COVERAGE-003: src/cli/state.ts's refusals and failures, the arms a user
// reaches exactly when something is wrong, each driven to its exact line.
describe('--list-state and --reset-state: the refusals and failures the cases above do not reach', () => {
  const TAKES = '--reset-state takes all, or channel=<channel> [name=<name> [team=<team>]]';
  it.each([
    [['all', 'all'], 'all given twice'],
    [['keeper'], 'unrecognized argument: keeper'],
    [['=main'], 'unrecognized argument: =main'],
    [['channel=main', 'channel=other'], 'channel= given twice'],
    [[], TAKES],
    [['all', 'channel=main'], TAKES],
    [['all', 'name=keeper'], 'all names nothing else'],
    [['channel=main', 'team=solo'], 'team= needs name='],
  ])('refuses %j with exit 2, asking no daemon and touching no file', async (args, problem) => {
    const f = new FakeFetch(() => {
      throw new Error('no request expected');
    });
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', ...args], ctx)).toBe(EXIT.usage);
    expect({ out, err, requests: f.requests }).toEqual({ out: [], err: [`✗ ${problem}\n`], requests: [] });
    expect(await readdir(home)).toEqual(['daemon.json']);
  });

  describe('with no daemon, on the files themselves', () => {
    it('a reset with no home matches nothing, exit 1, creating nothing', async () => {
      const { ctx, home, out, err } = await context();
      const absent = { ...ctx, env: { ASHA_HOME: join(home, 'absent') } };
      expect(await runCli(['--reset-state', 'all', '--yes'], absent)).toBe(EXIT.failed);
      expect({ out, err, home: await readdir(home) }).toEqual({
        out: [],
        err: ['✗ nothing saved matches all\n'],
        home: [],
      });
    });

    it('one agent named: no question, its removals printed, the other assets kept', async () => {
      const { ctx, home, out, err } = await context();
      await savedHome(home);
      expect(await runCli(['--reset-state', 'channel=main', 'name=keeper'], ctx)).toBe(EXIT.ok);
      expect({ err, removed: out.map((l) => l.replace(/\(\d+ bytes\)/, '(n bytes)')) }).toEqual({
        err: [],
        removed: ['removed agent main/-/keeper memory (n bytes)\n'],
      });
      expect(await readdir(join(home, 'state', 'channels'))).toEqual(['main']);
    });

    const KEPT = ['removed agent main/-/keeper memory', 'removed channel main board'];
    it.each([
      ["one agent's", ['channel=main', 'name=keeper'], ['main', 'other'], KEPT.slice(0, 1)],
      ["a channel's", ['channel=main', '--yes'], ['other'], [...KEPT, 'removed channel main uploads']],
      ['one of nothing else', ['channel=other', '--yes'], ['main'], ['removed channel other uploads']],
      ['everything', ['all', '--yes'], [], [...KEPT, 'removed channel main uploads', 'removed channel other uploads']],
    ])(
      'the files people sent that still wait are listed, and go with the channel they were sent to: %s reset (applications R81a)',
      async (_label, argv, left, removed) => {
        const { ctx, home, out, err } = await context();
        await savedHome(home);
        const uploads = join(home, 'uploads');
        for (const channel of ['main', 'other']) {
          const id = (channel === 'main' ? 'a' : 'c').repeat(32);
          await mkdir(join(uploads, channel, id), { recursive: true });
          await writeFile(join(uploads, channel, id, '0'), 'sent');
          const files = [{ name: 'a.txt', size: 4, sha256: 'b'.repeat(64) }];
          const record = { id, channel, user: 'ivy', files, until: '2026-12-12T15:00:00.000Z', sent: false };
          await writeFile(join(uploads, channel, id, 'upload.json'), JSON.stringify(record));
        }
        expect(await runCli(['--list-state'], ctx)).toBe(EXIT.ok);
        expect(out).toContain('channel other uploads 4 2026-12-11T15:00:00.000Z\n');
        out.length = 0;
        expect([await runCli(['--reset-state', ...argv], ctx), err]).toEqual([EXIT.ok, []]);
        const said = out.filter((line) => line.startsWith('removed ')).map((line) => line.replace(/ \(.*\n$/, ''));
        expect(said).toEqual(removed);
        const there: string[] = [];
        for (const channel of ['main', 'other'])
          if ((await readdir(join(uploads, channel))).length > 0) there.push(channel);
        expect(there).toEqual(left);
      },
    );

    it('an agent nothing is saved for, named, is refused, exit 1, removing nothing', async () => {
      const { ctx, home, out, err } = await context();
      await savedHome(home);
      expect(await runCli(['--reset-state', 'channel=main', 'name=nobody'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ nothing saved matches channel=main name=nobody\n'] });
      expect(await readdir(join(home, 'state', 'agents', 'main', '-'))).toEqual(['keeper']);
    });

    it('a channel nothing is saved for is refused before any question, exit 1', async () => {
      const { ctx, home, out, err } = await context({ inputTerminal: true, lines: ['reset'] });
      await savedHome(home);
      expect(await runCli(['--reset-state', 'channel=other'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ nothing saved matches channel=other\n'] });
    });

    it('a home inside a git tree is refused, listing and resetting nothing, and daemon.lock released', async () => {
      const { ctx, home, out, err } = await context();
      await savedHome(home);
      await mkdir(join(home, '.git'));
      expect(await runCli(['--list-state'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({
        out: [],
        err: [
          `✗ ${join(home, 'state')} is inside a git tree (a .git at or above it): saved state is never kept in one (docs/plans/archive/agent-persistence.md R2); set ASHA_HOME outside it\n`,
        ],
      });
      await expect(access(join(home, 'daemon.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('a home it cannot reach, and a daemon.lock it cannot take for another reason than a holder, fail loudly, never as nothing saved', async () => {
      const { ctx, home } = await context();
      await writeFile(join(home, 'file'), 'not a folder');
      await expect(
        runCli(['--list-state'], { ...ctx, env: { ASHA_HOME: join(home, 'file', 'home') } }),
      ).rejects.toMatchObject({ code: 'ENOTDIR' });
      const locked = await context();
      await mkdir(join(locked.home, 'daemon.lock'));
      await expect(runCli(['--list-state'], locked.ctx)).rejects.toMatchObject({ code: 'EISDIR' });
    });

    it('a state folder the store cannot read is thrown, not said, and daemon.lock released', async () => {
      const { ctx, home, out, err } = await context();
      await writeFile(join(home, 'state'), 'not a folder');
      await expect(runCli(['--list-state'], ctx)).rejects.toMatchObject({ code: 'ENOTDIR' });
      expect({ out, err }).toEqual({ out: [], err: [] });
      await expect(access(join(home, 'daemon.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('a team named with its agent: nothing saved for it is refused, exit 1, removing nothing', async () => {
      const { ctx, home, out, err } = await context();
      await savedHome(home);
      expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'team=solo'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ nothing saved matches channel=main name=keeper team=solo\n'] });
      expect(await readdir(join(home, 'state', 'agents', 'main', '-'))).toEqual(['keeper']);
    });
  });

  it.each([[['--list-state']], [['--reset-state', 'channel=main', 'name=keeper']]])(
    '%j: a daemon file it cannot read ends it, exit 1, touching nothing',
    async (argv) => {
      const { ctx, home, out, err } = await context();
      await savedHome(home);
      await writeFile(join(home, 'daemon.json'), 'not json');
      const before = JSON.stringify(await readdir(home, { recursive: true }));
      expect(await runCli([...argv], ctx)).toBe(EXIT.failed);
      expect({ out, err: err.map((l) => l.split(':')[0]) }).toEqual({
        out: [],
        err: [`✗ ${join(home, 'daemon.json')} cannot be read as a daemon file`],
      });
      expect(JSON.stringify(await readdir(home, { recursive: true }))).toBe(before);
    },
  );

  describe('through a running daemon', () => {
    const listing: StateListResponse = {
      assets: [
        {
          kind: 'agent',
          identity: 'main/-/keeper',
          asset: 'memory',
          bytes: 10,
          savedAt: 't',
          full: false,
          tainted: false,
        },
      ],
      pending: [],
      totalBytes: 10,
    };
    /** A daemon answering health, then `state` for the listing and `reset` for the reset's POST. */
    function online(state: () => Response, reset: () => Response): FakeFetch {
      return new FakeFetch((url) => {
        if (url.endsWith('/v1/health')) return json(200, health());
        if (url.endsWith('/v1/state')) return state();
        return reset();
      });
    }
    const removedKeeper = () =>
      json(200, { removed: [{ kind: 'agent', identity: 'main/-/keeper', asset: 'memory', bytes: 10 }] });

    it('--list-state: a listing refused is said with its status and body, exit 1', async () => {
      const f = online(
        () => new Response('busy', { status: 500 }),
        () => {
          throw new Error('no reset expected');
        },
      );
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--list-state'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ the daemon refused the listing: HTTP 500: busy\n'] });
    });

    it('all, with --yes off a terminal: the matching lines, then the reset and its removals', async () => {
      const f = online(() => json(200, listing), removedKeeper);
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--reset-state', 'all', '--yes'], ctx)).toBe(EXIT.ok);
      expect({ out, err, posted: f.requests.at(-1)?.init?.body }).toEqual({
        out: [
          'agent main/-/keeper memory 10 t\n',
          'total 10 in 1 assets\n',
          'removed agent main/-/keeper memory (10 bytes)\n',
        ],
        err: [],
        posted: JSON.stringify({ all: true }),
      });
    });

    it('all: a listing refused ends it before any question or reset, exit 1', async () => {
      const f = online(
        () => new Response('busy', { status: 500 }),
        () => {
          throw new Error('no reset expected');
        },
      );
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--reset-state', 'all', '--yes'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ the daemon refused the listing: HTTP 500: busy\n'] });
    });

    it('a channel nothing is saved for is refused before the reset, exit 1', async () => {
      const f = online(
        () => json(200, listing),
        () => {
          throw new Error('no reset expected');
        },
      );
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--reset-state', 'channel=other', '--yes'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ nothing saved matches channel=other\n'] });
    });

    it('a reset refused for another reason than a 409 is said with its status and body, exit 1', async () => {
      const f = online(
        () => json(200, listing),
        () => new Response('broken', { status: 500 }),
      );
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--reset-state', 'channel=main', 'name=keeper'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: ['✗ the daemon refused the reset: HTTP 500: broken\n'] });
    });
  });

  describe('an erase (user=)', () => {
    /** A daemon answering health, `state` with `listed`, and the erase's POST with `erased`. */
    function erasing(listed: () => Response, erased: () => Response | Promise<Response>): FakeFetch {
      return new FakeFetch((url) => {
        if (url.endsWith('/v1/health')) return json(200, health());
        if (url.endsWith('/v1/state')) return listed();
        return erased();
      });
    }
    const keeperListed = () =>
      json(200, {
        assets: [
          {
            kind: 'agent',
            identity: 'main/-/keeper',
            asset: 'memory',
            bytes: 10,
            savedAt: 't',
            full: false,
            tainted: false,
          },
        ],
        pending: [],
        totalBytes: 10,
      });
    const notExpected = (): Response => {
      throw new Error('no erase expected');
    };

    it('a daemon file it cannot read ends it before any erase, exit 1', async () => {
      const f = erasing(keeperListed, notExpected);
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await writeFile(join(home, 'daemon.json'), 'not json');
      expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], ctx)).toBe(EXIT.failed);
      expect({ out, requests: f.requests, err: err.map((l) => l.split(':')[0]) }).toEqual({
        out: [],
        requests: [],
        err: [`✗ ${join(home, 'daemon.json')} cannot be read as a daemon file`],
      });
    });

    it('without name=: a listing refused, or nothing of the channel saved, ends it before any question, exit 1', async () => {
      const refused = erasing(() => new Response('busy', { status: 500 }), notExpected);
      const a = await context({ fetch: refused.fetch });
      await daemonFile(a.home);
      expect(await runCli(['--reset-state', 'channel=main', 'user=ivy', '--yes'], a.ctx)).toBe(EXIT.failed);
      const empty = erasing(() => json(200, { assets: [], pending: [], totalBytes: 0 }), notExpected);
      const b = await context({ fetch: empty.fetch });
      await daemonFile(b.home);
      expect(await runCli(['--reset-state', 'channel=main', 'user=ivy', '--yes'], b.ctx)).toBe(EXIT.failed);
      expect([a.out, a.err, b.out, b.err]).toEqual([
        [],
        ['✗ the daemon refused the listing: HTTP 500: busy\n'],
        [],
        ['✗ nothing saved matches channel=main\n'],
      ]);
    });

    it.each([
      [
        'refused for another reason than a 409',
        () => new Response('broken', { status: 500 }),
        '✗ the daemon refused the erase: HTTP 500: broken\n',
      ],
      [
        'answered with something other than an event stream',
        () => json(200, {}),
        '✗ the daemon answered the erase with application/json, not text/event-stream: it runs a different build than this asha. Run asha --stop to use this build.\n',
      ],
      ['ended before erase_done', () => stream([]), ERASE_CLOSED_LINE],
    ])('an erase %s is said, exit 1', async (_, erased, line) => {
      const f = erasing(keeperListed, erased);
      const { ctx, home, out, err } = await context({ fetch: f.fetch });
      await daemonFile(home);
      expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], ctx)).toBe(EXIT.failed);
      expect({ out, err }).toEqual({ out: [], err: [line] });
    });

    it('a stream cut mid-erase is said with its cause; any other failure is thrown, not said', async () => {
      const socketError = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      const cut = erasing(
        keeperListed,
        () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.error(new TypeError('terminated', { cause: socketError }));
              },
            }),
            SSE_OK,
          ),
      );
      const a = await context({ fetch: cut.fetch });
      await daemonFile(a.home);
      expect(await runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], a.ctx)).toBe(EXIT.failed);
      expect({ out: a.out, err: a.err }).toEqual({
        out: [],
        err: ['✗ the daemon closed the erase before it finished; see its log (other side closed)\n'],
      });
      const failure = new RangeError('a fault of the fetch itself');
      const broken = erasing(keeperListed, () => Promise.reject(failure));
      const b = await context({ fetch: broken.fetch });
      await daemonFile(b.home);
      await expect(runCli(['--reset-state', 'channel=main', 'name=keeper', 'user=ivy'], b.ctx)).rejects.toBe(failure);
      expect({ out: b.out, err: b.err }).toEqual({ out: [], err: [] });
    });
  });
});

/** ERASE_CLOSED (src/shared/state-lines.ts), written out: what a user reads when an erase's stream ends early. */
const ERASE_CLOSED_LINE = '✗ the daemon closed the erase before it finished; see its log\n';

// docs/plans/archive/team-notes.md R15, R16 (A19's CLI half, A21): `--reset-state notes=<team>`, and an erase whose user has
// notes and no memory on the channel.
describe('--reset-state and team notes (team-notes R15, R16)', () => {
  const NOTE_FILE = {
    kind: 'team' as const,
    identity: 't1/user/main/94f4f131f1cc0de5',
    asset: 'notes' as const,
    bytes: 457,
    savedAt: '2026-12-07T00:00:00.000Z',
    full: false,
    tainted: false,
  };
  const listing: StateListResponse = {
    assets: [
      NOTE_FILE,
      { ...NOTE_FILE, identity: 't1/server', bytes: 239 },
      { ...NOTE_FILE, identity: 't2/server', bytes: 240 },
    ],
    pending: [],
    totalBytes: 936,
  };

  it('a channel whose only match is a kept workspace asks the daemon without a confirmation and prints its kept line, exit 0 (R197)', async () => {
    const kept = {
      kind: 'agent',
      identity: 'main/-/tally',
      asset: 'workspace',
      bytes: 3072,
      savedAt: '2026-12-16T00:00:00.000Z',
      full: false,
      tainted: false,
    } as const;
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state')) return json(200, { assets: [kept], pending: [], totalBytes: 3072 });
      return stream([
        { type: 'kept', kind: 'agent', identity: 'main/-/tally', asset: 'workspace' },
        { type: 'erase_done' },
      ]);
    });
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    // No --yes: nothing is erased, so nothing is confirmed.
    expect(await runCli(['--reset-state', 'channel=main', 'user=ivy'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual(['kept agent main/-/tally workspace: shared by every user of the channel, not erased\n']);
    expect(err).toEqual([]);
    expect(f.requests.map((r) => r.url).at(-1)).toBe('http://127.0.0.1:5555/v1/state/reset');
    expect(JSON.parse(present(present(f.requests.at(-1), 'the erase').init, 'its init').body as string)).toEqual({
      channel: 'main',
      user: 'ivy',
    });
  });

  it('a channel with nothing saved for an erase, a kept workspace not counted elsewhere, is refused before the daemon is asked', async () => {
    const elsewhere = {
      kind: 'agent',
      identity: 'other/-/tally',
      asset: 'workspace',
      bytes: 3072,
      savedAt: '2026-12-16T00:00:00.000Z',
      full: false,
      tainted: false,
    } as const;
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state')) return json(200, { assets: [elsewhere], pending: [], totalBytes: 3072 });
      return stream([{ type: 'erase_done' }]);
    });
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'user=ivy', '--yes'], ctx)).toBe(EXIT.failed);
    expect(out).toEqual([]);
    expect(err).toEqual(['✗ nothing saved matches channel=main\n']);
    expect(f.requests.map((r) => r.url)).not.toContain('http://127.0.0.1:5555/v1/state/reset');
  });

  it('a user whose workspace is all that is saved on main is not refused nothing matches: the erase confirms it and runs (R197)', async () => {
    const workspace = {
      kind: 'agent',
      identity: 'main/-/roomy',
      asset: 'workspace',
      bytes: 3072,
      savedAt: '2026-12-16T00:00:00.000Z',
      full: false,
      tainted: false,
      erasable: true,
    } as const;
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state')) return json(200, { assets: [workspace], pending: [], totalBytes: 3072 });
      return stream([
        { type: 'erased', identity: 'main/-/roomy', asset: 'workspace', files: 2, bytes: 43, pendingMessages: 0 },
        { type: 'erase_done' },
      ]);
    });
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'user=ivy', '--yes'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual([
      'agent main/-/roomy workspace 3072 2026-12-16T00:00:00.000Z\n',
      'total 3072 in 1 assets\n',
      'erased user ivy from agent main/-/roomy workspace (2 files, 43 bytes)\n',
    ]);
    expect(err).toEqual([]);
    expect(JSON.parse(present(present(f.requests.at(-1), 'the erase').init, 'its init').body as string)).toEqual({
      channel: 'main',
      user: 'ivy',
    });
  });

  it('a user with only notes files on main is not refused nothing matches: the erase confirms them and runs', async () => {
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state')) return json(200, listing);
      return stream([
        { type: 'notes_erased', team: 't1', channel: 'main', notes: 2, bytes: 457 },
        { type: 'erase_done' },
      ]);
    });
    const { ctx, home, out, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'channel=main', 'user=alice', '--yes'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual([
      'team t1/user/main/94f4f131f1cc0de5 notes 457 2026-12-07T00:00:00.000Z\n',
      'total 457 in 1 assets\n',
      'erased user alice from team t1 notes (2 notes, 457 bytes)\n',
    ]);
    expect(err).toEqual([]);
    // The daemon found, the listing the confirmation shows, then the one erase: {channel, user} alone.
    expect(f.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:5555/v1/health',
      'http://127.0.0.1:5555/v1/health',
      'http://127.0.0.1:5555/v1/state',
      'http://127.0.0.1:5555/v1/state/reset',
    ]);
    const erase = present(f.requests.at(-1), 'the erase request');
    expect([erase.init?.method, JSON.parse(present(erase.init, 'erase.init').body as string)]).toEqual([
      'POST',
      { channel: 'main', user: 'alice' },
    ]);
  });

  it('notes=t1 through a daemon: its files listed and confirmed, the request {notes: t1} alone, its removals printed', async () => {
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state')) return json(200, listing);
      return json(200, {
        removed: [
          { kind: 'team', identity: 't1/server', asset: 'notes', bytes: 239 },
          { kind: 'team', identity: 't1/user/main/94f4f131f1cc0de5', asset: 'notes', bytes: 457 },
        ],
      });
    });
    const { ctx, home, out } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'notes=t1', '--yes'], ctx)).toBe(EXIT.ok);
    const last = present(f.requests.at(-1), 'f.requests.at(-1)');
    expect(last.url).toBe('http://127.0.0.1:5555/v1/state/reset');
    expect(JSON.parse(present(last.init, 'last.init').body as string)).toEqual({ notes: 't1' });
    expect(out).toEqual([
      'team t1/user/main/94f4f131f1cc0de5 notes 457 2026-12-07T00:00:00.000Z\n',
      'team t1/server notes 239 2026-12-07T00:00:00.000Z\n',
      'total 696 in 2 assets\n',
      'removed team t1/server notes (239 bytes)\n',
      'removed team t1/user/main/94f4f131f1cc0de5 notes (457 bytes)\n',
    ]);
  });

  it('notes=t1 refused online prints the detail; a team with no notes is nothing matches, no reset sent; exit 1', async () => {
    const f = new FakeFetch((url) => {
      if (url.endsWith('/v1/health')) return json(200, health());
      if (url.endsWith('/v1/state')) return json(200, listing);
      return json(409, { error: 'team t1 is online on channel lab; stop it first (asha --stop)', reason: 'online' });
    });
    const { ctx, home, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', 'notes=t1', '--yes'], ctx)).toBe(EXIT.failed);
    expect(await runCli(['--reset-state', 'notes=t9', '--yes'], ctx)).toBe(EXIT.failed);
    expect(err).toEqual([
      '✗ team t1 is online on channel lab; stop it first (asha --stop)\n',
      '✗ nothing saved matches notes=t9\n',
    ]);
    const resets = f.requests.filter((r) => r.url.endsWith('/v1/state/reset'));
    expect(resets.map((r) => JSON.parse(present(r.init, 'r.init').body as string) as unknown)).toEqual([
      { notes: 't1' },
    ]);
  });

  it('notes=t1 offline: the files removed under daemon.lock; then nothing matches', async () => {
    const { ctx, home, out, err } = await context();
    const dir = join(home, 'state', 'teams', 't1', 'notes');
    await mkdir(dir, { recursive: true });
    const file = JSON.stringify({ schema: 1, team: 't1', scope: 'server', written: 0, notes: [] });
    await writeFile(join(dir, 'server.json'), file);
    expect(await runCli(['--reset-state', 'notes=t1', '--yes'], ctx)).toBe(EXIT.ok);
    expect(out).toEqual([
      `team t1/server notes ${String(file.length)} unknown\n`,
      `total ${String(file.length)} in 1 assets\n`,
      `removed team t1/server notes (${String(file.length)} bytes)\n`,
    ]);
    await expect(access(join(home, 'state', 'teams', 't1'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await runCli(['--reset-state', 'notes=t1', '--yes'], ctx)).toBe(EXIT.failed);
    expect(err).toEqual(['✗ nothing saved matches notes=t1\n']);
  });

  it.each([
    [['notes=t1', 'all'], 'notes= names nothing else'],
    [['notes=t1', 'channel=main'], 'notes= names nothing else'],
    [['notes=../x'], 'notes: "../x" is not a team\'s id'],
    [['notes=t1', 'notes=t2'], 'notes= given twice'],
  ])('refuses %j with exit 2, touching nothing', async (args, problem) => {
    const f = new FakeFetch(() => {
      throw new Error('no request expected');
    });
    const { ctx, home, err } = await context({ fetch: f.fetch });
    await daemonFile(home);
    expect(await runCli(['--reset-state', ...args], ctx)).toBe(EXIT.usage);
    expect(err).toEqual([`✗ ${problem}\n`]);
    expect(f.requests).toEqual([]);
  });
});
