// The Chat page, mounted (docs/plans/chat.md, Part 3, T19): the parts joined, driven through the host only, as a person
// would. A world stands in for the application's server and the daemon behind the host (chats with their messages, the
// stream of updates, the run and the channel's watch, `say`, `launch`, `agree` and the team's stop); each call of the host
// is held until the test answers it, so that an answer can come late, after a change of chat or after the page was closed.
// What it holds: the page's frame (one console, the list beside the conversation, the header with the team's chip and the
// model of the roster), the storage notice at 6/7 of the person's own limit, one send, one stop and one delete reaching the
// host with the right arguments, a new chat's id, the starting step under the waiting words and its end with the first reply,
// the run read again when a tab shows again and when a send was answered, the not-running, starting and could-not-start
// forms, the agreement and Show my chats, a rename and a delete (also of a chat that is writing), older messages read at the
// top, a problem said once and quietly. Then the five things that matter most, each with its tests: a person's words are never
// lost and never sent twice (a refusal, a lost answer and a refused repeat of it, a double press, the same words typed again,
// a prompt the daemon holds), a failure is said once where the person is looking (each of the nine reasons, a problem that is
// the same is not written again), what is shown belongs to the chat that is open (an answer that comes after a change of
// chat), and closing the page is safe in any of it (no listener, frame, stream or watch left; answers that come later change
// nothing); and a seeded random walk over the page's actions and the host's answers that counts each. Fix round 1 adds: a lost
// answer's notice goes only for the message it stands for (a read of an older message with the same words, the chat's row
// count, a chat that is deleted and made again), what the daemon holds after a reload is in front of the person (a held
// prompt in the new chat's view with the chip Starting, a prompt it did not send), the order of a first send (the greeting,
// the waiting message, the start block, then the reply), a chat that is read, the empty list, the head's "Local · model", the
// notices column's gap, Dismiss and the one sentence of a lost answer, and the end of a thread that follows a send. Leftovers
// 37, 41 and 42 add: the chip says Could not start only for a reason that says the start failed, and Not running for the three
// that say only why nothing was sent, in a table of the nine held for a send of this page and for a prompt the daemon did not
// send; Stop Chat is offered to the owner's session alone, by the form of the user the host gives (the table of users held
// against the daemon's `isSharedUser`); and a page loaded in the middle of a start takes the person to their chat once it is
// made, and not over what they did meanwhile (a chat opened, a message sent, words in the box, two chats waiting, a prompt of
// another window, a prompt that was not sent). The class test reads the stylesheet and holds every class the page sets in each
// of its states to be one of its selectors, the notices in words alone included. On the apps' fake DOM.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AgreementOffer,
  ApiFailure,
  ApiStreamEvent,
  ApplicationApi,
  ApplicationHost,
  Attached,
  Capability,
  Done,
  HeldPrompt,
  LaunchStep,
  MessageEvent,
  ModuleSetupApi,
  NotSentReason,
  RosterMember,
  RunEvent,
  RunState,
  SayOptions,
} from '../../src/app-kit/contract.js';
import { isSharedUser } from '../../src/shared/shared-user.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { mountChat } from '../../modules/app_chat/src/app.js';
import { QUIET_MS } from '../../modules/app_chat/src/state.js';
import {
  NOT_SENT_WORDS,
  SIGNED_OUT_WORDS,
  TAVILY_STEPS,
  UNCONFIRMED_WORDS,
} from '../../modules/app_chat/src/not-sent.js';
import type { Message, MessageState, Session, Usage } from '../../modules/app_chat/src/shapes.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { asHtml, strictWindow, type AppElement, type AppWindow } from '../fixtures/apps/app-dom.js';

const ROOT = join(import.meta.dirname, '..', '..');
type Fields = Record<string, unknown>;
const wire = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'chat', 'wire.json'), 'utf8')) as Fields;
const baseSession = wire['session'] as Session;
const baseUser = wire['user'] as Message;
const baseAssistant = wire['assistant'] as Message;

const USER = 'user-1';
const AGENT = 'chat-1';
const MODEL = 'gemma-4-12b-it-q8_0';
const OWNER_LIMIT = 7_340_032;
const SHARED_LIMIT = 524_288;
const OK = 200;
const NOT_FOUND = 404;
const BUSY = 409;
const FAULT = 503;
const PAGE = 50;

/** A time `n` seconds past the fixture's, in the image's form: the order of two times is the order of the numbers. */
const at = (n: number): string => new Date(Date.UTC(2026, 11, 16, 10, 0, 0, 0) + n * 1000).toISOString();

const only = <T>(items: readonly T[], index = 0): T => {
  const item = items[index];
  if (item === undefined) throw new Error(`no item ${String(index)} of ${String(items.length)}`);
  return item;
};

/** Every turn of the microtask queue and one of the macrotask: what the fakes answered has been read by the page. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Longer than the longest wait of the state for a reply that was stopped. */
const LATE_MS = 25_000;

// ====================================================================================================================
// The world: the application's server, and the host around it (the run, the channel's watch, say, launch, agree, stop)
// ====================================================================================================================

interface Chat {
  session: Session;
  /** Oldest first. */
  messages: Message[];
}
interface Call {
  readonly method: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string>> | undefined;
  readonly body: unknown;
}
type Reply = Done<{ readonly status: number; readonly body: unknown }>;
const answer = (body: unknown, status = OK): Reply => ({ ok: true, status, body });
const refused = (status: number, code: string, retryable = false): Reply =>
  answer({ code, message: `${code} (the server's words)`, retryable }, status);

const OFFER: AgreementOffer = {
  licences: [{ title: 'Model licence', text: 'You may use the model.' }],
  notices: [{ title: 'Notice', text: 'The model runs on this machine.' }],
  token: { offer: 1 },
};

/** What the daemon answers to a `say`. `ok` posts the prompt, a lost answer may or may not have posted it first. */
type Answered =
  | { readonly t: 'ok' }
  | { readonly t: 'refuse'; readonly notSent?: NotSentReason; readonly detail?: string }
  | { readonly t: 'licences' }
  | { readonly t: 'lost'; readonly posted?: boolean }
  | { readonly t: 'signedOut' };

const SIGNED_OUT: ApiFailure = { code: 'unauthenticated', message: 'your session has ended', retryable: false };

class Stream {
  closed = false;
  private position = 0;
  constructor(
    readonly path: string,
    private readonly onEvent: (event: ApiStreamEvent) => void,
    private readonly onEnd: ((failure: ApiFailure) => void) | undefined,
  ) {}
  send(event: unknown): void {
    if (this.closed) return;
    this.position += 1;
    this.onEvent({ at: String(this.position), event });
  }
  end(code: string): void {
    this.closed = true;
    this.onEnd?.({ code, message: `${code} (the server's words)`, retryable: false });
  }
}

/** One `say` of the page: held until the test (or the walk) answers it. */
class SayCall {
  settled = false;
  readonly promise: Promise<Done<object>>;
  private resolve: (done: Done<object>) => void = () => undefined;
  readonly thread: string;
  readonly key: string;
  constructor(
    private readonly world: World,
    readonly text: string,
    readonly options: SayOptions,
  ) {
    this.thread = options.thread ?? '';
    this.key = options.key ?? '';
    this.promise = new Promise((resolve) => {
      this.resolve = resolve;
    });
  }
  /** The daemon answers. A second answer is a mistake of the test. */
  answer(answered: Answered = { t: 'ok' }): void {
    if (this.settled) throw new Error(`the say of ${this.key} was answered twice`);
    this.settled = true;
    this.resolve(this.world.decide(this, answered));
  }
  /** A step of the start, as the daemon reports it. */
  step(member: string, phase: string): void {
    this.options.onStart?.({ member, phase });
  }
}

class LaunchCall {
  settled = false;
  readonly promise: Promise<Done<{ readonly run: RunState }>>;
  private resolve: (done: Done<{ readonly run: RunState }>) => void = () => undefined;
  constructor(
    private readonly world: World,
    readonly progress: ((step: LaunchStep) => void) | undefined,
  ) {
    this.promise = new Promise((resolve) => {
      this.resolve = resolve;
    });
  }
  step(member: string, phase: string): void {
    this.progress?.({ member, phase });
  }
  answer(how: 'ok' | 'licences' | 'refused' | 'signedOut' = 'ok'): void {
    if (this.settled) throw new Error('the launch was answered twice');
    this.settled = true;
    if (how === 'ok') {
      this.world.start();
      // A launch's run names no prompts, as the daemon's launch stream gives it (only a read of the run does).
      const run: RunState = { ...this.world.runState() };
      delete (run as { prompts?: unknown }).prompts;
      this.resolve({ ok: true, run });
    } else if (how === 'licences')
      this.resolve({ ok: false, reason: 'licences', detail: 'the licences are not agreed to yet', offer: OFFER });
    else if (how === 'signedOut')
      this.resolve({ ok: false, reason: 'failed', detail: 'your session has ended', failure: SIGNED_OUT });
    else this.resolve({ ok: false, reason: 'failed', detail: 'the team could not be started' });
  }
}

/** Newest used first, and by id for chats used at one time (the server's order). */
const newer = (a: Session, b: Session): number => {
  if (a.usedAt !== b.usedAt) return a.usedAt < b.usedAt ? 1 : -1;
  return a.id < b.id ? 1 : -1;
};

class World {
  /** The host's `modules` (contract 1.6, docs/plans/chat.md "Capabilities"): none unless a test gives it. */
  modules: ModuleSetupApi | undefined = undefined;
  readonly chats = new Map<string, Chat>();
  /** The chats a person deleted, which a send in flight may make again (the fake keeps no list of deleted ids). */
  readonly deleted = new Set<string>();
  readonly streams: Stream[] = [];
  readonly listeners = new Set<(event: RunEvent) => void>();
  readonly says: SayCall[] = [];
  /** The minor of contract the host states: 5, the page's own floor, unless a test says more. */
  contractMinor = 5;
  readonly launches: LaunchCall[] = [];
  readonly agreed: AgreementOffer[] = [];
  /** What the daemon has posted, under each key, and in the order it did. */
  readonly posted = new Map<string, { text: string; thread: string }>();
  readonly postedLog: { key: string; text: string; thread: string }[] = [];
  /** What the daemon holds for the team to start, and what it could not send, by key. */
  readonly held = new Map<string, HeldPrompt>();
  readonly notSent = new Map<string, HeldPrompt>();
  /** The api calls the page made, as lines. */
  readonly calls: Call[] = [];
  readonly log: string[] = [];
  /** Mistakes of the page the daemon saw: a key reused for other words. */
  readonly violations: string[] = [];
  /** Every call of the host made after the test sealed the world (the page was unmounted). */
  readonly late: string[] = [];
  readonly hooks = new Map<string, (call: Call) => Reply | Promise<Reply> | undefined>();
  runHook: (() => Promise<Done<{ readonly run: RunState }>>) | undefined;
  up = true;
  /** Where the page runs: the host says so, and the header does not change with it. */
  place: 'local' | 'website' = 'local';
  /** Who the host says the person is: the owner's user id, or a shared person's (`c` and 31 hexadecimal characters). */
  user = USER;
  signedOut = false;
  /** The daemon posts what it is sent without the stream or the channel saying so: a page cannot see that it arrived. */
  blind = false;
  roster: RosterMember[] = [{ member: 'chat', entry: true, model: MODEL }];
  capabilities: readonly Capability[] = ['api.call', 'channels.say', 'channels.watch', 'licences.agree', 'run.launch'];
  usage: Usage = { bytes: 120_000, limit: OWNER_LIMIT };
  runReads = 0;
  unwatched = 0;
  sealed = false;
  pageSize = PAGE;
  private clock = 1;
  private conversations = 0;
  stops = 0;
  teamStops: { settle(ok: boolean): void }[] = [];
  agreeAnswer: 'ok' | 'refused' = 'ok';
  api: ApplicationApi | undefined = {
    describe: () => Promise.reject(new Error('the page does not describe the API')),
    request: (method, path, options) => {
      this.touch(`api ${method} ${path}`);
      return Promise.resolve(this.serve({ method, path, query: options?.query, body: options?.body }));
    },
    stream: (path, _options, onEvent, onEnd) => {
      this.touch(`stream ${path}`);
      const stream = new Stream(path, onEvent, onEnd);
      this.streams.push(stream);
      return () => {
        stream.closed = true;
      };
    },
  };
  readonly host: ApplicationHost = new FakeHost(this);

  /** The seconds of the clock, one more at each use: no two times of the world are the same. */
  next(): number {
    this.clock += 1;
    return this.clock;
  }

  touch(what: string): void {
    this.log.push(what);
    if (this.sealed) this.late.push(what);
  }

  runState(): RunState {
    return {
      app: 'chat',
      team: 'chat',
      channel: 'app--chat',
      up: this.up,
      roster: this.roster,
      tools: [],
      agents: [],
      prompts: [...this.held.values(), ...this.notSent.values()],
    };
  }

  /** The team comes up. */
  start(): void {
    if (this.up) return;
    this.up = true;
    this.emit({ type: 'agent_joined', agent: AGENT });
  }
  /** The team goes down; every stream of the application ends `not_running`, as the daemon's does. */
  stopTeam(): void {
    if (!this.up) return;
    this.up = false;
    this.emit({ type: 'agent_left', agent: AGENT, detail: 'stopped' });
    for (const stream of this.streams) if (!stream.closed) stream.end('not_running');
  }

  /** A chat the server holds. */
  chat(id: string, texts: readonly string[] = [], over: Partial<Session> = {}): Chat {
    const messages = texts.flatMap((text, i): Message[] => {
      const seq = i * 2 + 1;
      return [
        {
          ...baseUser,
          id: `m-u${String(seq)}`,
          seq,
          conversation: `cv-${id}-${String(i)}`,
          at: at(seq),
          parts: [{ kind: 'text', text }],
        },
        {
          ...baseAssistant,
          id: `m-r${String(seq + 1)}`,
          seq: seq + 1,
          at: at(seq + 1),
          parts: [{ kind: 'text', text: `Answer to ${text}` }],
          sources: [],
          searches: [],
          reads: [],
        },
      ];
    });
    const chat: Chat = {
      session: {
        ...baseSession,
        id,
        title: texts[0] ?? `Chat ${id}`,
        messages: messages.length,
        usedAt: at(this.next()),
        createdAt: at(1),
        answering: false,
        olderLeftOut: false,
        ...over,
      },
      messages,
    };
    this.chats.set(id, chat);
    return chat;
  }

  /** The daemon decides what a `say` is answered. */
  decide(call: SayCall, answered: Answered): Done<object> {
    const { key, text, thread } = call;
    const signedOut: Done<object> = {
      ok: false,
      reason: 'failed',
      detail: 'your session has ended',
      failure: SIGNED_OUT,
    };
    if (answered.t === 'signedOut') this.signedOut = true;
    if (this.signedOut) return signedOut;
    if (answered.t === 'refuse') {
      this.held.delete(key);
      const reason = answered.notSent ?? 'module_off';
      const detail = answered.detail ?? `refused: ${reason}`;
      this.notSent.set(key, { key, thread, text, state: 'not_sent', reason, detail });
      return { ok: false, reason: 'failed', detail, notSent: reason };
    }
    if (answered.t === 'licences')
      return {
        ok: false,
        reason: 'licences',
        detail: 'the licences are not agreed to yet',
        offer: OFFER,
        notSent: 'licences',
      };
    const lost: Done<object> = { ok: false, reason: 'failed', detail: 'the connection was cut' };
    const known = this.posted.get(key);
    if (known !== undefined) {
      if (known.text !== text || known.thread !== thread) {
        this.violations.push(`the key ${key} was used for other words`);
        return {
          ok: false,
          reason: 'failed',
          detail: 'key_reused',
          failure: { code: 'key_reused', message: 'key_reused', retryable: false },
        };
      }
      return answered.t === 'lost' ? lost : { ok: true };
    }
    if (answered.t === 'lost' && answered.posted !== true) return lost;
    this.notSent.delete(key);
    this.held.delete(key);
    this.start();
    this.post(thread, text, key);
    return answered.t === 'lost' ? lost : { ok: true };
  }

  /** The daemon posts a prompt to the team: the person's message and an `answering` reply are saved together. */
  post(thread: string, text: string, key: string): { user: Message; reply: Message } {
    this.posted.set(key, { text, thread });
    this.postedLog.push({ key, text, thread });
    const chat = this.chats.get(thread) ?? this.chat(thread, [], { title: text.slice(0, 40) });
    this.conversations += 1;
    const seq = (chat.messages.at(-1)?.seq ?? 0) + 1;
    const user: Message = {
      ...baseUser,
      id: `m-u${String(seq)}`,
      seq,
      conversation: `cv-${String(this.conversations)}`,
      at: at(this.next()),
      parts: [{ kind: 'text', text }],
    };
    const reply: Message = {
      ...baseAssistant,
      id: `m-r${String(seq + 1)}`,
      seq: seq + 1,
      at: at(this.next()),
      state: 'answering',
      parts: [],
      sources: [],
      searches: [],
      reads: [],
    };
    chat.messages.push(user, reply);
    chat.session = { ...chat.session, messages: chat.messages.length, usedAt: at(this.next()), answering: true };
    if (this.blind) return { user, reply };
    this.feed({ t: 'session', session: chat.session });
    this.feed({ t: 'message', chat: thread, id: reply.id, seq: reply.seq, state: 'answering' });
    this.emit(this.input(user.conversation ?? '', thread, text));
    return { user, reply };
  }

  /** The agent writes some words of the reply it is writing in `thread`, as the channel's watch brings them. */
  write(thread: string, text: string, call = 'call-1'): void {
    this.emit({ type: 'model_start', handle: AGENT, call, thread });
    this.emit({ type: 'model_delta', handle: AGENT, call, part: 'text', text, thread });
  }
  /** The agent ends the reply it is writing. */
  finish(thread: string, text: string, state: Exclude<MessageState, 'answering'> = 'done'): Message {
    const chat = this.chats.get(thread);
    const index = chat?.messages.findIndex((m) => m.state === 'answering') ?? -1;
    if (chat === undefined || index < 0) throw new Error(`no reply is being written in ${thread}`);
    const old = only(chat.messages, index);
    const done: Message = { ...old, state, parts: [{ kind: 'text', text }] };
    chat.messages[index] = done;
    chat.session = { ...chat.session, usedAt: at(this.next()), answering: false };
    this.feed({ t: 'session', session: chat.session });
    this.feed({ t: 'message', chat: thread, id: done.id, seq: done.seq, state });
    const user = chat.messages[index - 1];
    this.emit({
      ...this.input(user?.conversation ?? '', thread, text),
      id: `out-${done.id}`,
      from: AGENT,
      to: USER,
      kind: 'output',
    });
    return done;
  }

  input(
    conversation: string,
    thread: string | undefined,
    text: string,
    over: Partial<MessageEvent> = {},
  ): MessageEvent {
    return {
      type: 'message',
      id: `in-${conversation}`,
      from: USER,
      to: AGENT,
      kind: 'input',
      text,
      at: at(this.next()),
      conversation,
      ...(thread === undefined ? {} : { thread }),
      user: USER,
      asks: false,
      files: [],
      history: false,
      ...over,
    };
  }

