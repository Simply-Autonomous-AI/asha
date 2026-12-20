// Chat's API routes (docs/plans/chat.md; part 3 tasks, T8; 1.5 and 1.6; R102, R126, R130, R157, R164, R165, R171): the seven
// bodies of images/chat/src/routes.ts over the real store in folders of their own, each person apart; what each route
// answers, refuses and tells the stream; that a write is flushed and saved before it is answered; that a delete may be
// repeated; and the wire fixture decoded by the shapes.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup as sqliteBackup } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type ApiAnswer, type ApiHost, type ApiRequest, type ApiWire } from '../../src/agent-sdk/api.js';
import { HarnessRequestError, StateSaveError } from '../../src/agent-sdk/index.js';
import { Routes } from '../../src/shared/protocol.js';
import { problemOf, type ApiShape } from '../../src/shared/api-document.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { ApiAnswerRequest } from '../../src/shared/protocol.js';
import { api } from '../../images/chat/src/api.js';
import { feed, makeUsageTeller, publish, usageTeller } from '../../images/chat/src/feed.js';
import { Live } from '../../images/chat/src/live.js';
import { chatRoutes, type RouteWorld } from '../../images/chat/src/routes.js';
import {
  CHAT_EVENT,
  DELETE_SESSION_OUTPUT,
  LIST_MESSAGES_OUTPUT,
  LIST_SESSIONS_OUTPUT,
  MESSAGE,
  SESSION,
  STOP_REPLY_OUTPUT,
} from '../../images/chat/src/shapes.js';
import {
  fileOf,
  openStore,
  StoreDamaged,
  type Begun,
  type Store,
  type StoreOptions,
} from '../../images/chat/src/store.js';
import {
  MAX_ANSWER_BYTES,
  MAX_EVENT_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_PAGE_BYTES,
  MAX_TITLE_CHARS,
  OWNER_FILE_BYTES,
  SHARED_FILE_BYTES,
  jsonBytes,
  textOf,
  type ChatEvent,
  type Message,
  type Part,
  type Read,
  type Search,
  type Session,
  type Source,
} from '../../images/chat/src/types.js';
import { limitOf } from '../../images/chat/src/world.js';
import { chatContext, type ChatContext } from '../helpers/chat-context.js';
import { RecordingAgentLog } from '../helpers/fakes.js';
import { until } from '../helpers/until.js';

/** The world `world()` gives: made by a test, since the process's own is the folder `/workspace`. */
const process_ = vi.hoisted(() => ({ world: undefined as { store: unknown; live: unknown } | undefined }));
vi.mock('../../images/chat/src/world.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../images/chat/src/world.js')>()),
  world: () => {
    if (process_.world === undefined) throw new Error('a test used the process world without giving one');
    return process_.world;
  },
}));

const REPO = join(import.meta.dirname, '..', '..');
const ALICE = 'alice';
const BOB = 'bob';
/** A shared person's daemon user: `c` and 31 hex characters (src/shared/shared-user.ts). */
const SHARED = `c${'0'.repeat(31)}`;
const T0 = Date.parse('2026-12-16T10:00:00.000Z');
/** The `n`th second after T0. */
const at = (n: number): Date => new Date(T0 + n * 1000);
const NONE = { sources: [] as Source[], searches: [] as Search[], reads: [] as Read[] };
const text = (words: string): Part[] => [{ kind: 'text', text: words }];
/** What a route is refused with: a status, a code, and whether asking again may help. */
const refusal = (
  code: string,
  status: number,
  retryable: boolean,
): { code: string; status: number; retryable: boolean } => ({
  code,
  status,
  retryable,
});
const NOT_FOUND = refusal('not_found', 404, false);
const BAD_REQUEST = refusal('bad_request', 400, false);
const SAVE_FAILED = refusal('save_failed', 503, true);
const ERASE_FAILED = refusal('erase_failed', 503, true);
const ERASE_FAILED_MESSAGE = 'the chat could not be erased completely; delete it again';
const CHAT_DELETED = refusal('chat_deleted', 409, false);
const STORE_DAMAGED = refusal('store_damaged', 500, false);

// ---- The world a route is given -------------------------------------------------------------------------------------

interface Place {
  readonly root: string;
  readonly folder: string;
  readonly temp: string;
}

const roots: string[] = [];
const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function place(): Place {
  const root = mkdtempSync(join(tmpdir(), 'chat-api-'));
  const folder = join(root, 'workspace');
  const temp = join(root, 'temp');
  mkdirSync(folder);
  mkdirSync(temp);
  roots.push(root);
  return { root, folder, temp };
}

const filesIn = (folder: string): string[] => readdirSync(folder).toSorted(byCodeUnit);

/** What a test says about the world: the place, each person's limit, and what the store's backup and the context's saving and erasing do. */
interface RigOptions {
  readonly where?: Place;
  readonly limitOf?: (user: string) => number;
  readonly backup?: NonNullable<StoreOptions['backup']>;
  readonly saveState?: () => Promise<void>;
  readonly eraseThread?: (user: string, thread: string) => Promise<void>;
  /** Told in order: `erase`, and `told:<t>` for each event. The backup and the saving a test gives write their own lines. */
  readonly order?: string[];
}

interface Told {
  readonly user: string;
  readonly event: ChatEvent;
}

type Routes = ReturnType<typeof chatRoutes>;
type RouteName = keyof Routes;

interface Input {
  readonly params?: Record<string, string>;
  readonly query?: Record<string, string>;
  readonly body?: unknown;
}

interface Rig {
  readonly where: Place;
  readonly store: Store;
  readonly live: Live;
  readonly chat: ChatContext;
  readonly told: Told[];
  /** The clock the routes read: a test moves it. */
  time: Date;
  /** Calls a route as the SDK would, and checks the answer against its shape and the answer's size as the SDK does. */
  call(route: RouteName, user: string, input?: Input): Promise<ApiAnswer>;
}

/** The shape of each route's answer: what the SDK checks it against before it is sent. */
const OUTPUT: Readonly<Record<RouteName, ApiShape>> = {
  listSessions: LIST_SESSIONS_OUTPUT,
  createSession: SESSION,
  getSession: SESSION,
  renameSession: SESSION,
  deleteSession: DELETE_SESSION_OUTPUT,
  listMessages: LIST_MESSAGES_OUTPUT,
  stopReply: STOP_REPLY_OUTPUT,
};

function newRig(options: RigOptions = {}): Rig {
  const where = options.where ?? place();
  const order = options.order ?? [];
  const store = openStore({
    folder: where.folder,
    temp: where.temp,
    limitOf: options.limitOf ?? limitOf,
    log: () => undefined,
    ...(options.backup === undefined ? {} : { backup: options.backup }),
  });
  stores.push(store);
  const live = new Live();
  const chat = chatContext({
    saveState: options.saveState ?? (() => Promise.resolve()),
    eraseThread: (user, thread) => {
      order.push('erase');
      return options.eraseThread?.(user, thread) ?? Promise.resolve();
    },
  });
  const told: Told[] = [];
  const rig: Rig = {
    where,
    store,
    live,
    chat,
    told,
    time: at(0),
    call: async (route, user, input = {}) => {
      const request: ApiRequest = {
        user,
        params: input.params ?? {},
        query: input.query ?? {},
        body: input.body,
        signal: new AbortController().signal,
      };
      const answer = await routes[route](request, chat.context);
      expect(answer.status).toBe(200);
      expect(problemOf(OUTPUT[route], answer.body), `the answer of ${route}`).toBeUndefined();
      expect(jsonBytes(answer.body), `the size of the answer of ${route}`).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
      return answer;
    },
  };
  const publish = (user: string, event: ChatEvent): boolean => {
    // The stream refuses what the page cannot read: an event of the wrong shape or over its bytes fails the route.
    expect(problemOf(CHAT_EVENT, event), 'an event published').toBeUndefined();
    expect(jsonBytes(event)).toBeLessThanOrEqual(MAX_EVENT_BYTES);
    told.push({ user, event });
    order.push(`told:${event.t}`);
    return true;
  };
  const world: RouteWorld = { store, live, now: () => rig.time, publish, usage: makeUsageTeller(publish) };
  const routes = chatRoutes(() => world);
  return rig;
}

/** What a route refused with, or a failure of the test when it answered. */
async function refused(promise: Promise<unknown>): Promise<{ code: string; status: number; retryable: boolean }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiError) return refusal(error.code, error.status, error.retryable);
    throw error;
  }
  throw new Error('the route answered, and was meant to refuse');
}

const bodyOf = (answer: ApiAnswer): Record<string, unknown> => answer.body as Record<string, unknown>;
const sessionOf = (answer: ApiAnswer): Session => answer.body as Session;
const idOf = (chat: string): Input => ({ params: { id: chat } });
const eventsOf = (rig: Rig, t: string, user = ALICE): ChatEvent[] =>
  rig.told.filter((each) => each.user === user && each.event.t === t).map((each) => each.event);

/** `begin` with ids made from the key: the person's row `u-<key>`, the reply `r-<key>`. */
function begin(store: Store, user: string, chat: string, key: string, words: string, now = at(0)): Begun {
  return store.begin(user, chat, key, `conv-${key}`, words, now, { user: `u-${key}`, reply: `r-${key}` });
}

/** A begin that must give rows. */
function begun(result: Begun): Extract<Begun, { reply: Message }> {
  if (typeof result === 'string' || !('reply' in result)) throw new Error(`begin gave ${JSON.stringify(result)}`);
  return result;
}

/** One whole exchange, as the loop leaves it: the person's words and a finished reply. */
function exchange(
  store: Store,
  user: string,
  chat: string,
  key: string,
  words: string,
  reply: string,
  now = at(0),
): void {
  begun(begin(store, user, chat, key, words, now));
  store.finish(user, chat, `r-${key}`, 'done', { parts: text(reply), ...NONE }, now);
}

/** A reply being written, as the loop leaves it: the row `answering` in the store and its controller in the map. */
function answering(rig: Rig, user: string, chat: string, key: string): AbortController {
  begun(begin(rig.store, user, chat, key, 'a question', rig.time));
  const controller = new AbortController();
  rig.live.add(user, chat, `r-${key}`, controller);
  return controller;
}

/** The loop's end of that reply: finished as stopped, and forgotten by the map. */
function stopped(rig: Rig, user: string, chat: string, key: string): void {
  rig.store.finish(user, chat, `r-${key}`, 'stopped', { parts: text('so far'), ...NONE }, rig.time);
  rig.live.remove(user, chat, `r-${key}`);
}

/** What the SDK answers a call before any route is reached: the shapes of api.ts decide. */
async function sdkAnswer(operation: string, input: Input): Promise<ApiAnswerRequest> {
  const answers: ApiAnswerRequest[] = [];
  const wire: ApiWire = {
    apiAnswer: (_id, answer) => {
      answers.push(answer);
      return Promise.resolve('posted');
    },
    apiEvents: () => Promise.resolve('posted'),
    boundMs: 1_000,
  };
  const host: ApiHost = { context: chatContext().context, log: new RecordingAgentLog(), wire, track: () => undefined };
  const running = api.start(host);
  running.receive({
    type: 'api_call',
    id: 'call-1',
    operation,
    user: ALICE,
    params: input.params ?? {},
    query: input.query ?? {},
    ...(input.body === undefined ? {} : { body: input.body }),
    deadlineMs: 15_000,
  });
  await until(() => {
    expect(answers).toHaveLength(1);
  });
  await running.stop();
  const answer = answers[0];
  if (answer === undefined) throw new Error('the call was not answered');
  return answer;
}

/** A promise the test settles. */
function gateOf(): { readonly open: () => void; readonly passed: Promise<void> } {
  let open: () => void = () => undefined;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, passed };
}

