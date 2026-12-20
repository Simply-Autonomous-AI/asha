// The saved-state routes, `GET /v1/state` and `POST /v1/state/reset` (docs/plans/archive/agent-persistence.md R5, R16); the
// blackboard's routes, `GET /v1/blackboard` (patterns-phase-4 R1–R3) and `GET`/`POST /agent/v1/blackboard` (agent-tools
// R10); and the upload route's query and type checks and its refusals' drains (agent-files R3a, portal R8b) — each on
// the real server (tests/helpers/server-harness.ts), its contract as docs/architecture/index.md and docs/cli/index.md
// state it. The supervisor is a stand-in holding only the methods a test names, each a vi.fn whose whole call list the
// test compares: any other supervisor call fails the route, which the test's exact answer or stream would show.

import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Agent, IncomingMessage, request as httpRequest, type ClientRequest } from 'node:http';
import type { Socket } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor, StateOperations } from '../../src/daemon/agents/index.js';
import { ContainerRuntimeError } from '../../src/daemon/container-runtime/index.js';
import type { HeldUploads, TakeResult } from '../../src/daemon/files/held.js';
import type { DrainOutcome } from '../../src/daemon/files/index.js';
import { StateStoreCorrupt } from '../../src/daemon/state/store.js';
import { present } from '../../src/shared/assert-present.js';
import {
  Routes,
  type BlackboardEntry,
  type BlackboardReadResponse,
  type StateEraseEvent,
  type StateListResponse,
  type StateRemoved,
} from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { diskFull, failingErrorRecord, readThenFail } from '../helpers/stream-cut.js';

// Nothing these routes do draws a random id. randomBytes is strict here, as in server-files.test.ts: any draw fails.
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: vi.fn(() => {
      throw new Error('randomBytes was called by a test that did not arrange it');
    }),
  };
});

let h: ServerHarness | undefined;
beforeEach(() => {
  vi.mocked(randomBytes).mockReset();
});
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.useRealTimers();
});

/** A JSON answer whole: its status, its content type and its body. */
async function answered(response: Response): Promise<{ status: number; type: string | null; body: unknown }> {
  return { status: response.status, type: response.headers.get('content-type'), body: await response.json() };
}

/** Every SSE event of a stream response, parsed as the CLI parses them. */
async function events(response: Response): Promise<unknown[]> {
  return new SseDecoder().push(await response.text());
}

const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  present(h, 'h').request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

/** A stand-in for the supervisor's saved-state routes: only the operations a test names, each a vi.fn. */
function stateOf(
  ops: Partial<Pick<StateOperations, 'list' | 'reset' | 'prepareErase' | 'resetNotes'>>,
): Partial<AgentSupervisor> {
  return { state: ops as StateOperations };
}

const JSON_TYPE = 'application/json';
const SAVED_AT = '2026-10-22T12:00:00.000Z';

// ------------------------------------------------------------------ GET /v1/state (R5)

describe('GET /v1/state (agent-persistence R5)', () => {
  it("answers 200 with the supervisor's listing whole, and logs nothing", async () => {
    const listing: StateListResponse = {
      assets: [
        {
          kind: 'agent',
          identity: 'lab/-/hewo',
          asset: 'memory',
          bytes: 120,
          savedAt: SAVED_AT,
          full: false,
          tainted: false,
        },
        { kind: 'channel', identity: 'lab', asset: 'board', bytes: 30, savedAt: SAVED_AT, full: true, tainted: true },
      ],
      pending: [{ identity: 'lab/-/hewo', bytes: 40, savedAt: SAVED_AT }],
      totalBytes: 190,
    };
    const list = vi.fn<StateOperations['list']>(() => Promise.resolve(listing));
    h = await serverHarness(stateOf({ list }));
    expect(await answered(await h.request(Routes.state))).toEqual({ status: 200, type: JSON_TYPE, body: listing });
    expect(list.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a listing that fails is 500, logged http.handler_failed with its error', async () => {
    const corrupt = new StateStoreCorrupt('/asha-home/state/lab/-/hewo/current.json', 'not JSON (SyntaxError)');
    const list = vi.fn<StateOperations['list']>(() => Promise.reject(corrupt));
    h = await serverHarness(stateOf({ list }));
    expect(await answered(await h.request(Routes.state))).toEqual({
      status: 500,
      type: JSON_TYPE,
      body: { error: 'internal error; see the daemon log' },
    });
    expect(list.mock.calls).toEqual([[]]);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: {
          method: 'GET',
          url: '/v1/state',
          error: new StateStoreCorrupt('/asha-home/state/lab/-/hewo/current.json', 'not JSON (SyntaxError)'),
        },
      },
    ]);
  });
});

// ------------------------------------------------------------------ POST /v1/state/reset without user (R5)