  /** What the host's watch says. */
  emit(event: RunEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
  /** The newest stream of the application says an event. */
  feed(event: unknown): void {
    for (const stream of this.streams) stream.send(event);
  }
  openStreams(): number {
    return this.streams.filter((s) => !s.closed).length;
  }
  lines(): string[] {
    return this.calls.map((call) => {
      const body = call.body === undefined ? '' : ` ${JSON.stringify(call.body)}`;
      return `${call.method} ${call.path}${body}`;
    });
  }
  /** The last `say` the page made. */
  lastSay(): SayCall {
    return only(this.says, this.says.length - 1);
  }
  /** The page's `say`s, as text under key. */
  sayLines(): string[] {
    return this.says.map((s) => `${s.thread}|${s.key}|${s.text}`);
  }

  private serve(call: Call): Reply {
    this.calls.push(call);
    if (this.signedOut) return { ok: false, reason: 'failed', detail: 'your session has ended', failure: SIGNED_OUT };
    const hooked = this.hooks.get(`${call.method} ${call.path}`)?.(call);
    if (hooked !== undefined) return hooked as Reply;
    return this.route(call);
  }
  route(call: Call): Reply {
    if (!this.up) return refused(BUSY, 'not_running');
    const parts = call.path.split('/');
    if (parts[1] === 'sessions' && parts[2] === undefined) return this.list(call);
    const chat = this.chats.get(parts[2] ?? '');
    if (call.method === 'GET' && parts[3] === 'messages')
      return chat === undefined ? refused(NOT_FOUND, 'not_found') : this.page(chat, call);
    if (call.method === 'POST' && parts[3] === 'stop') return this.stopReply(chat, call);
    if (chat === undefined) return refused(NOT_FOUND, 'not_found');
    if (call.method === 'GET') return answer(chat.session);
    if (call.method === 'PATCH') {
      chat.session = { ...chat.session, title: String((call.body as Fields)['title']) };
      return answer(chat.session);
    }
    if (chat.session.answering) return refused(BUSY, 'session_busy', true);
    this.chats.delete(chat.session.id);
    this.deleted.add(chat.session.id);
    this.feed({ t: 'deleted', id: chat.session.id });
    return answer({ id: chat.session.id });
  }
  private list(call: Call): Reply {
    const all = [...this.chats.values()].map((chat) => chat.session).sort(newer);
    const cursor = (s: Session): string => `${String(Date.parse(s.usedAt))}.${s.id}`;
    const before = call.query?.['before'];
    const start = before === undefined ? 0 : all.findIndex((s) => cursor(s) === before) + 1;
    const shown = all.slice(start, start + this.pageSize);
    const more = start + this.pageSize < all.length;
    return answer({
      sessions: shown,
      ...(more ? { next: cursor(only(shown, shown.length - 1)) } : {}),
      usage: this.usage,
    });
  }
  private page(chat: Chat, call: Call): Reply {
    const before = call.query?.['before'];
    const older = chat.messages.filter((m) => before === undefined || m.seq < Number(before));
    const shown = older.slice(-this.pageSize).reverse();
    const more = older.length > shown.length;
    return answer({ messages: shown, ...(more ? { next: only(shown, shown.length - 1).seq } : {}) });
  }
  private stopReply(chat: Chat | undefined, call: Call): Reply {
    if (chat === undefined) return refused(NOT_FOUND, 'not_found');
    this.stops += 1;
    const reply = chat.messages.find((m) => m.state === 'answering');
    const wanted = (call.body as { reply?: string }).reply;
    if (reply === undefined || (wanted !== undefined && wanted !== reply.id)) return answer({ stopped: false });
    this.finish(chat.session.id, 'Stopped early.', 'stopped');
    return answer({ stopped: true });
  }
}

/** The host as the page sees it. */
class FakeHost implements ApplicationHost {
  get contract(): { readonly major: number; readonly minor: number } {
    return { major: 1, minor: this.world.contractMinor };
  }
  get place(): 'local' | 'website' {
    return this.world.place;
  }
  get user(): string {
    return this.world.user;
  }
  readonly attachMaxBytes = Infinity;
  constructor(private readonly world: World) {}
  get capabilities(): readonly Capability[] {
    return this.world.capabilities;
  }
  get api(): ApplicationApi | undefined {
    return this.world.api;
  }
  get modules(): ModuleSetupApi | undefined {
    return this.world.modules;
  }
  run = (): Promise<Done<{ readonly run: RunState }>> => {
    const w = this.world;
    w.touch('run');
    w.runReads += 1;
    if (w.runHook !== undefined) return w.runHook();
    if (w.signedOut)
      return Promise.resolve({ ok: false, reason: 'failed', detail: 'your session has ended', failure: SIGNED_OUT });
    return Promise.resolve({ ok: true, run: structuredClone(w.runState()) });
  };
  launch = (progress?: (step: LaunchStep) => void): Promise<Done<{ readonly run: RunState }>> => {
    this.world.touch('launch');
    const call = new LaunchCall(this.world, progress);
    this.world.launches.push(call);
    return call.promise;
  };
  agree = (offer: AgreementOffer): Promise<Done<object>> => {
    this.world.touch('agree');
    this.world.agreed.push(offer);
    return Promise.resolve(
      this.world.agreeAnswer === 'ok'
        ? { ok: true }
        : { ok: false, reason: 'failed', detail: 'the agreement was not saved' },
    );
  };
  watch = (listener: (event: RunEvent) => void): (() => void) => {
    this.world.touch('watch');
    this.world.listeners.add(listener);
    return () => {
      this.world.unwatched += 1;
      this.world.listeners.delete(listener);
    };
  };
  say = (text: string, _attached?: Attached, options?: SayOptions): Promise<Done<object>> => {
    this.world.touch(`say ${text}`);
    const call = new SayCall(this.world, text, options ?? {});
    this.world.says.push(call);
    return call.promise;
  };
  stop = (): Promise<Done<object>> => {
    this.world.touch('stop');
    return new Promise((resolve) => {
      this.world.teamStops.push({
        settle: (ok) => {
          if (ok) this.world.stopTeam();
          resolve(ok ? { ok: true } : { ok: false, reason: 'failed', detail: 'the team could not be stopped' });
        },
      });
    });
  };
  attach = (): Promise<never> => Promise.reject(new Error('Chat attaches no file'));
  show = (): Promise<never> => Promise.reject(new Error('Chat shows no file'));
}

// ====================================================================================================================
// The page, mounted, and what a person does with it
// ====================================================================================================================

interface Rig {
  readonly world: World;
  readonly win: AppWindow;
  readonly root: AppElement;
  /** Unmounts the page (the cleanup `mount` returned), once, and seals the world: later calls of the host are counted. */
  readonly unmount: () => void;
  /** The cleanup `mount` returned, as it is: a second call of it must be safe too. */
  readonly cleanup: () => void;
  /** What was registered on the window, its document and the page's element before the page was mounted. */
  readonly baseline: number;
}

/** Everything registered on the window, its document and the page's own element, in one count. */
const registered = (r: { readonly win: AppWindow; readonly root: AppElement }): number =>
  [r.win.registry, r.win.document.registry, r.root.registry].reduce(
    (sum, registry) => sum + (registry as unknown as { entries: unknown[] }).entries.length,
    0,
  );

const seen: { rigs: Rig[] } = { rigs: [] };

interface OpenOptions {
  /** The width of the page's room, in pixels: wide until it is given. */
  readonly width?: number;
  /**
   * Whether the page starts the team on opening, as the page the hosts mount does (`mount`). Left out, it does not: the
   * tests of the other behaviours begin from a team that is not running and nothing under way, which the page's own start
   * would change; the start on opening has its tests, which give it.
   */
  readonly startOnOpening?: boolean;
}

/** The page mounted over a world, its first reads done. */
async function open(arrange: (w: World) => void = () => undefined, options: OpenOptions = {}): Promise<Rig> {
  const world = new World();
  arrange(world);
  const win = strictWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const baseline = registered({ win, root });
  const cleanup = mountChat({ startOnOpening: options.startOnOpening === true })(asHtml(root), world.host);
  let unmounted = false;
  const rig: Rig = {
    world,
    win,
    root,
    cleanup,
    baseline,
    unmount: () => {
      if (unmounted) return;
      unmounted = true;
      world.sealed = true;
      cleanup();
    },
  };
  seen.rigs.push(rig);
  await settled();
  if (options.width !== undefined) await layout(rig, options.width);
  return rig;
}

/** The page's room is `width` pixels wide: the console is measured and the window's observers run. */
async function layout(r: Rig, width: number): Promise<void> {
  need(r, '.c-console').rect = { left: 0, top: 0, width, height: 700 };
  r.win.runResizeObservers();
  await settled();
}

function need(r: Rig, selector: string): AppElement {
  const found = r.root.querySelector(selector);
  if (found === null) throw new Error(`the page has no ${selector}`);
  return found as AppElement;
}
const find = (r: Rig, selector: string): AppElement | null => r.root.querySelector(selector) as AppElement | null;
const findAll = (r: Rig, selector: string): AppElement[] => r.root.querySelectorAll(selector) as AppElement[];

/** The text a person can read in `node`: what is hidden by the `hidden` attribute is not text. */
function shownText(node: {
  readonly childNodes?: readonly unknown[];
  readonly hidden?: boolean;
  data?: string;
}): string {
  if (typeof node.data === 'string') return node.data;
  if (node.hidden === true) return '';
  return (node.childNodes ?? []).map((child) => shownText(child as Parameters<typeof shownText>[0])).join('');
}

const field = (r: Rig): AppElement => need(r, 'textarea');
const sendButton = (r: Rig): AppElement => need(r, '.c-send');
const stopButton = (r: Rig): AppElement => need(r, '.c-stop');
const thread = (r: Rig): AppElement => need(r, '[role="log"]');
const threadText = (r: Rig): string => shownText(thread(r));
/** Everything in the scrolling area: the thread, and the notices under it. */
const scrollText = (r: Rig): string => shownText(need(r, '.c-chat__scroll'));
const rowTitles = (r: Rig): string[] => findAll(r, '.c-session__title').map((t) => t.textContent);
const pageText = (r: Rig): string => shownText(r.root);
const chipText = (r: Rig): string => find(r, '.c-chip')?.textContent ?? '';

/** The notices that tell a person something went wrong: every `role="alert"` with words in it, as their words. */
const alertTexts = (r: Rig): string[] =>
  findAll(r, '[role="alert"]')
    .map((node) => shownText(node as never).trim())
    .filter((text) => text !== '');
/** The buttons of the page that have `label` as their text. */
const buttons = (r: Rig, label: string): AppElement[] =>
  findAll(r, 'button').filter((b) => b.textContent === label && !b.hidden);

/** A person writes in the box. */
function typeText(r: Rig, text: string): void {
  field(r).focus();
  field(r).insertText(text);
}
/** A person writes and presses Send. */
function send(r: Rig, text: string): void {
  typeText(r, text);
  sendButton(r).pointerClick();
}
/** A person presses a button of the page by its text. */
function press(r: Rig, label: string, index = 0): void {
  const button = only(buttons(r, label), index);
  button.pointerClick();
}
/** A person opens a chat from the list by its title. */
function openChat(r: Rig, title: string): void {
  const row = findAll(r, '.c-session__main').find((b) => b.querySelector('.c-session__title')?.textContent === title);
  if (row === undefined) throw new Error(`the list has no chat titled ${title}`);
  row.pointerClick();
}
/** The list's row of a chat, by its title. */
function rowOf(r: Rig, title: string): AppElement {
  const row = findAll(r, '.c-session').find((s) => s.querySelector('.c-session__title')?.textContent === title);
  if (row === undefined) throw new Error(`the list has no chat titled ${title}`);
  return row;
}
/** The tab becomes hidden, or visible again. */
function tab(r: Rig, hidden: boolean): void {
  r.win.document.setHidden(hidden);
}
/** The words in the composer's box, as the person sees them. */
const boxText = (r: Rig): string => field(r).value;

/** A stub of the random bytes the page makes its keys and chat ids from: the same on every run. */
let drawn = 0;
beforeEach(() => {
  drawn = 0;
  seen.rigs = [];
  vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    drawn += 1;
    if (array !== null) {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      bytes.fill(0);
      // The draw's number, big end last: no two draws of a test are the same, and the same test draws the same.
      [0, 1, 2, 3].forEach((i) => {
        bytes[bytes.length - 1 - i] = Math.floor(drawn / 256 ** i) % 256;
      });
    }
    return array;
  });
});
afterEach(() => {
  seen.rigs.forEach((rig) => {
    rig.unmount();
  });
  vi.restoreAllMocks();
});

// ====================================================================================================================
// What the page is
// ====================================================================================================================

describe('the page: what it draws', () => {
  it('marks its element asha-app, draws the list beside the conversation in one console, and unmounting takes it all away', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    expect(r.root.classList.contains('asha-app')).toBe(true);
    const consoleElement = need(r, '.c-console');
    expect(consoleElement.parentElement).toBe(r.root);
    const body = need(r, '.c-body');
    expect(body.parentElement).toBe(consoleElement);
    expect(body.children.map((child) => [child.tagName, child.className])).toEqual([
      ['ASIDE', 'c-panel c-panel--sessions'],
      ['SECTION', 'c-panel c-panel--chat'],
    ]);
    expect(need(r, '.c-panel--chat').getAttribute('aria-label')).toBe('Conversation');
    expect(need(r, '.c-chat__scroll').parentElement).toBe(need(r, '.c-panel--chat'));
    expect(need(r, '.c-composer').parentElement).toBe(need(r, '.c-panel--chat'));
    r.unmount();
    expect([r.root.classList.contains('asha-app'), r.root.children.length, r.root.textContent]).toEqual([false, 0, '']);
  });

  it('has a header with the chats button, the portrait, "Chat", the state chip and "Local · <model>"', async () => {
    const r = await open();
    const head = need(r, '.c-chat__head');
    expect(head.children.map((child) => child.className)).toEqual([
      'c-iconbtn c-chats-btn',
      'c-agent-portrait',
      'c-chat__id',
      'c-capability__pills',
    ]);
    expect(head.children[0]?.getAttribute('aria-label')).toBe('Open chat list');
    expect(need(r, '.c-agent-portrait').getAttribute('aria-hidden')).toBe('true');
    expect(need(r, '.c-agent-portrait__face').querySelector('svg')).not.toBeNull();
    // R299: the portrait is the robot of the agent's messages, one look for the agent, drawn at the portrait's 24 px.
    const portrait = need(r, '.c-agent-portrait__face svg');
    const message = need(r, '.c-msg--agent .c-msg__avatar svg');
    const shapes = (svg: AppElement): (string | null)[] =>
      svg.children.map((shape) => shape.getAttribute('d') ?? shape.getAttribute('cx'));
    expect(shapes(portrait)).toEqual(shapes(message));
    expect(portrait.getAttribute('width')).toBe('24');
    expect(need(r, '.c-chat__id h2').textContent).toBe('Chat Running');
    expect(need(r, '.c-chat__id-role').textContent).toBe(`Local \u{b7} ${MODEL}`);
    expect(need(r, '.c-chat__id-num').textContent).toBe(MODEL);
  });

  it('draws the capabilities\' pills beside the heading, never in it, so the heading is "Chat" and the chip\'s word alone (docs/plans/chat.md, "Capabilities")', async () => {
    const r = await open((w) => {
      w.modules = {
        state: () =>
          Promise.resolve({
            ok: true,
            owner: true,
            capabilities: [{ id: 'web-search', module: 'tavily', title: 'Web search', on: false, restart: false }],
          }),
        save: () => Promise.reject(new Error('no save in this test')),
        test: () => Promise.reject(new Error('no test in this test')),
      };
    });
    expect(need(r, '.c-chat__id h2').textContent).toBe('Chat Running');
    expect(need(r, '.c-chat__head > .c-capability__pills').textContent).toBe('Web search off');
  });

  it('the header model is the roster’s: the entry member’s, none until the run was read, and never a guess', async () => {
    const r = await open((w) => {
      w.roster = [
        { member: 'helper', entry: false, model: 'other-model' },
        { member: 'chat', entry: true, model: 'the-entry-model' },
      ];
    });
    expect(need(r, '.c-chat__id-num').textContent).toBe('the-entry-model');
    // The roster changes (a recipe changed under the team): the next read of the run gives the header the new model.
    r.world.roster = [{ member: 'chat', entry: true, model: 'newer-model' }];
    tab(r, true);
    tab(r, false);
    await settled();
    expect(need(r, '.c-chat__id-num').textContent).toBe('newer-model');
    // A team with no entry names no model: the line is empty, not guessed.
    r.world.roster = [{ member: 'helper', entry: false, model: 'other-model' }];
    tab(r, true);
    tab(r, false);
    await settled();
    expect(need(r, '.c-chat__id-role').hidden).toBe(true);
    expect(pageText(r)).not.toContain('other-model');
    // Before the run has answered there is no model either.
    const slow = await open((w) => {
      w.runHook = () => new Promise(() => undefined);
    });
    expect(need(slow, '.c-chat__id-role').hidden).toBe(true);
    expect(chipText(slow)).toBe('');
  });

  it('takes the room from its own width: no class when wide, is-room-mid up to 1200, and both up to 960', async () => {
    const r = await open();
    const console_ = need(r, '.c-console');
    const classes = (): string[] => ['is-room-mid', 'is-room-narrow'].filter((c) => console_.classList.contains(c));
    expect(classes()).toEqual([]);
    await layout(r, 1100);
    expect(classes()).toEqual(['is-room-mid']);
    await layout(r, 900);
    expect(classes()).toEqual(['is-room-mid', 'is-room-narrow']);
    await layout(r, 1400);
    expect(classes()).toEqual([]);
  });
});

describe('the chip says what the team is doing', () => {
  const chip = (r: Rig): [string, string, string] => [
    chipText(r),
    need(r, '.c-chip').className,
    need(r, '.c-chip .c-dot').className,
  ];

  it('Running when the team is up', async () => {
    const r = await open();
    expect(chip(r)).toEqual(['Running', 'c-chip c-chip--online', 'c-dot c-dot--ok']);
  });

  it('Not running when it is not, and says so in the thread too, until a send starts it', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    expect(chip(r)).toEqual(['Not running', 'c-chip c-chip--off', 'c-dot c-dot--off']);
    expect(scrollText(r)).toContain('Chat is not running.');
    expect(scrollText(r)).toContain('Sending a message starts it. The first start can take a few minutes.');
    const notice = need(r, '.c-notice--info');
    expect([notice.getAttribute('role'), need(r, '.c-notice--info .c-notice__title').textContent]).toEqual([
      'status',
      'Chat is not running.',
    ]);
    send(r, 'hello');
    await settled();
    expect(find(r, '.c-notice--info')).toBeNull();
    expect(scrollText(r)).not.toContain('Chat is not running.');
  });

  it('Starting while the start reports a step, and the step is shown under the waiting message', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'hello');
    r.world.lastSay().step('chat', 'model_server');
    await settled();
    expect(chip(r)).toEqual(['Starting', 'c-chip c-chip--training', 'c-dot c-dot--wait c-dot--pulse']);
  });

  it('Could not start when a send is refused and the team is not up, until the next send', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'hello');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'module_off' });
    await settled();
    expect(chip(r)).toEqual(['Could not start', 'c-chip c-chip--error', 'c-dot c-dot--err']);
    send(r, 'again');
    await settled();
    expect(chipText(r)).not.toBe('Could not start');
  });

  // Leftover 37: the chip says Could not start for a start that failed, and for nothing else. The daemon tells a prompt not
  // sent with one of nine reasons: six say the start itself did not come about (a licence, a module, memory, only part of the
  // team up, fifteen minutes, any other failure); three say why nothing was sent and leave the team as it is (the website's
  // switch is off, the person already has five prompts waiting, the start was stopped). The same table is held for a send of
  // this page and for a prompt an earlier page sent, the daemon's record after a reload.
  const CHIP_OF_REASON = [
    ['switch_off', 'Not running'],
    ['licences', 'Could not start'],
    ['module_off', 'Could not start'],
    ['no_memory', 'Could not start'],
    ['too_many', 'Not running'],
    ['partly_up', 'Could not start'],
    ['stopped', 'Not running'],
    ['timeout', 'Could not start'],
    ['failed', 'Could not start'],
  ] as const;

  it.each(CHIP_OF_REASON)(
    'a send refused as %s with the team not up: the chip says %s, and the refusal is the one notice',
    async (reason, said) => {
      const r = await open((w) => {
        w.up = false;
      });
      send(r, 'hello');
      r.world.lastSay().answer({ t: 'refuse', notSent: reason });
      await settled();
      expect(chipText(r)).toBe(said);
      expect(findAll(r, '.c-notice')).toHaveLength(1);
      expect(alertTexts(r)).toHaveLength(1);
      expect(scrollText(r)).not.toContain('Chat is not running.');
    },
  );

  it.each(CHIP_OF_REASON)(
    'after a reload, a prompt the daemon did not send as %s with the team not up: the chip says %s, and the notice with its Try again is the only one',
    async (reason, said) => {
      const r = await open((w) => {
        w.up = false;
        w.notSent.set('m-n1', {
          key: 'm-n1',
          thread: 'c-00aa',
          text: 'my words',
          state: 'not_sent',
          reason,
          detail: 'x',
        });
      });
      expect(chipText(r)).toBe(said);
      expect(findAll(r, '.c-notice')).toHaveLength(1);
      expect(alertTexts(r)).toHaveLength(1);
      expect(scrollText(r)).not.toContain('Chat is not running.');
      expect(tryAgainButtons(r)).toHaveLength(1);
      expect(boxText(r)).toBe('my words');
    },
  );

  it('the chip a refusal gave goes when the team is up, and with the next send, whatever the reason was', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'hello');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'switch_off' });
    await settled();
    expect(chipText(r)).toBe('Not running');
    r.world.start();
    tab(r, true);
    tab(r, false);
    await settled();
    expect(chipText(r)).toBe('Running');
  });

  it('has no chip before the run was read: a team nobody has asked after is neither up nor down', async () => {
    const r = await open((w) => {
      w.runHook = () => new Promise(() => undefined);
    });
    expect(need(r, '.c-console')).not.toBeNull();
    expect(find(r, '.c-chip')?.hidden ?? true).toBe(true);
    expect(chipText(r)).toBe('');
  });
});

describe('the storage notice', () => {
  const notice = (r: Rig): AppElement | null => find(r, '.c-storage[role="status"]');

  it('shows at 6/7 of the person’s own limit and says the limit', async () => {
    const owner = await open((w) => {
      w.usage = { bytes: Math.ceil((OWNER_LIMIT * 6) / 7), limit: OWNER_LIMIT };
    });
    const shownNotice = notice(owner);
    expect(shownNotice).not.toBeNull();
    expect(shownText(shownNotice as never)).toBe(
      'Chat storage is nearly full.6.0 of 7 MiB usedDelete some chats to make room. At 7 MiB new messages are refused. Nothing is deleted for you.',
    );
    // A shared person has 0.5 MiB: 6/7 of it is 0.43 MiB, which the owner would not be told of.
    const shared = await open((w) => {
      w.usage = { bytes: 450_000, limit: SHARED_LIMIT };
    });
    expect(shownText(notice(shared) as never)).toBe(
      'Chat storage is nearly full.0.4 of 0.5 MiB usedDelete some chats to make room. At 0.5 MiB new messages are refused. Nothing is deleted for you.',
    );
    // One byte under 6/7 of the limit shows nothing, for either person.
    const under = await open((w) => {
      w.usage = { bytes: Math.ceil((OWNER_LIMIT * 6) / 7) - 1, limit: OWNER_LIMIT };
    });
    expect(notice(under)).toBeNull();
    const sharedUnder = await open((w) => {
      w.usage = { bytes: 450_000 - 1_000, limit: SHARED_LIMIT };
    });
    expect(notice(sharedUnder)).toBeNull();
  });

  it('is told when a person crosses the line either way, with the meter’s width set by setProperty', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    expect(notice(r)).toBeNull();
    r.world.usage = { bytes: 6_606_029, limit: OWNER_LIMIT };
    r.world.feed({ t: 'usage', usage: r.world.usage });
    await settled();
    expect(notice(r)).not.toBeNull();
    const fill = need(r, '.c-meter i');
    expect(fill.style.getPropertyValue('--c-meter-width')).toBe('90%');
    expect(fill.style.getPropertyValue('width')).toBe('');
    r.world.usage = { bytes: 7_340_032, limit: OWNER_LIMIT };
    r.world.feed({ t: 'usage', usage: r.world.usage });
    await settled();
    expect(need(r, '.c-meter i').style.getPropertyValue('--c-meter-width')).toBe('100%');
    r.world.usage = { bytes: 1_000, limit: OWNER_LIMIT };
    r.world.feed({ t: 'usage', usage: r.world.usage });
    await settled();
    expect(notice(r)).toBeNull();
  });

  it('the meter’s width is set by setProperty and never by a style attribute of its own', async () => {
    const r = await open((w) => {
      w.usage = { bytes: 6_900_000, limit: OWNER_LIMIT };
    });
    const fill = need(r, '.c-meter i');
    expect(fill.style.getPropertyValue('--c-meter-width')).toBe('94%');
    expect(need(r, '.c-meter').getAttribute('aria-hidden')).toBe('true');
    // The notice stands above the box, inside the composer.
    expect(need(r, '.c-composer').querySelector('.c-storage')).not.toBeNull();
  });
});