/** The SDK's session of Chat's API over the rig's store: the calls it is given, in order, and the answers it posts. */
function startSdk(rig: Rig): {
  readonly answers: ApiAnswerRequest[];
  readonly receive: (id: string, operation: string, user: string, input: Input, deadlineMs: number) => void;
  readonly stop: () => Promise<void>;
} {
  const answers: ApiAnswerRequest[] = [];
  const wire: ApiWire = {
    apiAnswer: (_id, answer) => {
      answers.push(answer);
      return Promise.resolve('posted');
    },
    apiEvents: () => Promise.resolve('posted'),
    boundMs: 1_000,
  };
  const running = api.start({ context: rig.chat.context, log: new RecordingAgentLog(), wire, track: () => undefined });
  return {
    answers,
    receive: (id, operation, user, input, deadlineMs) => {
      running.receive({
        type: 'api_call',
        id,
        operation,
        user,
        params: input.params ?? {},
        query: input.query ?? {},
        ...(input.body === undefined ? {} : { body: input.body }),
        deadlineMs,
      });
    },
    stop: () => running.stop(),
  };
}

// ---- The seven routes ------------------------------------------------------------------------------------------------

describe('Chat API: listSessions', () => {
  it('lists the newest use first with the usage, and a cursor reaches the rest', async () => {
    const rig = newRig();
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      rig.time = at(index + 1);
      await rig.call('createSession', ALICE, { body: { id } });
    }
    const all = bodyOf(await rig.call('listSessions', ALICE));
    expect((all['sessions'] as Session[]).map((each) => each.id)).toEqual(['c', 'b', 'a']);
    expect(all['next']).toBeUndefined();
    expect(all['usage']).toEqual(rig.store.usage(ALICE));
    expect((all['usage'] as { bytes: number }).bytes).toBeGreaterThan(0);
    const first = bodyOf(await rig.call('listSessions', ALICE, { query: { limit: '2' } }));
    expect((first['sessions'] as Session[]).map((each) => each.id)).toEqual(['c', 'b']);
    const rest = bodyOf(
      await rig.call('listSessions', ALICE, { query: { limit: '2', before: String(first['next']) } }),
    );
    expect((rest['sessions'] as Session[]).map((each) => each.id)).toEqual(['a']);
    expect(rest['next']).toBeUndefined();
  });

  it('a list with no limit is the first 50 chats and gives the cursor of the rest', async () => {
    const rig = newRig();
    for (let index = 0; index < 51; index += 1) {
      rig.time = at(index);
      await rig.call('createSession', ALICE, { body: { id: `c${String(index)}` } });
    }
    const first = bodyOf(await rig.call('listSessions', ALICE));
    expect((first['sessions'] as Session[]).map((each) => each.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `c${String(50 - index)}`),
    );
    expect(first['next']).toBeDefined();
    const rest = bodyOf(await rig.call('listSessions', ALICE, { query: { before: String(first['next']) } }));
    expect((rest['sessions'] as Session[]).map((each) => each.id)).toEqual(['c0']);
    expect(rest['next']).toBeUndefined();
  });

  it('a cursor no list gave is bad_cursor, and the shapes refuse a limit or a field they do not know', async () => {
    const rig = newRig();
    await rig.call('createSession', ALICE, { body: { id: 'a' } });
    for (const before of ['x', '12', 'a.b', '-1.a', '9999999999999999.a'])
      expect(await refused(rig.call('listSessions', ALICE, { query: { before } })), before).toEqual(
        refusal('bad_cursor', 400, false),
      );
    const invalid: Record<string, string>[] = [
      { limit: '0' },
      { limit: '51' },
      { limit: 'x' },
      { limit: '1.5' },
      { before: '' },
      { before: 'x'.repeat(81) },
      { other: '1' },
    ];
    for (const query of invalid) {
      const answer = await sdkAnswer('listSessions', { query });
      expect([answer.status, (answer.body as { code: string }).code], JSON.stringify(query)).toEqual([
        400,
        'bad_request',
      ]);
    }
  });
});

describe('Chat API: createSession', () => {
  it('makes a chat named New chat, or by the title given, and tells the stream', async () => {
    const rig = newRig();
    rig.time = at(1);
    const plain = sessionOf(await rig.call('createSession', ALICE, { body: { id: 'c1' } }));
    expect(plain).toEqual({
      id: 'c1',
      title: 'New chat',
      createdAt: at(1).toISOString(),
      usedAt: at(1).toISOString(),
      messages: 0,
      answering: false,
      olderLeftOut: false,
    });
    const named = sessionOf(await rig.call('createSession', ALICE, { body: { id: 'c2', title: '  Trip plans  ' } }));
    expect(named.title).toBe('Trip plans');
    expect(rig.store.session(ALICE, 'c2')).toEqual(named);
    expect(eventsOf(rig, 'session')).toEqual([
      { t: 'session', session: plain },
      { t: 'session', session: named },
    ]);
  });

  it('refuses an id that is no chat id and a title of no characters, and writes nothing', async () => {
    const rig = newRig();
    for (const id of ['week 42', 'a/b', 'é', '.', 'a.b'])
      expect(await refused(rig.call('createSession', ALICE, { body: { id } })), id).toEqual(BAD_REQUEST);
    for (const title of [' ', '   ', '\t\n'])
      expect(
        await refused(rig.call('createSession', ALICE, { body: { id: 'c1', title } })),
        JSON.stringify(title),
      ).toEqual(BAD_REQUEST);
    expect([rig.where.folder, rig.where.temp].map(filesIn)).toEqual([[], []]);
    expect(rig.told).toEqual([]);
    expect(rig.chat.saves).toEqual([]);
    const invalid: unknown[] = [
      undefined,
      {},
      { id: '' },
      { id: 'x'.repeat(65) },
      { id: 'a', title: '' },
      { id: 'a', title: 't'.repeat(MAX_TITLE_CHARS + 1) },
      { id: 'a', other: 1 },
      { id: 5 },
    ];
    for (const body of invalid) {
      const answer = await sdkAnswer('createSession', { body });
      expect([answer.status, (answer.body as { code: string }).code], JSON.stringify(body)).toEqual([
        400,
        'bad_request',
      ]);
    }
  });

  it('a repeated create returns one chat', async () => {
    const rig = newRig();
    rig.time = at(1);
    const first = sessionOf(await rig.call('createSession', ALICE, { body: { id: 'c1', title: 'First' } }));
    rig.time = at(5);
    // The repeat, with another title or none, answers the chat as it is: not its title, not its times.
    expect(sessionOf(await rig.call('createSession', ALICE, { body: { id: 'c1', title: 'Second' } }))).toEqual(first);
    expect(sessionOf(await rig.call('createSession', ALICE, { body: { id: 'c1' } }))).toEqual(first);
    const list = bodyOf(await rig.call('listSessions', ALICE));
    expect(list['sessions']).toEqual([first]);
    expect(rig.store.session(ALICE, 'c1')).toEqual(first);
  });

  it('a repeated create is flushed and saved again, so a create whose save failed is saved by its repeat', async () => {
    let failing = true;
    const rig = newRig({
      saveState: () => (failing ? Promise.reject(new Error('the daemon could not save')) : Promise.resolve()),
    });
    rig.time = at(1);
    expect(await refused(rig.call('createSession', ALICE, { body: { id: 'c1', title: 'First' } }))).toEqual(
      SAVE_FAILED,
    );
    failing = false;
    rig.time = at(5);
    const again = sessionOf(await rig.call('createSession', ALICE, { body: { id: 'c1', title: 'Second' } }));
    expect(again).toMatchObject({ id: 'c1', title: 'First', createdAt: at(1).toISOString() });
    // Each call is flushed and saved, the repeat that succeeds included.
    expect(rig.chat.saves).toHaveLength(2);
    expect(filesIn(rig.where.folder)).toEqual([fileOf(ALICE)]);
    expect(eventsOf(rig, 'session')).toEqual([{ t: 'session', session: again }]);
  });

  it('a deleted id is chat_deleted, a person at their limit is store_full, a full folder is folder_full', async () => {
    const rig = newRig();
    await rig.call('createSession', ALICE, { body: { id: 'c1' } });
    await rig.call('deleteSession', ALICE, idOf('c1'));
    expect(await refused(rig.call('createSession', ALICE, { body: { id: 'c1' } }))).toEqual(
      refusal('chat_deleted', 409, false),
    );
    expect(rig.store.session(ALICE, 'c1')).toBeUndefined();
    // A file of the least size is at its limit once it is made: the first chat is made, a second is refused, the first repeats.
    const full = newRig({ limitOf: () => 1 });
    await full.call('createSession', ALICE, { body: { id: 'c1' } });
    expect(await refused(full.call('createSession', ALICE, { body: { id: 'c2' } }))).toEqual(
      refusal('store_full', 507, false),
    );
    expect(sessionOf(await full.call('createSession', ALICE, { body: { id: 'c1' } })).id).toBe('c1');
    // Two hundred and fifty people have files: a person with none is refused.
    const crowded = place();
    for (let index = 0; index < 250; index += 1)
      writeFileSync(join(crowded.folder, `u-${index.toString(16).padStart(32, '0')}.db`), 'x');
    const folder = newRig({ where: crowded });
    expect(await refused(folder.call('createSession', ALICE, { body: { id: 'c1' } }))).toEqual(
      refusal('folder_full', 507, false),
    );
    expect(folder.store.usage(ALICE).bytes).toBe(0);
    expect(folder.told).toEqual([]);
  });
});

describe('Chat API: getSession', () => {
  it('reads one chat, and answers not_found for one that is not there, was deleted or has no id shape', async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'c1', 'k1', 'What changed in Node 26?', 'A lot.', at(2));
    const read = sessionOf(await rig.call('getSession', ALICE, idOf('c1')));
    expect(read).toMatchObject({ id: 'c1', messages: 2, answering: false, usedAt: at(2).toISOString() });
    expect(read).toEqual(rig.store.session(ALICE, 'c1'));
    for (const id of ['c2', 'week 42', 'a'.repeat(64)])
      expect(await refused(rig.call('getSession', ALICE, idOf(id))), id).toEqual(NOT_FOUND);
    await rig.call('deleteSession', ALICE, idOf('c1'));
    expect(await refused(rig.call('getSession', ALICE, idOf('c1')))).toEqual(NOT_FOUND);
    expect((await sdkAnswer('getSession', idOf('x'.repeat(65)))).status).toBe(400);
  });
});