describe('POST /v1/state/reset without user: a reset, answered as JSON (R5)', () => {
  const REMOVED: StateRemoved[] = [
    { kind: 'agent', identity: 'lab/-/hewo', asset: 'memory', bytes: 120 },
    { kind: 'agent', identity: 'lab/-/hewo', asset: 'pending', bytes: 40 },
  ];

  it.each([
    ['all', { all: true }, { all: true }],
    ['a channel', { channel: 'lab' }, { channel: 'lab' }],
    ['one solo agent', { channel: 'lab', name: 'hewo' }, { channel: 'lab', name: 'hewo' }],
    [
      'one team member',
      { channel: 'lab', name: 'lead', team: 'p05.v2' },
      { channel: 'lab', name: 'lead', team: 'p05.v2' },
    ],
  ])(
    '%s: the reset gets exactly the selector named, and 200 answers what it removed',
    async (_label, body, selector) => {
      const reset = vi.fn<StateOperations['reset']>(() => Promise.resolve({ ok: true, removed: REMOVED }));
      h = await serverHarness(stateOf({ reset }));
      expect(await answered(await json(Routes.stateReset, body))).toEqual({
        status: 200,
        type: JSON_TYPE,
        body: { removed: REMOVED },
      });
      // Strict: a selector carries no key it does not name (no `name: undefined`), as StateSelector's union says.
      expect(reset.mock.calls).toStrictEqual([[selector]]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it.each([
    ['online', 'lab/-/hewo is online; stop it first (asha --stop)'],
    ['nothing_matches', 'nothing saved matches channel=lab name=hewo'],
  ] as const)('a reset refused %s is 409 {error, reason}, as the supervisor said it', async (reason, detail) => {
    const reset = vi.fn<StateOperations['reset']>(() => Promise.resolve({ ok: false, reason, detail }));
    h = await serverHarness(stateOf({ reset }));
    expect(await answered(await json(Routes.stateReset, { channel: 'lab', name: 'hewo' }))).toEqual({
      status: 409,
      type: JSON_TYPE,
      body: { error: detail, reason },
    });
    expect(reset.mock.calls).toStrictEqual([[{ channel: 'lab', name: 'hewo' }]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ the files people sent that still wait (applications R81a)

describe('the files people sent that still wait, when saved state is reset or erased (applications R81a)', () => {
  const ERASE_DONE: StateEraseEvent = { type: 'erase_done' };
  const OK = { ok: true, removed: [] } as const;
  const ONLINE = { ok: false, reason: 'online', detail: 'lab/-/hewo is online; stop it first (asha --stop)' } as const;
  const NOTHING = { ok: false, reason: 'nothing_matches', detail: 'nothing saved matches channel=lab' } as const;
  const removed = (identity: string, bytes: number) => ({ kind: 'channel', identity, asset: 'uploads', bytes });
  const ALL = ['lab/ivy', 'lab/alice', 'den/ivy'];
  const REST = ['lab/alice', 'den/ivy'];
  const ERASED = { type: 'uploads_erased', channel: 'lab', files: 1, bytes: 4 };

  it('an erase goes on past a file the disk will not let go, and ends saying so, never as done', async () => {
    const run = vi.fn((write: (event: StateEraseEvent) => void) => {
      write({ type: 'no_memory', identity: 'lab/-/hewo', pendingMessages: 0 });
      write(ERASE_DONE);
      return Promise.resolve();
    });
    h = await serverHarness(stateOf({ prepareErase: () => Promise.resolve({ ok: true, run }) }));
    const stuck = new Error('1 of the uploads named could not be removed from the disk; see the daemon log');
    vi.spyOn(h.uploads, 'forget').mockRejectedValue(stuck);
    const answer = await (await json(Routes.stateReset, { channel: 'lab', user: 'ivy' })).text();
    expect(new SseDecoder().push(answer)).toEqual([
      { type: 'no_memory', identity: 'lab/-/hewo', pendingMessages: 0 },
      { type: 'error', reason: 'internal', detail: stuck.message },
    ]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['everything', { all: true }, OK, [], { removed: [removed('lab', 8), removed('den', 4)] }],
    ["one channel's", { channel: 'lab' }, OK, ['den/ivy'], { removed: [removed('lab', 8)] }],
    ['one holding nothing else', { channel: 'lab' }, NOTHING, ['den/ivy'], { removed: [removed('lab', 8)] }],
    ['one holding nothing', { channel: 'gym' }, NOTHING, ALL, { error: NOTHING.detail, reason: NOTHING.reason }],
    ["one agent's", { channel: 'lab', name: 'hewo' }, OK, ALL, { removed: [] }],
    ['a channel refused as online', { channel: 'lab' }, ONLINE, ALL, { error: ONLINE.detail, reason: ONLINE.reason }],
    ['an erase of one person', { channel: 'lab', user: 'ivy' }, OK, ['lab/alice', 'den/ivy'], [ERASED, ERASE_DONE]],
    ['one of whom nothing else is saved', { channel: 'lab', user: 'ivy' }, NOTHING, REST, [ERASED, ERASE_DONE]],
    ['one refused as online', { channel: 'lab', user: 'ivy' }, ONLINE, ALL, { error: ONLINE.detail, reason: 'online' }],
  ])('%s: exactly these are left, and it says what went', async (_label, body, reset, left, said) => {
    h = await serverHarness(
      stateOf({
        reset: () => Promise.resolve(reset),
        prepareErase: () =>
          Promise.resolve(
            reset.ok
              ? {
                  ok: true,
                  run: (write) => {
                    write(ERASE_DONE);
                    return Promise.resolve();
                  },
                }
              : reset,
          ),
      }),
    );
    const { uploads } = h;
    let drawn = 0;
    vi.mocked(randomBytes).mockImplementation((size: number) => {
      drawn += 1;
      return Buffer.alloc(size, drawn);
    });
    const content = Buffer.from('sent');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const line = `${JSON.stringify([{ name: 'a.txt', size: content.length, sha256 }])}\n`;
    const sent = new Map<string, string>();
    for (const who of ['lab/ivy', 'lab/alice', 'den/ivy']) {
      const [channel = '', user = ''] = who.split('/');
      const taken = await uploads.take({
        channel,
        user,
        body: (async function* () {
          yield await Promise.resolve(Buffer.concat([Buffer.from(line), content]));
        })(),
      });
      if (!taken.ok) throw new Error(taken.detail);
      sent.set(who, taken.answer.upload);
    }
    const answer = await (await json(Routes.stateReset, body)).text();
    expect(answer.startsWith('{') ? JSON.parse(answer) : new SseDecoder().push(answer)).toEqual(said);
    const found: string[] = [];
    for (const [who, id] of sent) {
      const [channel = '', user = ''] = who.split('/');
      if ((await uploads.find(channel, user, id)) !== undefined) found.push(who);
    }
    expect(found).toEqual(left);
  });
});

// ------------------------------------------------------------------ POST /v1/state/reset with notes (team-notes R15)

describe('POST /v1/state/reset with notes: one team notes reset (docs/plans/archive/team-notes.md R15)', () => {
  const REMOVED: StateRemoved[] = [{ kind: 'team', identity: 't1/server', asset: 'notes', bytes: 239 }];

  it('{notes: t1}: resetNotes gets the team alone, and 200 answers what it removed; 409 as the supervisor said it', async () => {
    const answers = [
      { ok: true as const, removed: REMOVED },
      {
        ok: false as const,
        reason: 'online' as const,
        detail: 'team t1 is online on channel lab; stop it first (asha --stop)',
      },
    ];
    const resetNotes = vi.fn<StateOperations['resetNotes']>(() =>
      Promise.resolve(present(answers.shift(), 'an answer')),
    );
    const reset = vi.fn<StateOperations['reset']>();
    h = await serverHarness(stateOf({ reset, resetNotes }));
    expect(await answered(await json(Routes.stateReset, { notes: 't1' }))).toEqual({
      status: 200,
      type: JSON_TYPE,
      body: { removed: REMOVED },
    });
    expect(await answered(await json(Routes.stateReset, { notes: 't1' }))).toEqual({
      status: 409,
      type: JSON_TYPE,
      body: { error: 'team t1 is online on channel lab; stop it first (asha --stop)', reason: 'online' },
    });
    expect([resetNotes.mock.calls, reset.mock.calls]).toEqual([[['t1'], ['t1']], []]);
  });

  it.each([
    ['a path for a team', { notes: '../x' }, 'notes: "../x" is not a team\'s id'],
    ['a team of capitals', { notes: 'T1' }, 'notes: "T1" is not a team\'s id'],
    ['a team that is a number', { notes: 5 }, "notes: 5 is not a team's id"],
    ['notes beside all', { notes: 't1', all: true }, 'notes names nothing else'],
    ['notes beside a channel', { notes: 't1', channel: 'lab' }, 'notes names nothing else'],
  ])('%s: 400 naming why, and nothing is asked', async (_label, body, error) => {
    const resetNotes = vi.fn<StateOperations['resetNotes']>();
    h = await serverHarness(stateOf({ resetNotes }));
    expect(await answered(await json(Routes.stateReset, body))).toEqual({
      status: 400,
      type: JSON_TYPE,
      body: { error },
    });
    expect(resetNotes.mock.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ the selector, checked before any path (R5, R16)

describe("POST /v1/state/reset's selector is checked before any path is formed (R5, R16)", () => {
  const PATTERN = 'a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens';

  it.each([
    ['a body that is not JSON', '{"all":', 'body is not valid JSON'],
    ['a list', [], 'body must be a JSON object'],
    ['null', null, 'body must be a JSON object'],
    ['a key no reset has', { all: true, force: true }, 'unknown field(s): force'],
    ['all false', { all: false }, 'all must be true when given'],
    ['all "yes"', { all: 'yes' }, 'all must be true when given'],
    ['nothing', {}, 'a reset names exactly one of all and channel'],
    ['all and a channel', { all: true, channel: 'lab' }, 'a reset names exactly one of all and channel'],
    ['all and a name', { all: true, name: 'hewo' }, 'all names nothing else'],
    ['all and a team', { all: true, team: 'p05' }, 'all names nothing else'],
    ['a team without a name', { channel: 'lab', team: 'p05' }, 'team= needs name='],
    ['an empty channel', { channel: '' }, 'channel must be a non-empty string'],
    ['a channel that is a number', { channel: 5 }, 'channel must be a non-empty string'],
    ['a bad channel name', { channel: 'Lab' }, 'channel=Lab is not a valid channel name'],
    ['a bad agent name', { channel: 'lab', name: 'Hewo' }, 'name=Hewo is not a valid agent name'],
    ['a bad team name', { channel: 'lab', name: 'lead', team: '-p05' }, 'team=-p05 is not a valid team name'],
    ['a path in the name', { channel: 'lab', name: '../x' }, 'name=../x is not a valid agent name'],
    ['an empty user', { channel: 'lab', user: '' }, 'user must be a non-empty string'],
    [
      'all with a user',
      { all: true, user: 'alice' },
      'user= needs channel=: a user ID names a person only on one channel',
    ],
    ['a user ID with capitals', { channel: 'lab', user: 'Alice' }, PATTERN],
    [
      'a user ID ending in a number',
      { channel: 'lab', user: 'alice-2' },
      'only an issued ID (user-<n>) may end in -<number>',
    ],
    ['the harness as a user', { channel: 'lab', user: 'asha' }, '"asha" is the harness\'s own name'],
  ])('%s: 400 naming why, and the saved state is never asked', async (_label, body, error) => {
    const list = vi.fn<StateOperations['list']>();
    const reset = vi.fn<StateOperations['reset']>();
    const prepareErase = vi.fn<StateOperations['prepareErase']>();
    h = await serverHarness(stateOf({ list, reset, prepareErase }));
    expect(await answered(await json(Routes.stateReset, body))).toEqual({
      status: 400,
      type: JSON_TYPE,
      body: { error },
    });
    expect([list.mock.calls, reset.mock.calls, prepareErase.mock.calls]).toEqual([[], [], []]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ POST /v1/state/reset with user: the erase (R16)

describe('POST /v1/state/reset with user: the per-user erase, streamed (R16)', () => {
  /** One of every event an erase streams, in the order R16 gives them. */
  const ERASE_EVENTS: StateEraseEvent[] = [
    { type: 'erased', identity: 'lab/-/hewo', files: 3, bytes: 300, pendingMessages: 1 },
    { type: 'no_memory', identity: 'lab/-/memo', pendingMessages: 0 },
    { type: 'erase_failed', identity: 'lab/-/recall', reason: 'timeout', pendingMessages: 2 },
    { type: 'kept', kind: 'agent', identity: 'lab/-/hewo', asset: 'workspace' },
    { type: 'kept', kind: 'channel', identity: 'lab', asset: 'board' },
    { type: 'erase_done' },
  ];

  /** A prepared erase whose run writes `written`, then settles as `end` says. */
  function prepared(written: readonly StateEraseEvent[], end: () => Promise<void> = () => Promise.resolve()) {
    const run = vi.fn((write: (event: StateEraseEvent) => void) => {
      for (const event of written) write(event);
      return end();
    });
    const prepareErase = vi.fn<StateOperations['prepareErase']>(() => Promise.resolve({ ok: true, run }));
    return { run, prepareErase };
  }

  it.each([
    ["a channel's agents", { channel: 'lab', user: 'alice' }, { channel: 'lab' }],
    ['one solo agent', { channel: 'lab', name: 'hewo', user: 'user-3' }, { channel: 'lab', name: 'hewo' }],
    [
      'one team member',
      { channel: 'lab', name: 'lead', team: 'p05', user: 'alice' },
      { channel: 'lab', name: 'lead', team: 'p05' },
    ],
  ])(
    '%s: the erase is prepared for exactly the selector and the user, and its run streams every event it writes',
    async (_label, body, selector) => {
      const { run, prepareErase } = prepared(ERASE_EVENTS);
      h = await serverHarness(stateOf({ prepareErase }));
      const response = await json(Routes.stateReset, body);
      expect([response.status, response.headers.get('content-type'), response.headers.get('cache-control')]).toEqual([
        200,
        'text/event-stream',
        'no-store',
      ]);
      expect(await events(response)).toEqual(ERASE_EVENTS);
      expect(prepareErase.mock.calls).toStrictEqual([[selector, body.user]]);
      expect(run.mock.calls).toEqual([[expect.any(Function)]]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it.each([
    ['online', 'lab/-/hewo is online; stop it first (asha --stop)'],
    ['nothing_matches', 'nothing saved matches channel=lab'],
  ] as const)(
    'an erase refused %s before it begins is 409 {error, reason}, no stream, nothing run',
    async (reason, detail) => {
      const prepareErase = vi.fn<StateOperations['prepareErase']>(() => Promise.resolve({ ok: false, reason, detail }));
      h = await serverHarness(stateOf({ prepareErase }));
      expect(await answered(await json(Routes.stateReset, { channel: 'lab', user: 'alice' }))).toEqual({
        status: 409,
        type: JSON_TYPE,
        body: { error: detail, reason },
      });
      expect(prepareErase.mock.calls).toStrictEqual([[{ channel: 'lab' }, 'alice']]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it.each([
    ['an Error no reason names', new Error('the store vanished'), { reason: 'internal', detail: 'the store vanished' }],
    [
      'a container runtime failure',
      new ContainerRuntimeError('colima is not running'),
      { reason: 'container_runtime', detail: 'colima is not running' },
    ],
    ['a thrown string', 'disk on fire', { reason: 'internal', detail: 'disk on fire' }],
  ])(
    'a run that fails after it began (%s): the events it wrote, then one error event, logged state.erase_run_failed',
    async (_label, thrown: unknown, ended) => {
      // A rejection with whatever was thrown, a string included: the run is the supervisor's, and its catch is typed unknown.
      const { run, prepareErase } = prepared(
        ERASE_EVENTS.slice(0, 1),
        () =>
          new Promise<void>(() => {
            throw thrown;
          }),
      );
      h = await serverHarness(stateOf({ prepareErase }));
      const response = await json(Routes.stateReset, { channel: 'lab', user: 'alice' });
      expect(response.status).toBe(200);
      expect(await events(response)).toEqual([ERASE_EVENTS[0], { type: 'error', ...ended }]);
      expect(prepareErase.mock.calls).toStrictEqual([[{ channel: 'lab' }, 'alice']]);
      expect(run.mock.calls).toEqual([[expect.any(Function)]]);
      expect(h.logger.entries).toEqual([
        {
          level: 'error',
          event: 'state.erase_run_failed',
          fields: { channel: 'lab', reason: ended.reason, error: thrown },
        },
      ]);
    },
  );

  it('a run failure its catch cannot report (state.erase_run_failed not written): logged http.handler_failed, and the stream cut after its first event, never ended as if whole', async () => {
    const failure = new Error('the store vanished');
    const running = Promise.withResolvers<undefined>();
    const { run, prepareErase } = prepared(ERASE_EVENTS.slice(0, 1), () => running.promise);
    h = await serverHarness(stateOf({ prepareErase }));
    const full = diskFull();
    const error = failingErrorRecord(h.logger, 'state.erase_run_failed', full);
    const response = await json(Routes.stateReset, { channel: 'lab', user: 'alice' });
    expect(response.status).toBe(200);
    expect(
      await readThenFail(response, () => {
        running.reject(failure);
      }),
    ).toEqual({
      first:
        'event: erased\ndata: {"type":"erased","identity":"lab/-/hewo","files":3,"bytes":300,"pendingMessages":1}\n\n',
      then: { cut: 'TypeError: terminated (UND_ERR_SOCKET: other side closed)' },
    });
    expect(prepareErase.mock.calls).toStrictEqual([[{ channel: 'lab' }, 'alice']]);
    expect(run.mock.calls).toEqual([[expect.any(Function)]]);
    expect(error.mock.calls).toEqual([
      ['state.erase_run_failed', { channel: 'lab', reason: 'internal', error: failure }],
      ['http.handler_failed', { method: 'POST', url: Routes.stateReset, error: full }],
    ]);
    expect(h.logger.entries).toEqual([
      { level: 'error', event: 'http.handler_failed', fields: { method: 'POST', url: Routes.stateReset, error: full } },
    ]);
  });

  it('a long erase is kept alive: a heartbeat comment each heartbeatMs while its run goes on (R16)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const finish = Promise.withResolvers<undefined>();
    const began = Promise.withResolvers<undefined>();
    const { run, prepareErase } = prepared([], () => {
      began.resolve(undefined);
      return finish.promise;
    });
    h = await serverHarness(stateOf({ prepareErase }), { heartbeatMs: 10_000 });
    const response = json(Routes.stateReset, { channel: 'lab', user: 'alice' });
    await began.promise;
    vi.advanceTimersByTime(25_000);
    run.mock.calls[0]?.[0]({ type: 'erase_done' });
    finish.resolve(undefined);
    // Two heartbeats in 25 s at 10 s each, then the event, and the stream's end: the whole body, byte for byte.
    expect(await (await response).text()).toBe(
      ': heartbeat\n\n: heartbeat\n\nevent: erase_done\ndata: {"type":"erase_done"}\n\n',
    );
    expect(prepareErase.mock.calls).toStrictEqual([[{ channel: 'lab' }, 'alice']]);
    expect(run.mock.calls).toEqual([[expect.any(Function)]]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ GET /v1/blackboard (patterns-phase-4 R1–R3)

const ENTRY: BlackboardEntry = { id: 1, author: 'hewo-1', ts: SAVED_AT, text: 'plan: split the work', session: 1 };
const BOARD: BlackboardReadResponse = { entries: [ENTRY], more: false };
const CHANNEL_DETAIL = 'channel must be a channel name (/^[a-z][a-z0-9-]{0,31}$/)';
const SINCE_DETAIL = 'since must be a whole number from 0 to 999999999';

describe('GET /v1/blackboard: one channel’s board, read with the control credential (patterns-phase-4 R1–R3)', () => {
  it.each([
    ['no since: from 0', '', 0],
    ['since 0', '&since=0', 0],
    ['since 41', '&since=41', 41],
    ['since 999,999,999, the largest', '&since=999999999', 999_999_999],
  ])("%s: 200 with the channel's board as the supervisor reads it, nothing logged", async (_label, query, since) => {
    const channelBlackboard = vi.fn<AgentSupervisor['channelBlackboard']>(() => BOARD);
    h = await serverHarness({ channelBlackboard });
    const lab = h.channels.get('lab');
    expect(await answered(await h.request(`${Routes.blackboard}?channel=lab${query}`))).toEqual({
      status: 200,
      type: JSON_TYPE,
      body: BOARD,
    });
    expect(channelBlackboard.mock.calls).toEqual([[lab, since]]);
    expect(channelBlackboard.mock.calls[0]?.[0]).toBe(lab);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['no channel', '', CHANNEL_DETAIL],
    ['an empty channel', '?channel=', CHANNEL_DETAIL],
    ['a channel that is no channel name', '?channel=Lab', CHANNEL_DETAIL],
    ['a bad channel and a bad since: the channel is named', '?channel=Lab&since=-1', CHANNEL_DETAIL],
    ['a negative since', '?channel=lab&since=-1', SINCE_DETAIL],
    ['an empty since', '?channel=lab&since=', SINCE_DETAIL],
    ['a since with a leading zero', '?channel=lab&since=01', SINCE_DETAIL],
    ['a since of 1,000,000,000', '?channel=lab&since=1000000000', SINCE_DETAIL],
    ['a fractional since', '?channel=lab&since=1.5', SINCE_DETAIL],
  ])(
    '%s: 400 invalid_arguments naming it; no board read, no channel made, nothing logged',
    async (_label, query, detail) => {
      const channelBlackboard = vi.fn<AgentSupervisor['channelBlackboard']>();
      h = await serverHarness({ channelBlackboard });
      expect(await answered(await h.request(`${Routes.blackboard}${query}`))).toEqual({
        status: 400,
        type: JSON_TYPE,
        body: { error: 'invalid_arguments', detail },
      });
      expect(channelBlackboard.mock.calls).toEqual([]);
      expect([h.channels.existing('lab'), h.channels.existing('Lab')]).toEqual([undefined, undefined]);
      expect(h.logger.entries).toEqual([]);
    },
  );

  it('a channel this daemon does not have: 404 unknown_channel, and the read makes no channel', async () => {
    const channelBlackboard = vi.fn<AgentSupervisor['channelBlackboard']>();
    h = await serverHarness({ channelBlackboard });
    expect(await answered(await h.request(`${Routes.blackboard}?channel=ghost&since=3`))).toEqual({
      status: 404,
      type: JSON_TYPE,
      body: { error: 'no channel ghost on this daemon', reason: 'unknown_channel' },
    });
    expect(h.channels.existing('ghost')).toBeUndefined();
    expect(channelBlackboard.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });
});

// ------------------------------------------------------------------ the agent's blackboard routes (agent-tools R10)

const TOKEN = 'tok-hewo-1';
const asAgent = { authorization: `Bearer ${TOKEN}` };

describe("GET /agent/v1/blackboard: the caller's channel's board (agent-tools R10)", () => {
  it.each([
    ['no since: from 0', '', 0],
    ['since 7', '?since=7', 7],
    ['since 999,999,999', '?since=999999999', 999_999_999],
  ])('%s: 200 with the board the supervisor reads for the token', async (_label, query, since) => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    const blackboardRead = vi.fn<AgentSupervisor['blackboardRead']>(() => BOARD);
    h = await serverHarness({ isAgentToken, blackboardRead });
    expect(await answered(await h.request(`${Routes.agentBlackboard}${query}`, { headers: asAgent }))).toEqual({
      status: 200,
      type: JSON_TYPE,
      body: BOARD,
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(blackboardRead.mock.calls).toEqual([[TOKEN, since]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['a negative since', '-1'],
    ['an empty since', ''],
    ['a since with a leading zero', '01'],
    ['a since of 1,000,000,000', '1000000000'],
    ['a word', 'last'],
  ])('%s: 400 {error: invalid_arguments}, and the board is not read', async (_label, since) => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    const blackboardRead = vi.fn<AgentSupervisor['blackboardRead']>();
    h = await serverHarness({ isAgentToken, blackboardRead });
    expect(await answered(await h.request(`${Routes.agentBlackboard}?since=${since}`, { headers: asAgent }))).toEqual({
      status: 400,
      type: JSON_TYPE,
      body: { error: 'invalid_arguments' },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(blackboardRead.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe("POST /agent/v1/blackboard: an entry on the caller's channel's board (agent-tools R10)", () => {
  it('200 {entry}: the text is posted as the token, and the stored entry answered', async () => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    const blackboardPost = vi.fn<AgentSupervisor['blackboardPost']>(() => ({ ok: true, entry: ENTRY }));
    h = await serverHarness({ isAgentToken, blackboardPost });
    expect(await answered(await json(Routes.agentBlackboard, { text: 'plan: split the work' }, asAgent))).toEqual({
      status: 200,
      type: JSON_TYPE,
      body: { entry: ENTRY },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(blackboardPost.mock.calls).toEqual([[TOKEN, 'plan: split the work']]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['entry_too_large', 413, 'x'.repeat(9_000)],
    ['blackboard_full', 409, 'one more'],
    ['invalid_arguments', 400, ' \n\t '],
  ] as const)('a post the board refuses %s is %s {error}, as the supervisor said it', async (reason, status, text) => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    const blackboardPost = vi.fn<AgentSupervisor['blackboardPost']>(() => ({ ok: false, reason }));
    h = await serverHarness({ isAgentToken, blackboardPost });
    expect(await answered(await json(Routes.agentBlackboard, { text }, asAgent))).toEqual({
      status,
      type: JSON_TYPE,
      body: { error: reason },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(blackboardPost.mock.calls).toEqual([[TOKEN, text]]);
    expect(h.logger.entries).toEqual([]);
  });

  it.each([
    ['a body that is not JSON', '{"text":'],
    ['a list', '[]'],
    ['null', 'null'],
    ['no text', '{}'],
    ['a text that is a number', '{"text":5}'],
    ['a forged author beside the text', '{"text":"hi","author":"lead-1"}'],
    ['a body over 1 MiB', JSON.stringify({ text: 'x'.repeat(1024 * 1024) })],
  ])('%s: 400 {error: invalid_arguments}, never the generic 400, and nothing posted', async (_label, body) => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    const blackboardPost = vi.fn<AgentSupervisor['blackboardPost']>();
    h = await serverHarness({ isAgentToken, blackboardPost });
    expect(await answered(await json(Routes.agentBlackboard, body, asAgent))).toEqual({
      status: 400,
      type: JSON_TYPE,
      body: { error: 'invalid_arguments' },
    });
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(blackboardPost.mock.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
  });

  it('a body whose read fails (its agent hung up mid-body) is no refusal but a failure: logged http.handler_failed, nothing posted', async () => {
    const isAgentToken = vi.fn((token: string) => token === TOKEN);
    const blackboardPost = vi.fn<AgentSupervisor['blackboardPost']>();
    const begun = Promise.withResolvers<undefined>();
    h = await serverHarness(
      { isAgentToken, blackboardPost },
      {
        activity: () => {
          begun.resolve(undefined);
          return () => undefined;
        },
      },
    );
    const request = raw(Routes.agentBlackboard, { authorization: `Bearer ${TOKEN}`, 'content-type': JSON_TYPE }, 64);
    const errors: unknown[] = [];
    request.on('error', (error) => errors.push(error));
    request.write('{"text":"half');
    // The route is reading the body once its request has begun: the read is awaited inside the same tick.
    await begun.promise;
    request.destroy();
    const failed = await h.logged('http.handler_failed');
    expect(failed).toEqual({
      level: 'error',
      event: 'http.handler_failed',
      fields: {
        method: 'POST',
        url: '/agent/v1/blackboard',
        error: Object.assign(new Error('aborted'), { code: 'ECONNRESET' }),
      },
    });
    expect(h.logger.entries).toEqual([failed]);
    expect(errors).toEqual([Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]);
    expect(isAgentToken.mock.calls).toEqual([[TOKEN]]);
    expect(blackboardPost.mock.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------ the upload route (agent-files R3a; portal R8b)

/** A request of the test's own, over a connection it owns (node:http, kept alive), its body declared `length` long. */
function raw(path: string, headers: Record<string, string>, length: number, agent?: Agent): ClientRequest {
  const { port } = new URL(present(h, 'h').base);
  return httpRequest({
    host: '127.0.0.1',
    port: Number(port),
    method: 'POST',
    path,
    headers: { ...headers, 'content-length': String(length) },
    agent: agent ?? new Agent({ keepAlive: true }),
  });
}

/** A response of the test's own request, whole: its status, content type and parsed body. */
async function rawAnswer(
  request: ClientRequest,
): Promise<{ status: number | undefined; type: unknown; body: unknown }> {
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return {
    status: response.statusCode,
    type: response.headers['content-type'],
    body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
  };
}

/** Whether `promise` has settled already: its reaction, queued at once if so, runs before this await's continuation. */
async function settledNow(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await Promise.resolve();
  return settled;
}

describe("the upload route's query and type, checked before the file spaces see the upload (R3a)", () => {
  it.each([
    ['no channel=', 'user=alice', 'application/octet-stream', CHANNEL_DETAIL],
    [
      'no user=',
      'channel=lab',
      'application/octet-stream',
      'user: a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens',
    ],
    ['no content type', 'channel=lab&user=alice', undefined, 'an upload is sent as application/octet-stream'],
  ])('%s: 400 naming it; nothing copied, logged or drawn', async (_label, query, type, error) => {
    h = await serverHarness({});
    const response = await h.request(`${Routes.channelFiles}?${query}`, {
      method: 'POST',
      headers: type === undefined ? {} : { 'content-type': type },
      body: Buffer.from('[]\n'),
    });
    expect(await answered(response)).toEqual({ status: 400, type: JSON_TYPE, body: { error } });
    expect(h.runtime.calls).toEqual([]);
    expect(h.logger.entries).toEqual([]);
    expect(vi.mocked(randomBytes).mock.calls).toEqual([]);
  });
});

describe("the upload route's refusals and their drains (portal R8b)", () => {
  it('a refusal met before the body is read (the daemon stopping) is answered 503 stopping, with no drain', async () => {
    h = await serverHarness({});
    h.uploads.stop();
    const response = await h.request(`${Routes.channelFiles}?channel=lab&user=alice`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.from('[]\n'),
    });
    expect(await answered(response)).toEqual({
      status: 503,
      type: JSON_TYPE,
      body: { error: 'the daemon is stopping', reason: 'stopping' },
    });
    // The refusal's own record alone: no files.body_drained, since nothing drained the body.
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'files.refused',
        fields: { channel: 'lab', reason: 'stopping', name: null, error: new Error('the daemon is stopping') },
      },
    ]);
    expect(h.runtime.calls).toEqual([]);
    expect(vi.mocked(randomBytes).mock.calls).toEqual([]);
  });

  /** A refusal of an upload met after its body began to be read: bad_manifest, with `drain` as its drain. */
  const refusedWith = (drain: (closed: Promise<void>) => Promise<DrainOutcome>): TakeResult => ({
    ok: false,
    reason: 'bad_manifest',
    status: 400,
    detail: 'the manifest is not JSON',
    drain,
  });
  const REFUSAL = { status: 400, type: JSON_TYPE, body: { error: 'the manifest is not JSON', reason: 'bad_manifest' } };
  const UPLOAD_PATH = `${Routes.channelFiles}?channel=lab&user=alice`;
  const uploadHeaders = () => ({
    authorization: `Bearer ${present(h, 'h').credential}`,
    'content-type': 'application/octet-stream',
  });
  /** The upload's one call, its body the request itself. */
  const UPLOAD_CALL = [{ channel: 'lab', user: 'alice', body: expect.any(IncomingMessage) as unknown }];

  it('a drain that ends with the body keeps the connection, its close listener gone with it: the connection carries the next upload', async () => {
    const outcome = Promise.withResolvers<DrainOutcome>();
    const drain = vi.fn<(closed: Promise<void>) => Promise<DrainOutcome>>(() => outcome.promise);
    const accepted: TakeResult = {
      ok: true,
      answer: {
        upload: 'f'.repeat(32),
        files: [
          {
            name: 'a',
            size: 1,
            sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
          },
        ],
      },
    };
    // Each upload's server-side connection, and its 'close' listeners as the route is handed the upload.
    const seen: { socket: Socket; listeners: number }[] = [];
    const upload = vi.fn<HeldUploads['take']>(({ body }) => {
      const socket = (body as IncomingMessage).socket;
      seen.push({ socket, listeners: socket.listenerCount('close') });
      return Promise.resolve(seen.length === 1 ? refusedWith(drain) : accepted);
    });
    h = await serverHarness({}, { uploads: { take: upload } as Partial<HeldUploads> as HeldUploads });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const first = raw(UPLOAD_PATH, uploadHeaders(), 12, agent);
    first.write('not json\n');
    expect(await rawAnswer(first)).toEqual(REFUSAL);
    // The body's own end, then the drain's: the connection is free for the agent's next request.
    first.end('abc');
    outcome.resolve('ended');
    const second = raw(UPLOAD_PATH, uploadHeaders(), 3, agent);
    second.end('abc');
    expect(await rawAnswer(second)).toEqual({ status: 200, type: JSON_TYPE, body: accepted.answer });
    // One connection (the server's own socket: an agent sets reusedSocket only for a socket it took from its free
    // pool, not one it handed a queued request), and the second upload finds it as the first did: the first drain's
    // listener is gone.
    expect(seen[1]?.socket).toBe(seen[0]?.socket);
    expect(seen[1]?.listeners).toBe(seen[0]?.listeners);
    expect(upload.mock.calls).toEqual([UPLOAD_CALL, UPLOAD_CALL]);
    expect(drain.mock.calls).toEqual([[expect.any(Promise)]]);
    // Nothing the route did once its answer had gone failed: a throw there is logged http.handler_failed.
    expect(h.logger.entries).toEqual([]);
    agent.destroy();
  });

  it('a drain that ends any other way (stalled) closes the connection after the answer', async () => {
    const outcome = Promise.withResolvers<DrainOutcome>();
    const drain = vi.fn<(closed: Promise<void>) => Promise<DrainOutcome>>(() => outcome.promise);
    const upload = vi.fn<HeldUploads['take']>(() => Promise.resolve(refusedWith(drain)));
    h = await serverHarness({}, { uploads: { take: upload } as Partial<HeldUploads> as HeldUploads });
    const request = raw(UPLOAD_PATH, uploadHeaders(), 64);
    const errors: unknown[] = [];
    request.on('error', (error) => errors.push(error));
    request.write('not json\n');
    expect(await rawAnswer(request)).toEqual(REFUSAL);
    const socket = present(request.socket, 'the client socket');
    expect(socket.destroyed).toBe(false);
    const closed = once(socket, 'close');
    outcome.resolve('stalled');
    // The daemon closed it: the client never ended its body or its connection.
    await closed;
    expect(request.writableEnded).toBe(false);
    expect(errors).toEqual([]);
    expect(upload.mock.calls).toEqual([UPLOAD_CALL]);
    expect(drain.mock.calls).toEqual([[expect.any(Promise)]]);
    // Nothing the route did once its answer had gone failed: a throw there is logged http.handler_failed.
    expect(h.logger.entries).toEqual([]);
  });

  it("a client that hangs up after the answer settles the drain's closed, which was pending until then", async () => {
    // Wrapped: a promise resolved with a promise would wait for it.
    const handed = Promise.withResolvers<{ closed: Promise<void> }>();
    const drain = vi.fn(async (closed: Promise<void>): Promise<DrainOutcome> => {
      handed.resolve({ closed });
      await closed;
      return 'hung_up';
    });
    const upload = vi.fn<HeldUploads['take']>(() => Promise.resolve(refusedWith(drain)));
    h = await serverHarness({}, { uploads: { take: upload } as Partial<HeldUploads> as HeldUploads });
    const request = raw(UPLOAD_PATH, uploadHeaders(), 64);
    const errors: unknown[] = [];
    request.on('error', (error) => errors.push(error));
    request.write('not json\n');
    expect(await rawAnswer(request)).toEqual(REFUSAL);
    const { closed } = await handed.promise;
    expect(await settledNow(closed)).toBe(false);
    request.destroy();
    await closed;
    expect(await present(drain.mock.results[0], 'the drain').value).toBe('hung_up');
    // A hang-up after the answer is no error on the client's side, and the daemon logs none.
    expect(errors).toEqual([]);
    expect(h.logger.entries).toEqual([]);
    expect(upload.mock.calls).toEqual([UPLOAD_CALL]);
    expect(drain.mock.calls).toEqual([[closed]]);
  });

  it('a client gone before the refusal is answered: the drain is handed a closed already settled', async () => {
    // Wrapped: a promise resolved with a promise would wait for it.
    const handed = Promise.withResolvers<{ closed: Promise<void> }>();
    const drain = vi.fn((closed: Promise<void>): Promise<DrainOutcome> => {
      handed.resolve({ closed });
      return Promise.resolve('hung_up');
    });
    const reading = Promise.withResolvers<undefined>();
    const upload = vi.fn<HeldUploads['take']>(async ({ body }) => {
      // Not events.once, which would reject on the 'error' the cut body raises on the socket before its 'close'.
      const gone = new Promise((resolve) => (body as IncomingMessage).socket.once('close', resolve));
      reading.resolve(undefined);
      await gone;
      return refusedWith(drain);
    });
    h = await serverHarness({}, { uploads: { take: upload } as Partial<HeldUploads> as HeldUploads });
    const request = raw(UPLOAD_PATH, uploadHeaders(), 64);
    const errors: unknown[] = [];
    request.on('error', (error) => errors.push(error));
    request.write('not json\n');
    await reading.promise;
    request.destroy();
    const { closed } = await handed.promise;
    expect(await settledNow(closed)).toBe(true);
    // The client's own side of its hang-up, before any answer; and the daemon's answer went nowhere, unlogged.
    expect(errors).toEqual([Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })]);
    expect(h.logger.entries).toEqual([]);
    expect(upload.mock.calls).toEqual([UPLOAD_CALL]);
    expect(drain.mock.calls).toEqual([[closed]]);
  });
});