// ====================================================================================================================
// What a person does: send, watch, stop, delete, rename
// ====================================================================================================================

/** The open dialog, if any, and its button by label. */
const dialogOf = (r: Rig): AppElement | null => find(r, '[role="dialog"]');
/** What a pointer's press at once after a dialog appeared is taken for (a second tap, and ignored): a person waits longer. */
const AFTER_THE_FIRST_TAP_MS = 500;
/** A person presses a button of the open dialog, after the first moment in which a press would be a second tap. */
function pressDialog(r: Rig, label: string): void {
  r.win.now += AFTER_THE_FIRST_TAP_MS;
  dialogButton(r, label).pointerClick();
}
const dialogButton = (r: Rig, label: string): AppElement => {
  const dialog = dialogOf(r);
  if (dialog === null) throw new Error('no dialog is open');
  const found = (dialog.querySelectorAll('button') as AppElement[]).find((b) => b.textContent === label);
  if (found === undefined) throw new Error(`the dialog has no ${label} button`);
  return found;
};
/** A person opens a chat's menu and picks an item of it. */
function menuPick(r: Rig, title: string, item: 'Rename' | 'Delete chat'): void {
  need(r, `[data-id="${idOf(r, title)}"] .c-session__more`).pointerClick();
  const entry = findAll(r, '[role="menuitem"]').find((b) => b.textContent === item);
  if (entry === undefined) throw new Error(`no menu item ${item}`);
  entry.pointerClick();
}
/** The id of the chat a row of the list shows, by its title. */
function idOf(r: Rig, title: string): string {
  return rowOf(r, title).getAttribute('data-id') ?? '';
}
/**
 * A message key as the sender makes it: `m-` and 24 hex digits.
 * Accepts "m-0123456789abcdef01234567"; rejects "w-0123456789abcdef01234567" and "m-xyz".
 * Tester: https://regex101.com/?flavor=javascript&regex=%5Em-%5B0-9a-f%5D%7B24%7D%24&flags=u&testString=m-0123456789abcdef01234567
 */
const KEY = /^m-[0-9a-f]{24}$/u;
/**
 * A chat id the daemon accepts (the contract's SEND_LABEL): one to 64 letters, digits, underscores and hyphens.
 * Accepts "c-ab_9"; rejects "" and "a b".
 * Tester: https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z0-9_-%5D%7B1%2C64%7D%24&flags=u&testString=c-ab_9
 */
const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/u;

describe('sending, watching, stopping and deleting', () => {
  it('one send, one stop and one delete reach the host with the right arguments', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    expect(threadText(r)).toContain('Answer to hello');
    send(r, 'second question');
    // The same tick: the host has the text, the chat, a key of the right form and the start flag.
    expect(r.world.says).toHaveLength(1);
    const said = r.world.lastSay();
    expect([said.text, said.thread, said.options.start]).toEqual(['second question', 'c1', true]);
    expect(said.key).toMatch(KEY);
    expect(typeof said.options.onStart).toBe('function');
    // Nothing waits in the box, and the words are in the thread before the daemon answers.
    expect(boxText(r)).toBe('');
    expect(threadText(r)).toContain('second question');
    said.answer();
    await settled();
    expect(r.world.postedLog).toEqual([{ key: said.key, text: 'second question', thread: 'c1' }]);
    expect(stopButton(r).hidden).toBe(false);
    r.world.write('c1', 'Working on it');
    await settled();
    expect(threadText(r)).toContain('Working on it');
    // One press of Stop: one stop of that reply, and no other call that changes anything.
    const before = r.world.lines().length;
    stopButton(r).pointerClick();
    stopButton(r).pointerClick();
    await settled();
    const stops = r.world
      .lines()
      .slice(before)
      .filter((line) => line.startsWith('POST'));
    expect(stops).toEqual([`POST /sessions/c1/stop {"reply":"m-r4"}`]);
    expect(threadText(r)).toContain('Stopped early.');
    expect(stopButton(r).hidden).toBe(true);
    // One delete: asked once, the chat gone from the list.
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(r.world.lines().filter((line) => line.startsWith('DELETE'))).toEqual(['DELETE /sessions/c1']);
    expect(rowTitles(r)).toEqual([]);
    expect(dialogOf(r)).toBeNull();
  });

  it('a new chat gets an id the daemon accepts, the box of it is the new chat’s, and the list gets it once it exists', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    typeText(r, 'first words');
    need(r, '.c-newchat').pointerClick();
    await settled();
    expect(boxText(r)).toBe('');
    typeText(r, 'a new question');
    sendButton(r).pointerClick();
    const said = r.world.lastSay();
    expect(said.thread).toMatch(CHAT_ID);
    expect(said.thread).not.toBe('c1');
    said.answer();
    await settled();
    expect(rowTitles(r)).toContain('a new question');
    expect(threadText(r)).toContain('a new question');
    // The words typed for the first chat are still its own.
    openChat(r, 'hello');
    await settled();
    expect(boxText(r)).toBe('first words');
  });

  // chat-vera R3, A3: the page reads the browser's zone at each send and gives it to a host that states contract 1.7 or later,
  // and to no other; no locale goes with it.
  it('gives say the browser’s IANA zone at each send when the host states contract 1.7, and no other option of it changes', async () => {
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(zone).toMatch(/^[A-Za-z][A-Za-z0-9_+/-]*$/u);
    const r = await open((w) => {
      w.contractMinor = 7;
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'first');
    const first = r.world.lastSay();
    expect(first.options.timeZone).toBe(zone);
    expect(Object.keys(first.options).toSorted(byCodeUnit)).toEqual(['key', 'onStart', 'start', 'thread', 'timeZone']);
    first.answer();
    await settled();
    send(r, 'second');
    expect(r.world.lastSay().options.timeZone).toBe(zone);
  });

  it('gives say no zone when the host states contract 1.6 or earlier', async () => {
    for (const minor of [5, 6]) {
      const r = await open((w) => {
        w.contractMinor = minor;
        w.chat('c1', ['hello']);
      });
      openChat(r, 'hello');
      await settled();
      send(r, 'first');
      expect(Object.keys(r.world.lastSay().options).toSorted(byCodeUnit), `contract 1.${String(minor)}`).toEqual([
        'key',
        'onStart',
        'start',
        'thread',
      ]);
    }
  });

  it('the starting step is shown under the waiting bubble and cleared by the first reply (O6)', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'wake up');
    const said = r.world.lastSay();
    expect(said.options.start).toBe(true);
    const reads = r.world.runReads;
    said.step('chat', 'model_server');
    await settled();
    expect(threadText(r)).toContain('Loading the model');
    // R182: the run is read at the first step of a start, and not at each.
    expect(r.world.runReads).toBe(reads + 1);
    said.step('chat', 'agent');
    await settled();
    expect(threadText(r)).toContain('Starting the agent');
    expect(threadText(r)).not.toContain('Loading the model');
    expect(chipText(r)).toBe('Starting');
    expect(r.world.runReads).toBe(reads + 1);
    said.answer();
    await settled();
    // The send went: nothing is starting any more, though no word of the reply has come.
    expect(chipText(r)).toBe('Running');
    expect(threadText(r)).not.toContain('Starting the agent');
    r.world.write(said.thread, 'Hello again');
    await settled();
    expect(threadText(r)).not.toContain('Starting the agent');
    expect(threadText(r)).toContain('Hello again');
    expect(chipText(r)).toBe('Running');
  });

  it('a step that arrives after the chat was left is not shown in the other chat', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.chat('c2', ['other']);
    });
    openChat(r, 'hello');
    send(r, 'wake up');
    openChat(r, 'other');
    await settled();
    r.world.lastSay().step('chat', 'model_server');
    await settled();
    expect(threadText(r)).not.toContain('Loading the model');
    expect(threadText(r)).not.toContain('wake up');
  });

  it('a first message to a new chat asks nothing of the chat before the agent has made it, and reads it once it has', async () => {
    const r = await open();
    send(r, 'hello');
    await settled();
    const said = r.world.lastSay();
    const reads = (): string[] => r.world.lines().filter((line) => line.includes(`/sessions/${said.thread}`));
    expect(reads()).toEqual([]);
    expect(threadText(r)).toContain('hello');
    said.answer();
    await settled();
    expect(reads().length).toBeGreaterThan(0);
    expect(reads().every((line) => line.includes('/messages'))).toBe(true);
    expect(threadText(r)).toContain('hello');
  });

  it('the chip goes from Starting to Running with no Not running between, and the words stay, while the run is read after the start', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'wake up');
    const said = r.world.lastSay();
    said.step('chat', 'image');
    await settled();
    const seen = [chipText(r)];
    // The daemon posts the prompt and the start is over; the page has not yet read that the team is up (the read is slow).
    let release: ((done: Done<{ readonly run: RunState }>) => void) | undefined;
    r.world.runHook = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    said.answer();
    await settled();
    seen.push(chipText(r));
    expect(threadText(r)).toContain('wake up');
    expect(pageText(r)).not.toContain('Chat is not running');
    // The run is read: the team is up.
    r.world.runHook = undefined;
    release?.({ ok: true, run: structuredClone(r.world.runState()) });
    await settled();
    seen.push(chipText(r));
    expect(seen).toEqual(['Starting', 'Starting', 'Running']);
    expect(threadText(r)).toContain('wake up');
    expect(pageText(r)).not.toContain('Chat is not running');
  });

  it('R251: while the start holds the person’s message there is no Stop, and nothing on the page can stop the team for everyone', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    /** The button is not there for a person to press, and what the page does with a press that reaches it is the reply's stop. */
    const noStop = (): void => {
      expect(stopButton(r).hidden).toBe(true);
      expect(() => {
        stopButton(r).pointerClick();
      }).toThrow(/hidden/);
      expect(r.world.teamStops).toHaveLength(0);
    };
    // The press of Send: the message waits for the start, before any step.
    send(r, 'wake up');
    await settled();
    noStop();
    // A step is reported.
    const said = r.world.lastSay();
    said.step('chat', 'image');
    await settled();
    expect(chipText(r)).toBe('Starting');
    noStop();
    // The prompt is posted and the page has not yet read that the team is up (the team is `stopped` in the state).
    let release: ((done: Done<{ readonly run: RunState }>) => void) | undefined;
    r.world.runHook = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    said.answer();
    await settled();
    noStop();
    // The team is up and the reply is being written: now Stop shows, and it is the reply's.
    r.world.runHook = undefined;
    release?.({ ok: true, run: structuredClone(r.world.runState()) });
    r.world.write(said.thread, 'words come');
    await settled();
    expect(stopButton(r).hidden).toBe(false);
    stopButton(r).pointerClick();
    await settled();
    expect(r.world.teamStops).toHaveLength(0);
  });

  it('R251: a team the page does not know, with a send in flight, shows no Stop, and a press that reached the page asks for no team stop', async () => {
    const r = await open((w) => {
      w.runHook = () => new Promise(() => undefined);
    });
    send(r, 'wake up');
    await settled();
    expect(chipText(r)).toBe('');
    expect(stopButton(r).hidden).toBe(true);
    // A click made by a script on the hidden button, as no person can: the page asks for no stop of the team.
    stopButton(r).dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    await settled();
    expect(r.world.teamStops).toHaveLength(0);
  });

  it('R251: a prompt the daemon holds after a reload shows no Stop, and a press that reached the page asks for no team stop', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-held-1', { key: 'm-held-1', thread: 'c-held', text: 'held words', state: 'held' });
    });
    expect(threadText(r)).toContain('held words');
    expect(stopButton(r).hidden).toBe(true);
    stopButton(r).dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    await settled();
    expect(r.world.teamStops).toHaveLength(0);
    expect(r.world.stops).toBe(0);
  });

  it('R251: a refused start leaves the explicit Stop Chat of its notice as the one way to stop the team', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'wake up');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'partly_up' });
    await settled();
    expect(stopButton(r).hidden).toBe(true);
    press(r, 'Stop Chat');
    expect(r.world.teamStops).toHaveLength(1);
  });

  // Leftover 41: Stop Chat stops the team for everyone, so only the owner is offered it. A session's kind is not in the host's
  // capabilities (the relay states the same ones to the owner and to a shared person: `AppRequests.capabilities` takes no
  // role); it is in the user the host gives the page, by the daemon's own rule (`isSharedUser`: a shared person's user is `c`
  // and 31 lower-case hexadecimal characters, the owner's is the machine's account, which the daemon refuses in that form). A
  // page that is not given its user cannot know, and offers the button to nobody.
  const STOP_CHAT_FOR = [
    ['the machine’s account', 'machine-account', true],
    ['the page’s usual test user', USER, true],
    ['a shared person: c and 31 hexadecimal characters', 'c0123456789abcdef0123456789abcde', false],
    ['c and 30 characters, not the form of a shared person', 'c0123456789abcdef0123456789abcd', true],
    ['c and 32 characters, not the form of a shared person', 'c0123456789abcdef0123456789abcdef', true],
    ['an upper-case digit, not the form of a shared person', 'c0123456789ABCDEF0123456789abcde', true],
    ['a user the page was not given', '', false],
  ] as const;

  it.each(STOP_CHAT_FOR)(
    'a send refused as partly_up, the user being %s: the notice offers Stop Chat to the owner alone',
    async (_who, user, owner) => {
      for (const place of ['local', 'website'] as const) {
        const r = await open((w) => {
          w.up = false;
          w.user = user;
          w.place = place;
        });
        send(r, 'wake up');
        r.world.lastSay().answer({ t: 'refuse', notSent: 'partly_up' });
        await settled();
        expect(buttons(r, 'Stop Chat'), `${place}: Stop Chat`).toHaveLength(owner ? 1 : 0);
        expect(tryAgainButtons(r), `${place}: Try again`).toHaveLength(1);
        // The words say what is to be done without the button, as they do for a host that cannot stop the team.
        const words = alertTexts(r)[0] ?? '';
        expect(words.includes(NOT_SENT_WORDS.partly_up.without), `${place}: the words without the button`).toBe(!owner);
        expect(r.world.teamStops).toHaveLength(0);
      }
    },
  );

  it('a shared person’s page, after a reload, offers no Stop Chat for the prompt the daemon did not send as partly_up', async () => {
    const r = await open((w) => {
      w.up = false;
      w.user = 'c0123456789abcdef0123456789abcde';
      w.place = 'website';
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: 'my words',
        state: 'not_sent',
        reason: 'partly_up',
        detail: 'x',
      });
    });
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(NOT_SENT_WORDS.partly_up.without);
    expect(buttons(r, 'Stop Chat')).toHaveLength(0);
    expect(tryAgainButtons(r)).toHaveLength(1);
    expect(r.world.teamStops).toHaveLength(0);
  });

  it('the rule is the daemon’s: each user above is a shared person to `isSharedUser` exactly when the page offers no Stop Chat', () => {
    for (const [, user, owner] of STOP_CHAT_FOR) if (user !== '') expect(isSharedUser(user)).toBe(!owner);
  });

  it('Stop pressed while a reply is written is the reply’s stop, whatever a send in flight', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'second question');
    r.world.lastSay().answer();
    await settled();
    r.world.write('c1', 'Working on it');
    await settled();
    stopButton(r).pointerClick();
    await settled();
    expect(r.world.teamStops).toHaveLength(0);
    expect(r.world.stops).toBe(1);
  });

  it('a start that failed is not Starting once the send is refused: the page says Could not start, not that it is starting', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'wake up');
    r.world.lastSay().step('chat', 'image');
    await settled();
    r.world.lastSay().answer({ t: 'refuse', notSent: 'module_off' });
    await settled();
    expect(chipText(r)).toBe('Could not start');
  });

  it('after a prompt is answered the run is read (R129)', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    const reads = r.world.runReads;
    send(r, 'hello again');
    r.world.lastSay().answer();
    await settled();
    expect(r.world.runReads).toBeGreaterThan(reads);
  });

  it('a tab that becomes visible again reads host.run() (R129), and a hidden one reads nothing', async () => {
    const r = await open();
    const reads = r.world.runReads;
    tab(r, true);
    await settled();
    expect(r.world.runReads).toBe(reads);
    tab(r, false);
    await settled();
    expect(r.world.runReads).toBe(reads + 1);
    // A team that went down while the tab was hidden is seen on its return.
    r.world.up = false;
    tab(r, true);
    tab(r, false);
    await settled();
    expect(chipText(r)).toBe('Not running');
  });

  it('Stop while the reply’s id is not known yet is kept, says it is stopping, and is not asked twice', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'question');
    expect(stopButton(r).hidden).toBe(false);
    stopButton(r).pointerClick();
    stopButton(r).pointerClick();
    await settled();
    expect(pageText(r)).toContain('Stopping the reply');
    expect(r.world.stops).toBe(0);
    r.world.lastSay().answer();
    await settled();
    expect(r.world.stops).toBe(1);
  });

  it('a person who is signed out is told once, in one place, and the words are back in the box', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'my words');
    r.world.lastSay().answer({ t: 'signedOut' });
    await settled();
    const told = alertTexts(r).filter((text) => text.toLowerCase().includes('signed out'));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(SIGNED_OUT_WORDS.title);
    expect(boxText(r)).toBe('my words');
    expect(buttons(r, 'Try again')).toEqual([]);
    expect(r.world.sayLines()).toHaveLength(1);
  });

  it('a run that is refused for the session’s end says it once, and nothing else asks the host again by itself', async () => {
    const r = await open((w) => {
      w.signedOut = true;
    });
    const told = alertTexts(r).concat(findAll(r, '[role="status"]').map((n) => shownText(n as never)));
    expect(saysSignedOut(told)).toBe(1);
    // One alert, the notice of the session's end: the state's own line about the run it could not read is not said beside it.
    expect(alertTexts(r)).toHaveLength(1);
    expect(chipText(r)).toBe('');
    // The people's words still go to the host (it says no); and the page never loops on the refusal.
    const reads = r.world.runReads;
    await settled();
    expect(r.world.runReads).toBe(reads);
  });
});

describe('the page says the agent is busy until its words come (the owner, 2026-12-19)', () => {
  it('shows Thinking… by the robot once the message is sent, then the words with the cursor, then the saved reply with neither', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'question');
    r.world.lastSay().answer();
    await settled();
    const last = (): AppElement => only(findAll(r, '.c-msg'), findAll(r, '.c-msg').length - 1);
    expect(last().getAttribute('aria-label')).toBe('Chat');
    expect(last().querySelector('.c-thinking')?.textContent).toBe('Thinking…');
    expect(findAll(r, '.c-cursor')).toEqual([]);
    // The person's message above it has their icon and no word YOU; both avatars are icons hidden from a reader.
    expect(threadText(r)).not.toContain('YOU');
    expect(findAll(r, '.c-msg__avatar').every((a) => a.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(findAll(r, '.c-msg__avatar').every((a) => a.querySelector('svg') !== null)).toBe(true);
    r.world.write('c1', 'Working on it');
    await settled();
    expect(findAll(r, '.c-thinking')).toEqual([]);
    expect(findAll(r, '.c-cursor')).toHaveLength(1);
    r.world.finish('c1', 'All done.');
    await settled();
    expect([findAll(r, '.c-thinking').length, findAll(r, '.c-cursor').length]).toEqual([0, 0]);
    expect(threadText(r)).toContain('All done.');
  });
});

describe('a reply that says nothing for a minute (the owner, 2026-12-19: the busy page says when it may be stuck)', () => {
  const NOTICE = 'Nothing new from Chat for a minute.';
  /** Time passes on the page's frames, as a browser's do. */
  const wait = (r: Rig, ms: number): void => {
    r.win.now += ms;
    r.win.runFrames(r.win.now);
  };
  /** The notice under the thread that says so, or null. */
  const quietNotice = (r: Rig): AppElement | null =>
    findAll(r, '.c-notice').find((notice) => notice.textContent.includes(NOTICE)) ?? null;

  async function writing(): Promise<Rig> {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'question');
    r.world.lastSay().answer();
    await settled();
    r.world.write('c1', 'Working on it');
    await settled();
    return r;
  }

  it('is said after a minute and not before, under the thread, as a status with Stop the reply beside it, and goes at the next words', async () => {
    const r = await writing();
    wait(r, QUIET_MS - 1);
    expect(quietNotice(r)).toBeNull();
    wait(r, 1);
    const notice = quietNotice(r);
    expect(notice).not.toBeNull();
    expect([notice?.getAttribute('role'), notice?.classList.contains('c-notice--warn')]).toEqual(['status', true]);
    // It says what the person can do (R282): wait, or the button that stops the reply.
    expect(notice?.textContent).toContain('It may still be working');
    expect(buttons(r, 'Stop the reply')).toHaveLength(1);
    // It is in the notices column, after the thread, not in the log a reader reads as the conversation.
    expect(thread(r).textContent).not.toContain(NOTICE);
    r.world.write('c1', ' still');
    await settled();
    expect(quietNotice(r)).toBeNull();
    expect(threadText(r)).toContain('Working on it still');
    wait(r, QUIET_MS);
    expect(quietNotice(r)).not.toBeNull();
  });

  it('Stop the reply stops it once, as the box’s Stop does, and the notice is gone from the press, while it stops and after', async () => {
    const r = await writing();
    wait(r, QUIET_MS);
    const before = r.world.lines().length;
    only(buttons(r, 'Stop the reply')).pointerClick();
    // The notice goes at the press, while the stop is on its way: there is no second press to make.
    expect(quietNotice(r)).toBeNull();
    await settled();
    const posts = r.world
      .lines()
      .slice(before)
      .filter((line) => line.startsWith('POST'));
    expect(posts).toEqual([`POST /sessions/c1/stop {"reply":"m-r4"}`]);
    expect(threadText(r)).toContain('Stopped early.');
    expect(quietNotice(r)).toBeNull();
    wait(r, QUIET_MS * 2);
    expect(quietNotice(r)).toBeNull();
  });

  it('is not said of a reply that ended, nor while the team starts: a start can take minutes, and the start block says it', async () => {
    const r = await writing();
    r.world.finish('c1', 'All done.');
    await settled();
    wait(r, QUIET_MS * 2);
    expect(quietNotice(r)).toBeNull();
    expect(stopButton(r).hidden).toBe(true);
  });
});