describe('Chat API: renameSession', () => {
  it('renames and moves the chat to the top, trims and cuts the title, and tells the stream', async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'c1', 'k1', 'first question', 'x', at(1));
    exchange(rig.store, ALICE, 'c2', 'k2', 'second question', 'x', at(2));
    rig.time = at(9);
    const renamed = sessionOf(
      await rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: `  ${'w'.repeat(MAX_TITLE_CHARS)}   ` } }),
    );
    expect(renamed).toMatchObject({
      id: 'c1',
      title: 'w'.repeat(MAX_TITLE_CHARS),
      usedAt: at(9).toISOString(),
      messages: 2,
    });
    expect(rig.store.session(ALICE, 'c1')).toEqual(renamed);
    const list = bodyOf(await rig.call('listSessions', ALICE));
    expect((list['sessions'] as Session[]).map((each) => each.id)).toEqual(['c1', 'c2']);
    expect(eventsOf(rig, 'session')).toEqual([{ t: 'session', session: renamed }]);
    // A later message does not change a title that was given.
    exchange(rig.store, ALICE, 'c1', 'k3', 'something else', 'y', at(10));
    expect(sessionOf(await rig.call('getSession', ALICE, idOf('c1'))).title).toBe('w'.repeat(MAX_TITLE_CHARS));
  });

  it('refuses a title of no characters, a chat that is not there and an id that is no id, and the shapes refuse the rest', async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'c1', 'k1', 'first question', 'x', at(1));
    const before = sessionOf(await rig.call('getSession', ALICE, idOf('c1')));
    for (const title of [' ', '\t\n  ']) {
      expect(await refused(rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title } }))).toEqual(BAD_REQUEST);
    }
    expect(await refused(rig.call('renameSession', ALICE, { ...idOf('c9'), body: { title: 'x' } }))).toEqual(NOT_FOUND);
    expect(await refused(rig.call('renameSession', ALICE, { ...idOf('a b'), body: { title: 'x' } }))).toEqual(
      NOT_FOUND,
    );
    expect(await refused(rig.call('renameSession', BOB, { ...idOf('c1'), body: { title: 'x' } }))).toEqual(NOT_FOUND);
    expect(sessionOf(await rig.call('getSession', ALICE, idOf('c1')))).toEqual(before);
    expect(rig.told).toEqual([]);
    expect(rig.chat.saves).toEqual([]);
    const invalid: unknown[] = [
      undefined,
      {},
      { title: '' },
      { title: 't'.repeat(MAX_TITLE_CHARS + 1) },
      { title: 'x', id: 'y' },
    ];
    for (const body of invalid) {
      const answer = await sdkAnswer('renameSession', { ...idOf('c1'), ...(body === undefined ? {} : { body }) });
      expect([answer.status, (answer.body as { code: string }).code], JSON.stringify(body)).toEqual([
        400,
        'bad_request',
      ]);
    }
  });
});

describe('Chat API: deleteSession', () => {
  it('removes the chat, erases its thread, saves, tells the stream, and keeps the id so that it cannot come back', async () => {
    const goneAtErase: (Session | undefined)[] = [];
    const rig: Rig = newRig({
      eraseThread: (user, thread) => {
        goneAtErase.push(rig.store.session(user, thread));
        return Promise.resolve();
      },
    });
    exchange(rig.store, ALICE, 'c1', 'k1', 'a secret question', 'a secret answer', at(1));
    exchange(rig.store, ALICE, 'c2', 'k2', 'another', 'x', at(2));
    const deleting = rig.call('deleteSession', ALICE, idOf('c1'));
    // The chat is removed and its id kept in the call's first synchronous run: a send that comes next finds it deleted.
    expect(begin(rig.store, ALICE, 'c1', 'k9', 'a send behind the delete', at(3))).toBe('deleted');
    const answer = await deleting;
    expect(answer.body).toEqual({ id: 'c1' });
    // And it was gone when the thread was erased.
    expect(goneAtErase).toEqual([undefined]);
    expect(rig.chat.erased).toEqual([{ user: ALICE, thread: 'c1' }]);
    expect(rig.chat.saves).toHaveLength(1);
    expect(eventsOf(rig, 'deleted')).toEqual([{ t: 'deleted', id: 'c1' }]);
    expect(rig.store.session(ALICE, 'c1')).toBeUndefined();
    expect(rig.store.thread(ALICE, 'c1')).toEqual([]);
    expect(begin(rig.store, ALICE, 'c1', 'k9', 'again', at(3))).toBe('deleted');
    expect(await refused(rig.call('getSession', ALICE, idOf('c1')))).toEqual(NOT_FOUND);
    expect(await refused(rig.call('listMessages', ALICE, idOf('c1')))).toEqual(NOT_FOUND);
    const list = bodyOf(await rig.call('listSessions', ALICE));
    expect((list['sessions'] as Session[]).map((each) => each.id)).toEqual(['c2']);
    // What was written to the person's file is whole, without the chat's text.
    const saved = readFileSync(join(rig.where.folder, fileOf(ALICE)));
    expect(saved.includes('a secret answer')).toBe(false);
    expect(saved.includes('a secret question')).toBe(false);
    expect((await sdkAnswer('deleteSession', idOf('x'.repeat(65)))).status).toBe(400);
  });

  it('delete answers session_busy while answering and, after stop, succeeds', async () => {
    const rig = newRig();
    const controller = answering(rig, ALICE, 'c1', 'k1');
    // Another chat of the person is not busy.
    exchange(rig.store, ALICE, 'c2', 'k2', 'another', 'x', at(1));
    expect((await rig.call('deleteSession', ALICE, idOf('c2'))).body).toEqual({ id: 'c2' });
    rig.chat.erased.length = 0;
    rig.chat.saves.length = 0;
    rig.told.length = 0;
    expect(await refused(rig.call('deleteSession', ALICE, idOf('c1')))).toEqual(refusal('session_busy', 409, true));
    // Nothing was changed: the chat is there, nothing erased, saved or told.
    expect(rig.store.session(ALICE, 'c1')).toMatchObject({ id: 'c1', answering: true });
    expect([rig.chat.erased, rig.chat.saves, rig.told]).toEqual([[], [], []]);
    expect(controller.signal.aborted).toBe(false);
    // The page stops the reply, waits for the message of that chat to be stopped, and deletes again.
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: {} })).body).toEqual({ stopped: true });
    expect(controller.signal.aborted).toBe(true);
    expect(await refused(rig.call('deleteSession', ALICE, idOf('c1')))).toEqual(refusal('session_busy', 409, true));
    stopped(rig, ALICE, 'c1', 'k1');
    expect((await rig.call('deleteSession', ALICE, idOf('c1'))).body).toEqual({ id: 'c1' });
    expect(rig.chat.erased).toEqual([{ user: ALICE, thread: 'c1' }]);
    expect(rig.store.session(ALICE, 'c1')).toBeUndefined();
    expect(eventsOf(rig, 'deleted')).toEqual([{ t: 'deleted', id: 'c1' }]);
  });

  it('a delete whose erase failed answers erase_failed, retryable, and its repeat erases again and answers 200', async () => {
    let failing = true;
    const rig = newRig({
      eraseThread: () => (failing ? Promise.reject(new Error('a transcript could not be erased')) : Promise.resolve()),
    });
    exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
    const failure = await rig.call('deleteSession', ALICE, idOf('c1')).then(
      () => undefined,
      (error: unknown) => error,
    );
    // The page is told to ask again, in words that say so; the cause is not in the answer.
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ ...ERASE_FAILED, message: ERASE_FAILED_MESSAGE });
    expect(JSON.stringify(failure)).not.toContain('transcript');
    // It is logged by route with its error, since the answer carries no detail.
    expect(
      rig.chat.log.entries.map((entry) => [entry.level, entry.event, Object.keys(entry.fields).toSorted(byCodeUnit)]),
    ).toEqual([['error', 'chat.erase_failed', ['error', 'route']]]);
    // The chat is already removed; nothing was announced as deleted, since the erase is not done.
    expect(rig.store.session(ALICE, 'c1')).toBeUndefined();
    expect(rig.told).toEqual([]);
    // Another write of the person flushes the removal to the file while the thread is still there: the repeat still erases.
    await rig.call('createSession', ALICE, { body: { id: 'c2' } });
    rig.told.length = 0;
    failing = false;
    expect((await rig.call('deleteSession', ALICE, idOf('c1'))).body).toEqual({ id: 'c1' });
    expect(rig.chat.erased).toEqual([
      { user: ALICE, thread: 'c1' },
      { user: ALICE, thread: 'c1' },
    ]);
    expect(eventsOf(rig, 'deleted')).toEqual([{ t: 'deleted', id: 'c1' }]);
    // And a chat that is gone is deleted again and again: 200, and every time erased.
    expect((await rig.call('deleteSession', ALICE, idOf('c1'))).body).toEqual({ id: 'c1' });
    expect(rig.chat.erased).toHaveLength(3);
  });

  it('an erase the harness refuses for a reason a repeat cannot change is not answered retryable', async () => {
    const answers: Error[] = [
      new HarnessRequestError(
        Routes.agentEraseThread,
        403,
        '{"error":"this agent holds no call or delivery of that user"}',
      ),
      new HarnessRequestError(Routes.agentEraseThread, 400, '{"error":"thread must be a string"}'),
      new HarnessRequestError(Routes.agentEraseThread, 500, '{"error":"erase failed","reason":"erase_failed"}'),
      new Error('the request timed out'),
    ];
    for (const [index, answer] of answers.entries()) {
      const rig = newRig({ eraseThread: () => Promise.reject(answer) });
      exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
      const failure = await rig.call('deleteSession', ALICE, idOf('c1')).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (index < 2) {
        // The SDK answers what a route throws that is no refusal as api_failed, which is not retryable: the page does not loop on it.
        expect(failure, `answer ${String(index)}`).toBe(answer);
        expect(failure).not.toBeInstanceOf(ApiError);
      } else {
        expect(failure, `answer ${String(index)}`).toMatchObject({ ...ERASE_FAILED, message: ERASE_FAILED_MESSAGE });
      }
      // Whichever it was, it is logged by route, so that the cause can be found.
      expect(rig.chat.log.entries.map((entry) => entry.event)).toEqual(['chat.erase_failed']);
      expect(rig.told).toEqual([]);
    }
  });

  it('a delete of an id with no chat yet keeps the id, so that a send waiting in the queue does not make the chat (R199)', async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'c1', 'k1', 'hello', 'hi', at(1));
    expect((await rig.call('deleteSession', ALICE, idOf('c9'))).body).toEqual({ id: 'c9' });
    expect(rig.chat.erased).toEqual([{ user: ALICE, thread: 'c9' }]);
    expect(begin(rig.store, ALICE, 'c9', 'k9', 'a send that waited behind the delete', at(2))).toBe('deleted');
    expect(await refused(rig.call('createSession', ALICE, { body: { id: 'c9' } }))).toEqual(CHAT_DELETED);
    expect((bodyOf(await rig.call('listSessions', ALICE))['sessions'] as Session[]).map((each) => each.id)).toEqual([
      'c1',
    ]);
    // Another person's chat of that id is her own.
    expect((await rig.call('createSession', BOB, { body: { id: 'c9' } })).body).toMatchObject({ id: 'c9' });
  });

  it('a delete cut at its deadline goes on to its end: the page hears timeout, and its repeat answers 200', async () => {
    const hold = gateOf();
    let erases = 0;
    const rig = newRig({
      eraseThread: () => {
        erases += 1;
        return erases === 1 ? hold.passed : Promise.resolve();
      },
    });
    exchange(rig.store, 'sdk-cut', 'c1', 'k1', 'question', 'answer', at(1));
    process_.world = { store: rig.store, live: rig.live };
    const watching = new AbortController();
    const watched = feed.from('sdk-cut', undefined, watching.signal)[Symbol.asyncIterator]();
    const { answers, receive, stop } = startSdk(rig);
    try {
      // The first call is cut at its deadline, and the page is told so; the delete itself is waiting on the erase.
      receive('cut-1', 'deleteSession', 'sdk-cut', { params: { id: 'c1' } }, 30);
      await until(() => {
        expect(answers).toHaveLength(1);
      });
      expect(answers[0]).toMatchObject({ status: 504, body: { code: 'timeout', retryable: true } });
      expect(rig.store.session('sdk-cut', 'c1')).toBeUndefined();
      // The page asks again, as a retryable answer says: the repeat erases again and answers 200.
      receive('cut-2', 'deleteSession', 'sdk-cut', { params: { id: 'c1' } }, 15_000);
      await until(() => {
        expect(answers).toHaveLength(2);
      });
      expect(answers[1]).toEqual({ status: 200, body: { id: 'c1' } });
      // The first goes on to its end when the erase does, and tells nothing worse than the same event again.
      hold.open();
      const told: unknown[] = [];
      for (let index = 0; index < 2; index += 1) told.push(((await watched.next()).value as { event: unknown }).event);
      expect(told).toEqual([
        { t: 'deleted', id: 'c1' },
        { t: 'deleted', id: 'c1' },
      ]);
      expect(rig.chat.erased).toEqual([
        { user: 'sdk-cut', thread: 'c1' },
        { user: 'sdk-cut', thread: 'c1' },
      ]);
      expect(answers).toHaveLength(2);
    } finally {
      watching.abort();
      await stop();
    }
    expect(rig.store.session('sdk-cut', 'c1')).toBeUndefined();
  });

  it('a delete for a person with no file still erases the thread and creates no file', async () => {
    const rig = newRig();
    expect((await rig.call('deleteSession', ALICE, idOf('c1'))).body).toEqual({ id: 'c1' });
    expect(rig.chat.erased).toEqual([{ user: ALICE, thread: 'c1' }]);
    expect(rig.chat.saves).toHaveLength(1);
    expect([rig.where.folder, rig.where.temp].map(filesIn)).toEqual([[], []]);
    // An id that is no chat id is no chat: nothing is erased.
    expect(await refused(rig.call('deleteSession', ALICE, idOf('week 42')))).toEqual(NOT_FOUND);
    expect(rig.chat.erased).toHaveLength(1);
  });
});

describe('Chat API: listMessages', () => {
  it('pages a chat newest first by the seq of the oldest, and says nothing more at the end', async () => {
    const rig = newRig();
    for (let index = 0; index < 4; index += 1)
      exchange(
        rig.store,
        ALICE,
        'c1',
        `k${String(index)}`,
        `question ${String(index)}`,
        `answer ${String(index)}`,
        at(index),
      );
    const newest = bodyOf(await rig.call('listMessages', ALICE, { ...idOf('c1'), query: { limit: '3' } }));
    expect((newest['messages'] as Message[]).map((each) => each.seq)).toEqual([8, 7, 6]);
    expect(newest['next']).toBe(6);
    expect(textOf((newest['messages'] as Message[])[0]?.parts ?? [])).toBe('answer 3');
    const older = bodyOf(await rig.call('listMessages', ALICE, { ...idOf('c1'), query: { limit: '3', before: '6' } }));
    expect((older['messages'] as Message[]).map((each) => each.seq)).toEqual([5, 4, 3]);
    expect(older['next']).toBe(3);
    const oldest = bodyOf(await rig.call('listMessages', ALICE, { ...idOf('c1'), query: { before: '3' } }));
    expect((oldest['messages'] as Message[]).map((each) => each.seq)).toEqual([2, 1]);
    expect(oldest['next']).toBeUndefined();
    const all = bodyOf(await rig.call('listMessages', ALICE, idOf('c1')));
    expect((all['messages'] as Message[]).map((each) => each.id)).toEqual(
      rig.store
        .thread(ALICE, 'c1')
        .toReversed()
        .map((each) => each.id),
    );
    // A chat that was just made has no message, and no `next`.
    await rig.call('createSession', ALICE, { body: { id: 'c2' } });
    expect((await rig.call('listMessages', ALICE, idOf('c2'))).body).toEqual({ messages: [] });
  });

  it('a page with no limit is the newest 50 messages and gives the position of the rest', async () => {
    const rig = newRig();
    for (let index = 0; index < 26; index += 1)
      exchange(rig.store, ALICE, 'c1', `k${String(index)}`, `question ${String(index)}`, 'answer', at(index));
    const first = bodyOf(await rig.call('listMessages', ALICE, idOf('c1')));
    const seqs = (first['messages'] as Message[]).map((each) => each.seq);
    expect(seqs).toEqual(Array.from({ length: 50 }, (_, index) => 52 - index));
    expect(first['next']).toBe(3);
    const rest = bodyOf(await rig.call('listMessages', ALICE, { ...idOf('c1'), query: { before: '3' } }));
    expect((rest['messages'] as Message[]).map((each) => each.seq)).toEqual([2, 1]);
  });

  it('answers not_found for no such chat, and the shapes refuse a limit or a cursor they do not know', async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'c1', 'k1', 'q', 'a', at(1));
    for (const id of ['c2', 'week 42'])
      expect(await refused(rig.call('listMessages', ALICE, idOf(id))), id).toEqual(NOT_FOUND);
    const invalid: Record<string, string>[] = [
      { limit: '0' },
      { limit: '51' },
      { limit: 'x' },
      { before: '0' },
      { before: 'x' },
      { before: '-1' },
      { other: '1' },
    ];
    for (const query of invalid) {
      const answer = await sdkAnswer('listMessages', { ...idOf('c1'), query });
      expect([answer.status, (answer.body as { code: string }).code], JSON.stringify(query)).toEqual([
        400,
        'bad_request',
      ]);
    }
  });
});

describe('Chat API: a reply whose end is not yet saved', () => {
  it('every read shows it answering until its save has answered, then as the store has it (leftover 35, R240)', async () => {
    const rig = newRig();
    answering(rig, ALICE, 'c1', 'k1');
    // The loop has finished the reply in the store and flushed it, and its save waits: it is still live.
    rig.store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text('the whole answer'), ...NONE }, rig.time);
    const reads = async (): Promise<string[]> => {
      const page = bodyOf(await rig.call('listMessages', ALICE, idOf('c1')))['messages'] as Message[];
      const one = sessionOf(await rig.call('getSession', ALICE, idOf('c1')));
      const listed = (bodyOf(await rig.call('listSessions', ALICE))['sessions'] as Session[]).find(
        (session) => session.id === 'c1',
      );
      return [
        `reply ${page[0]?.state ?? 'none'}`,
        `session ${String(one.answering)}`,
        `listed ${String(listed?.answering)}`,
      ];
    };
    expect(await reads(), 'while the reply is saved').toEqual(['reply answering', 'session true', 'listed true']);
    // A rename meanwhile answers, and tells, the chat as answering too.
    const renamed = sessionOf(await rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'renamed' } }));
    expect(renamed.answering).toBe(true);
    expect(eventsOf(rig, 'session').at(-1)).toMatchObject({ t: 'session', session: { id: 'c1', answering: true } });
    // Its save answered, the reply is done in every read, while it is still live for its post.
    rig.live.saved(ALICE, 'c1', 'r-k1');
    expect(rig.live.answering(ALICE, 'c1')).toBe('r-k1');
    expect(await reads(), 'once it is saved').toEqual(['reply done', 'session false', 'listed false']);
    rig.live.remove(ALICE, 'c1', 'r-k1');
    expect(await reads(), 'once it is over').toEqual(['reply done', 'session false', 'listed false']);
    // Only the reply that is live is shown answering: the person's own row and another person's chat are as they are.
    const page = bodyOf(await rig.call('listMessages', ALICE, idOf('c1')))['messages'] as Message[];
    expect(page.map((message) => [message.role, message.state])).toEqual([
      ['assistant', 'done'],
      ['user', 'done'],
    ]);
  });

  it('the mark is for one reply alone: a reply of another chat, or another reply id, is not shown answering', async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'c2', 'k0', 'earlier', 'an answer', at(0));
    answering(rig, ALICE, 'c1', 'k1');
    rig.store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text('the whole answer'), ...NONE }, rig.time);
    const other = bodyOf(await rig.call('listMessages', ALICE, idOf('c2')))['messages'] as Message[];
    expect(other.map((message) => message.state)).toEqual(['done', 'done']);
    expect(sessionOf(await rig.call('getSession', ALICE, idOf('c2'))).answering).toBe(false);
    const state = async (): Promise<string | undefined> =>
      (bodyOf(await rig.call('listMessages', ALICE, idOf('c1')))['messages'] as Message[])[0]?.state;
    expect(await state()).toBe('answering');
    // A mark of a reply id that is not the one live changes nothing.
    rig.live.saved(ALICE, 'c1', 'r-other');
    expect(await state()).toBe('answering');
  });
});

describe('Chat API: stopReply', () => {
  it('stops the reply being written, and says whether one was', async () => {
    const rig = newRig();
    const controller = answering(rig, ALICE, 'c1', 'k1');
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: {} })).body).toEqual({ stopped: true });
    expect(controller.signal.aborted).toBe(true);
    // A chat with no reply, a chat that is not there, and an id that is no id: nothing to stop; the last is not a chat.
    expect((await rig.call('stopReply', ALICE, { ...idOf('c2'), body: {} })).body).toEqual({ stopped: false });
    expect(await refused(rig.call('stopReply', ALICE, { ...idOf('week 42'), body: {} }))).toEqual(NOT_FOUND);
    expect(rig.chat.saves).toEqual([]);
    const invalid: unknown[] = [undefined, { reply: '' }, { reply: 'x'.repeat(65) }, { reply: 5 }, { other: 1 }];
    for (const body of invalid) {
      const answer = await sdkAnswer('stopReply', { ...idOf('c1'), ...(body === undefined ? {} : { body }) });
      expect([answer.status, (answer.body as { code: string }).code], JSON.stringify(body)).toEqual([
        400,
        'bad_request',
      ]);
    }
  });

  it('a stop for an earlier reply does not stop the next', async () => {
    const rig = newRig();
    const first = answering(rig, ALICE, 'c1', 'k1');
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: { reply: 'r-k1' } })).body).toEqual({
      stopped: true,
    });
    expect(first.signal.aborted).toBe(true);
    stopped(rig, ALICE, 'c1', 'k1');
    const second = answering(rig, ALICE, 'c1', 'k2');
    // The page's stop of the first reply arrives late: the second is a reply of its own, and goes on.
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: { reply: 'r-k1' } })).body).toEqual({
      stopped: false,
    });
    expect(second.signal.aborted).toBe(false);
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: { reply: 'r-k2' } })).body).toEqual({
      stopped: true,
    });
    expect(second.signal.aborted).toBe(true);
    // With no reply named, the one being written is stopped.
    stopped(rig, ALICE, 'c1', 'k2');
    const third = answering(rig, ALICE, 'c1', 'k3');
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: {} })).body).toEqual({ stopped: true });
    expect(third.signal.aborted).toBe(true);
  });
});

// ---- Each person apart, and a person with no file ------------------------------------------------------------------