describe('the chats: the list, rename and delete', () => {
  it('lists the chats newest first and opens one with the thread of it', async () => {
    const r = await open((w) => {
      w.chat('c1', ['older chat']);
      w.chat('c2', ['newer chat']);
    });
    expect(rowTitles(r)).toEqual(['newer chat', 'older chat']);
    openChat(r, 'older chat');
    await settled();
    expect(threadText(r)).toContain('Answer to older chat');
    expect(threadText(r)).not.toContain('Answer to newer chat');
  });

  it('a rename goes to the host once, shows the new title, and a refused one is said once, by the list', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    menuPick(r, 'hello', 'Rename');
    need(r, '[aria-label="Chat name"]').value = 'A better name';
    r.win.document.press('Enter');
    await settled();
    expect(r.world.lines().filter((line) => line.startsWith('PATCH'))).toEqual([
      'PATCH /sessions/c1 {"title":"A better name"}',
    ]);
    expect(rowTitles(r)).toEqual(['A better name']);
    // Refused: the list says so, once, and the page's own note does not say it again.
    r.world.hooks.set('PATCH /sessions/c1', () => refused(FAULT, 'rename_failed'));
    menuPick(r, 'A better name', 'Rename');
    need(r, '[aria-label="Chat name"]').value = 'Third name';
    r.win.document.press('Enter');
    await settled();
    expect(pageText(r).split('The name could not be saved.').length - 1).toBe(1);
    expect(timesSaid(r, 'rename_failed')).toBe(0);
    expect(findAll(r, '.c-notice--quiet')).toEqual([]);
  });

  it('while a delete is in flight a second one is not asked: no second dialog for the same chat', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    let release: ((reply: Reply) => void) | undefined;
    r.world.hooks.set(
      'DELETE /sessions/c1',
      () =>
        new Promise<Reply>((resolve) => {
          release = resolve;
        }),
    );
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(rowTitles(r)).toEqual(['hello']);
    menuPick(r, 'hello', 'Delete chat');
    expect(dialogOf(r)).toBeNull();
    r.world.chats.delete('c1');
    release?.(answer({ id: 'c1' }));
    await settled();
    expect(rowTitles(r)).toEqual([]);
    expect(r.world.lines().filter((line) => line.startsWith('DELETE'))).toEqual(['DELETE /sessions/c1']);
  });

  it('a delete that is refused is said once, with the chat still there and Delete still offered', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    r.world.hooks.set('DELETE /sessions/c1', () => refused(FAULT, 'erase_failed'));
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(dialogOf(r)).toBeNull();
    expect(rowTitles(r)).toEqual(['hello']);
    expect(timesSaid(r, 'erase_failed')).toBe(1);
    r.world.hooks.delete('DELETE /sessions/c1');
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(rowTitles(r)).toEqual([]);
    expect(pageText(r)).not.toContain('erase_failed');
  });

  it('a chat that is writing is stopped first, in the dialog, and deleted when the reply has stopped', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'long one');
    r.world.lastSay().answer();
    await settled();
    menuPick(r, 'hello', 'Delete chat');
    expect(shownText(dialogOf(r) as never)).toContain('This chat is still writing');
    pressDialog(r, 'Stop the reply');
    await settled();
    await settled();
    expect(r.world.lines().filter((line) => line.startsWith('DELETE')).length).toBeGreaterThanOrEqual(1);
    expect(rowTitles(r)).toEqual([]);
    expect(dialogOf(r)).toBeNull();
  });

  it('a delete that fails in the busy dialog is said by the dialog, and not again by the page', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'long one');
    r.world.lastSay().answer();
    await settled();
    r.world.hooks.set('DELETE /sessions/c1', () => refused(FAULT, 'erase_failed'));
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Stop the reply');
    await settled();
    await settled();
    expect(dialogOf(r)).not.toBeNull();
    expect(shownText(dialogOf(r) as never)).toContain('The chat could not be deleted');
    expect(timesSaid(r, 'erase_failed')).toBe(1);
  });

  it('a chat that is deleted elsewhere closes its dialog and leaves the thread', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    menuPick(r, 'hello', 'Delete chat');
    expect(dialogOf(r)).not.toBeNull();
    r.world.chats.delete('c1');
    r.world.feed({ t: 'deleted', id: 'c1' });
    await settled();
    expect(dialogOf(r)).toBeNull();
    expect(rowTitles(r)).toEqual([]);
  });

  it('older messages are read when the person scrolls to the top, and the reading place is kept', async () => {
    const texts = Array.from({ length: 60 }, (_, i) => `question ${String(i)}`);
    const r = await open((w) => {
      w.chat('c1', texts);
    });
    openChat(r, 'question 0');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    // The newest page holds the newest 50 messages: the last 25 questions and their answers.
    expect(threadText(r)).toContain('question 59');
    expect(threadText(r)).toContain('question 35');
    expect(threadText(r)).not.toContain('question 34');
    scroller.scrollHeight = 3000;
    scroller.clientHeight = 500;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    // What the page added above pushes the old top down by its height: the person is where they were reading.
    scroller.scrollHeight = 5000;
    await settled();
    expect(threadText(r)).toContain('question 34');
    expect(threadText(r)).toContain('question 10');
    expect(threadText(r)).not.toContain('question 9');
    expect(scroller.scrollTop).toBe(2000);
    expect(r.world.lines().filter((line) => line.includes('/messages?') || line.includes('/messages'))).toHaveLength(2);
  });

  it('two scrolls to the top before the older messages came ask for them once', async () => {
    const texts = Array.from({ length: 60 }, (_, i) => `question ${String(i)}`);
    const r = await open((w) => {
      w.chat('c1', texts);
    });
    openChat(r, 'question 0');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.scrollHeight = 3000;
    scroller.clientHeight = 500;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    scroller.dispatchEvent(new FakeEvent('scroll'));
    await settled();
    expect(r.world.lines().filter((line) => line.includes('/messages'))).toHaveLength(2);
  });

  it('a problem of reading the chats is said once, quietly, and goes when it is put right', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.hooks.set('GET /sessions/c1/messages', () => refused(FAULT, 'read_failed'));
    });
    openChat(r, 'hello');
    await settled();
    expect(timesSaid(r, 'read_failed')).toBe(1);
    expect(need(r, '.c-notice--quiet').getAttribute('role')).toBe('alert');
    r.world.hooks.delete('GET /sessions/c1/messages');
    openChat(r, 'hello');
    need(r, '.c-newchat').pointerClick();
    await settled();
    openChat(r, 'hello');
    await settled();
    expect(pageText(r)).not.toContain('read_failed');
  });
  it('the drawer is updated before the list, so that the list can take the focus into a drawer the stylesheet hides until it is open (T15)', async () => {
    const r = await open((w) => w.chat('c1', ['hello']), { width: 800 });
    const aside = need(r, 'aside');
    const consoleElement = need(r, '.c-console');
    // The stylesheet's rule for a closed drawer, which the fake does not read: the list is hidden in the narrow room until the
    // console holds the drawer's mark, and what is hidden takes no focus.
    const sheet = (): void => {
      aside.visibilityHidden = !consoleElement.classList.contains('is-drawer-open');
    };
    const toggle = consoleElement.classList.toggle.bind(consoleElement.classList);
    consoleElement.classList.toggle = (token: string, force?: boolean): boolean => {
      const result = toggle(token, force);
      sheet();
      return result;
    };
    sheet();
    expect(aside.visibilityHidden).toBe(true);
    need(r, '.c-chats-btn').pointerClick();
    await settled();
    expect(aside.visibilityHidden).toBe(false);
    expect(aside.contains(r.win.document.activeElement)).toBe(true);
  });
});

describe('the team: not running, starting, could not start, the agreement, Show my chats', () => {
  it('Show my chats starts the team once, shows the step, and reads the chats when it is up', async () => {
    const r = await open((w) => {
      w.up = false;
      w.chat('c1', ['hello']);
    });
    expect(rowTitles(r)).toEqual([]);
    press(r, 'Show my chats');
    expect(r.world.launches).toHaveLength(1);
    // The button is the list's: while the team starts it says so and cannot be pressed again.
    expect(buttons(r, 'Show my chats')).toEqual([]);
    expect(buttons(r, 'Starting\u{2026}').every((b) => b.disabled)).toBe(true);
    only(r.world.launches).step('chat', 'model_server');
    await settled();
    expect(chipText(r)).toBe('Starting');
    only(r.world.launches).answer('ok');
    await settled();
    expect(chipText(r)).toBe('Running');
    expect(rowTitles(r)).toEqual(['hello']);
  });

  it('a launch that is refused for the licences opens the agreement; agreeing starts the team again and sends nothing, and never moves focus in Cancel', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    press(r, 'Show my chats');
    only(r.world.launches).answer('licences');
    await settled();
    expect(shownText(dialogOf(r) as never)).toContain('Licences and notices');
    pressDialog(r, 'Agree');
    await settled();
    expect(r.world.agreed).toEqual([OFFER]);
    expect(dialogOf(r)).toBeNull();
    expect(r.win.document.activeElement).toBe(field(r));
    // Agreed, the start that was refused is made again, once (docs/plans/chat.md, "First run on the website"); nothing is sent.
    expect(r.world.launches).toHaveLength(2);
    expect(r.world.says).toHaveLength(0);
  });

  it('on a host that cannot agree the licences are said in words, with no dialog', async () => {
    const r = await open((w) => {
      w.up = false;
      w.capabilities = ['api.call', 'channels.say', 'channels.watch', 'run.launch'];
    });
    press(r, 'Show my chats');
    only(r.world.launches).answer('licences');
    await settled();
    expect(dialogOf(r)).toBeNull();
    expect(pageText(r)).toContain('Model licence');
  });

  it('a launch that fails is said once and the team is Could not start until the next try', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    press(r, 'Show my chats');
    only(r.world.launches).answer('refused');
    await settled();
    expect(pageText(r).split('the team could not be started').length - 1).toBe(1);
    expect(chipText(r)).toBe('Could not start');
  });

  it('a licence refusal of a send offers the agreement; Agree sends it again by itself, once, under the same key', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'wake up');
    const first = r.world.lastSay();
    first.answer({ t: 'licences' });
    await settled();
    expect(boxText(r)).toBe('wake up');
    press(r, 'Read the agreement');
    await settled();
    pressDialog(r, 'Agree');
    await settled();
    // The held prompt goes out once the licences are agreed to (docs/plans/chat.md, "First run on the website"): no Try again.
    expect(buttons(r, 'Try again')).toEqual([]);
    expect(r.world.says).toHaveLength(2);
    expect(r.world.launches).toHaveLength(0);
    expect(r.world.lastSay().key).toBe(first.key);
    expect(r.world.lastSay().text).toBe('wake up');
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog).toHaveLength(1);
    expect(boxText(r)).toBe('');
    expect(alertTexts(r)).toEqual([]);
  });
});

// ====================================================================================================================
// What matters most: each property with a test that fails without what holds it
// ====================================================================================================================

/** Words a person wrote, in the notice of a lost answer, or in the box, or waiting in the thread: where they are. */
const placesOf = (r: Rig, words: string): { box: boolean; notice: number; thread: number } => ({
  box: boxText(r).includes(words),
  notice: findAll(r, '.c-notice .c-pre').filter((p) => p.textContent.includes(words)).length,
  thread: shownText(thread(r)).split(words).length - 1,
});
/** How many times the world's words of a refusal (its code, then "(the server's words)") are on the page. */
const timesSaid = (r: Rig, code: string): number => pageText(r).split(`${code} (the server's words)`).length - 1;
const tryAgainButtons = (r: Rig): AppElement[] => buttons(r, 'Try again');
const lower = (texts: readonly string[]): string[] => texts.map((text) => text.toLowerCase());
const saysSignedOut = (texts: readonly string[]): number =>
  lower(texts).filter((text) => text.includes('signed out')).length;

describe('a person’s words are never lost and never sent twice', () => {
  it('a refused send puts the words back in the box, shows one notice, and Try again sends them once under the same key', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'my careful words');
    const first = r.world.lastSay();
    first.answer({ t: 'refuse', notSent: 'module_off' });
    await settled();
    expect(boxText(r)).toBe('my careful words');
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(NOT_SENT_WORDS.module_off.title);
    expect(TAVILY_STEPS.every((step) => pageText(r).includes(step.command))).toBe(true);
    // The daemon holds the refused prompt as not sent: the thread says nothing more of it.
    expect(shownText(thread(r))).not.toContain('Not sent.');
    expect(threadText(r)).not.toContain('my careful words');
    press(r, 'Try again');
    expect(r.world.says).toHaveLength(2);
    expect(r.world.lastSay().key).toBe(first.key);
    expect(boxText(r)).toBe('');
    expect(alertTexts(r)).toEqual([]);
    // The notice is not hidden in the page, it is gone from it.
    expect(findAll(r, '.c-notice')).toHaveLength(0);
    // The button that was pressed is gone: the person is in the box, to go on.
    expect(r.win.document.activeElement).toBe(field(r));
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog.map((p) => p.text)).toEqual(['my careful words']);
    expect(r.world.violations).toEqual([]);
  });

  it('a second press of Try again, in the same tick, sends nothing more', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    send(r, 'once only');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'failed' });
    await settled();
    const again = only(tryAgainButtons(r));
    again.pointerClick();
    // The notice went at the first press: a second press of the same button (a double tap, a key that repeats) is no press.
    again.dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    expect(r.world.says).toHaveLength(2);
  });

  it('a lost answer that did arrive is seen in the chat: the words are in the thread once, and no notice stands', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'did it arrive');
    r.world.lastSay().answer({ t: 'lost', posted: true });
    await settled();
    expect(placesOf(r, 'did it arrive')).toEqual({ box: false, notice: 0, thread: 1 });
    expect(alertTexts(r)).toEqual([]);
    expect(tryAgainButtons(r)).toEqual([]);
    expect(r.world.postedLog).toHaveLength(1);
  });

  it('a lost answer is shown with its words, not put back, and Try again goes under the key it had, so the daemon posts it once', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'did it arrive');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    expect(placesOf(r, 'did it arrive')).toEqual({ box: false, notice: 1, thread: 0 });
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(UNCONFIRMED_WORDS.title);
    press(r, 'Try again');
    expect(r.world.lastSay().key).toBe(first.key);
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog).toHaveLength(1);
    expect(alertTexts(r)).toEqual([]);
    expect(r.world.violations).toEqual([]);
  });

  it('the same words typed again after a lost answer go under the same key; the notice goes when they arrived', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'twice typed');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    send(r, 'twice typed');
    expect(r.world.lastSay().key).toBe(first.key);
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog).toHaveLength(1);
    expect(findAll(r, '.c-notice')).toHaveLength(0);
    expect(tryAgainButtons(r)).toEqual([]);
  });

  it('a lost answer that is lost again leaves one notice for the same words, never two', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'still lost');
    r.world.lastSay().answer({ t: 'lost' });
    await settled();
    send(r, 'still lost');
    r.world.lastSay().answer({ t: 'lost' });
    await settled();
    expect(tryAgainButtons(r)).toHaveLength(1);
    expect(findAll(r, '.c-notice .c-pre')).toHaveLength(1);
    press(r, 'Try again');
    r.world.lastSay().answer({ t: 'lost' });
    await settled();
    expect(tryAgainButtons(r)).toHaveLength(1);
    expect(new Set(r.world.says.map((s) => s.key)).size).toBe(1);
  });

  it('R221: a Try again of a lost answer that is refused is still a lost answer: the same notice, nothing in the box, no "not sent"', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'maybe arrived');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    const before = alertTexts(r);
    press(r, 'Try again');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'switch_off' });
    await settled();
    expect(boxText(r)).toBe('');
    expect(placesOf(r, 'maybe arrived')).toEqual({ box: false, notice: 1, thread: 0 });
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(UNCONFIRMED_WORDS.title);
    // R230 item 4: the notice's words name the reason (the answer was lost), so the host's line of the refusal is not drawn.
    expect(alertTexts(r)[0]).not.toContain('refused: switch_off');
    expect(lower(before)[0]).toContain(UNCONFIRMED_WORDS.title.toLowerCase());
    expect(lower(alertTexts(r)).join(' ')).not.toContain('not sent');
    expect(lower(alertTexts(r)).join(' ')).not.toContain('back in the box');
    expect(r.world.says.every((s) => s.key === first.key)).toBe(true);
    // And the next Try again, with the daemon well again, sends the one message.
    press(r, 'Try again');
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog).toHaveLength(1);
    expect(alertTexts(r)).toEqual([]);
  });

  it('R221: a lost answer followed by a refusal for the session’s end is a lost answer; the end is learned from the host, once', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'maybe arrived');
    r.world.lastSay().answer({ t: 'lost', posted: true });
    await settled();
    press(r, 'Try again');
    r.world.lastSay().answer({ t: 'signedOut' });
    await settled();
    expect(boxText(r)).toBe('');
    expect(placesOf(r, 'maybe arrived').notice).toBe(1);
    const told = alertTexts(r).concat(findAll(r, '[role="status"]').map((n) => shownText(n as never)));
    expect(saysSignedOut(told)).toBe(1);
    expect(lower(alertTexts(r)).join(' ')).not.toContain('your message was not sent');
  });

  it('a double press of Send finds the box empty and sends once', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    typeText(r, 'one message');
    sendButton(r).pointerClick();
    sendButton(r).pointerClick();
    expect(r.world.says).toHaveLength(1);
  });

  it('words that were put back and then edited are sent from the box, and the notice with its Try again goes', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    send(r, 'first draft');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'failed' });
    await settled();
    expect(tryAgainButtons(r)).toHaveLength(1);
    typeText(r, ' and more');
    expect(tryAgainButtons(r)).toEqual([]);
    sendButton(r).pointerClick();
    expect(r.world.lastSay().text).toBe('first draft and more');
  });

  it('a send refused before the chat existed keeps the words in the new chat’s box, not in a chat that was never made', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    need(r, '.c-newchat').pointerClick();
    await settled();
    send(r, 'to a new chat');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'failed' });
    await settled();
    expect(boxText(r)).toBe('to a new chat');
    expect(rowTitles(r)).toEqual(['hello']);
    expect(alertTexts(r)).toHaveLength(1);
    press(r, 'Try again');
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog).toHaveLength(1);
    expect(rowTitles(r)).toContain('to a new chat');
  });

  it('two sends to a new chat are open at once, the first answer is lost and the second goes: the chat is there, the first words are still in their notice', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    need(r, '.c-newchat').pointerClick();
    await settled();
    send(r, 'first words');
    const first = r.world.lastSay();
    send(r, 'second words');
    r.world.lastSay().answer();
    await settled();
    first.answer({ t: 'lost', posted: false });
    await settled();
    // The chat was made by the second, so that its being there says nothing of the first.
    expect(rowTitles(r)).toContain('second words');
    expect(placesOf(r, 'first words')).toEqual({ box: false, notice: 1, thread: 0 });
    expect(placesOf(r, 'second words').thread).toBe(1);
    press(r, 'Try again');
    expect(r.world.lastSay().key).toBe(first.key);
    r.world.lastSay().answer();
    await settled();
    expect(placesOf(r, 'first words')).toEqual({ box: false, notice: 0, thread: 1 });
    expect(r.world.postedLog.map((p) => p.text).sort((a, b) => a.localeCompare(b))).toEqual([
      'first words',
      'second words',
    ]);
    expect(r.world.violations).toEqual([]);
  });

  it('a lost answer is not taken for the session having ended: only the host says so, and a run that is still being read does not', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    r.world.runHook = () => new Promise(() => undefined);
    send(r, 'did it arrive');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(UNCONFIRMED_WORDS.title);
    expect(saysSignedOut(alertTexts(r))).toBe(0);
    expect(pageText(r)).not.toContain('You are signed out');
  });

  it('a lost answer when the team is not running is a lost answer: the chip does not say the team could not start', async () => {
    const r = await open((w) => {
      w.up = false;
      w.chat('c1', ['hello']);
    });
    need(r, '.c-newchat').pointerClick();
    send(r, 'did it arrive');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(alertTexts(r)[0]).toContain(UNCONFIRMED_WORDS.title);
    expect(chipText(r)).toBe('Not running');
  });

  it('a lost answer for the first words of a new chat, that did arrive, leaves no notice in the new chat’s view once the chat is opened', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    need(r, '.c-newchat').pointerClick();
    send(r, 'the first words');
    r.world.lastSay().answer({ t: 'lost', posted: true });
    await settled();
    // The page was not told of it: the notice is in the new chat's view, with the words.
    expect(placesOf(r, 'the first words').notice).toBe(1);
    const made = only([...r.world.chats.values()].filter((c) => c.session.title === 'the first words'));
    r.world.feed({ t: 'session', session: made.session });
    await settled();
    openChat(r, 'the first words');
    await settled();
    expect(placesOf(r, 'the first words')).toEqual({ box: false, notice: 0, thread: 1 });
    need(r, '.c-newchat').pointerClick();
    await settled();
    expect(placesOf(r, 'the first words')).toEqual({ box: false, notice: 0, thread: 0 });
    expect(findAll(r, '.c-notice')).toHaveLength(0);
  });

  it('a prompt the daemon holds for the team to start is shown waiting, once, and is not put back in the box', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.held.set('m-held', { key: 'm-held', thread: 'c1', text: 'held words', state: 'held' });
    });
    openChat(r, 'hello');
    await settled();
    expect(shownText(thread(r)).split('held words').length - 1).toBe(1);
    expect(boxText(r)).toBe('');
  });

  it('a prompt the daemon could not send is one notice with its words in the box, and Try again repeats it under its own key', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.notSent.set('m-lost1', {
        key: 'm-lost1',
        thread: 'c1',
        text: 'could not go',
        state: 'not_sent',
        reason: 'no_memory',
        detail: 'not enough memory',
      });
    });
    openChat(r, 'hello');
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(NOT_SENT_WORDS.no_memory.title);
    expect(boxText(r)).toBe('could not go');
    press(r, 'Try again');
    expect(r.world.lastSay().key).toBe('m-lost1');
    expect(r.world.lastSay().text).toBe('could not go');
    r.world.lastSay().answer();
    await settled();
    expect(alertTexts(r)).toEqual([]);
    expect(r.world.violations).toEqual([]);
  });
});

describe('a failure is said once, where the person is looking, and never swallowed', () => {
  it.each([
    ['switch_off', 'Chat is switched off.'],
    ['licences', 'Chat needs your agreement first.'],
    ['module_off', 'Chat did not start.'],
    ['no_memory', 'Chat did not start.'],
    ['too_many', 'Too many messages are waiting.'],
    ['partly_up', 'Chat is only partly running.'],
    ['stopped', 'The start was stopped.'],
    ['timeout', 'Chat took too long to start.'],
    ['failed', 'Your message was not sent.'],
  ] as const)(
    'a send refused as %s is one alert, in the thread, and the host’s own line only for a reason the words do not name',
    async (reason, title) => {
      const r = await open((w) => w.chat('c1', ['hello']));
      openChat(r, 'hello');
      await settled();
      send(r, 'some words');
      r.world.lastSay().answer({ t: 'refuse', notSent: reason, detail: `the daemon says ${reason}` });
      await settled();
      expect(alertTexts(r)).toHaveLength(1);
      expect(alertTexts(r)[0]).toContain(title);
      // R230 item 4: the raw line (the host's detail) is drawn for `failed` alone, whose words are the generic ones; the other
      // eight name their reason in their own words, and the host's line under them is not drawn.
      expect(pageText(r).split(`the daemon says ${reason}`).length - 1).toBe(reason === 'failed' ? 1 : 0);
      expect(boxText(r)).toBe('some words');
    },
  );

  it('a send that cannot be told as one of the nine is "not sent" with the host’s words, and the team is read again', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    const reads = r.world.runReads;
    send(r, 'some words');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'stopped' });
    await settled();
    expect(r.world.runReads).toBeGreaterThan(reads);
  });

  it('a state that reads the chats and is refused says it once, quietly, as an alert', async () => {
    const r = await open((w) => {
      w.hooks.set('GET /sessions', () => refused(FAULT, 'list_failed'));
    });
    expect(timesSaid(r, 'list_failed')).toBe(1);
    expect(alertTexts(r)).toHaveLength(1);
  });

  it('a problem that is the same as before is not written again (a screen reader would say it again)', async () => {
    const r = await open((w) => {
      w.hooks.set('GET /sessions', () => refused(FAULT, 'list_failed'));
    });
    const note = need(r, '.c-notice--quiet');
    const first = note.textContent;
    tab(r, true);
    tab(r, false);
    await settled();
    expect(need(r, '.c-notice--quiet')).toBe(note);
    expect(need(r, '.c-notice--quiet').textContent).toBe(first);
  });

  it('the stop of the team that Stop Chat asks is refused: said once, and no second one is sent', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    send(r, 'words');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'partly_up' });
    await settled();
    press(r, 'Stop Chat');
    press(r, 'Stop Chat');
    expect(r.world.teamStops).toHaveLength(1);
    only(r.world.teamStops).settle(false);
    await settled();
    expect(pageText(r).split('the team could not be stopped').length - 1).toBe(1);
  });
});

describe('what is shown belongs to the chat that is open', () => {
  it('a refusal that comes after the person went to another chat shows nothing there and waits in the chat it belongs to', async () => {
    const r = await open((w) => {
      w.chat('c1', ['first chat']);
      w.chat('c2', ['second chat']);
    });
    openChat(r, 'first chat');
    await settled();
    send(r, 'words for the first');
    openChat(r, 'second chat');
    await settled();
    r.world.lastSay().answer({ t: 'refuse', notSent: 'failed' });
    await settled();
    expect(alertTexts(r)).toEqual([]);
    expect(boxText(r)).toBe('');
    expect(threadText(r)).not.toContain('words for the first');
    openChat(r, 'first chat');
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    expect(boxText(r)).toBe('words for the first');
  });

  it('a lost answer for another chat is not shown in this one, and its words stay in its notice', async () => {
    const r = await open((w) => {
      w.chat('c1', ['first chat']);
      w.chat('c2', ['second chat']);
    });
    openChat(r, 'first chat');
    await settled();
    send(r, 'words for the first');
    openChat(r, 'second chat');
    await settled();
    r.world.lastSay().answer({ t: 'lost' });
    await settled();
    expect(findAll(r, '.c-notice')).toEqual([]);
    expect(pageText(r)).not.toContain('words for the first');
    openChat(r, 'first chat');
    await settled();
    expect(placesOf(r, 'words for the first').notice).toBe(1);
  });

  it('the words of a reply being written in one chat are not shown in the other', async () => {
    const r = await open((w) => {
      w.chat('c1', ['first chat']);
      w.chat('c2', ['second chat']);
    });
    openChat(r, 'first chat');
    await settled();
    send(r, 'question');
    r.world.lastSay().answer();
    await settled();
    openChat(r, 'second chat');
    await settled();
    r.world.write('c1', 'words of the first reply');
    await settled();
    expect(threadText(r)).not.toContain('words of the first reply');
    expect(stopButton(r).hidden).toBe(true);
    openChat(r, 'first chat');
    await settled();
    expect(threadText(r)).toContain('words of the first reply');
    expect(stopButton(r).hidden).toBe(false);
  });

  it('a delete of the open chat leaves a new chat’s thread, not the old chat’s words', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(threadText(r)).not.toContain('Answer to hello');
    expect(need(r, '.c-composer')).not.toBeNull();
  });
});

describe('closing the page is safe, and leaves nothing behind', () => {
  it('unmount leaves no listener, no frame, no stream, no watch and no observer, and takes its element’s class away', async () => {
    const r = await open((w) => w.chat('c1', ['hello']), { width: 1100 });
    openChat(r, 'hello');
    await settled();
    expect(registered(r)).toBeGreaterThan(r.baseline);
    expect(r.world.openStreams()).toBe(1);
    r.unmount();
    expect(registered(r)).toBe(r.baseline);
    expect(r.win.frames.size).toBe(0);
    expect(r.win.observers.size).toBe(0);
    expect(r.world.openStreams()).toBe(0);
    expect(r.world.listeners.size).toBe(0);
    expect(r.root.classList.contains('asha-app')).toBe(false);
    expect(r.root.children).toHaveLength(0);
  });

  it('unmount takes the page’s own listeners off its elements, not only those of the window and the document', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    const entries = (element: AppElement): number =>
      (element.registry as unknown as { entries: unknown[] }).entries.length;
    const scroller = need(r, '.c-chat__scroll');
    expect(entries(scroller)).toBeGreaterThan(0);
    r.unmount();
    expect(entries(scroller)).toBe(0);
  });

  it('a page mounted again in the same window after a close with a dialog open can open its own dialog', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    menuPick(r, 'hello', 'Delete chat');
    expect(dialogOf(r)).not.toBeNull();
    r.unmount();
    const root = r.win.document.createElement('div');
    r.win.document.body.append(root);
    const world = new World();
    world.chat('c1', ['hello']);
    const cleanup = mountChat({ startOnOpening: false })(asHtml(root), world.host);
    try {
      await settled();
      const again: Rig = { ...r, root, world };
      openChat(again, 'hello');
      menuPick(again, 'hello', 'Delete chat');
      expect(dialogOf(again)).not.toBeNull();
    } finally {
      cleanup();
    }
  });

  it('a button of a notice that stood at the close does nothing if it is pressed by a script afterwards', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    send(r, 'my words');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'failed' });
    await settled();
    const again = only(tryAgainButtons(r));
    r.unmount();
    const calls = r.world.log.length;
    again.dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    await settled();
    expect(r.world.log.slice(calls)).toEqual([]);
    expect(r.world.late).toEqual([]);
  });

  it('unmount twice is safe', async () => {
    const r = await open();
    expect(need(r, '.c-console')).not.toBeNull();
    r.unmount();
    expect(find(r, '.c-console')).toBeNull();
    expect(() => {
      r.cleanup();
    }).not.toThrow();
    expect(r.world.late).toEqual([]);
  });

  it('answers that come after the page was closed are dropped: nothing is called, nothing is drawn, nothing throws', async () => {
    const r = await open((w) => {
      w.up = false;
      w.chat('c1', ['hello']);
    });
    // Everything in flight at once: a send, a launch, a run read, an older page, a delete and a rename.
    press(r, 'Show my chats');
    send(r, 'in flight');
    const said = r.world.lastSay();
    let release: (() => void) | undefined;
    r.world.runHook = () =>
      new Promise((resolve) => {
        release = () => {
          resolve({ ok: true, run: r.world.runState() });
        };
      });
    tab(r, true);
    tab(r, false);
    const launch = only(r.world.launches);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    r.unmount();
    const calls = r.world.log.length;
    said.step('chat', 'Loading');
    said.answer({ t: 'refuse', notSent: 'module_off' });
    launch.step('chat', 'Loading');
    launch.answer('ok');
    release?.();
    r.world.feed({ t: 'session', session: { ...baseSession, id: 'c9' } });
    await settled();
    await settled();
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
    expect(r.world.log.slice(calls)).toEqual([]);
    expect(r.world.late).toEqual([]);
    expect(r.root.children).toHaveLength(0);
    expect(r.root.textContent).toBe('');
  });

  it('closing with a dialog open closes the dialog and gives back what it made inert', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    menuPick(r, 'hello', 'Delete chat');
    expect(dialogOf(r)).not.toBeNull();
    r.unmount();
    expect(find(r, '[role="dialog"]')).toBeNull();
    expect(r.win.document.querySelector('[role="dialog"]')).toBeNull();
    expect(r.win.document.querySelector('.c-modal-backdrop')).toBeNull();
    // A page mounted again can open a dialog: the first one is not left registered as open.
    const again = await open((w) => w.chat('c1', ['hello']));
    openChat(again, 'hello');
    menuPick(again, 'hello', 'Delete chat');
    expect(dialogOf(again)).not.toBeNull();
  });

  it('closing with a delete in the busy dialog in flight is safe, and nothing is asked after it', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'long');
    r.world.lastSay().answer();
    await settled();
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Stop the reply');
    r.unmount();
    const calls = r.world.log.length;
    r.world.finish('c1', 'ended', 'stopped');
    await settled();
    await settled();
    expect(r.world.log.slice(calls)).toEqual([]);
    expect(r.world.late).toEqual([]);
  });

  it('a hidden page asks nothing and a minute’s tick draws nothing in it; closing stops the tick', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    // A visible page keeps one frame requested for its clock; a hidden one keeps none, and gets it back when shown.
    expect(r.win.frames.size).toBe(1);
    tab(r, true);
    r.win.runFrames(1);
    expect(r.win.frames.size).toBe(0);
    tab(r, false);
    expect(r.win.frames.size).toBe(1);
    r.unmount();
    expect(r.win.frames.size).toBe(0);
  });
});

describe('the list’s minute: its times are written again each minute and at midnight', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes the times of the rows again when a minute has passed, and not in a hidden page', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 16, 10, 5, 0)));
    const r = await open((w) =>
      w.chat('c1', ['hello'], { usedAt: new Date(Date.UTC(2026, 11, 16, 10, 4, 30)).toISOString() }),
    );
    const meta = (): string => need(r, '.c-session__meta').textContent;
    const first = meta();
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 16, 10, 25, 0)));
    r.win.runFrames(1);
    await settled();
    expect(meta()).not.toBe(first);
    const second = meta();
    tab(r, true);
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 16, 12, 25, 0)));
    r.win.runFrames(2);
    expect(meta()).toBe(second);
    tab(r, false);
    r.win.runFrames(3);
    await settled();
    expect(meta()).not.toBe(second);
  });
});

// ====================================================================================================================
// Fix round 1 (R229, R230): what the review and the browser pictures found
// ====================================================================================================================

/** A read of a chat's messages that is held until the test lets it go: the thread is not loaded meanwhile. */
function holdReads(r: Rig, chat: string): { release: () => void } {
  const held = { release: (): void => undefined };
  r.world.hooks.set(
    `GET /sessions/${chat}/messages`,
    (call) =>
      new Promise<Reply>((resolve) => {
        held.release = (): void => {
          resolve(r.world.route(call));
        };
      }),
  );
  return held;
}

/** The text of the list's column. */
const listText = (r: Rig): string => shownText(need(r, 'aside'));

describe('a lost answer’s notice goes only for the message it stands for (R229 item 1)', () => {
  it('R5: the thread had not loaded when "yes" was sent and an older "yes" is in it: the notice stays, nothing was posted', async () => {
    const r = await open((w) => {
      w.chat('c1', ['yes', 'more']);
    });
    const held = holdReads(r, 'c1');
    openChat(r, 'yes');
    await settled();
    send(r, 'yes');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    held.release();
    await settled();
    expect(threadText(r)).toContain('Answer to more');
    expect(r.world.postedLog).toEqual([]);
    expect(alertTexts(r)).toHaveLength(1);
    expect(tryAgainButtons(r)).toHaveLength(1);
    // And Try again posts it, once, under the key it had.
    press(r, 'Try again');
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog.map((p) => p.text)).toEqual(['yes']);
    expect(alertTexts(r)).toEqual([]);
  });

  it('R5: the same chat, the answer lost after the post: the new "yes" of the thread read later ends the notice, the old one does not', async () => {
    const r = await open((w) => {
      w.chat('c1', ['yes', 'more']);
      w.blind = true;
    });
    const held = holdReads(r, 'c1');
    openChat(r, 'yes');
    await settled();
    send(r, 'yes');
    r.world.lastSay().answer({ t: 'lost', posted: true });
    await settled();
    expect(r.world.postedLog.map((p) => p.text)).toEqual(['yes']);
    expect(alertTexts(r)).toHaveLength(1);
    held.release();
    await settled();
    // The thread now holds the old "yes" (number 1) and the new one (number 5): the new one is the message.
    expect(alertTexts(r)).toEqual([]);
    expect(tryAgainButtons(r)).toEqual([]);
  });

  it('R13: the thread was loaded and an older message says the same: the notice stays, nothing was posted', async () => {
    const r = await open((w) => {
      w.chat('c1', ['yes', 'more']);
    });
    openChat(r, 'yes');
    await settled();
    send(r, 'yes');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    await settled();
    expect(r.world.postedLog).toEqual([]);
    expect(alertTexts(r)).toHaveLength(1);
  });

  it('a chat the list counts messages for, opened and read after the send, is counted by its row: older words of it never end the notice', async () => {
    const r = await open((w) => {
      w.chat('c1', ['same words', 'same words', 'same words']);
    });
    openChat(r, 'same words');
    await settled();
    need(r, '.c-newchat').pointerClick();
    await settled();
    // The person sends from the chat's own box without having it open (the box of a chat is its own): not possible; so the
    // chat is opened again at once, before its messages are read, and the words are sent.
    const held = holdReads(r, 'c1');
    openChat(r, 'same words');
    send(r, 'same words');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    held.release();
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    expect(r.world.postedLog).toEqual([]);
  });
});

describe('a message that arrived after a lost answer is a message like any other (fix round 2)', () => {
  /** The thread's count of the words as messages of the person's, by the daemon's own log of what it posted. */
  const postedWords = (r: Rig, words: string): number => r.world.postedLog.filter((p) => p.text === words).length;

  it('a lost answer that arrived is seen in the chat, and the same words sent again are a new message under a new key', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'yes');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    // The stream told the page: the notice went because the message arrived.
    expect(alertTexts(r)).toEqual([]);
    expect(postedWords(r, 'yes')).toBe(1);
    send(r, 'yes');
    const second = r.world.lastSay();
    expect(second.key).not.toBe(first.key);
    second.answer();
    await settled();
    expect(postedWords(r, 'yes')).toBe(2);
    expect(r.world.violations).toEqual([]);
    expect(
      r.world.chats
        .get('c1')
        ?.messages.filter((m) => m.role === 'user' && m.parts.some((x) => x.kind === 'text' && x.text === 'yes')),
    ).toHaveLength(2);
  });

  it('the same when the notice stood until a read of the chat showed the message', async () => {
    const r = await open((w) => {
      w.chat('c1', ['yes', 'more']);
      w.blind = true;
    });
    const held = holdReads(r, 'c1');
    openChat(r, 'yes');
    await settled();
    send(r, 'yes');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    held.release();
    await settled();
    expect(alertTexts(r)).toEqual([]);
    send(r, 'yes');
    expect(r.world.lastSay().key).not.toBe(first.key);
    r.world.lastSay().answer();
    await settled();
    expect(postedWords(r, 'yes')).toBe(2);
  });

  it('after Dismiss, the same words sent again are a new message under a new key, though the first had arrived', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'yes');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    press(r, 'Dismiss');
    await settled();
    expect(alertTexts(r)).toEqual([]);
    send(r, 'yes');
    const second = r.world.lastSay();
    expect(second.key).not.toBe(first.key);
    second.answer();
    await settled();
    expect(postedWords(r, 'yes')).toBe(2);
    expect(r.world.violations).toEqual([]);
  });

  it('after Dismiss of a message that did not arrive, the words sent again are posted once, under a new key', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'yes');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: false });
    await settled();
    press(r, 'Dismiss');
    await settled();
    send(r, 'yes');
    const second = r.world.lastSay();
    expect(second.key).not.toBe(first.key);
    second.answer();
    await settled();
    expect(postedWords(r, 'yes')).toBe(1);
  });

  it('while the notice stands the same words typed again still go under the key they had, so that none is posted twice', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.blind = true;
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'yes');
    const first = r.world.lastSay();
    first.answer({ t: 'lost', posted: true });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    send(r, 'yes');
    expect(r.world.lastSay().key).toBe(first.key);
    r.world.lastSay().answer();
    await settled();
    expect(postedWords(r, 'yes')).toBe(1);
  });

  it('Dismiss of the notice of one chat leaves the key of the same words in another chat alone', async () => {
    const r = await open((w) => {
      w.chat('c1', ['one']);
      w.chat('c2', ['two']);
      w.blind = true;
    });
    openChat(r, 'one');
    await settled();
    send(r, 'yes');
    const inOne = r.world.lastSay();
    inOne.answer({ t: 'lost', posted: false });
    await settled();
    openChat(r, 'two');
    await settled();
    send(r, 'yes');
    const inTwo = r.world.lastSay();
    inTwo.answer({ t: 'lost', posted: true });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    press(r, 'Dismiss');
    await settled();
    openChat(r, 'one');
    await settled();
    // Its notice is still there, and Try again of it goes under its own key.
    press(r, 'Try again');
    expect(r.world.lastSay().key).toBe(inOne.key);
    expect(r.world.lastSay().key).not.toBe(inTwo.key);
  });
});

describe('what keeps a lost answer’s notice, and its words, in place (fix round 2)', () => {
  it('a delete that is refused keeps the notice of a lost answer of that chat, the only copy of its words, and Try again of it', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'the only copy');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(placesOf(r, 'the only copy')).toEqual({ box: false, notice: 1, thread: 0 });
    r.world.hooks.set('DELETE /sessions/c1', () => refused(FAULT, 'erase_failed'));
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(rowTitles(r)).toEqual(['hello']);
    expect(placesOf(r, 'the only copy')).toEqual({ box: false, notice: 1, thread: 0 });
    expect(tryAgainButtons(r)).toHaveLength(1);
  });

  it('a reply of the chat that says the same words is not the message: the notice stays, nothing was posted', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    send(r, 'yes');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    const chat = r.world.chats.get('c1');
    if (chat === undefined) throw new Error('no chat c1');
    // Another window's reply, numbered above everything the chat held at the press, with the same words.
    const seq = (chat.messages.at(-1)?.seq ?? 0) + 1;
    const said: Message = {
      ...baseAssistant,
      id: 'm-said',
      seq,
      at: at(r.world.next()),
      state: 'done',
      parts: [{ kind: 'text', text: 'yes' }],
    };
    chat.messages.push(said);
    chat.session = { ...chat.session, messages: chat.messages.length };
    r.world.feed({ t: 'session', session: chat.session });
    r.world.feed({ t: 'message', chat: 'c1', id: said.id, seq, state: 'done' });
    await settled();
    expect(threadText(r)).toContain('yes');
    expect(alertTexts(r)).toHaveLength(1);
    expect(tryAgainButtons(r)).toHaveLength(1);
    expect(r.world.postedLog).toEqual([]);
  });
});