describe('Chat API: each person, and the files', () => {
  it('a person with no file lists empty and no file is created', async () => {
    const rig = newRig();
    expect((await rig.call('listSessions', ALICE)).body).toEqual({
      sessions: [],
      usage: { bytes: 0, limit: OWNER_FILE_BYTES },
    });
    expect((await rig.call('listSessions', SHARED)).body).toEqual({
      sessions: [],
      usage: { bytes: 0, limit: SHARED_FILE_BYTES },
    });
    expect(await refused(rig.call('getSession', ALICE, idOf('c1')))).toEqual(NOT_FOUND);
    expect(await refused(rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'x' } }))).toEqual(NOT_FOUND);
    expect(await refused(rig.call('listMessages', ALICE, idOf('c1')))).toEqual(NOT_FOUND);
    expect((await rig.call('stopReply', ALICE, { ...idOf('c1'), body: {} })).body).toEqual({ stopped: false });
    expect([rig.where.folder, rig.where.temp].map(filesIn)).toEqual([[], []]);
    expect(rig.told).toEqual([]);
    // The first chat makes the file, and the save puts it in the folder.
    await rig.call('createSession', ALICE, { body: { id: 'c1' } });
    expect(filesIn(rig.where.folder)).toEqual([fileOf(ALICE)]);
  });

  it("two users never see each other's chats", async () => {
    const rig = newRig();
    exchange(rig.store, ALICE, 'a1', 'k1', "alice's private question", "alice's private answer", at(1));
    exchange(rig.store, ALICE, 'same', 'k2', 'alice asks', 'alice is told', at(2));
    exchange(rig.store, BOB, 'b1', 'k3', 'bob asks', 'bob is told', at(3));
    rig.time = at(4);
    await rig.call('createSession', BOB, { body: { id: 'same', title: "Bob's" } });
    rig.time = at(5);
    const aliceReplying = answering(rig, ALICE, 'busy', 'k4');
    const ids = async (user: string): Promise<string[]> =>
      ((await rig.call('listSessions', user)).body as { sessions: Session[] }).sessions.map((each) => each.id);
    expect(await ids(ALICE)).toEqual(['busy', 'same', 'a1']);
    expect(await ids(BOB)).toEqual(['same', 'b1']);
    // The same id of the two is two chats.
    expect(sessionOf(await rig.call('getSession', BOB, idOf('same'))).title).toBe("Bob's");
    expect(sessionOf(await rig.call('getSession', ALICE, idOf('same'))).title).not.toBe("Bob's");
    // Bob reaches none of Alice's: not by reading, not by renaming, not by stopping.
    expect(await refused(rig.call('getSession', BOB, idOf('a1')))).toEqual(NOT_FOUND);
    expect(await refused(rig.call('listMessages', BOB, idOf('a1')))).toEqual(NOT_FOUND);
    expect(await refused(rig.call('renameSession', BOB, { ...idOf('a1'), body: { title: 'mine now' } }))).toEqual(
      NOT_FOUND,
    );
    expect((await rig.call('stopReply', BOB, { ...idOf('busy'), body: {} })).body).toEqual({ stopped: false });
    expect(aliceReplying.signal.aborted).toBe(false);
    // His delete of an id she has is a delete of his: erased for him, and the chat she is answering in is not busy for him.
    expect((await rig.call('deleteSession', BOB, idOf('a1'))).body).toEqual({ id: 'a1' });
    expect((await rig.call('deleteSession', BOB, idOf('busy'))).body).toEqual({ id: 'busy' });
    await rig.call('deleteSession', BOB, idOf('same'));
    expect(rig.chat.erased).toEqual([
      { user: BOB, thread: 'a1' },
      { user: BOB, thread: 'busy' },
      { user: BOB, thread: 'same' },
    ]);
    // Hers are as they were, and hers is busy for her.
    expect(await refused(rig.call('deleteSession', ALICE, idOf('busy')))).toEqual(refusal('session_busy', 409, true));
    expect(await ids(ALICE)).toEqual(['busy', 'same', 'a1']);
    expect(rig.store.thread(ALICE, 'a1').map((each) => textOf(each.parts))).toEqual([
      "alice's private question",
      "alice's private answer",
    ]);
    expect(rig.store.thread(ALICE, 'same')).toHaveLength(2);
    // Every event went to the person it is about, and none to her.
    expect(rig.told.map((each) => [each.user, each.event.t])).toEqual([
      [BOB, 'session'],
      [BOB, 'deleted'],
      [BOB, 'deleted'],
      [BOB, 'deleted'],
    ]);
    // Two files, one a person.
    await rig.store.flush(ALICE);
    expect(filesIn(rig.where.folder)).toEqual([fileOf(ALICE), fileOf(BOB)].toSorted(byCodeUnit));
  });

  it('a damaged file answers store_damaged for its person only', async () => {
    const where = place();
    const first = openStore({ folder: where.folder, temp: where.temp, limitOf, log: () => undefined });
    exchange(first, ALICE, 'c1', 'k1', 'alice', 'x', at(0));
    exchange(first, BOB, 'c1', 'k1', 'bob', 'x', at(0));
    await first.flush(ALICE);
    await first.flush(BOB);
    first.close();
    // Half of Alice's file is lost.
    const file = join(where.folder, fileOf(ALICE));
    const bytes = readFileSync(file);
    writeFileSync(file, Buffer.concat([bytes.subarray(0, 1024), Buffer.alloc(bytes.length - 1024, 0x5a)]));
    const damaged = createHash('sha256').update(readFileSync(file)).digest('hex');
    const rig = newRig({ where });
    const calls: [RouteName, Input][] = [
      ['listSessions', {}],
      ['createSession', { body: { id: 'c2' } }],
      ['createSession', { body: { id: 'c1' } }],
      ['getSession', idOf('c1')],
      ['renameSession', { ...idOf('c1'), body: { title: 'x' } }],
      ['deleteSession', idOf('c1')],
      ['listMessages', idOf('c1')],
      ['stopReply', { ...idOf('c1'), body: {} }],
    ];
    for (const [route, input] of calls)
      expect(await refused(rig.call(route, ALICE, input)), `${route} for the person whose file is damaged`).toEqual(
        STORE_DAMAGED,
      );
    // Nothing was erased, saved or told for her, and her file is as it was.
    expect([rig.chat.erased, rig.chat.saves, rig.told]).toEqual([[], [], []]);
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(damaged);
    // What the refusal says is the one sentence: no person, no file.
    const thrown: unknown = await rig.call('getSession', ALICE, idOf('c1')).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).message).toBe('your chats cannot be read');
    // Bob is served as ever, and writes.
    expect(
      ((await rig.call('listSessions', BOB)).body as { sessions: Session[] }).sessions.map((each) => each.id),
    ).toEqual(['c1']);
    expect(sessionOf(await rig.call('createSession', BOB, { body: { id: 'c2' } })).id).toBe('c2');
    expect(eventsOf(rig, 'session', BOB)).toHaveLength(1);
  });
});

// ---- Lists and the cursor ------------------------------------------------------------------------------------------------

describe('Chat API: the list across pages', () => {
  it('two chats with one usedAt are each listed once across pages', async () => {
    const rig = newRig();
    rig.time = at(1);
    await rig.call('createSession', ALICE, { body: { id: 'old' } });
    rig.time = at(2);
    for (const id of ['x', 'y', 'z']) await rig.call('createSession', ALICE, { body: { id } });
    rig.time = at(3);
    await rig.call('createSession', ALICE, { body: { id: 'new' } });
    const seen: string[] = [];
    let before: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const answer = bodyOf(
        await rig.call('listSessions', ALICE, { query: { limit: '1', ...(before === undefined ? {} : { before }) } }),
      );
      seen.push(...(answer['sessions'] as Session[]).map((each) => each.id));
      if (answer['next'] === undefined) break;
      before = answer['next'] as string;
    }
    expect(seen).toEqual(['new', 'z', 'y', 'x', 'old']);
    // Pages of two reach the same chats, each once, whatever the page's size.
    for (const limit of [2, 3, 4, 50]) {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page += 1) {
        const answer = bodyOf(
          await rig.call('listSessions', ALICE, {
            query: { limit: String(limit), ...(cursor === undefined ? {} : { before: cursor }) },
          }),
        );
        ids.push(...(answer['sessions'] as Session[]).map((each) => each.id));
        if (answer['next'] === undefined) break;
        cursor = answer['next'] as string;
      }
      expect(ids, `pages of ${String(limit)}`).toEqual(seen);
    }
  });

  it("the list's next equals the cursor of its last session", async () => {
    const rig = newRig();
    for (const [index, id] of ['a', 'b', 'c'].entries()) {
      rig.time = at(index + 1);
      await rig.call('createSession', ALICE, { body: { id } });
    }
    const page = bodyOf(await rig.call('listSessions', ALICE, { query: { limit: '2' } }));
    const last = (page['sessions'] as Session[]).at(-1);
    expect(last?.id).toBe('b');
    expect(page['next']).toBe(`${String(Date.parse(last?.usedAt ?? ''))}.${last?.id ?? ''}`);
    expect(page['next']).toBe(`${String(at(2).getTime())}.b`);
    // When no more remain there is no next, even for a page that is full.
    const full = bodyOf(await rig.call('listSessions', ALICE, { query: { limit: '3' } }));
    expect((full['sessions'] as Session[]).map((each) => each.id)).toEqual(['c', 'b', 'a']);
    expect(full['next']).toBeUndefined();
  });
});

// ---- What a write does before it answers --------------------------------------------------------------------------------

/** A file of 12,288 bytes holds the first thirteen chats; the fourteenth makes it 14,336, which is over 6/7 of 15,360. */
const USAGE_LIMIT = 15_360;
const isNear = (bytes: number): boolean => bytes * 7 >= USAGE_LIMIT * 6;

/** Makes chats for `user` until the save of one takes their file across 6/7 of `USAGE_LIMIT`: that chat's id. */
async function createUntilNear(rig: Rig, user: string): Promise<string> {
  for (let index = 0; index < 40; index += 1) {
    const id = `n${String(index)}`;
    rig.time = at(index);
    await rig.call('createSession', user, { body: { id } });
    if (isNear(rig.store.usage(user).bytes)) return id;
  }
  throw new Error('the file never came near its limit');
}