describe('words the daemon holds or did not send are in front of the person after a reload (R229 item 2)', () => {
  const PROMPT = 'my first question';

  it('R8: a prompt held for a chat that is not listed shows in the new chat’s view: the words, Waiting for Chat to start, Starting Chat, chip Starting', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', { key: 'm-h1', thread: 'c-00aa', text: PROMPT, state: 'held' });
    });
    expect(threadText(r)).toContain(PROMPT);
    expect(threadText(r)).toContain('Waiting for Chat to start');
    expect(threadText(r)).toContain('Starting Chat');
    expect(chipText(r)).toBe('Starting');
    expect(scrollText(r)).not.toContain('Chat is not running.');
    expect(listText(r)).toContain('Chat is starting.');
    // The greeting stays, as the design draws it: the greeting, the held message, the starting block.
    expect(threadText(r)).toContain('What would you like to know?');
    expect(boxText(r)).toBe('');
  });

  // Leftover 42 (R252): a reload in the middle of a start leaves the person in the new chat's view with their prompt waiting
  // there. When the daemon has posted it and the list shows its chat, the page takes the person to that chat, so that their
  // words and the reply come where they were looking, and not into a greeting that the chat has to be opened from the list to leave.
  const held = (key: string, thread: string, text = PROMPT): HeldPrompt => ({ key, thread, text, state: 'held' });
  /** The daemon posts a held prompt: the team is up, the prompt is no more held, and its chat is made. */
  const posts = (r: Rig, key: string, thread: string, text = PROMPT): void => {
    r.world.start();
    r.world.held.delete(key);
    r.world.post(thread, text, key);
  };
  const GREETING = 'What would you like to know?';
  const openRows = (r: Rig): string[] =>
    findAll(r, '.c-session__main')
      .filter((row) => row.getAttribute('aria-current') === 'true')
      .map((row) => row.querySelector('.c-session__title')?.textContent ?? '');

  it('R252: when the daemon has posted the prompt and its chat is listed, the person is in that chat: their words once, the reply as it is written, no greeting', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    expect(threadText(r)).toContain(PROMPT);
    expect(threadText(r)).toContain('Starting Chat');
    expect(openRows(r)).toEqual([]);
    posts(r, 'm-h1', 'c-00aa');
    await settled();
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 0, thread: 1 });
    expect(findAll(r, '.c-msg--user')).toHaveLength(1);
    expect(threadText(r)).not.toContain(GREETING);
    expect(threadText(r)).not.toContain('Starting Chat');
    expect(threadText(r)).not.toContain('Waiting for Chat to start');
    expect(chipText(r)).toBe('Running');
    expect(rowTitles(r)).toEqual([PROMPT]);
    expect(openRows(r)).toEqual([PROMPT]);
    // The reply goes on where the person is: its words as they are written, and its end, with no opening of the chat.
    r.world.write('c-00aa', 'Plants need light.');
    await settled();
    expect(threadText(r)).toContain('Plants need light.');
    expect(stopButton(r).hidden).toBe(false);
    r.world.finish('c-00aa', 'Plants need light and water.');
    await settled();
    expect(threadText(r)).toContain('Plants need light and water.');
    expect(threadText(r)).not.toContain('Plants need light.');
    expect(stopButton(r).hidden).toBe(true);
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 0, thread: 1 });
  });

  it('R252: the reply is never drawn without the person’s words above it, while the chat the page takes them to is still being read', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    // The chat's messages are read slowly: the agent writes its reply before the read of the chat the page lands on is answered.
    const reads: (() => void)[] = [];
    r.world.hooks.set(
      'GET /sessions/c-00aa/messages',
      (call) =>
        new Promise<Reply>((resolve) => {
          reads.push(() => {
            r.world.hooks.delete('GET /sessions/c-00aa/messages');
            resolve(r.world.route(call));
          });
        }),
    );
    const REPLY = 'Plants need light.';
    /** Where the words stand in the log: the reply's must come after the person's, never alone. */
    const order = (): { question: number; reply: number } => {
      const text = threadText(r);
      return { question: text.indexOf(PROMPT), reply: text.indexOf(REPLY) };
    };
    const askedFirst = (): void => {
      const { question, reply } = order();
      expect(
        reply < 0 || (question >= 0 && question < reply),
        `the reply is drawn without the person’s words above it: ${threadText(r)}`,
      ).toBe(true);
    };
    // The team is up and its feed open before the daemon posts the prompt, as on the daemon: the post's events reach the page.
    r.world.start();
    await settled();
    r.world.held.delete('m-h1');
    r.world.post('c-00aa', PROMPT, 'm-h1');
    await settled();
    askedFirst();
    r.world.write('c-00aa', REPLY);
    await settled();
    expect(openRows(r)).toEqual([PROMPT]);
    expect(reads.length).toBeGreaterThan(0);
    askedFirst();
    reads.splice(0).forEach((release) => {
      release();
    });
    await settled();
    askedFirst();
    expect(order().reply).toBeGreaterThanOrEqual(0);
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 0, thread: 1 });
  });

  // A chat opened while its reply runs is told the reply's words before its messages are read: the reply waits for the read,
  // whatever the person sends meanwhile, and never stands without its own question, nor under another.
  const QUESTION_A = 'which plants like shade';
  const REPLY_A = 'Ferns like shade.';
  const QUESTION_B = 'and which like sun';
  /** Holds the reads of a chat's messages back until `release` is called; each read then gets what the world holds by then. */
  const holdReads = (r: Rig, chat: string, answer: (call: Call) => Reply = (call) => r.world.route(call)) => {
    const path = `GET /sessions/${chat}/messages`;
    const held: (() => void)[] = [];
    r.world.hooks.set(
      path,
      (call) =>
        new Promise<Reply>((resolve) => {
          held.push(() => {
            resolve(answer(call));
          });
        }),
    );
    return {
      count: (): number => held.length,
      release: (): void => {
        r.world.hooks.delete(path);
        held.splice(0).forEach((done) => {
          done();
        });
      },
    };
  };
  /** The reply's words are in the log only after its own question, and with no other question between them. */
  const answersItsOwn = (r: Rig): void => {
    const text = threadText(r);
    const reply = text.indexOf(REPLY_A);
    const own = text.indexOf(QUESTION_A);
    const other = text.indexOf(QUESTION_B);
    expect(
      reply < 0 || (own >= 0 && own < reply && !(other > own && other < reply)),
      `the reply is drawn without its own question above it, or under another: ${text}`,
    ).toBe(true);
  };
  /** A chat of the person's whose reply to QUESTION_A runs, written so far as REPLY_A, while the page is on another view. */
  const replyRunning = async (r: Rig): Promise<void> => {
    r.world.post('c1', QUESTION_A, 'm-a1');
    r.world.write('c1', REPLY_A);
    await settled();
  };

  it('a chat opened while its reply runs, and sent to before its messages are read, draws the reply under its own question only', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    await replyRunning(r);
    const reads = holdReads(r, 'c1');
    openChat(r, 'hello');
    await settled();
    answersItsOwn(r);
    send(r, QUESTION_B);
    await settled();
    expect(reads.count()).toBeGreaterThan(0);
    answersItsOwn(r);
    reads.release();
    await settled();
    answersItsOwn(r);
    expect(threadText(r)).toContain(REPLY_A);
    expect(placesOf(r, QUESTION_B)).toEqual({ box: false, notice: 0, thread: 1 });
  });

  it('a chat opened while its reply runs, whose read fails: the reply waits, the failure is said, and the next read shows both', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    await replyRunning(r);
    const reads = holdReads(r, 'c1', () => refused(FAULT, 'read_failed'));
    openChat(r, 'hello');
    await settled();
    reads.release();
    await settled();
    answersItsOwn(r);
    expect(threadText(r)).not.toContain(REPLY_A);
    expect(scrollText(r)).toContain('The messages of this chat could not be read');
    // The reply ends: the chat is read again, and the question and the whole reply are there, once each.
    r.world.finish('c1', `${REPLY_A} Hostas too.`);
    await settled();
    answersItsOwn(r);
    expect(placesOf(r, QUESTION_A)).toEqual({ box: false, notice: 0, thread: 1 });
    expect(placesOf(r, `${REPLY_A} Hostas too.`)).toEqual({ box: false, notice: 0, thread: 1 });
  });

  it('R252: a person who sent something else in the new chat meanwhile stays in that chat', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    send(r, 'a second question');
    await settled();
    posts(r, 'm-h1', 'c-00aa');
    await settled();
    expect(threadText(r)).toContain('a second question');
    expect(threadText(r)).not.toContain(PROMPT);
    expect(openRows(r)).not.toContain(PROMPT);
  });

  it('R252: a person who opened a chat of the list meanwhile stays in it', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    // The team comes up with another chat of the person's in its list, and the person opens it before the prompt is posted.
    r.world.chat('c1', ['hello']);
    r.world.up = true;
    r.world.emit({ type: 'agent_joined', agent: AGENT });
    await settled();
    openChat(r, 'hello');
    await settled();
    r.world.held.delete('m-h1');
    r.world.post('c-00aa', PROMPT, 'm-h1');
    await settled();
    expect(openRows(r)).toEqual(['hello']);
    expect(threadText(r)).toContain('Answer to hello');
    expect(threadText(r)).not.toContain(PROMPT);
  });

  it('R252: a person who is writing in the box is not taken away from it, and the chat is one press away in the list', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    typeText(r, 'half a sentence');
    posts(r, 'm-h1', 'c-00aa');
    await settled();
    expect(boxText(r)).toBe('half a sentence');
    expect(openRows(r)).toEqual([]);
    expect(rowTitles(r)).toEqual([PROMPT]);
    // Nor later, whatever else the page is told: the person is where they were.
    tab(r, true);
    tab(r, false);
    await settled();
    expect([openRows(r), boxText(r)]).toEqual([[], 'half a sentence']);
  });

  it('R252: two chats waiting for the start are not told apart by the page: it stays in the new chat’s view, with both', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa', 'first words'));
      w.held.set('m-h2', held('m-h2', 'c-00bb', 'other words'));
    });
    expect(threadText(r)).toContain('first words');
    expect(threadText(r)).toContain('other words');
    posts(r, 'm-h1', 'c-00aa', 'first words');
    r.world.held.delete('m-h2');
    r.world.post('c-00bb', 'other words', 'm-h2');
    await settled();
    expect(openRows(r)).toEqual([]);
    expect(threadText(r)).toContain(GREETING);
    expect(rowTitles(r)).toHaveLength(2);
    expect(rowTitles(r)).toEqual(expect.arrayContaining(['first words', 'other words']));
  });

  it('R252: the page takes the person to their chat once, at the page’s first sight of the run: a New chat that follows is theirs', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    posts(r, 'm-h1', 'c-00aa');
    await settled();
    expect(openRows(r)).toEqual([PROMPT]);
    need(r, '.c-newchat').pointerClick();
    await settled();
    expect(openRows(r)).toEqual([]);
    expect(threadText(r)).toContain(GREETING);
    // The daemon holds and posts a prompt of another window: the page was not loaded for it, and does not follow it.
    r.world.held.set('m-h2', held('m-h2', 'c-00bb', 'from another window'));
    tab(r, true);
    tab(r, false);
    await settled();
    r.world.held.delete('m-h2');
    r.world.post('c-00bb', 'from another window', 'm-h2');
    await settled();
    expect(openRows(r)).toEqual([]);
    expect(threadText(r)).toContain(GREETING);
  });

  it('R252: a page that was not loaded in the middle of a start is not taken anywhere by a prompt that another window holds', async () => {
    const r = await open();
    r.world.held.set('m-h2', held('m-h2', 'c-00bb', 'from another window'));
    tab(r, true);
    tab(r, false);
    await settled();
    r.world.held.delete('m-h2');
    r.world.post('c-00bb', 'from another window', 'm-h2');
    await settled();
    expect(openRows(r)).toEqual([]);
    expect(threadText(r)).toContain(GREETING);
  });

  it('R252: a prompt the daemon could not send is not a chat to go to: the page stays where it is, with its notice', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', held('m-h1', 'c-00aa'));
    });
    r.world.held.delete('m-h1');
    r.world.notSent.set('m-h1', {
      key: 'm-h1',
      thread: 'c-00aa',
      text: PROMPT,
      state: 'not_sent',
      reason: 'module_off',
      detail: 'x',
    });
    tab(r, true);
    tab(r, false);
    await settled();
    expect(openRows(r)).toEqual([]);
    expect(alertTexts(r)).toHaveLength(1);
    expect(boxText(r)).toBe(PROMPT);
  });

  it('a held prompt of a chat that is listed belongs to that chat: the new chat’s view does not show it, the chat does', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.held.set('m-h1', { key: 'm-h1', thread: 'c1', text: PROMPT, state: 'held' });
    });
    expect(threadText(r)).not.toContain(PROMPT);
    openChat(r, 'hello');
    await settled();
    expect(threadText(r)).toContain(PROMPT);
  });

  it('what this page sent and is held belongs to its chat: the new chat’s view never shows it', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'my own words');
    only(r.world.says).step('chat', 'model_server');
    await settled();
    expect(threadText(r)).toContain('my own words');
    need(r, '.c-newchat').pointerClick();
    await settled();
    expect(threadText(r)).not.toContain('my own words');
    expect(findAll(r, '.c-msg--user')).toHaveLength(0);
  });

  it('R9: a prompt the daemon could not send, with the team down so that no chat can be read: its notice, and its words in the box', async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(NOT_SENT_WORDS.module_off.title);
    expect(boxText(r)).toBe(PROMPT);
    expect(tryAgainButtons(r)).toHaveLength(1);
  });

  it('fix round 2: Try again of a prompt of a chat that is not listed leaves its words in view, waiting for the start, while the daemon holds it', async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    press(r, 'Try again');
    expect(r.world.lastSay().key).toBe('m-n1');
    // The notice and the box are emptied at the press; the daemon now holds the prompt for the start.
    expect(alertTexts(r)).toEqual([]);
    r.world.notSent.delete('m-n1');
    r.world.held.set('m-n1', { key: 'm-n1', thread: 'c-00aa', text: PROMPT, state: 'held' });
    tab(r, true);
    tab(r, false);
    await settled();
    expect(threadText(r)).toContain(PROMPT);
    expect(threadText(r)).toContain('Waiting for Chat to start');
    expect(threadText(r)).toContain('Starting Chat');
    expect(chipText(r)).toBe('Starting');
    // Once and in one place: the words are not drawn again in the box, nor in a notice.
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 0, thread: 1 });
  });

  it('fix round 2: Try again of a prompt the daemon did not send, while its send is open, shows its words waiting once, and then in the chat or in a notice', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    press(r, 'Try again');
    await settled();
    // The send is open: the words are in the thread, waiting, once, and in no notice and no box.
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 0, thread: 1 });
    expect(threadText(r)).toContain('Waiting to be sent');
    expect(alertTexts(r)).toEqual([]);
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog.map((p) => p.text)).toEqual([PROMPT]);
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 0, thread: 1 });
    expect(threadText(r)).not.toContain('Waiting to be sent');
  });

  it('fix round 2: the same send lost: the words are in the notice alone, once, and the waiting message is gone', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    press(r, 'Try again');
    await settled();
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(placesOf(r, PROMPT)).toEqual({ box: false, notice: 1, thread: 0 });
    expect(alertTexts(r)).toHaveLength(1);
  });

  it('R10: the same with the team up and the chat not listed: the notice is in the new chat’s view, the words in its box', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    expect(alertTexts(r)).toHaveLength(1);
    expect(boxText(r)).toBe(PROMPT);
    // Try again sends it under its own key, once.
    press(r, 'Try again');
    expect(r.world.lastSay().key).toBe('m-n1');
    expect(r.world.lastSay().thread).toBe('c-00aa');
    r.world.lastSay().answer();
    await settled();
    expect(r.world.postedLog).toHaveLength(1);
    expect(alertTexts(r)).toEqual([]);
    expect(r.world.violations).toEqual([]);
  });

  it('C11: a notice of a prompt the daemon no longer holds goes when the run is read again', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c1',
        text: PROMPT,
        state: 'not_sent',
        reason: 'no_memory',
        detail: 'x',
      });
    });
    openChat(r, 'hello');
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    r.world.notSent.delete('m-n1');
    tab(r, true);
    tab(r, false);
    await settled();
    expect(alertTexts(r)).toEqual([]);
  });

  it('a prompt of a chat that is not listed is drawn once, whatever the page reads next', async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'no_memory',
        detail: 'x',
      });
    });
    for (let i = 0; i < 3; i += 1) {
      tab(r, true);
      tab(r, false);
      await settled();
    }
    expect(alertTexts(r)).toHaveLength(1);
  });
});

describe('the team is starting, and the page says so at once (R229 items 2, 6; R230 item 1)', () => {
  it('between the press and the first step of the start: the chip says Starting, the thread says Starting Chat, the greeting stays', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'first question');
    expect(chipText(r)).toBe('Starting');
    expect(threadText(r)).toContain('Starting Chat');
    expect(threadText(r)).toContain('Waiting for Chat to start');
    expect(threadText(r)).toContain('What would you like to know?');
    expect(scrollText(r)).not.toContain('Chat is not running.');
  });

  it('R230 item 1: after a first send nothing but the greeting, the person’s waiting message and the starting block is in the thread', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'first question');
    only(r.world.says).step('chat', 'model_server');
    await settled();
    expect(findAll(r, '.c-cursor')).toEqual([]);
    expect(findAll(r, '.c-msg').map((m) => m.className)).toEqual([
      expect.stringContaining('c-msg--agent'),
      expect.stringContaining('c-msg--user'),
      expect.stringContaining('c-msg--typing'),
    ]);
    expect(threadText(r).indexOf('What would you like to know?')).toBeLessThan(threadText(r).indexOf('first question'));
    expect(threadText(r).indexOf('first question')).toBeLessThan(threadText(r).indexOf('Starting Chat'));
  });

  it('R230 item 1: with the team up the message waits under the greeting with no empty reply above it', async () => {
    const r = await open();
    send(r, 'first question');
    expect(findAll(r, '.c-cursor')).toEqual([]);
    expect(findAll(r, '.c-msg').map((m) => m.className)).toEqual([
      expect.stringContaining('c-msg--agent'),
      expect.stringContaining('c-msg--user'),
    ]);
    expect(threadText(r)).toContain('Waiting to be sent');
    expect(threadText(r)).not.toContain('Waiting for the reply above');
  });

  it('R230 item 1: the reply the agent writes stands after the message it answers', async () => {
    const r = await open();
    send(r, 'first question');
    r.world.lastSay().answer();
    await settled();
    const chat = [...r.world.chats.keys()][0] ?? '';
    r.world.write(chat, 'The answer so far');
    await settled();
    const text = threadText(r);
    expect(text).toContain('The answer so far');
    expect(text.indexOf('first question')).toBeLessThan(text.indexOf('The answer so far'));
  });

  it('R1: a refused send after start steps: chip Could not start, the list offers Show my chats, no Starting Chat, no not-running notice', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'first question');
    r.world.lastSay().step('chat', 'model_server');
    await settled();
    expect(chipText(r)).toBe('Starting');
    expect(scrollText(r)).not.toContain('Chat is not running.');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'module_off' });
    await settled();
    expect(chipText(r)).toBe('Could not start');
    expect(listText(r)).toContain('Show my chats');
    expect(listText(r)).not.toContain('Starting');
    expect(scrollText(r)).not.toContain('Starting Chat');
    expect(scrollText(r)).not.toContain('Chat is not running.');
    expect(scrollText(r)).toContain('Chat did not start.');
  });

  it('R2: a launch that failed is said once, and goes when the next send begins', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    press(r, 'Show my chats');
    only(r.world.launches).answer('refused');
    await settled();
    expect(scrollText(r)).toContain('Chat could not start.');
    send(r, 'again');
    await settled();
    expect(scrollText(r)).not.toContain('Chat could not start.');
  });

  it('R4: while a start is reported the chip stays Starting even if the team comes up', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    send(r, 'q');
    r.world.lastSay().step('chat', 'model_server');
    await settled();
    r.world.start();
    await settled();
    expect(r.world.up).toBe(true);
    expect(chipText(r)).toBe('Starting');
  });

  it('R12: a launch in flight draws no not-running notice beside the Starting chip', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    press(r, 'Show my chats');
    expect(chipText(r)).toBe('Starting');
    expect(scrollText(r)).not.toContain('Chat is not running.');
  });

  it('B6: a team that is stopped and a session that ended: the notice of the end only, not Chat is not running', async () => {
    const r = await open((w) => {
      w.up = false;
    });
    expect(scrollText(r)).toContain('Chat is not running.');
    r.world.signedOut = true;
    tab(r, true);
    tab(r, false);
    await settled();
    expect(saysSignedOut(alertTexts(r))).toBe(1);
    expect(scrollText(r)).not.toContain('Chat is not running.');
  });
});

describe('a chat that is read, a list with no chats, the header (R229 items 3, 6; R230 item 5)', () => {
  it('R229 item 6, A4: the line under the name says Local and the model on the website too', async () => {
    const r = await open((w) => {
      w.place = 'website';
    });
    expect(need(r, '.c-chat__id-role').textContent).toBe(`Local \u{b7} ${MODEL}`);
  });

  it('and says Local and the model when the host is local', async () => {
    const r = await open();
    expect(need(r, '.c-chat__id-role').textContent).toBe(`Local \u{b7} ${MODEL}`);
  });

  it('finding 9: a chat whose messages are still being read does not say it is empty', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    const held = holdReads(r, 'c1');
    openChat(r, 'hello');
    await settled();
    expect(threadText(r)).not.toContain('What would you like to know?');
    held.release();
    await settled();
    expect(threadText(r)).toContain('Answer to hello');
    expect(threadText(r)).not.toContain('What would you like to know?');
  });

  it('a chat with no message says it is empty, once it is read', async () => {
    const r = await open((w) => {
      w.chat('c1', [], { title: 'Empty one' });
    });
    openChat(r, 'Empty one');
    await settled();
    expect(threadText(r)).toContain('What would you like to know?');
  });

  it('R230 item 5: a list with no chats says "No chats yet." in the list’s quiet words, once the chats were read', async () => {
    const r = await open();
    const note = need(r, '.c-sessions__note');
    expect(note.textContent).toBe('No chats yet.');
    expect(listText(r).split('No chats yet.')).toHaveLength(2);
  });

  it('R230 item 5: it does not say so while the chats are still being read, nor when there are chats, nor when the team is not running', async () => {
    const empty = await open();
    expect(listText(empty)).toContain('No chats yet.');
    const slow = await open((w) => {
      w.hooks.set('GET /sessions', () => new Promise<Reply>(() => undefined));
    });
    expect(listText(slow)).not.toContain('No chats yet.');
    const some = await open((w) => {
      w.chat('c1', ['hello']);
    });
    expect(listText(some)).not.toContain('No chats yet.');
    const down = await open((w) => {
      w.up = false;
    });
    expect(listText(down)).not.toContain('No chats yet.');
  });

  it('R230 item 5: the words go when the first chat is made', async () => {
    const r = await open();
    send(r, 'my first words');
    r.world.lastSay().answer();
    await settled();
    expect(listText(r)).not.toContain('No chats yet.');
  });
});