describe('Chat API: saving and telling', () => {
  it('flush then saveState precede the answer of every write', async () => {
    const writes: { name: string; erases: boolean; run: (rig: Rig) => Promise<ApiAnswer> }[] = [
      { name: 'createSession', erases: false, run: (rig) => rig.call('createSession', ALICE, { body: { id: 'c9' } }) },
      {
        name: 'renameSession',
        erases: false,
        run: (rig) => rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'renamed' } }),
      },
      { name: 'deleteSession', erases: true, run: (rig) => rig.call('deleteSession', ALICE, idOf('c1')) },
    ];
    for (const write of writes) {
      const order: string[] = [];
      let flushing = Promise.resolve();
      let saving = Promise.resolve();
      const rig = newRig({
        order,
        backup: async (source, path) => {
          order.push('flush:begin');
          await flushing;
          await sqliteBackup(source, path);
          order.push('flush:done');
        },
        saveState: async () => {
          order.push('saveState:begin');
          await saving;
          order.push('saveState:done');
        },
      });
      exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
      await rig.store.flush(ALICE);
      order.length = 0;
      const flushGate = gateOf();
      const saveGate = gateOf();
      flushing = flushGate.passed;
      saving = saveGate.passed;
      const answered = write.run(rig).then((answer) => {
        order.push('answered');
        return answer;
      });
      // The route is flushing: it has not begun to save, told nobody and answered nothing.
      await until(() => {
        expect(order).toContain('flush:begin');
      });
      expect(order, `${write.name} while it flushes`).toEqual([...(write.erases ? ['erase'] : []), 'flush:begin']);
      flushGate.open();
      await until(() => {
        expect(order).toContain('saveState:begin');
      });
      expect(order, `${write.name} while it saves`).toEqual([
        ...(write.erases ? ['erase'] : []),
        'flush:begin',
        'flush:done',
        'saveState:begin',
      ]);
      saveGate.open();
      await answered;
      const done = order.filter((line) => !line.startsWith('told:usage'));
      expect(done, write.name).toEqual([
        ...(write.erases ? ['erase'] : []),
        'flush:begin',
        'flush:done',
        'saveState:begin',
        'saveState:done',
        write.erases ? 'told:deleted' : 'told:session',
        'answered',
      ]);
    }
  });

  it('a save the daemon refuses because the agent is stopping answers unconfirmed: the change is made and may not be kept (R253)', async () => {
    const route = '/agent/v1/state/save';
    const refusedAs = (reason: 'stopping' | 'left'): StateSaveError =>
      new StateSaveError(route, 503, JSON.stringify({ error: 'no further save is taken', reason }), reason, false);
    let reason: 'stopping' | 'left' = 'stopping';
    const rig = newRig({ saveState: () => Promise.reject(refusedAs(reason)) });
    exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
    exchange(rig.store, ALICE, 'c3', 'k3', 'question', 'answer', at(2));
    /** What a write is refused with: the refusal's own fields, its words included. */
    const refusalOf = async (route: RouteName, input: Input): Promise<unknown> => {
      try {
        await rig.call(route, ALICE, input);
      } catch (error) {
        if (error instanceof ApiError)
          return { code: error.code, status: error.status, message: error.message, retryable: error.retryable };
        throw error;
      }
      return `${route} answered`;
    };
    // Neither a success nor save_failed: what was asked may already have been done (R237's words), and asking again is safe.
    const unconfirmed = {
      code: 'unconfirmed',
      status: 503,
      message: 'what it asked may already have been done',
      retryable: true,
    };
    expect(await refusalOf('createSession', { body: { id: 'c2' } }), 'create').toEqual(unconfirmed);
    expect(await refusalOf('renameSession', { ...idOf('c1'), body: { title: 'renamed' } }), 'rename').toEqual(
      unconfirmed,
    );
    expect(await refusalOf('deleteSession', idOf('c3')), 'delete').toEqual(unconfirmed);
    // The change is left as the route made it, and nothing is told while it is not known to be kept.
    expect(rig.store.session(ALICE, 'c2')?.id).toBe('c2');
    expect(rig.store.session(ALICE, 'c1')?.title).toBe('renamed');
    expect(rig.store.session(ALICE, 'c3')).toBeUndefined();
    expect(rig.told.filter((each) => each.event.t !== 'usage')).toEqual([]);
    const stopping = rig.chat.log.entries.filter((entry) => entry.event.startsWith('chat.save'));
    expect(stopping.map((entry) => [entry.level, entry.event, entry.fields])).toEqual(
      ['createSession', 'renameSession', 'deleteSession'].map((name) => [
        'info',
        'chat.save_stopping',
        { route: name },
      ]),
    );
    // An agent that has left is saved by no checkpoint: that is a failure, as before.
    reason = 'left';
    expect(await refused(rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'again' } }))).toEqual(
      SAVE_FAILED,
    );
  });

  it('a save that fails is save_failed and retryable, tells nobody, is logged, and a repeat succeeds', async () => {
    let flushing: 'fails' | 'works' = 'fails';
    let saving: 'fails' | 'works' = 'works';
    const rig = newRig({
      backup: (source, path) =>
        flushing === 'fails' ? Promise.reject(new Error('the disk is full')) : sqliteBackup(source, path),
      saveState: () => (saving === 'fails' ? Promise.reject(new Error('the daemon is stopping')) : Promise.resolve()),
    });
    exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
    const writes: [RouteName, Input][] = [
      ['createSession', { body: { id: 'c2' } }],
      ['renameSession', { ...idOf('c1'), body: { title: 'renamed' } }],
      ['deleteSession', idOf('c1')],
    ];
    for (const [route, input] of writes) {
      flushing = 'fails';
      saving = 'works';
      expect(await refused(rig.call(route, ALICE, input)), `${route}, the flush fails`).toEqual(SAVE_FAILED);
      flushing = 'works';
      saving = 'fails';
      expect(await refused(rig.call(route, ALICE, input)), `${route}, the save fails`).toEqual(SAVE_FAILED);
      expect(rig.told, `${route} tells nobody while it cannot save`).toEqual([]);
      // The same call again, when the save works, gives the same result as if it had been the first.
      saving = 'works';
      await rig.call(route, ALICE, input);
      expect(rig.told.length, `${route}, the repeat tells`).toBeGreaterThan(0);
      rig.told.length = 0;
    }
    // Every failure was logged, by route, with its error and nothing else: no person, no chat.
    const failures = rig.chat.log.entries.filter((entry) => entry.event === 'chat.save_failed');
    expect(failures.map((entry) => entry.level)).toEqual(Array.from({ length: 6 }, () => 'error'));
    expect(failures.map((entry) => entry.fields['route'])).toEqual([
      'createSession',
      'createSession',
      'renameSession',
      'renameSession',
      'deleteSession',
      'deleteSession',
    ]);
    expect(failures.map((entry) => Object.keys(entry.fields).toSorted(byCodeUnit))).toEqual(
      Array.from({ length: 6 }, () => ['error', 'route']),
    );
    expect(failures.map((entry) => (entry.fields['error'] as Error).message)).toEqual([
      'the disk is full',
      'the daemon is stopping',
      'the disk is full',
      'the daemon is stopping',
      'the disk is full',
      'the daemon is stopping',
    ]);
  });

  it('a store that is damaged when it is flushed is store_damaged, not save_failed', async () => {
    const rig = newRig({ backup: () => Promise.reject(new StoreDamaged('u-0.db', new Error('gone'))) });
    expect(await refused(rig.call('createSession', ALICE, { body: { id: 'c1' } }))).toEqual(STORE_DAMAGED);
    expect(rig.told).toEqual([]);
  });

  it('a usage event follows a save that crosses 6/7', async () => {
    // A file of 12,288 bytes holds the first thirteen chats; the fourteenth makes it 14,336, which is over 6/7 of 15,360.
    const LIMIT = 15_360;
    const rig = newRig({ limitOf: () => LIMIT });
    const over = (bytes: number): boolean => bytes * 7 >= LIMIT * 6;
    let crossed = -1;
    for (let index = 0; index < 40 && crossed < 0; index += 1) {
      rig.time = at(index);
      await rig.call('createSession', ALICE, { body: { id: `c${String(index)}` } });
      const usage = rig.store.usage(ALICE);
      const events = eventsOf(rig, 'usage');
      if (over(usage.bytes)) {
        crossed = index;
        expect(events, 'the save that crosses').toEqual([{ t: 'usage', usage }]);
      } else expect(events, `the save of chat ${String(index)}`).toEqual([]);
    }
    expect(crossed).toBeGreaterThan(0);
    // More chats over the line say nothing more.
    rig.time = at(50);
    await rig.call('createSession', ALICE, { body: { id: 'more' } });
    expect(eventsOf(rig, 'usage')).toHaveLength(1);
    // Deleting until the file falls under the line says so once, and then no more.
    let fell = -1;
    for (let index = crossed; index >= 0 && fell < 0; index -= 1) {
      await rig.call('deleteSession', ALICE, idOf(`c${String(index)}`));
      const usage = rig.store.usage(ALICE);
      if (!over(usage.bytes)) {
        fell = index;
        expect(eventsOf(rig, 'usage')).toEqual([expect.objectContaining({ t: 'usage' }), { t: 'usage', usage }]);
      } else expect(eventsOf(rig, 'usage'), `after the delete of chat ${String(index)}`).toHaveLength(1);
    }
    expect(fell).toBeGreaterThanOrEqual(0);
    expect(eventsOf(rig, 'usage', ALICE).at(-1)).toEqual({ t: 'usage', usage: rig.store.usage(ALICE) });
    await rig.call('deleteSession', ALICE, idOf('c0'));
    expect(eventsOf(rig, 'usage')).toHaveLength(2);
    // A person's limit is their own: the same figures say nothing for another person whose limit is higher.
    const roomy = newRig({ limitOf: () => OWNER_FILE_BYTES });
    for (let index = 0; index < 20; index += 1)
      await roomy.call('createSession', BOB, { body: { id: `c${String(index)}` } });
    expect(eventsOf(roomy, 'usage', BOB)).toEqual([]);
  });

  it("a usage event goes to the stream of the person whose save crossed, and to no other's", async () => {
    // Each person's limit is their own, so that one's figure cannot stand for the other's.
    const rig = newRig({ limitOf: (user) => (user === ALICE ? 4 * USAGE_LIMIT : USAGE_LIMIT) });
    rig.time = at(1);
    await rig.call('createSession', ALICE, { body: { id: 'a1' } });
    await createUntilNear(rig, BOB);
    expect(eventsOf(rig, 'usage', ALICE)).toEqual([]);
    expect(eventsOf(rig, 'usage', BOB)).toEqual([{ t: 'usage', usage: rig.store.usage(BOB) }]);
    expect(eventsOf(rig, 'session', ALICE)).toHaveLength(1);
    // And the fall: a delete by Bob that takes his file under the line tells his stream, and Alice's nothing.
    const last = [...rig.store.sessions(BOB, undefined, 50).sessions].map((each) => each.id);
    for (const id of last) {
      await rig.call('deleteSession', BOB, idOf(id));
      if (!isNear(rig.store.usage(BOB).bytes)) break;
    }
    expect(isNear(rig.store.usage(BOB).bytes)).toBe(false);
    expect(eventsOf(rig, 'usage', BOB)).toEqual([
      expect.objectContaining({ t: 'usage' }),
      { t: 'usage', usage: rig.store.usage(BOB) },
    ]);
    expect(eventsOf(rig, 'usage', ALICE)).toEqual([]);
    expect(eventsOf(rig, 'deleted', ALICE)).toEqual([]);
  });

  it('a rename that takes the file across 6/7 tells the usage, once', async () => {
    const rig = newRig({ limitOf: () => USAGE_LIMIT });
    // Thirteen chats are the most that stay under the line; their titles then grow until the file does not.
    for (let index = 0; index < 13; index += 1) {
      rig.time = at(index);
      await rig.call('createSession', ALICE, { body: { id: `c${String(index)}`, title: 't' } });
    }
    expect(isNear(rig.store.usage(ALICE).bytes)).toBe(false);
    expect(eventsOf(rig, 'usage')).toEqual([]);
    let crossed = -1;
    for (let index = 0; index < 13 && crossed < 0; index += 1) {
      rig.time = at(100 + index);
      await rig.call('renameSession', ALICE, { ...idOf(`c${String(index)}`), body: { title: 'w'.repeat(60) } });
      if (isNear(rig.store.usage(ALICE).bytes)) crossed = index;
      expect(eventsOf(rig, 'usage'), `after the rename of chat ${String(index)}`).toHaveLength(crossed < 0 ? 0 : 1);
    }
    expect(crossed, 'a rename must be the write that crosses').toBeGreaterThanOrEqual(0);
    expect(eventsOf(rig, 'usage')).toEqual([{ t: 'usage', usage: rig.store.usage(ALICE) }]);
  });

  it('the first write of a person since the start tells a change across the line, for a create, a rename and a delete', async () => {
    /** The process starts again: a new store over the same folder, and a teller that has been told nothing. */
    async function restarted(rig: Rig, user: string): Promise<Rig> {
      await rig.store.flush(user);
      const temp = mkdtempSync(join(tmpdir(), 'chat-api-'));
      roots.push(temp);
      return newRig({ where: { ...rig.where, temp }, limitOf: () => USAGE_LIMIT });
    }
    const thirteen = async (rig: Rig, title?: string): Promise<void> => {
      for (let index = 0; index < 13; index += 1) {
        rig.time = at(index);
        await rig.call('createSession', ALICE, {
          body: { id: `c${String(index)}`, ...(title === undefined ? {} : { title }) },
        });
      }
    };
    const grow = (rig: Rig, index: number): Promise<ApiAnswer> => {
      rig.time = at(100 + index);
      return rig.call('renameSession', ALICE, { ...idOf(`c${String(index)}`), body: { title: 'w'.repeat(60) } });
    };
    // A create: thirteen chats are under the line, the fourteenth is over it.
    const before = newRig({ limitOf: () => USAGE_LIMIT });
    await thirteen(before);
    const afterCreate = await restarted(before, ALICE);
    expect(isNear(afterCreate.store.usage(ALICE).bytes)).toBe(false);
    afterCreate.time = at(200);
    await afterCreate.call('createSession', ALICE, { body: { id: 'c13' } });
    expect(isNear(afterCreate.store.usage(ALICE).bytes)).toBe(true);
    expect(eventsOf(afterCreate, 'usage')).toEqual([{ t: 'usage', usage: afterCreate.store.usage(ALICE) }]);
    // A delete: the file is over the line at the start, and the first write takes it under.
    const near = await restarted(afterCreate, ALICE);
    expect(isNear(near.store.usage(ALICE).bytes)).toBe(true);
    await near.call('deleteSession', ALICE, idOf('c13'));
    expect(isNear(near.store.usage(ALICE).bytes)).toBe(false);
    expect(eventsOf(near, 'usage')).toEqual([{ t: 'usage', usage: near.store.usage(ALICE) }]);
    // A rename: find the chat whose rename crosses, and make it the first write after a start.
    const probe = newRig({ limitOf: () => USAGE_LIMIT });
    await thirteen(probe, 't');
    let crossing = -1;
    for (let index = 0; index < 13 && crossing < 0; index += 1) {
      await grow(probe, index);
      if (isNear(probe.store.usage(ALICE).bytes)) crossing = index;
    }
    expect(crossing).toBeGreaterThanOrEqual(0);
    const grown = newRig({ limitOf: () => USAGE_LIMIT });
    await thirteen(grown, 't');
    for (let index = 0; index < crossing; index += 1) await grow(grown, index);
    const afterRename = await restarted(grown, ALICE);
    expect(isNear(afterRename.store.usage(ALICE).bytes)).toBe(false);
    await grow(afterRename, crossing);
    expect(isNear(afterRename.store.usage(ALICE).bytes)).toBe(true);
    expect(eventsOf(afterRename, 'usage')).toEqual([{ t: 'usage', usage: afterRename.store.usage(ALICE) }]);
  });

  it('a session event never follows the deleted event of its chat, and it tells the chat as it is then', async () => {
    for (const write of ['createSession', 'renameSession'] as const) {
      let saves = 0;
      const slow = gateOf();
      const rig = newRig({
        saveState: () => {
          saves += 1;
          return saves === 1 ? slow.passed : Promise.resolve();
        },
      });
      exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
      const writing =
        write === 'createSession'
          ? rig.call('createSession', ALICE, { body: { id: 'c2' } })
          : rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'renamed' } });
      await until(() => {
        expect(saves).toBe(1);
      });
      // The delete of the same chat is saved first, and tells; the write's save comes after.
      await rig.call('deleteSession', ALICE, idOf(write === 'createSession' ? 'c2' : 'c1'));
      slow.open();
      await writing;
      expect(
        rig.told.map((each) => each.event.t),
        `${write} then delete`,
      ).toEqual(['deleted']);
    }
    // Two renames whose saves finish out of order: the stream never ends on a title the chat no longer has.
    let saves = 0;
    const slow = gateOf();
    const rig = newRig({
      saveState: () => {
        saves += 1;
        return saves === 1 ? slow.passed : Promise.resolve();
      },
    });
    exchange(rig.store, ALICE, 'c1', 'k1', 'question', 'answer', at(1));
    const first = rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'first title' } });
    await until(() => {
      expect(saves).toBe(1);
    });
    rig.time = at(2);
    await rig.call('renameSession', ALICE, { ...idOf('c1'), body: { title: 'second title' } });
    slow.open();
    await first;
    expect(eventsOf(rig, 'session').map((event) => (event as { session: Session }).session.title)).toEqual([
      'second title',
      'second title',
    ]);
  });

  it('a usage event that the first attempt could not tell is told by its repeat: a create whose flush failed', async () => {
    let flushing: 'fails' | 'works' = 'works';
    const rig = newRig({
      limitOf: () => USAGE_LIMIT,
      backup: (source, path) =>
        flushing === 'fails' ? Promise.reject(new Error('the disk is full')) : sqliteBackup(source, path),
    });
    for (let index = 0; index < 13; index += 1) {
      rig.time = at(index);
      await rig.call('createSession', ALICE, { body: { id: `c${String(index)}` } });
    }
    expect(eventsOf(rig, 'usage')).toEqual([]);
    rig.time = at(20);
    flushing = 'fails';
    expect(await refused(rig.call('createSession', ALICE, { body: { id: 'c13' } }))).toEqual(SAVE_FAILED);
    flushing = 'works';
    await rig.call('createSession', ALICE, { body: { id: 'c13' } });
    expect(isNear(rig.store.usage(ALICE).bytes)).toBe(true);
    expect(eventsOf(rig, 'usage')).toEqual([{ t: 'usage', usage: rig.store.usage(ALICE) }]);
    expect(eventsOf(rig, 'session').map((event) => (event as { session: Session }).session.id)).toContain('c13');
  });

  it('a rename tells its events after its save, usage among them: one whose flush failed tells nothing, and its repeat tells the session and then the usage', async () => {
    let flushing: 'fails' | 'works' = 'works';
    const rig = newRig({
      limitOf: () => USAGE_LIMIT,
      backup: (source, path) =>
        flushing === 'fails' ? Promise.reject(new Error('the disk is full')) : sqliteBackup(source, path),
    });
    for (let index = 0; index < 13; index += 1) {
      rig.time = at(index);
      await rig.call('createSession', ALICE, { body: { id: `c${String(index)}`, title: 't' } });
    }
    // Thirteen chats are the most that stay under the line; their titles then grow until one rename takes the file across it.
    let crossed = -1;
    for (let index = 0; index < 13 && crossed < 0; index += 1) {
      rig.time = at(100 + index);
      const input = { ...idOf(`c${String(index)}`), body: { title: 'w'.repeat(60) } };
      const told = rig.told.length;
      flushing = 'fails';
      expect(await refused(rig.call('renameSession', ALICE, input)), `the rename of chat ${String(index)}`).toEqual(
        SAVE_FAILED,
      );
      expect(rig.told.slice(told), 'a rename that was not saved tells nobody, usage included').toEqual([]);
      flushing = 'works';
      await rig.call('renameSession', ALICE, input);
      if (isNear(rig.store.usage(ALICE).bytes)) crossed = index;
      expect(
        rig.told.slice(told).map((each) => each.event.t),
        `the repeat of the rename of chat ${String(index)}`,
      ).toEqual(crossed < 0 ? ['session'] : ['session', 'usage']);
    }
    expect(crossed, 'a rename must be the write that crosses').toBeGreaterThanOrEqual(0);
    expect(eventsOf(rig, 'usage')).toEqual([{ t: 'usage', usage: rig.store.usage(ALICE) }]);
  });

  it('a usage event that the first attempt could not tell is told by its repeat: a delete whose erase failed', async () => {
    let erasing: 'fails' | 'works' = 'works';
    const rig = newRig({
      limitOf: () => USAGE_LIMIT,
      eraseThread: () => (erasing === 'fails' ? Promise.reject(new Error('a transcript')) : Promise.resolve()),
    });
    const last = await createUntilNear(rig, ALICE);
    expect(eventsOf(rig, 'usage')).toHaveLength(1);
    rig.told.length = 0;
    erasing = 'fails';
    await expect(rig.call('deleteSession', ALICE, idOf(last))).rejects.toThrow();
    erasing = 'works';
    await rig.call('deleteSession', ALICE, idOf(last));
    expect(isNear(rig.store.usage(ALICE).bytes)).toBe(false);
    expect(rig.told.map((each) => each.event.t)).toEqual(['deleted', 'usage']);
    expect(eventsOf(rig, 'usage')).toEqual([{ t: 'usage', usage: rig.store.usage(ALICE) }]);
  });
});

// ---- A message at its largest, and one of 32 KB ---------------------------------------------------------------------------

describe("Chat feed: what is told of a person's usage", () => {
  /** 6/7 of 700 is 600: a person at 600 is near their limit, one at 599 is not. */
  const under = { bytes: 599, limit: 700 };
  const near = { bytes: 600, limit: 700 };
  const full = { bytes: 650, limit: 700 };

  function teller(): {
    readonly teller: ReturnType<typeof makeUsageTeller>;
    readonly told: Told[];
    refuse: () => void;
  } {
    const told: Told[] = [];
    let refusing = false;
    const made = makeUsageTeller((user, event) => {
      if (refusing) return false;
      told.push({ user, event });
      return true;
    });
    return {
      teller: made,
      told,
      refuse: () => {
        refusing = true;
      },
    };
  }

  it('a start tells nothing by itself: the first value is the one before the first write of the person', () => {
    const { teller: made, told } = teller();
    made.before(ALICE, near);
    made.after(ALICE, near);
    made.before(ALICE, near);
    made.after(ALICE, full);
    expect(told).toEqual([]);
  });

  it('tells a save that crosses the line, either way, once', () => {
    const { teller: made, told } = teller();
    made.before(ALICE, under);
    made.after(ALICE, near);
    made.after(ALICE, full);
    made.before(ALICE, full);
    made.after(ALICE, full);
    expect(told).toEqual([{ user: ALICE, event: { t: 'usage', usage: near } }]);
    made.before(ALICE, full);
    made.after(ALICE, under);
    made.after(ALICE, under);
    expect(told.map((each) => each.event)).toEqual([
      { t: 'usage', usage: near },
      { t: 'usage', usage: under },
    ]);
  });

  it('a write that was not saved leaves the first value as it was, so that its repeat tells the change', () => {
    const { teller: made, told } = teller();
    made.before(ALICE, under);
    // The write changed the working copy and failed to save: `after` was not called. The repeat reads usage as it is now.
    made.before(ALICE, near);
    made.after(ALICE, near);
    expect(told).toEqual([{ user: ALICE, event: { t: 'usage', usage: near } }]);
  });

  it('what the feed refused is told by the next write that saves', () => {
    const { teller: made, told, refuse } = teller();
    made.before(ALICE, under);
    refuse();
    made.after(ALICE, near);
    expect(told).toEqual([]);
    // A feed that takes the event on its second try: the write after the refusal tells it, with the usage as it is then.
    const accepted: Told[] = [];
    const again = makeUsageTeller((user, event) => {
      accepted.push({ user, event });
      return accepted.length > 1;
    });
    again.before(ALICE, under);
    again.after(ALICE, near);
    again.after(ALICE, full);
    expect(accepted.map((each) => each.event)).toEqual([
      { t: 'usage', usage: near },
      { t: 'usage', usage: full },
    ]);
    again.after(ALICE, full);
    expect(accepted).toHaveLength(2);
  });

  it("each person's first value and last told state are their own, and a write that was not read is refused", () => {
    const { teller: made, told } = teller();
    made.before(ALICE, under);
    made.before(BOB, near);
    made.after(BOB, near);
    made.after(ALICE, near);
    expect(told).toEqual([{ user: ALICE, event: { t: 'usage', usage: near } }]);
    expect(() => {
      made.after('carol', near);
    }).toThrow('carol');
  });

  it("the process's teller tells the person's stream of the feed", async () => {
    const watching = new AbortController();
    const watched = feed.from('proc-usage', undefined, watching.signal)[Symbol.asyncIterator]();
    try {
      usageTeller.before('proc-usage', under);
      usageTeller.after('proc-usage', near);
      expect(((await watched.next()).value as { event: unknown }).event).toEqual({ t: 'usage', usage: near });
    } finally {
      watching.abort();
    }
  });
});