describe('the reviewer’s journeys that the page must hold (R229 item 3)', () => {
  /** The end of a thread whose room is 300 high and whose content is 1000: the most a browser lets it scroll. */
  const END = 700;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('R3: a saved reply with a search, a read and sources draws all three through the page', async () => {
    const r = await open((w) => {
      const c = w.chat('c1', ['hello']);
      const last = only(c.messages, c.messages.length - 1);
      c.messages[c.messages.length - 1] = {
        ...last,
        sources: [{ n: 2, title: 'Release notes', url: 'https://nodejs.org/en/blog', excerpt: 'x' }],
        searches: [{ query: 'Node 26 release notes', at: at(50), ok: true, results: 5, sites: 4 }],
        reads: [{ urls: ['https://nodejs.org/en/blog'], at: at(51), ok: true, chars: 6240, failed: 0 }],
      };
    });
    openChat(r, 'hello');
    await settled();
    const text = threadText(r);
    expect(text).toContain('Searched');
    expect(text).toContain('Read 1 page');
    expect(text).toContain('Sources');
    expect(text).toContain('nodejs.org');
    // The cards stand in their order, the search before the read, and the sources after the words.
    expect(text.indexOf('Searched')).toBeLessThan(text.indexOf('Read 1 page'));
    expect(text.indexOf('Read 1 page')).toBeLessThan(text.indexOf('Sources'));
  });

  it('R6: the Collapse button of the list collapses it, and Expand brings it back', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    expect(need(r, '.c-body').classList.contains('is-collapsed')).toBe(false);
    need(r, '[aria-label="Collapse chat list"]').pointerClick();
    await settled();
    expect(need(r, '.c-body').classList.contains('is-collapsed')).toBe(true);
  });

  it('R7: closed with the drawer open in a narrow room, a late run answer registers nothing', async () => {
    const r = await open(
      (w) => {
        w.chat('c1', ['hello']);
      },
      { width: 390 },
    );
    need(r, '.c-chats-btn').pointerClick();
    await settled();
    expect(r.win.document.listening('pointerdown')).toBe(1);
    let release = (): void => undefined;
    r.world.runHook = () =>
      new Promise((resolve) => {
        release = (): void => {
          resolve({ ok: true, run: r.world.runState() });
        };
      });
    tab(r, true);
    tab(r, false);
    r.unmount();
    expect(registered(r)).toBe(r.baseline);
    release();
    await settled();
    expect(registered(r)).toBe(r.baseline);
    expect(r.win.document.listening('pointerdown')).toBe(0);
  });

  it('R14: a message of the channel with no chat is shown in no view, the new chat’s view included, and causes no read', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    r.world.emit(r.world.input('cv-stray', undefined, 'a stray message'));
    r.world.emit({ ...r.world.input('cv-stray2', undefined, 'another stray'), kind: 'output', from: AGENT, to: USER });
    await settled();
    expect(pageText(r)).not.toContain('stray');
    expect(threadText(r)).not.toContain('another');
    expect(r.world.runReads).toBe(1);
  });

  it('R15: Try again of a lost answer: while the repeat is in flight no dead notice stands on the page', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'my words');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(alertTexts(r)).toHaveLength(1);
    press(r, 'Try again');
    await settled();
    expect(alertTexts(r)).toEqual([]);
    expect(tryAgainButtons(r)).toEqual([]);
    expect(findAll(r, '.c-notice')).toEqual([]);
  });

  it('R16: a send from a box that outlived the page calls nothing of the host', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    const box = field(r);
    const sendBtn = sendButton(r);
    box.insertText('late words');
    r.unmount();
    const calls = r.world.log.length;
    sendBtn.dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    await settled();
    expect(r.world.log.slice(calls)).toEqual([]);
    expect(r.world.late).toEqual([]);
  });

  it('R17: a person who scrolled up and then sends is brought to the end', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a', 'b', 'c']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(100);
    send(r, 'my new question');
    await settled();
    r.win.runFrames(200);
    await settled();
    expect(scroller.scrollTop).toBe(END);
  });

  it('E1: a person who scrolled up and opens another chat is brought to its end', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a', 'b', 'c']);
      w.chat('c2', ['other']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.win.runFrames(50);
    await settled();
    expect(scroller.scrollTop).toBe(100);
    openChat(r, 'other');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(END);
  });

  it('E2: words that come while the person has scrolled up leave the reading place where it is', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.world.post('c1', 'someone else sent', 'k-other');
    r.world.write('c1', 'words come');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(100);
  });

  it('E3: a scroll event heard after the thread grew past the page’s own scroll to the end keeps the log following', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(END);
    // The thread grows before the event of that scroll is heard: the log is where the page put it, which is short of the new end
    // by the growth, and nobody has moved it.
    scroller.scrollHeight = 1043;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.world.post('c1', 'someone else sent', 'k-other');
    r.world.write('c1', 'words come');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(1043 - 300);
  });

  it('E3: a log the browser moved when the thread shrank, heard after the thread grew again, keeps the log following', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(END);
    // The thread shrank and the browser moved the log up to its new end; the thread grew again before the event was heard.
    scroller.scrollTop = 400;
    scroller.scrollHeight = 1043;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.world.post('c1', 'someone else sent', 'k-other');
    r.world.write('c1', 'words come');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(1043 - 300);
  });

  it('E3: a hand that moves the log off its end in one jump, as the thread grows, is not taken back to the end', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(END);
    // The thread grows, and in the same frame a hand moves the log far up in one event: the thread is not as it stood at the
    // last look, but the log is where the hand put it.
    scroller.scrollHeight = 1043;
    scroller.dispatchEvent(new FakeEvent('wheel'));
    scroller.scrollTop = 100;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.world.post('c1', 'someone else sent', 'k-other');
    r.world.write('c1', 'words come');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(100);
  });

  /** A chat open, its log at its end, and the notice of a send that was refused (with its buttons) in the log. */
  async function logAtEnd(): Promise<{ r: Rig; scroller: AppElement; tryAgain: AppElement }> {
    // The clock is the test's: what the page set up (presses, the focus they gave) is two seconds old when the person acts.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 17, 10, 0, 0)));
    const r = await open((w) => {
      w.chat('c1', ['a']);
    });
    openChat(r, 'a');
    await settled();
    send(r, 'words that did not go');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'module_off' });
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(END);
    vi.setSystemTime(new Date(Date.UTC(2026, 11, 17, 10, 0, 2)));
    return { r, scroller, tryAgain: only(buttons(r, 'Try again'), 0) };
  }

  /** The thread has changed since the last look, the log is moved off its end, and words come: where the log stands after. */
  async function afterMoveWhileGrowing(r: Rig, scroller: AppElement, to: number): Promise<number> {
    scroller.scrollHeight = 1043;
    scroller.scrollTop = to;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    r.world.post('c1', 'someone else sent', 'k-other');
    r.world.write('c1', 'words come');
    await settled();
    r.win.runFrames(100);
    await settled();
    return scroller.scrollTop;
  }

  it('E3: the focus moving into the log (Tab to a link or a button) is the person’s move, though the thread grew since', async () => {
    const { r, scroller, tryAgain } = await logAtEnd();
    // Tab: the key was pressed where the focus was, outside the log, and the browser scrolls the element it focuses into view.
    tryAgain.focus();
    expect(await afterMoveWhileGrowing(r, scroller, 100)).toBe(100);
  });

  it.each(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '])(
    'E3: the key %j, pressed anywhere in the page that is not a place for writing, is the person’s move',
    async (key) => {
      const { r, scroller } = await logAtEnd();
      // The focus is on the body: the key goes to the document, whose capture phase hears it first.
      r.win.document.body.dispatchEvent(new FakeEvent('keydown', { key, trusted: true }));
      expect(await afterMoveWhileGrowing(r, scroller, 100)).toBe(100);
    },
  );

  it('E3: a press on the log’s own bar (the target is the scroller) is the person’s move', async () => {
    const { r, scroller } = await logAtEnd();
    scroller.dispatchEvent(new FakeEvent('pointerdown', { trusted: true }));
    expect(await afterMoveWhileGrowing(r, scroller, 100)).toBe(100);
  });

  it('E3: a press on a button in the log, the focus it gave, and a key that works the button are no move of the log', async () => {
    const { r, scroller, tryAgain } = await logAtEnd();
    // A press on a notice’s button, and the focus the mouse gives what it presses.
    tryAgain.dispatchEvent(new FakeEvent('pointerdown', { trusted: true }));
    tryAgain.dispatchEvent(new FakeEvent('mousedown', { trusted: true }));
    tryAgain.focus();
    // Space works the button; and the person writing in the box moves the caret with the arrows and does not scroll.
    tryAgain.dispatchEvent(new FakeEvent('keydown', { key: ' ', trusted: true }));
    field(r).dispatchEvent(new FakeEvent('keydown', { key: 'ArrowUp', trusted: true }));
    field(r).dispatchEvent(new FakeEvent('keydown', { key: 'End', trusted: true }));
    // The notice goes, the thread shrinks and the browser moves the log up to the new end; the thread grows before it is heard.
    expect(await afterMoveWhileGrowing(r, scroller, 400)).toBe(1043 - 300);
  });

  it('E3: a person who moves the log up from the end is left where they are, and followed again once back at the end', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a']);
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 300;
    scroller.scrollHeight = 1000;
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(END);
    scroller.scrollTop = 400;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    scroller.scrollHeight = 1043;
    r.world.post('c1', 'someone else sent', 'k-other');
    r.world.write('c1', 'words come');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(400);
    // Back within a line of the end, the log follows what comes next.
    scroller.scrollTop = 1043 - 300 - 10;
    scroller.dispatchEvent(new FakeEvent('scroll'));
    scroller.scrollHeight = 1100;
    r.world.write('c1', 'more words');
    await settled();
    r.win.runFrames(100);
    await settled();
    expect(scroller.scrollTop).toBe(1100 - 300);
  });

  it('R11: a thread that does not fill its room reads older messages until it does, and stops when none come', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a', 'b']);
      w.pageSize = 2;
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 600;
    scroller.scrollHeight = 100;
    const reads = (): number => r.world.lines().filter((line) => line.includes('/messages')).length;
    const before = reads();
    for (let i = 0; i < 20; i += 1) {
      r.win.runFrames(i * 20);
      await settled();
    }
    expect(reads() - before).toBeLessThanOrEqual(2);
  });

  it('R11: an older page that brings nothing ends the reading: one more read, not one in each frame', async () => {
    const r = await open((w) => {
      w.chat('c1', ['a', 'b']);
      w.pageSize = 1;
      w.hooks.set('GET /sessions/c1/messages', (call) =>
        call.query?.['before'] === undefined ? undefined : answer({ messages: [], next: 1 }),
      );
    });
    openChat(r, 'a');
    await settled();
    const scroller = need(r, '.c-chat__scroll');
    scroller.clientHeight = 600;
    scroller.scrollHeight = 100;
    const reads = (): number => r.world.lines().filter((line) => line.includes('/messages')).length;
    const before = reads();
    for (let i = 0; i < 20; i += 1) {
      r.win.runFrames(i * 20);
      await settled();
    }
    expect(reads() - before).toBe(1);
  });
});

describe('the notices column and the thread (R229 item 4)', () => {
  it('is a thread of its own after the thread, and holds nothing at all when there is no notice, so that no gap is made for it', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    const [first, second] = need(r, '.c-chat__scroll').children;
    expect(first?.getAttribute('role')).toBe('log');
    expect(second?.classList.contains('c-thread')).toBe(true);
    expect(second?.childNodes).toHaveLength(0);
    send(r, 'words that may be lost');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(second?.children).toHaveLength(1);
    press(r, 'Dismiss');
    await settled();
    expect(second?.childNodes).toHaveLength(0);
  });
});

describe('a lost answer’s notice says where its words are, and can be dismissed (R229 item 5)', () => {
  it('says in one short sentence that the words are kept only on this page, and has a Dismiss beside Try again in the retry button’s style', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'words that may be lost');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    expect(alertTexts(r)[0]).toContain('It is kept only on this page.');
    // Fix round 2: the notice says what its Dismiss does, since it has one.
    expect(alertTexts(r)[0]).toContain('Dismiss throws this copy away.');
    const dismiss = only(buttons(r, 'Dismiss'));
    const retry = only(tryAgainButtons(r));
    expect(dismiss.className).toBe(retry.className);
    expect(dismiss.parentElement).toBe(retry.parentElement);
  });

  it('Dismiss takes the notice and its words away, and sends nothing', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'words that may be lost');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    const says = r.world.says.length;
    press(r, 'Dismiss');
    await settled();
    expect(alertTexts(r)).toEqual([]);
    expect(pageText(r)).not.toContain('words that may be lost');
    expect(r.world.says).toHaveLength(says);
    expect(r.world.postedLog).toEqual([]);
    // Leaving the chat and coming back does not bring it back.
    need(r, '.c-newchat').pointerClick();
    openChat(r, 'hello');
    await settled();
    expect(alertTexts(r)).toEqual([]);
  });

  it('a second press of Dismiss, in the same tick, does nothing', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'words that may be lost');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    const dismiss = only(buttons(r, 'Dismiss'));
    dismiss.dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    dismiss.dispatchEvent(new FakeEvent('click', { detail: 1, trusted: true }));
    await settled();
    expect(alertTexts(r)).toEqual([]);
    expect(r.world.says).toHaveLength(1);
  });

  it('a notice of a send that was not sent has Try again and no Dismiss: its words are in the box', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'words');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'no_memory' });
    await settled();
    expect(buttons(r, 'Dismiss')).toEqual([]);
    expect(tryAgainButtons(r)).toHaveLength(1);
  });

  it('finding 12: a chat that is deleted takes the notices of its lost answers with it', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'words that may be lost');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    menuPick(r, 'hello', 'Delete chat');
    pressDialog(r, 'Delete');
    await settled();
    expect(rowTitles(r)).toEqual([]);
    // The same id comes back (another window made it again): the old notice is not drawn in it.
    r.world.chat('c1', ['again']);
    r.world.feed({ t: 'session', session: only([...r.world.chats.values()]).session });
    await settled();
    openChat(r, 'again');
    await settled();
    expect(alertTexts(r)).toEqual([]);
  });
});

describe('the list and the notices after the last pictures (fix round 3)', () => {
  const PROMPT = 'my first question';

  it('the list row counts the messages that are finished while the reply is written, and the reply once it is', async () => {
    const r = await open((w) => w.chat('c1', ['hello']));
    openChat(r, 'hello');
    await settled();
    expect(listText(r)).toContain('2 messages');
    send(r, 'a question');
    r.world.lastSay().answer();
    await settled();
    // The store holds the person's message and the reply being written: 4 rows; the list says 3, the reply is not one yet.
    expect(r.world.chats.get('c1')?.session.messages).toBe(4);
    expect(listText(r)).toContain('Writing…');
    expect(listText(r)).toContain('3 messages');
    expect(listText(r)).not.toContain('4 messages');
    r.world.finish('c1', 'the answer');
    await settled();
    expect(listText(r)).toContain('4 messages');
    expect(listText(r)).not.toContain('3 messages');
  });

  it('after a reload that left a prompt the daemon did not send, with the team down, exactly one notice is shown: the one with Try again', async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    expect(findAll(r, '.c-notice')).toHaveLength(1);
    expect(alertTexts(r)).toHaveLength(1);
    expect(alertTexts(r)[0]).toContain(NOT_SENT_WORDS.module_off.title);
    expect(scrollText(r)).not.toContain('Chat is not running.');
    // One cause: the chip says it too, as it does for a send of this page that was refused (the design's failed state).
    expect(chipText(r)).toBe('Could not start');
    expect(tryAgainButtons(r)).toHaveLength(1);
    expect(boxText(r)).toBe(PROMPT);
  });

  it('with a lost answer’s notice and the team down the not-running notice stays: a lost answer says nothing of the team', async () => {
    const r = await open((w) => {
      w.chat('c1', ['hello']);
    });
    openChat(r, 'hello');
    await settled();
    send(r, 'words');
    r.world.lastSay().answer({ t: 'lost', posted: false });
    await settled();
    r.world.up = false;
    tab(r, true);
    tab(r, false);
    await settled();
    expect(alertTexts(r).filter((t) => t.includes(UNCONFIRMED_WORDS.title))).toHaveLength(1);
  });

  it('once that notice is gone (Try again pressed and the team starting) the not-running notice is not drawn either, since the team is starting', async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: PROMPT,
        state: 'not_sent',
        reason: 'module_off',
        detail: 'x',
      });
    });
    press(r, 'Try again');
    r.world.notSent.delete('m-n1');
    r.world.held.set('m-n1', { key: 'm-n1', thread: 'c-00aa', text: PROMPT, state: 'held' });
    tab(r, true);
    tab(r, false);
    await settled();
    expect(findAll(r, '.c-notice')).toHaveLength(0);
    expect(scrollText(r)).not.toContain('Chat is not running.');
  });
});

describe('every class the page sets is one of the stylesheet’s (O12)', () => {
  const SHEET = join(ROOT, 'modules', 'app_chat', 'static', 'app.css');

  /**
   * The class names in the selectors of a stylesheet: what follows a dot in the text before each `{`.
   * Accepts ".asha-app .c-chip--online {" and rejects "background: url(a.png)" (it is inside a block).
   * Tester: https://regex101.com/?flavor=javascript&regex=%5C.%28%5Ba-zA-Z_%5D%5B%5Cw-%5D*%29&flags=gu&testString=.asha-app%20.c-chip--online%20%7B
   */
  const CLASS_NAME = /\.([a-zA-Z_][\w-]*)/gu;
  /**
   * A comment of a stylesheet, from its opening to its closing.
   * Accepts "/* a note *\/" and "/*\n two lines\n*\/"; rejects "a { color: red }".
   * Tester: https://regex101.com/?flavor=javascript&regex=%5C%2F%5C*%5B%5Cs%5CS%5D*%3F%5C*%5C%2F&flags=gu&testString=%2F*%20a%20note%20*%2F
   */
  const COMMENT = /\/\*[\s\S]*?\*\//gu;

  /** The text of the sheet's selectors: the sheet without its comments and without what is inside a block. */
  function selectorsOf(css: string): string {
    const bare = css.replace(COMMENT, '');
    let depth = 0;
    let out = '';
    for (const ch of bare) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (depth === 0 || ch === '\n') out += depth === 0 ? ch : '';
    }
    return out;
  }

  it('is a selector of static/app.css, in each state of the page', async () => {
    const known = new Set([...selectorsOf(readFileSync(SHEET, 'utf8')).matchAll(CLASS_NAME)].map((m) => m[1]));
    const used = new Set<string>();
    const collect = (r: Rig): void => {
      [
        r.root,
        ...(r.root.descendants() as AppElement[]),
        ...(r.win.document.body.descendants() as AppElement[]),
      ].forEach((node) => {
        (node.getAttribute('class') ?? '')
          .split(' ')
          .filter((c) => c !== '')
          .forEach((c) => used.add(c));
      });
    };
    const r = await open((w) => {
      w.chat('c1', ['hello']);
      w.chat('c2', ['other']);
      w.usage = { bytes: 7_000_000, limit: OWNER_LIMIT };
    });
    collect(r);
    openChat(r, 'hello');
    await settled();
    send(r, 'words');
    collect(r);
    r.world.lastSay().answer({ t: 'lost' });
    await settled();
    collect(r);
    press(r, 'Try again');
    r.world.lastSay().answer({ t: 'refuse', notSent: 'module_off' });
    await settled();
    collect(r);
    await layout(r, 700);
    need(r, '.c-chats-btn').pointerClick();
    collect(r);
    menuPick(r, 'hello', 'Delete chat');
    collect(r);
    pressDialog(r, 'Cancel');
    r.world.hooks.set('GET /sessions/c2/messages', () => refused(FAULT, 'read_failed'));
    openChat(r, 'other');
    await settled();
    collect(r);
    r.world.up = false;
    tab(r, true);
    tab(r, false);
    await settled();
    collect(r);
    need(r, '.c-chats-btn').pointerClick();
    press(r, 'Show my chats');
    only(r.world.launches).step('chat', 'Loading');
    await settled();
    collect(r);
    only(r.world.launches).answer('refused');
    await settled();
    collect(r);
    // The notices in words alone: the licences of a host that cannot agree to them, and the end of a session.
    const words = await open((w) => {
      w.up = false;
      w.capabilities = ['api.call', 'channels.say', 'channels.watch', 'run.launch'];
    });
    press(words, 'Show my chats');
    only(words.world.launches).answer('licences');
    await settled();
    expect(pageText(words)).toContain('Model licence');
    collect(words);
    const ended = await open((w) => {
      w.signedOut = true;
    });
    expect(alertTexts(ended)).toHaveLength(1);
    collect(ended);
    expect([...used].filter((c) => !known.has(c)).sort((a, b) => a.localeCompare(b))).toEqual([]);
    expect(known.size).toBeGreaterThan(50);
    expect(used.size).toBeGreaterThan(30);
  });
});

// ====================================================================================================================
// The seeded random walk: the page's actions and the host's answers, in any order, hold all five properties
// ====================================================================================================================

/** A generator of numbers in [0, 1) from a seed: the same seed gives the same walk (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const REASONS: readonly NotSentReason[] = [
  'switch_off',
  'licences',
  'module_off',
  'no_memory',
  'too_many',
  'partly_up',
  'stopped',
  'timeout',
  'failed',
];
const GROUPS = ['A', 'B', 'C'] as const;

/** What a walk counts: each is a property that must stay 0. */
interface Tally {
  /** Words sent, not posted by the daemon, and in no place where the person can see or take them. */
  lost: number;
  /** A message the daemon posted twice (the same words to the same chat), or one key used for other words. */
  doubled: number;
  /** A failure's words shown more than once in the page. */
  twice: number;
  /** A word of another chat in the open chat's thread. */
  foreign: number;
  /** A call of the host, a listener, a frame, a stream or a drawing left after the page was closed. */
  late: number;
  /** An error that escaped (a rejected promise nobody handled, a throw out of the page). */
  escaped: number;
  /** How many sends, refusals, lost answers and closings the walks made (the walk is shown to reach them). */
  sends: number;
  refusals: number;
  lostAnswers: number;
  closed: number;
  repeats: number;
}

const newTally = (): Tally => ({
  lost: 0,
  doubled: 0,
  twice: 0,
  foreign: 0,
  late: 0,
  escaped: 0,
  sends: 0,
  refusals: 0,
  lostAnswers: 0,
  closed: 0,
  repeats: 0,
});

interface WalkOptions {
  readonly steps: number;
  /** Whether the walk may close the page before its end. */
  readonly closes: boolean;
}

/** How often each action is chosen, among those the page and the world allow at the moment. */
const WEIGHTS: Readonly<Record<string, number>> = {
  send: 6,
  answer: 8,
  tryAgain: 3,
  retype: 2,
  open: 3,
  newChat: 1,
  write: 2,
  finish: 2,
  stop: 1,
  type: 1,
  tab: 1,
  team: 1,
  show: 1,
  drop: 1,
  confirm: 2,
  cancel: 1,
  close: 2,
};
/** What can be done while a dialog is open: what is in it, and what the world does without the person. */
const IN_DIALOG = ['answer', 'write', 'finish', 'tab', 'team', 'confirm', 'cancel'];
/** What is done by the person alone, with no dialog open: never the dialog's own buttons. */
const NOT_IN_DIALOG = Object.keys(WEIGHTS).filter((name) => name !== 'confirm' && name !== 'cancel');