describe('Chat API: a long reply', () => {
  it('a 32 KB reply is announced by a short event', async () => {
    const rig = newRig();
    const words = 'r'.repeat(32_768);
    begun(begin(rig.store, ALICE, 'c1', 'k1', 'question', at(1)));
    const { message } = rig.store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text(words), ...NONE }, at(2));
    // The event names the message and its state, and holds none of its text: a few dozen bytes, not 32 KB.
    const event: ChatEvent = { t: 'message', chat: 'c1', id: message.id, seq: message.seq, state: message.state };
    const lines: string[] = [];
    expect(publish(ALICE, event, (line) => lines.push(line))).toBe(true);
    expect(lines).toEqual([]);
    expect(problemOf(CHAT_EVENT, event)).toBeUndefined();
    expect(jsonBytes(event)).toBeLessThan(120);
    expect(jsonBytes(event) * 100).toBeLessThan(MAX_EVENT_BYTES);
    // The page refetches the newest page and has the whole reply, inside one answer.
    const answer = await rig.call('listMessages', ALICE, { ...idOf('c1'), query: { limit: '1' } });
    const page = bodyOf(answer);
    expect((page['messages'] as Message[]).map((each) => each.id)).toEqual(['r-k1']);
    expect(textOf((page['messages'] as Message[])[0]?.parts ?? [])).toBe(words);
    expect(jsonBytes(answer.body)).toBeLessThan(MAX_ANSWER_BYTES);
  });

  it('a message at every maximum is returned alone and under 65,536 bytes', async () => {
    const rig = newRig();
    // The largest message a reply can be (T5a's): parts of 32,768 bytes and every other field at its limit, in quotes.
    const sources: Source[] = Array.from({ length: 8 }, (_, index) => ({
      n: index + 1,
      title: '"'.repeat(200),
      url: `https://example.com/${'p'.repeat(1000)}${String(index)}`,
      excerpt: '"'.repeat(280),
      cameFrom: `https://example.com/${'f'.repeat(180)}`,
    }));
    const searches: Search[] = Array.from({ length: 5 }, () => ({
      query: '"'.repeat(200),
      at: at(0).toISOString(),
      ok: true,
      results: 999_999_999,
      sites: 999_999_999,
    }));
    const reads: Read[] = Array.from({ length: 3 }, () => ({
      urls: Array.from({ length: 5 }, () => `https://example.com/${'u'.repeat(236)}`),
      at: at(0).toISOString(),
      ok: false,
      chars: 999_999_999,
      failed: 5,
      cameFrom: `https://example.com/${'f'.repeat(180)}`,
    }));
    begun(begin(rig.store, ALICE, 'c1', 'k1', 'q'.repeat(30_000), at(1)));
    rig.store.finish(ALICE, 'c1', 'r-k1', 'done', { parts: text('b'.repeat(32_750)), sources, searches, reads }, at(2));
    const largest = rig.store.thread(ALICE, 'c1')[1];
    expect(jsonBytes(largest)).toBeGreaterThan(MAX_MESSAGE_BYTES - 2_000);
    expect(jsonBytes(largest)).toBeLessThanOrEqual(MAX_MESSAGE_BYTES);
    const answer = await rig.call('listMessages', ALICE, idOf('c1'));
    const page = bodyOf(answer);
    // Alone: with the person's words a page would hold more than 48 KB, and a message is never cut to fit.
    expect((page['messages'] as Message[]).map((each) => each.id)).toEqual(['r-k1']);
    expect(page['messages']).toEqual([largest]);
    expect(jsonBytes(answer.body)).toBeGreaterThan(MAX_PAGE_BYTES);
    expect(jsonBytes(answer.body)).toBeLessThan(MAX_ANSWER_BYTES);
    expect(page['next']).toBe(2);
    // The cursor moves: the next page is the person's words.
    const older = bodyOf(await rig.call('listMessages', ALICE, { ...idOf('c1'), query: { before: '2' } }));
    expect((older['messages'] as Message[]).map((each) => each.id)).toEqual(['u-k1']);
    expect(older['next']).toBeUndefined();
  });
});

// ---- The wire fixture and the document -----------------------------------------------------------------------------------

describe('Chat API: the shapes and the document', () => {
  const WIRE = JSON.parse(readFileSync(join(REPO, 'tests', 'fixtures', 'chat', 'wire.json'), 'utf8')) as Record<
    string,
    unknown
  >;
  /** The shape that decodes each value of the fixture; `events`, `textOf` and `unknownKind` are read below. */
  const DECODED: Readonly<Record<string, ApiShape>> = {
    session: SESSION,
    user: MESSAGE,
    assistant: MESSAGE,
    list: LIST_SESSIONS_OUTPUT,
    page: LIST_MESSAGES_OUTPUT,
    pageMore: LIST_MESSAGES_OUTPUT,
    busy: SESSION,
    failed: MESSAGE,
    answering: MESSAGE,
    stopped: MESSAGE,
    redirected: MESSAGE,
    listLast: LIST_SESSIONS_OUTPUT,
    listEmpty: LIST_SESSIONS_OUTPUT,
    pageEmpty: LIST_MESSAGES_OUTPUT,
  };

  it("api.ts calls the routes over the process's world: each operation answers through the SDK, and the stream is told", async () => {
    const rig = newRig();
    process_.world = { store: rig.store, live: rig.live };
    const answers: ApiAnswerRequest[] = [];
    const wire: ApiWire = {
      apiAnswer: (_id, answer) => {
        answers.push(answer);
        return Promise.resolve('posted');
      },
      apiEvents: () => Promise.resolve('posted'),
      boundMs: 1_000,
    };
    const running = api.start({
      context: rig.chat.context,
      log: new RecordingAgentLog(),
      wire,
      track: () => undefined,
    });
    const stopWatching = new AbortController();
    const watched = feed.from('sdk-user', undefined, stopWatching.signal)[Symbol.asyncIterator]();
    const calls: {
      operation: string;
      params?: Record<string, string>;
      query?: Record<string, string>;
      body?: unknown;
    }[] = [
      { operation: 'createSession', body: { id: 'c1', title: 'First' } },
      { operation: 'getSession', params: { id: 'c1' } },
      { operation: 'renameSession', params: { id: 'c1' }, body: { title: 'Renamed' } },
      { operation: 'listSessions', query: { limit: '5' } },
      { operation: 'listMessages', params: { id: 'c1' } },
      { operation: 'stopReply', params: { id: 'c1' }, body: {} },
      { operation: 'deleteSession', params: { id: 'c1' } },
    ];
    try {
      for (const [index, call] of calls.entries()) {
        running.receive({
          type: 'api_call',
          id: `call-${String(index)}`,
          user: 'sdk-user',
          params: call.params ?? {},
          query: call.query ?? {},
          ...(call.body === undefined ? {} : { body: call.body }),
          operation: call.operation,
          deadlineMs: 15_000,
        });
        await until(() => {
          expect(answers).toHaveLength(index + 1);
        });
      }
    } finally {
      await running.stop();
    }
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200, 200, 200, 200]);
    const bodies = answers.map((answer) => answer.body as Record<string, unknown>);
    expect(bodies[0]).toMatchObject({ id: 'c1', title: 'First', messages: 0 });
    // The process's clock is the real one.
    expect(Math.abs(Date.parse((bodies[0] as { createdAt: string }).createdAt) - Date.now())).toBeLessThan(60_000);
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toMatchObject({ id: 'c1', title: 'Renamed' });
    expect(bodies[3]).toMatchObject({ sessions: [{ id: 'c1', title: 'Renamed' }], usage: { limit: OWNER_FILE_BYTES } });
    expect(bodies[4]).toEqual({ messages: [] });
    expect(bodies[5]).toEqual({ stopped: false });
    expect(bodies[6]).toEqual({ id: 'c1' });
    // The chat is gone from the person's file, erased from the harness, and the person's own stream was told, in order.
    expect(rig.store.session('sdk-user', 'c1')).toBeUndefined();
    expect(rig.chat.erased).toEqual([{ user: 'sdk-user', thread: 'c1' }]);
    const told: unknown[] = [];
    for (let index = 0; index < 3; index += 1) told.push(((await watched.next()).value as { event: unknown }).event);
    stopWatching.abort();
    expect(told.map((event) => (event as { t: string }).t)).toEqual(['session', 'session', 'deleted']);
    expect(told[2]).toEqual({ t: 'deleted', id: 'c1' });
  });

  it("api.ts's creates tell the person's stream of usage over the process's world, and a create whose flush failed tells it when repeated", async () => {
    let flushing: 'fails' | 'works' = 'works';
    const rig = newRig({
      limitOf: () => USAGE_LIMIT,
      backup: (source, path) =>
        flushing === 'fails' ? Promise.reject(new Error('the disk is full')) : sqliteBackup(source, path),
    });
    process_.world = { store: rig.store, live: rig.live };
    const watching = new AbortController();
    const watched = feed.from(ALICE, undefined, watching.signal)[Symbol.asyncIterator]();
    const { answers, receive, stop } = startSdk(rig);
    const create = async (index: number, call: number): Promise<void> => {
      receive(`usage-${String(call)}`, 'createSession', ALICE, { body: { id: `c${String(index)}` } }, 15_000);
      await until(() => {
        expect(answers).toHaveLength(call + 1);
      });
    };
    try {
      for (let index = 0; index < 13; index += 1) await create(index, index);
      // The fourteenth create crosses the line and cannot flush: its change is made, and nothing is told.
      flushing = 'fails';
      await create(13, 13);
      flushing = 'works';
      await create(13, 14);
      const told: { t: string }[] = [];
      for (let index = 0; index < 15; index += 1)
        told.push(((await watched.next()).value as { event: { t: string } }).event);
      // Fourteen session events and one usage event, told by the repeat right after its session.
      expect(told.map((event) => event.t)).toEqual([...Array.from({ length: 14 }, () => 'session'), 'usage']);
      expect(told[14]).toEqual({ t: 'usage', usage: rig.store.usage(ALICE) });
      expect(isNear(rig.store.usage(ALICE).bytes)).toBe(true);
    } finally {
      watching.abort();
      await stop();
    }
    expect(answers.map((answer) => answer.status)).toEqual([...Array.from({ length: 13 }, () => 200), 503, 200]);
  });

  it('every key of tests/fixtures/chat/wire.json but unknownKind validates against the shapes of images/chat/src/shapes.ts, and its textOf cases equal the textOf of types.ts', () => {
    // A key the fixture gains is named here, so that it is decoded and not skipped.
    expect(Object.keys(WIRE).toSorted(byCodeUnit)).toEqual(
      [...Object.keys(DECODED), 'events', 'textOf', 'unknownKind'].toSorted(byCodeUnit),
    );
    for (const [key, shape] of Object.entries(DECODED)) expect(problemOf(shape, WIRE[key]), key).toBeUndefined();
    const events = WIRE['events'] as unknown[];
    expect(events.length).toBeGreaterThan(0);
    for (const [index, event] of events.entries())
      expect(problemOf(CHAT_EVENT, event), `events[${String(index)}]`).toBeUndefined();
    const cases = WIRE['textOf'] as { parts: Part[]; text: string }[];
    expect(cases.length).toBeGreaterThan(0);
    for (const each of cases) expect(textOf(each.parts), JSON.stringify(each.parts)).toBe(each.text);
    // The one the shapes do not decode: a part of a kind they do not know carries a field they do not name.
    expect(problemOf(MESSAGE, WIRE['unknownKind'])).toBeDefined();
  });

  it('api:check passes and names no reserved operation', () => {
    const root = mkdtempSync(join(tmpdir(), 'chat-api-check-'));
    roots.push(root);
    mkdirSync(join(root, 'images'));
    symlinkSync(join(REPO, 'src'), join(root, 'src'));
    // The check lists the images that are folders, so the image is one whose files are the repository's own.
    mkdirSync(join(root, 'images', 'chat'));
    for (const name of ['src', 'openapi.json'])
      symlinkSync(join(REPO, 'images', 'chat', name), join(root, 'images', 'chat', name));
    const run = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--disable-warning=ExperimentalWarning',
        '--import',
        join(REPO, 'tools', 'demos', 'register.mjs'),
        join(REPO, 'tools', 'apps', 'api-check.mts'),
        '--root',
        root,
      ],
      { cwd: REPO, encoding: 'utf8' },
    );
    expect(run.stderr).toBe('');
    expect(run.stdout.split('\n').filter((line) => line !== '')).toEqual([
      'images/chat has never been released, so there is no released document to hold it to',
      'api:check: 1 image(s) with an API, 0 problem(s)',
    ]);
    expect(run.status).toBe(0);
    const document = api.document as { paths: Record<string, Record<string, { operationId: string }>> };
    const operations = Object.values(document.paths).flatMap((methods) =>
      Object.values(methods).map((each) => each.operationId),
    );
    expect(operations).toEqual([
      'listSessions',
      'createSession',
      'getSession',
      'renameSession',
      'deleteSession',
      'listMessages',
      'stopReply',
      'watchChats',
    ]);
    expect(operations).not.toContain('openapi');
    expect(Object.keys(document.paths)).not.toContain('/openapi.json');
  });
});