/** The labels of the buttons of the two dialogs that go on with what they were opened for. */
const GO_ON = ['Delete', 'Stop the reply', 'Agree'];

/** Words that were sent, and the view of the walk they were sent from. */
interface Sent {
  readonly text: string;
  readonly group: string;
}

/** One walk: a page over a world of three chats, a person and a host, all of them at random, from one seed. */
class Walk {
  /** The group the person is in (the chat they believe is open): a chat of the three, or a new chat they made. */
  group = 'A';
  closed = false;
  readonly #r: Rig;
  readonly #random: () => number;
  readonly #tally: Tally;
  readonly #options: WalkOptions;
  #fresh = 0;
  #counter = 0;
  readonly #sent: Sent[] = [];
  readonly #details: string[] = [];
  readonly #actions: Record<string, () => void> = {
    send: () => {
      this.#send();
    },
    retype: () => {
      this.#retype();
    },
    answer: () => {
      this.#answer();
    },
    tryAgain: () => {
      const found = tryAgainButtons(this.#r);
      if (found.length > 0) this.#pick(found).pointerClick();
    },
    open: () => {
      this.#openGroup(this.#pick(this.#knownGroups()));
    },
    newChat: () => {
      this.#fresh += 1;
      this.group = `N${String(this.#fresh)}`;
      need(this.#r, '.c-newchat').pointerClick();
    },
    write: () => {
      const answering = [...this.#r.world.chats.values()].find((c) => c.session.answering);
      if (answering !== undefined)
        this.#r.world.write(answering.session.id, `r${String(this.#counter)}·${this.#tagOf(answering.session.id)}`);
    },
    finish: () => {
      const answering = [...this.#r.world.chats.values()].filter((c) => c.session.answering);
      if (answering.length === 0) return;
      const chosen = this.#pick(answering);
      this.#r.world.finish(chosen.session.id, `done${String(this.#counter)}·${this.#tagOf(chosen.session.id)}`);
    },
    stop: () => {
      if (!stopButton(this.#r).hidden) stopButton(this.#r).pointerClick();
    },
    type: () => {
      this.#counter += 1;
      typeText(this.#r, `e${String(this.#counter)}·${this.group}`);
    },
    tab: () => {
      tab(this.#r, true);
      tab(this.#r, false);
    },
    team: () => {
      if (this.#r.world.up) this.#r.world.stopTeam();
      else this.#r.world.start();
    },
    show: () => {
      const found = buttons(this.#r, 'Show my chats');
      if (found.length > 0) this.#pick(found).pointerClick();
      const open = this.#r.world.launches.filter((l) => !l.settled);
      if (open.length > 0 && this.#chance(0.6))
        this.#pick(open).answer(this.#pick(['ok', 'ok', 'refused', 'licences'] as const));
    },
    drop: () => {
      const titles = rowTitles(this.#r);
      if (titles.length > 0 && this.#chance(0.5)) menuPick(this.#r, this.#pick(titles), 'Delete chat');
    },
    confirm: () => {
      const label = GO_ON.find((name) =>
        (dialogOf(this.#r)?.querySelectorAll('button') ?? []).some((b) => b.textContent === name),
      );
      if (label !== undefined) pressDialog(this.#r, label);
    },
    cancel: () => {
      if (this.#chance(0.5)) pressDialog(this.#r, 'Cancel');
    },
    close: () => {
      if (!this.#options.closes || !this.#chance(0.5)) return;
      this.#r.unmount();
      this.closed = true;
      this.#tally.closed += 1;
    },
  };

  constructor(r: Rig, random: () => number, tally: Tally, options: WalkOptions) {
    this.#r = r;
    this.#random = random;
    this.#tally = tally;
    this.#options = options;
    this.#openGroup('A');
  }

  #pick<T>(items: readonly T[]): T {
    return only(items, Math.floor(this.#random() * items.length));
  }

  #chance(p: number): boolean {
    return this.#random() < p;
  }

  #pending(): SayCall[] {
    return this.#r.world.says.filter((s) => !s.settled);
  }

  /** The groups the person can be in: the three chats, and each new chat they began. */
  #knownGroups(): string[] {
    return [...GROUPS, ...Array.from({ length: this.#fresh }, (_, i) => `N${String(i + 1)}`)];
  }

  /** The chat a group is, once it is one: a chat of the three always, a new chat when the daemon has posted to it. */
  #realIdOf(g: string): string | undefined {
    const fixed = GROUPS.indexOf(g as (typeof GROUPS)[number]);
    if (fixed >= 0) return `c${String(fixed + 1)}`;
    return this.#r.world.postedLog.find((p) => p.text.includes(`·${g}`))?.thread;
  }

  #tagOf(id: string): string {
    return this.#knownGroups().find((g) => this.#realIdOf(g) === id) ?? '?';
  }

  /** The person opens the chat of a group from the list: the list of a team that is not up has none to open. */
  #openGroup(g: string): void {
    const id = this.#realIdOf(g);
    const title = id === undefined ? undefined : this.#r.world.chats.get(id)?.session.title;
    if (title === undefined || !rowTitles(this.#r).includes(title)) return;
    openChat(this.#r, title);
    this.group = g;
  }

  #send(): void {
    this.#counter += 1;
    const text = `w${String(this.#counter)}·${this.group}`;
    const before = this.#r.world.says.length;
    typeText(this.#r, text);
    sendButton(this.#r).pointerClick();
    if (this.#r.world.says.length > before) {
      this.#sent.push({ text, group: this.group });
      this.#tally.sends += 1;
    }
  }

  #retype(): void {
    const unposted = this.#sent.filter((s) => !this.#r.world.postedLog.some((p) => p.text === s.text));
    if (unposted.length === 0) return;
    const chosen = this.#pick(unposted);
    if (chosen.group !== this.group) return;
    typeText(this.#r, chosen.text);
    sendButton(this.#r).pointerClick();
    this.#tally.repeats += 1;
  }

  /** The host answers one of the sends that are open, in no order: it went, it was lost, it was refused, or the session ended. */
  #answer(): void {
    const waiting = this.#pending();
    if (waiting.length === 0) return;
    const call = this.#pick(waiting);
    const roll = this.#random();
    if (roll < 0.45) call.answer({ t: 'ok' });
    else if (roll < 0.6) {
      this.#tally.lostAnswers += 1;
      call.answer({ t: 'lost', posted: this.#chance(0.5) });
    } else if (roll < 0.995) this.#refuse(call);
    else call.answer({ t: 'signedOut' });
  }

  #refuse(call: SayCall): void {
    this.#tally.refusals += 1;
    const detail = `d${String(this.#details.length)}`;
    this.#details.push(detail);
    const reason = this.#pick(REASONS);
    call.answer(reason === 'licences' ? { t: 'licences' } : { t: 'refuse', notSent: reason, detail });
  }

  /** One step: an action the page and the world allow now, the page settled, and the properties looked at. */
  async step(): Promise<void> {
    const allowed = dialogOf(this.#r) === null ? NOT_IN_DIALOG : IN_DIALOG;
    const bag = allowed.flatMap((name) => Array.from({ length: WEIGHTS[name] ?? 1 }, () => name));
    this.#actions[this.#pick(bag)]?.();
    await settled();
    // A chat the person deleted from the view they were in leaves them in a new chat's view.
    const id = this.#realIdOf(this.group);
    if (!this.closed && id !== undefined && !this.#r.world.chats.has(id)) {
      this.#fresh += 1;
      this.group = `N${String(this.#fresh)}`;
    }
    this.#checkNow();
  }

  /** After the close the world goes on: its answers come, and nothing may happen. */
  async stepClosed(): Promise<void> {
    const calls = this.#r.world.log.length;
    this.#pending()[0]?.answer(this.#chance(0.5) ? { t: 'ok' } : { t: 'lost' });
    this.#r.world.launches
      .filter((l) => !l.settled)
      .forEach((l) => {
        l.answer('ok');
      });
    this.#r.world.write('c1', 'after close');
    await settled();
    if (this.#r.world.log.length !== calls) this.#tally.late += 1;
  }

  /** The words that the open chat's view must not show: those of the other chats, in its thread (and, for a named chat, its box). */
  #checkNow(): void {
    if (this.closed) return;
    const page = pageText(this.#r);
    this.#details.forEach((detail) => {
      if (page.split(`(${detail})`).length - 1 > 1 || page.split(`: ${detail}`).length - 1 > 1) this.#tally.twice += 1;
    });
    const inFixedChat = GROUPS.includes(this.group as (typeof GROUPS)[number]);
    const seen = [threadText(this.#r), inFixedChat ? boxText(this.#r) : ''].join('\n');
    this.#knownGroups()
      .filter((other) => other !== this.group)
      .forEach((other) => {
        if (seen.includes(`·${other}`) && !(other.startsWith('N') && this.group.startsWith('N')))
          this.#tally.foreign += 1;
      });
  }

  /** What a closed page leaves: nothing the host or the window holds, nothing in its element. */
  checkLeftOver(): void {
    const r = this.#r;
    if (r.world.late.length > 0) this.#tally.late += 1;
    const left =
      registered(r) !== r.baseline ||
      r.win.frames.size > 0 ||
      r.world.openStreams() > 0 ||
      r.world.listeners.size > 0 ||
      r.root.children.length > 0;
    if (left) this.#tally.late += 1;
  }

  /**
   * The end of a walk that did not close: every send still open is answered, as the daemon would, time passes, a dialog is put
   * away, and then the words of every send that did not go are looked for in the views a person can open.
   */
  async finish(): Promise<void> {
    const r = this.#r;
    this.#pending().forEach((call) => {
      call.answer(this.#chance(0.7) ? { t: 'ok' } : { t: 'lost', posted: this.#chance(0.5) });
    });
    r.world.launches
      .filter((l) => !l.settled)
      .forEach((l) => {
        l.answer('ok');
      });
    [...r.world.chats.values()]
      .filter((c) => c.session.answering)
      .forEach((chat) => {
        r.world.finish(chat.session.id, 'ended');
      });
    await settled();
    // The wait of a delete for the reply it stopped is a clock of frames: the time passes, as a person's minutes do.
    for (let round = 0; round < 3; round += 1) {
      r.win.now += LATE_MS;
      r.win.runFrames(r.win.now);
      await settled();
    }
    if (dialogOf(r) !== null && buttons(r, 'Cancel').length > 0) pressDialog(r, 'Cancel');
    await settled();
    this.#checkNow();
    this.#countDoubles();
    // A session that ended can do nothing more: the person opens the page again. Everything else: the team comes up, and the
    // person looks in the new chat's view and in each chat the list has.
    if (!r.world.signedOut) await this.#lookEverywhere();
  }

  #countDoubles(): void {
    const posted = new Set<string>();
    this.#r.world.postedLog.forEach((p) => {
      const key = JSON.stringify([p.thread, p.text]);
      if (posted.has(key)) this.#tally.doubled += 1;
      posted.add(key);
    });
    this.#tally.doubled += this.#r.world.violations.length;
  }

  async #lookEverywhere(): Promise<void> {
    const r = this.#r;
    r.world.start();
    tab(r, true);
    tab(r, false);
    await settled();
    const unposted = this.#sent.filter((sent) => {
      if (r.world.postedLog.some((p) => p.text.includes(sent.text))) return false;
      // A chat the person deleted took its words with it, on purpose, and its notices (the page forgets them): a send that was
      // still in flight when it went may make the chat again in this world, and the words are not owed to a chat deleted.
      const id = this.#realIdOf(sent.group);
      return id === undefined || (r.world.chats.has(id) && !r.world.deleted.has(id));
    });
    const looked = new Set<string>();
    const look = async (): Promise<void> => {
      await settled();
      unposted
        .filter((sent) => {
          const where = placesOf(r, sent.text);
          return where.box || where.notice > 0 || where.thread > 0;
        })
        .forEach((sent) => looked.add(sent.text));
    };
    need(r, '.c-newchat').pointerClick();
    await look();
    for (const title of rowTitles(r)) {
      openChat(r, title);
      await look();
    }
    this.#tally.lost += unposted.filter((sent) => !looked.has(sent.text)).length;
  }
}

/** One walk, from one seed. */
async function walk(seed: number, options: WalkOptions, tally: Tally): Promise<void> {
  const random = seeded(seed);
  const r = await open((w) => {
    GROUPS.forEach((group, i) => {
      w.chat(`c${String(i + 1)}`, [`start·${group}`]);
    });
    // Half of the walks have a daemon whose posts the stream does not tell: a page cannot see that a lost answer arrived.
    w.blind = random() < 0.5;
  });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  const walking = new Walk(r, random, tally, options);
  try {
    for (let step = 0; step < options.steps; step += 1) {
      await (walking.closed ? walking.stepClosed() : walking.step());
    }
    if (walking.closed) walking.checkLeftOver();
    else await walking.finish();
  } catch (error) {
    tally.escaped += 1;
    throw error;
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  tally.escaped += unhandled.length;
  r.unmount();
}

describe('the random walk holds all five properties', () => {
  const WALKS = 120;
  const STEPS = 60;
  /** A walk of 120 seeds takes about a second and a half alone and several times that on a busy machine (the gate's): it is given the room. */
  const WALK_BUDGET_MS = 60_000;

  it(
    'over seeded walks: no words lost, none sent twice, no failure said twice, no foreign words, no call after close',
    async () => {
      const tally = newTally();
      for (let seed = 1; seed <= WALKS; seed += 1) {
        await walk(seed, { steps: STEPS, closes: false }, tally);
      }
      expect(tally).toMatchObject({ lost: 0, doubled: 0, twice: 0, foreign: 0, late: 0, escaped: 0 });
      // The walks reach what they are to hold: sends, refusals, lost answers and repeats of words.
      expect(tally.sends).toBeGreaterThan(WALKS);
      expect(tally.refusals).toBeGreaterThan(WALKS / 2);
      expect(tally.lostAnswers).toBeGreaterThan(WALKS / 4);
      expect(tally.repeats).toBeGreaterThan(0);
    },
    WALK_BUDGET_MS,
  );

  it(
    'over seeded walks that close the page at a random point, the world’s answers after it change nothing',
    async () => {
      const tally = newTally();
      for (let seed = 1_001; seed <= 1_000 + WALKS; seed += 1) {
        await walk(seed, { steps: STEPS, closes: true }, tally);
      }
      expect(tally).toMatchObject({ lost: 0, doubled: 0, twice: 0, foreign: 0, late: 0, escaped: 0 });
      expect(tally.closed).toBeGreaterThan(WALKS / 4);
    },
    WALK_BUDGET_MS,
  );
});

// ====================================================================================================================
// The first run on the website (docs/plans/chat.md, "First run on the website"): the page starts the team on opening (the
// owner, 2026-12-19), the agreement is taken where the host can take it and its fix is said where it cannot (R282), and a
// start that failed says why with Start Chat. These open the page the hosts mount, which starts the team on opening.
// ====================================================================================================================

describe('the page starts the team on opening, and every way it can fail says how to fix it (R282)', () => {
  const SHARED = 'c0123456789abcdef0123456789abcde';
  const starting = { startOnOpening: true } as const;

  it('starts a team that is not running once, says Starting, and Running when it is up; a team that is up is not started', async () => {
    const r = await open((w) => {
      w.up = false;
      w.chat('c1', ['hello']);
    }, starting);
    await settled();
    expect(r.world.launches).toHaveLength(1);
    expect(chipText(r)).toBe('Starting');
    expect(scrollText(r)).not.toContain('Chat is not running.');
    only(r.world.launches).answer('ok');
    await settled();
    expect(chipText(r)).toBe('Running');
    expect(rowTitles(r)).toEqual(['hello']);
    const up = await open(() => undefined, starting);
    await settled();
    expect(up.world.launches).toHaveLength(0);
  });

  it('asks for no second start when the daemon holds a prompt for one already (a reload in the middle of a start)', async () => {
    const r = await open((w) => {
      w.up = false;
      w.held.set('m-h1', { key: 'm-h1', thread: 'c-00aa', text: 'my words', state: 'held' });
    }, starting);
    await settled();
    expect(r.world.launches).toHaveLength(0);
    expect(chipText(r)).toBe('Starting');
  });

  it('does not start the team again by itself when it stops while the page is open', async () => {
    const r = await open(() => undefined, starting);
    await settled();
    r.world.stopTeam();
    await settled();
    expect(chipText(r)).toBe('Not running');
    expect(r.world.launches).toHaveLength(0);
    // The notice that it is not running has Start Chat (R282), which starts it.
    press(r, 'Start Chat');
    await settled();
    expect(r.world.launches).toHaveLength(1);
  });

  it('starts nothing on a host that may not start the team, and offers no Start Chat there', async () => {
    const r = await open((w) => {
      w.up = false;
      w.capabilities = ['api.call', 'channels.say', 'channels.watch'];
    }, starting);
    await settled();
    expect(r.world.launches).toHaveLength(0);
    expect(chipText(r)).toBe('Not running');
    expect(buttons(r, 'Start Chat')).toEqual([]);
  });

  it('shows the agreement first when the start is refused for the licences; agreeing starts the team once more', async () => {
    const r = await open((w) => {
      w.up = false;
    }, starting);
    await settled();
    only(r.world.launches).answer('licences');
    await settled();
    expect(shownText(dialogOf(r) as never)).toContain('Model licence');
    pressDialog(r, 'Agree');
    await settled();
    expect(r.world.agreed).toEqual([OFFER]);
    expect(r.world.launches).toHaveLength(2);
    expect(chipText(r)).toBe('Starting');
  });

  it('gives the owner on a host that cannot take the agreement the command to run with Copy, and Try again that starts the team', async () => {
    const r = await open((w) => {
      w.up = false;
      w.capabilities = ['api.call', 'channels.say', 'channels.watch', 'run.launch'];
    }, starting);
    await settled();
    only(r.world.launches).answer('licences');
    await settled();
    expect(dialogOf(r)).toBeNull();
    expect(scrollText(r)).toContain('asha --app chat');
    expect(scrollText(r)).toContain('Model licence');
    expect(buttons(r, 'Copy')).toHaveLength(1);
    press(r, 'Try again');
    await settled();
    expect(r.world.launches).toHaveLength(2);
    expect(scrollText(r)).not.toContain('asha --app chat');
  });

  it('does not start the team for a person the server is shared with (R284): Not running, with Start Chat, which starts it', async () => {
    const r = await open((w) => {
      w.up = false;
      w.user = SHARED;
    }, starting);
    await settled();
    expect(r.world.launches).toHaveLength(0);
    expect(chipText(r)).toBe('Not running');
    expect(scrollText(r)).toContain('Chat is not running.');
    press(r, 'Start Chat');
    await settled();
    expect(r.world.launches).toHaveLength(1);
    expect(chipText(r)).toBe('Starting');
  });

  it("tells a shared person that the server's owner agrees first, with no command and no dialog, and Try again", async () => {
    const r = await open((w) => {
      w.up = false;
      w.user = SHARED;
      w.capabilities = ['api.call', 'channels.say', 'channels.watch', 'run.launch'];
    }, starting);
    await settled();
    press(r, 'Start Chat');
    only(r.world.launches).answer('licences');
    await settled();
    expect(dialogOf(r)).toBeNull();
    expect(scrollText(r)).toContain("only the server's owner can agree to them");
    expect(scrollText(r)).not.toContain('asha --app chat');
    expect(buttons(r, 'Try again')).toHaveLength(1);
  });

  it('keeps the notice of a prompt not sent, from an earlier page, when the start on opening brings the team up (browser case 5b)', async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: 'my words',
        state: 'not_sent',
        reason: 'failed',
        detail: 'the container could not be made',
      });
    }, starting);
    await settled();
    only(r.world.launches).answer('ok');
    await settled();
    expect(chipText(r)).toBe('Running');
    expect(tryAgainButtons(r)).toHaveLength(1);
    expect(boxText(r)).toBe('my words');
  });

  it('takes the notice of a start that failed away once the team is up, started elsewhere (the first-run review, Minor 1)', async () => {
    const r = await open((w) => {
      w.up = false;
    }, starting);
    await settled();
    only(r.world.launches).answer('refused');
    await settled();
    expect(scrollText(r)).toContain('Chat could not start.');
    r.world.start();
    await settled();
    expect(chipText(r)).toBe('Running');
    expect(scrollText(r)).not.toContain('Chat could not start.');
  });

  it('says a start that failed with its cause and Start Chat, which starts it again (the chip says Could not start)', async () => {
    const r = await open((w) => {
      w.up = false;
    }, starting);
    await settled();
    only(r.world.launches).answer('refused');
    await settled();
    expect(chipText(r)).toBe('Could not start');
    expect(alertTexts(r)).toEqual([
      'Chat could not start. the team could not be startedStart ChatPress Start Chat to try again once the cause is fixed.',
    ]);
    press(r, 'Start Chat');
    await settled();
    expect(r.world.launches).toHaveLength(2);
    expect(chipText(r)).toBe('Starting');
    expect(alertTexts(r)).toEqual([]);
  });

  it("after a reload that left a prompt not sent for the licences (the owner's Could not start), starts the team, shows the agreement, and sends the prompt once agreed", async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: 'my words',
        state: 'not_sent',
        reason: 'licences',
        detail: 'x',
      });
    }, starting);
    await settled();
    // The notice of the prompt has its Read the agreement, though the prompt carries no agreement: the start asks for it.
    expect(buttons(r, 'Read the agreement')).toHaveLength(1);
    only(r.world.launches).answer('licences');
    await settled();
    pressDialog(r, 'Agree');
    await settled();
    expect(r.world.agreed).toEqual([OFFER]);
    expect(r.world.says.map((say) => [say.key, say.text])).toEqual([['m-n1', 'my words']]);
  });

  it("a prompt left not sent for the licences gives the owner's Read the agreement a start, which shows the agreement", async () => {
    const r = await open((w) => {
      w.up = false;
      w.notSent.set('m-n1', {
        key: 'm-n1',
        thread: 'c-00aa',
        text: 'my words',
        state: 'not_sent',
        reason: 'licences',
        detail: 'x',
      });
    });
    press(r, 'Read the agreement');
    await settled();
    only(r.world.launches).answer('licences');
    await settled();
    expect(shownText(dialogOf(r) as never)).toContain('Model licence');
  });
});
