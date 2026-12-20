// The Chat page's state (docs/plans/chat.md, Part 3, T12; 1.9 and 1.9a of the task list): the one state the page is drawn
// from. It keeps the person's chats, the open chat's saved messages by `seq`, the reply being written (live text by thread,
// kept across tool calls), the prompts that wait, and whether the team is up; it follows the application's stream of
// updates and the channel's watch; and it does what the person asks (rename, stop, delete). No view imports it: the page
// (T19) turns `snapshot()` into the views' props and hands their actions back to it.
//
// Reading. Of reads of one kind in flight the latest begun is used, so an answer that comes late changes nothing. A chat's
// newest page is read when the chat is opened, when the stream says a message of it was written, when it says `reset`, and
// when the channel posts a reply in it; pages already read are kept by `seq`, and dropped, so as never to show a gap, when
// the newest page no longer reaches back to them. The reply being written is the last saved row, in state `answering`,
// kept in `messages` (the image saves it after each tool call and each round, and says so again by its `message` event, so
// its cards stand above the words); `live` holds its words, from the press of Send (`sending`) or the event that it began
// until the page that holds the finished reply is read, and is filled from the row when a page is read in the middle of a
// reply. The words are kept by the model call that wrote them (R191: a text part of the row names its `call`, as the
// `model_delta` events do): a row sets the text of the calls it names, and the later words of those calls are late and
// dropped; a call it does not name keeps what arrived. A row that names no calls (an older image) is met by position, and
// the later words of the calls shown when its page was read are dropped. A read never takes words away that `live`
// already shows, and the words of a reply that was seen to end are not the next reply's.
//
// The team (R129). `host.run()` is read when the state is made, after each message of the channel that can change it
// (a new one, not one replayed from its history), after `agent_joined`, `agent_left` and `gap`, and when the page asks
// (`refresh()`: its tab visible again, a prompt answered). The feed of updates is opened when a read says the team is up
// after a read that did not, once for each start; it is closed when a read says the team is not up; a feed that ends with
// `not_running` makes the team `stopped`; the first such end in a start is a race of the start, and the next read that says
// up opens the feed once more, but a second one in the same start is for good, and only a read that has seen the team down
// and then up opens it again. A team that is not up is asked nothing: its API answers `not_running` for good.
//
// What waits (H2). A prompt held by the daemon for the team to start (`run().prompts`), and a message of the person's in
// the open chat that the channel has told and that no saved message holds (by `conversation`), once the chat's messages
// have been read: with no reply yet it waits, and with a reply seen live the reply is its refusal (nothing was saved). One
// whose reply was only replayed from the channel's history was answered before this page was opened, and is shown nowhere.
// What the person pressed Send on (`sending`) waits from the press, with the team up or not, until a saved message holds it:
// each press is kept under its key, in the order pressed. A Stop pressed before the reply has an id is kept and sent when
// the stream gives the id.
// A message of the channel with no `thread` is no chat's, and is ignored (R84).

import type { ApplicationHost, HeldPrompt, MessageEvent, RunEvent } from '../../../src/app-kit/contract.js';
import type { ChatClient, Failure, Update } from './client.js';
import {
  textOf,
  type ChatEvent,
  type LiveReply,
  type Message,
  type Session,
  type Usage,
  type Waiting,
} from './shapes.js';

/** The part of the host the state reads: who the person is, the run, and the channel's watch. */
type StateHost = Pick<ApplicationHost, 'user' | 'run' | 'watch'>;

/** What a failure of the page is about, so that the page may show it where it belongs. */
export type ProblemAbout = 'chats' | 'thread' | 'team' | 'action';
export interface Problem {
  readonly about: ProblemAbout;
  readonly text: string;
}

export interface Snapshot {
  /** The chats, newest used first, each once. */
  sessions: Session[];
  /** What the chats use of the person's space; none until the chats are read. */
  usage?: Usage;
  /** The open chat; none for a new chat, which exists when its first message is sent. */
  openId?: string;
  /** The open chat's saved messages, oldest first; the reply being written is the last, in state `answering`, its words `live`. */
  messages: Message[];
  /** The model no longer sees the older messages of the open chat. */
  olderLeftOut: boolean;
  /** There are older messages on the server that `older()` would add. */
  hasOlder: boolean;
  /** The reply being written in the open chat, from the press of Send; its `parts` are empty until the first text. */
  live?: LiveReply;
  /** What waits, oldest first: what the channel told and nothing saved holds, what the daemon holds, what was just sent. */
  waiting: Waiting[];
  /** The open chat's reply is being written. */
  answering: boolean;
  /** The person pressed Stop, and the reply has not ended: the stop is on its way, or waits for the reply's id. */
  stopping: boolean;
  /**
   * Nothing of the open chat's reply has come for `QUIET_MS` (no words, no thinking, no tool call begun or ended): it may
   * still be at work, or it may be stuck. Only while the reply is being written; gone at the next sign of it.
   */
  quiet?: true;
  team: 'unknown' | 'up' | 'stopped';
  /** What went wrong and has not been put right, one for each thing it is about. */
  problems: Problem[];
  /** Events of a kind this page does not know, counted since it was made: ignored, never an error. */
  skipped: number;
}

/**
 * A send the person pressed: the chat it is for, the key it is sent under (`say`'s), and its text. `fresh` is for a chat the
 * page has just given an id: the agent makes it with this message, so there is nothing of it to read until the server says it is.
 */
export interface Sending {
  readonly chat: string;
  readonly key: string;
  readonly text: string;
  readonly fresh?: true;
}

export interface ChatState {
  snapshot(): Snapshot;
  /** Calls `fn` after each change; returns the function that stops it. */
  subscribe(fn: () => void): () => void;
  /** Opens a chat, or none for a new one. Opening the open chat again does nothing. */
  open(id?: string): void;
  /** Adds the page of messages older than those shown. */
  older(): Promise<void>;
  rename(id: string, title: string): Promise<boolean>;
  /** Deletes a chat, stopping its reply first when it is answering (see `remove` of the machine). */
  remove(id: string): Promise<void>;
  /** Stops the open chat's reply; one that has not begun yet is stopped when the stream gives its id (`stopping` says so). */
  stop(): Promise<void>;
  /**
   * The person pressed Send: opens the chat when it is not open, shows `text` waiting under `key` and the reply as begun
   * (`live` is `{parts: []}`), whether the team is up or not, until a saved message holds the text. The reply goes on
   * being shown through the team's start; it ends with the saved reply, with the team going down, or with `sendFailed`.
   * A press while a reply is being written leaves that reply as it is, and only adds the waiting text.
   */
  sending(send: Sending): void;
  /** The send of `key` was refused or cut: what `sending` showed goes (the run is read again by `refresh()`). */
  sendFailed(key: string): void;
  /** Reads the run again: the team's being up, and the prompts the daemon holds. */
  refresh(): Promise<void>;
  destroy(): void;
}

/** What the state needs of the page's window, injected (PRINCIPLES §10): frames and a clock, since a page may not use timers. */
export interface StateEnv {
  readonly requestFrame: (callback: (now: number) => void) => number;
  readonly cancelFrame: (id: number) => void;
  readonly now: () => number;
}

/** The browser's environment, from a window (`globalThis` in a bundle). Nothing of it is read before it is used. */
export function browserEnv(
  win: Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame' | 'performance'>,
): StateEnv {
  return {
    requestFrame: (callback) => win.requestAnimationFrame(callback),
    cancelFrame: (id) => {
      win.cancelAnimationFrame(id);
    },
    now: () => win.performance.now(),
  };
}

/** The longest `remove` waits for a reply it stopped to be saved, and how many times it asks again after a busy answer. */
const WAIT_FINISHED_MS = 20_000;
const MAX_REPEATS = 3;
/** Pages of chats read at most: 50 chats each, well past the most a person's space holds. */
const MAX_LIST_PAGES = 40;
/** The chats the API gives a page. */
const PAGE_OF_CHATS = 50;
/** The failure code of a chat that is not (or no longer) there. */
const NOT_FOUND = 'not_found';
/** Ends of the feed with `not_running` in one start after which the team is not taken for up until it was seen down. */
const NOT_RUNNING_LATCH = 2;
/**
 * How long a reply being written may say nothing before the page says so (`quiet`): a minute. A local model reads a long
 * page or thinks for many seconds, and its thinking is heard (a delta of any part counts); a search or a read is cut by its
 * module at 30 seconds; so a minute with no sign at all is more than any step takes when all is well.
 */
export const QUIET_MS = 60_000;

/**
 * The number of pages a read asked for, from the summary of its call: the daemon writes a list as its size alone
 * (`src/daemon/modules/tool-summary.ts`: `urls [2 items]`). 0 when the summary does not say.
 * Accepts `urls [2 items]` and `extract_depth basic, urls [1 items]`; rejects `urls "https://a.example"` and `query urls`.
 * Tester: https://regex101.com/?flavor=javascript&regex=(%3F%3A%5E%7C%2C%20)urls%20%5C%5B(%5Cd%2B)%20items%5C%5D&flags=u&testString=urls%20%5B2%20items%5D%0Aextract_depth%20basic%2C%20urls%20%5B1%20items%5D%0Aurls%20%22https%3A%2F%2Fa.example%22%0Aquery%20urls
 */
const URLS = /(?:^|, )urls \[(\d+) items\]/u;
const pagesOf = (summary: string): number => Number(URLS.exec(summary)?.[1] ?? '0');

/** Why a wait for a chat's reply to be saved ended: it was saved, the chat is gone, 20 s passed, or the state was destroyed. */
type WaitEnd = 'saved' | 'gone' | 'late' | 'destroyed';

/** Reads of one kind: only the latest begun is current. */
class Latest {
  #count = 0;
  begin(): number {
    this.#count += 1;
    return this.#count;
  }
  isCurrent(read: number): boolean {
    return read === this.#count;
  }
  /** How many reads have begun: a read numbered above it began after now. */
  current(): number {
    return this.#count;
  }
}

/** A part of the reply being written: its words, and the model call that wrote them when that is known. */
interface LivePart {
  text: string;
  readonly call?: string;
  /** The reply it belongs to was seen to end: it is saved above, and is not the next reply's. */
  over?: true;
}
/** The text of a reply being written, round by round, and what it is doing now. */
interface LiveData {
  readonly parts: LivePart[];
  /** Calls whose later words are late and dropped: a saved row set their text, or their reply was seen to end. */
  readonly late: Set<string>;
  searching?: { readonly query: string; readonly call: string };
  reading?: { readonly pages: number; readonly call: string };
  /** The model is at work before its next words: a round began, or a tool call ended, since the last words came. */
  thinking?: true;
}
const newLive = (): LiveData => ({ parts: [], late: new Set() });
/** A send the person pressed that no saved message holds yet. */
interface Pending {
  /** The chat it is for. */
  readonly chat: string;
  readonly key: string;
  readonly text: string;
  /** The newest `seq` held when it was pressed: a saved message of the person's above it is the send's. */
  readonly baseSeq: number;
  /** The chat's messages were read when it was pressed, so a user message above `baseSeq` is the send's whatever its text. */
  readonly loaded: boolean;
  /** Reads of the newest page numbered above this began after the press. */
  readonly after: number;
}
/** A message of the person's that the channel told. */
interface Told {
  readonly conversation: string;
  readonly thread: string;
  readonly text: string;
  readonly at: string;
}
/** The first reply the channel told in a conversation, and whether it was only replayed from the channel's history. */
interface Answered {
  readonly text: string;
  readonly history: boolean;
}

/**
 * The argument `query` of a search as the daemon's summary of its call writes it (`src/daemon/modules/tool-summary.ts`:
 * `<key> <value>, ...`, a value of one word bare, any other quoted as JSON and cut at 80 characters with `…`).
 * Accepts `query houseplants`, `max_results 5, query houseplants` and `query "low light, \"north\""` (its words, whole);
 * rejects `urls [2 items]` and `max_results 5`.
 * Tester: https://regex101.com/?flavor=javascript&regex=(%3F%3A%5E%7C%2C%20)query%20(%3F%3A%22((%3F%3A%5B%5E%22%5C%5C%5D%7C%5C%5C.)*)%22%7C(%5B%5E%5Cs%2C%5D%2B))&flags=u&testString=query%20houseplants%0Amax_results%205%2C%20query%20houseplants%0Aquery%20%22low%20light%2C%20%5C%22north%5C%22%22%0Aurls%20%5B2%20items%5D
 */
const QUERY = /(?:^|, )query (?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/u;

/** The query of a search from the summary of its call; the summary itself when it has none; nothing when it is empty. */
function queryOf(summary: string): string | undefined {
  const text = summary.trim();
  if (text === '') return undefined;
  const found = QUERY.exec(text);
  const quoted = found?.[1];
  if (quoted === undefined) return found?.[2] ?? text;
  try {
    return JSON.parse(`"${quoted}"`) as string;
  } catch {
    // Words the daemon cut inside an escape: what it shows is shown as it is.
    return quoted;
  }
}

/** Chats newest used first, and by id for chats used at one time. */
const newestFirst = (a: Session, b: Session): number => {
  if (a.usedAt !== b.usedAt) return a.usedAt < b.usedAt ? 1 : -1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
};

const wording = (what: string, failure: Failure): string => `${what} (${failure.code}: ${failure.message})`;

/**
 * A change's refusal in words, led by what is known: a refusal that the change may already have been made (`unconfirmed`,
 * R253) is not led by "could not be", which it may have been.
 */
const changeWording = (failed: string, unsure: string, failure: Failure): string =>
  wording(failure.code === 'unconfirmed' ? unsure : failed, failure);

/** The characters of some parts of text together. */
const lengthOf = (parts: readonly string[]): number => parts.reduce((total, part) => total + part.length, 0);

class ChatStateMachine implements ChatState {
  readonly #client: ChatClient;
  readonly #host: StateHost;
  readonly #env: StateEnv;
  readonly #subscribers = new Set<() => void>();
  readonly #unwatch: () => void;
  #destroyed = false;
  #snapshot: Snapshot;

  // The chats.
  #sessions: Session[] = [];
  #usage: Usage | undefined;
  /** What a list read in flight is told meanwhile: a chat that came or changed, or `undefined` for one that went. */
  #touched: Map<string, Session | undefined> | undefined;
  /** Counts the `usage` events: a list read that began before one has its usage from before it. */
  #usageEvents = 0;
  readonly #listReads = new Latest();

  // The open chat.
  #openId: string | undefined;
  /** Counts the chats opened and closed: an answer for another is dropped. */
  #opened = 0;
  #saved = new Map<number, Message>();
  #nextBefore: number | undefined;
  /** The open chat's messages have been read (or it has none yet), so what the channel told can be told from what was saved. */
  #loaded = false;
  #olderBusy = false;
  readonly #pageReads = new Latest();
  /** Chats the person began in this page (a new chat's id is the page's own): the agent makes one with its first message. */
  readonly #began = new Set<string>();
  /** Chats the stream has told exist, which the list may not hold yet. */
  readonly #exists = new Set<string>();
  /** The open chat whose messages were not asked for because it was not made yet: read when the server says it is. */
  #unread: string | undefined;

  // The replies being written, by chat.
  readonly #replying = new Set<string>();
  readonly #replyIds = new Map<string, string>();
  /** Chats whose stream said the reply is over, while the open one's page is still to be read. */
  readonly #pendingFinish = new Set<string>();
  readonly #live = new Map<string, LiveData>();
  /** The clock of each reply being written that runs until it is `quiet`, by chat: what cancels it. */
  readonly #quietClocks = new Map<string, () => void>();
  /** The chats whose reply has said nothing for `QUIET_MS`. */
  readonly #quiet = new Set<string>();
  /** Counts what happened to a chat's reply, so that a read begun before can tell. */
  readonly #stamps = new Map<string, number>();
  readonly #waiters = new Map<string, Set<(end: WaitEnd) => void>>();
  /** The open chat's reply was seen to end: words of the watch that come after belong to a reply that is over. */
  readonly #finishedSeen = new Set<string>();
  /** What the person pressed Send on and no saved message holds yet, by key, in the order pressed. */
  readonly #pending = new Map<string, Pending>();
  /** Chats whose reply the person pressed Stop on and that has not ended; and those whose stop waits for the reply's id. */
  readonly #stopAsked = new Set<string>();
  readonly #stopOwed = new Set<string>();

  // The channel.
  #prompts: readonly HeldPrompt[] = [];
  readonly #told = new Map<string, Told>();
  readonly #answered = new Map<string, Answered>();

  // The team.
  #team: Snapshot['team'] = 'unknown';
  #feed: (() => void) | undefined;
  #feedToken: object | undefined;
  /** Feeds that ended `not_running` since a read last saw the team down, or one said something (R129, N4). */
  #notRunning = 0;
  readonly #runReads = new Latest();

  readonly #problems = new Map<ProblemAbout, string>();
  #skipped = 0;

  private constructor(client: ChatClient, host: StateHost, env: StateEnv) {
    this.#client = client;
    this.#host = host;
    this.#env = env;
    this.#snapshot = this.#build();
    this.#unwatch = host.watch((event) => {
      this.#onRunEvent(event);
    });
  }

  /** A state that has read the run: its first reads are made as soon as the caller holds it. */
  static start(client: ChatClient, host: StateHost, env: StateEnv): ChatStateMachine {
    const machine = new ChatStateMachine(client, host, env);
    machine.#track(machine.refresh(), 'team');
    return machine;
  }

  snapshot(): Snapshot {
    return this.#snapshot;
  }

  subscribe(fn: () => void): () => void {
    this.#subscribers.add(fn);
    return () => {
      this.#subscribers.delete(fn);
    };
  }

  /**
   * Whether `destroy()` was called. A method and not the field, since the compiler takes a field it saw to be false before
   * an `await` for false after it, and what is answered after a destroy is exactly what is to be dropped.
   */
  #isDestroyed(): boolean {
    return this.#destroyed;
  }

  destroy(): void {
    if (this.#isDestroyed()) return;
    this.#destroyed = true;
    this.#closeFeed();
    this.#unwatch();
    for (const waiting of [...this.#waiters.values()]) for (const finish of [...waiting]) finish('destroyed');
    for (const cancel of this.#quietClocks.values()) cancel();
    this.#quietClocks.clear();
    this.#subscribers.clear();
  }

  // ---- what the person does ---------------------------------------------------------------------------------------

  open(id?: string): void {
    if (this.#isDestroyed() || id === this.#openId) return;
    const previous = this.#openId;
    this.#openId = id;
    this.#resetThread();
    // Words kept for a reply that never began are not the next chat's; a send waiting in a chat that does not exist goes.
    if (previous !== undefined && !this.#replying.has(previous)) this.#live.delete(previous);
    this.#finishedSeen.clear();
    this.#dropPendingOfStrangers();
    this.#clearProblem('thread');
    this.#changed();
    this.#track(this.#readNewest(), 'thread');
  }

  async older(): Promise<void> {
    const chat = this.#openId;
    const before = this.#nextBefore;
    if (this.#isDestroyed() || chat === undefined || before === undefined || this.#team !== 'up' || this.#olderBusy)
      return;
    this.#olderBusy = true;
    const opened = this.#opened;
    try {
      const answer = await this.#client.listMessages(chat, before);
      // Another chat, or a newest page that no longer reaches back to what this one was to follow: nothing of it is used.
      if (this.#isDestroyed() || opened !== this.#opened || before !== this.#nextBefore) return;
      if (answer.ok) {
        this.#clearProblem('thread');
        for (const message of answer.value.messages) this.#saved.set(message.seq, message);
        this.#nextBefore = answer.value.next;
      } else this.#setProblem('thread', wording('Earlier messages could not be read', answer.failure));
      this.#changed();
    } finally {
      this.#olderBusy = false;
    }
  }

  async rename(id: string, title: string): Promise<boolean> {
    if (this.#isDestroyed()) return false;
    const answer = await this.#client.renameSession(id, title);
    if (this.#isDestroyed()) return false;
    if (answer.ok) {
      this.#clearProblem('action');
      // The answer is the chat as it was when it was renamed: only its title is taken, and only of a chat still held.
      this.#retitle(id, answer.value.title);
    } else
      this.#setProblem(
        'action',
        changeWording('The chat could not be renamed', 'The chat may not have been renamed', answer.failure),
      );
    this.#changed();
    return answer.ok;
  }

  async stop(): Promise<void> {
    const chat = this.#openId;
    if (this.#isDestroyed() || chat === undefined || !this.#replying.has(chat)) return;
    this.#stopAsked.add(chat);
    // A reply that has not begun has no id to stop (a send waits for it): the stop is kept and sent when the stream gives it (N6).
    if (!this.#replyIds.has(chat) && this.#pendingOf(chat).length > 0) {
      this.#stopOwed.add(chat);
      this.#changed();
      return;
    }
    this.#changed();
    await this.#stopReplyOf(chat);
  }

  sending(send: Sending): void {
    if (this.#isDestroyed()) return;
    if (send.fresh === true) this.#began.add(send.chat);
    this.open(send.chat);
    // A chat that is not made yet has nothing to read: its thread is empty, and what the channel tells of it is shown.
    if (this.#unmade(send.chat)) this.#loaded = true;
    this.#pending.set(send.key, {
      chat: send.chat,
      key: send.key,
      text: send.text,
      baseSeq: Math.max(0, ...this.#saved.keys()),
      loaded: this.#loaded,
      after: this.#pageReads.current(),
    });
    // A new reply is coming: what is left of an older one is not its words. A reply that is being written is still the
    // one shown, with its words, and the new one follows it (N3).
    if (!this.#replyIds.has(send.chat) && !this.#replying.has(send.chat)) {
      this.#live.delete(send.chat);
      this.#finishedSeen.delete(send.chat);
      this.#beginsNow(send.chat);
    }
    this.#changed();
  }

  sendFailed(key: string): void {
    if (this.#isDestroyed()) return;
    const pending = this.#pending.get(key);
    if (pending !== undefined) {
      this.#pending.delete(key);
      // A reply the stream has seen begin is being written whatever became of the send, and so is one that another send
      // still waits for; nothing else is.
      if (!this.#replyIds.has(pending.chat) && this.#pendingOf(pending.chat).length === 0) this.#endReply(pending.chat);
    }
    this.#changed();
  }

  /**
   * Deletes a chat. A chat that is answering is refused `session_busy`; then, at most three times (O7, R181): the reply
   * is stopped by its id, whichever chat it is in (the id is known from the stream; when it is not, the chat's newest
   * page is read once for it), the event that the reply was saved is waited for (at most 20 s), the chat is read again,
   * and the delete is repeated if it is no longer answering (R128: a call that changes something is not repeated on what
   * it was before the wait). A busy answer is not a failure to show until the repeats are used.
   */
  async remove(id: string): Promise<void> {
    if (this.#isDestroyed()) return;
    let answer = await this.#client.deleteSession(id);
    for (let repeat = 0; repeat <= MAX_REPEATS; repeat += 1) {
      if (this.#isDestroyed()) return;
      if (answer.ok) {
        this.#clearProblem('action');
        this.#forget(id);
        this.#changed();
        return;
      }
      if (answer.failure.code !== 'session_busy') {
        this.#setProblem(
          'action',
          changeWording('The chat could not be deleted', 'The chat may not have been deleted', answer.failure),
        );
        this.#changed();
        return;
      }
      if (repeat === MAX_REPEATS) {
        this.#setProblem('action', wording('The chat is still answering, so it was not deleted', answer.failure));
        this.#changed();
        return;
      }
      const state = await this.#finishReply(id);
      if (state === 'ended') return;
      if (state === 'idle') answer = await this.#client.deleteSession(id);
    }
  }

  async refresh(): Promise<void> {
    if (this.#isDestroyed()) return;
    const mine = this.#runReads.begin();
    let done: Awaited<ReturnType<ApplicationHost['run']>>;
    try {
      done = await this.#host.run();
    } catch (error) {
      if (!this.#isDestroyed() && this.#runReads.isCurrent(mine))
        this.#unexpected('team', 'The team could not be read', error);
      return;
    }
    if (this.#isDestroyed() || !this.#runReads.isCurrent(mine)) return;
    if (!done.ok) {
      this.#setProblem('team', `The team could not be read (${done.detail})`);
      this.#changed();
      return;
    }
    this.#clearProblem('team');
    this.#prompts = done.run.prompts ?? [];
    if (done.run.up) this.#teamUp();
    else {
      this.#notRunning = 0;
      this.#teamDown();
    }
    this.#changed();
  }

  // ---- the snapshot ------------------------------------------------------------------------------------------------

  #build(): Snapshot {
    const chat = this.#openId;
    const live = this.#liveReply(chat);
    const open = chat === undefined ? undefined : this.#sessions.find((s) => s.id === chat);
    return {
      sessions: [...this.#sessions],
      ...(this.#usage === undefined ? {} : { usage: { ...this.#usage } }),
      ...(chat === undefined ? {} : { openId: chat }),
      messages: [...this.#saved.values()].sort((a, b) => a.seq - b.seq),
      olderLeftOut: open?.olderLeftOut ?? false,
      hasOlder: this.#nextBefore !== undefined,
      ...(live === undefined ? {} : { live }),
      waiting: this.#waiting(chat),
      answering: live !== undefined,
      stopping: live !== undefined && chat !== undefined && this.#stopAsked.has(chat),
      ...(live !== undefined && chat !== undefined && this.#quiet.has(chat) ? { quiet: true as const } : {}),
      team: this.#team,
      problems: [...this.#problems].map(([about, text]) => ({ about, text })),
      skipped: this.#skipped,
    };
  }

  #liveReply(chat: string | undefined): LiveReply | undefined {
    if (chat === undefined || !this.#replying.has(chat)) return undefined;
    const data = this.#live.get(chat);
    const parts = (data?.parts ?? []).map((part) => part.text);
    return {
      parts,
      ...(data?.searching === undefined ? {} : { searching: data.searching.query }),
      ...(data?.reading === undefined ? {} : { reading: data.reading.pages }),
      // A reply with no words is thinking whatever is known: the flag says so only of one that has words.
      ...(data?.thinking === true && parts.length > 0 ? { thinking: true as const } : {}),
    };
  }

  /**
   * What waits in the open chat: what the channel posted and nothing saved holds, then what the daemon holds, then what
   * was just sent, in the order pressed (unless the daemon holds it already, under its key).
   */
  #waiting(chat: string | undefined): Waiting[] {
    if (chat === undefined) return [];
    const held: Waiting[] = this.#prompts
      .filter((prompt) => prompt.thread === chat)
      .map((prompt) => ({
        key: prompt.key,
        text: prompt.text,
        state: prompt.state,
        ...(prompt.reason === undefined ? {} : { reason: prompt.reason }),
        ...(prompt.detail === undefined ? {} : { detail: prompt.detail }),
      }));
    // What was sent and the daemon does not hold yet (it holds it under the same key when the team is not up), as pressed.
    const sent: Waiting[] = this.#pendingOf(chat)
      .filter((pending) => !held.some((waiting) => waiting.key === pending.key))
      .map((pending) => ({ key: pending.key, text: pending.text, state: 'held' }));
    return [...(this.#loaded ? this.#posted(chat) : []), ...held, ...sent];
  }

  /** The sends pressed in a chat that no saved message holds yet, in the order pressed. */
  #pendingOf(chat: string): Pending[] {
    return [...this.#pending.values()].filter((pending) => pending.chat === chat);
  }

  #posted(chat: string): Waiting[] {
    const saved = this.#savedConversations();
    return [...this.#told.values()]
      .filter((told) => told.thread === chat && !saved.has(told.conversation))
      .sort((a, b) => (a.at < b.at ? -1 : Number(a.at > b.at)))
      .flatMap((told): Waiting[] => {
        const reply = this.#answered.get(told.conversation);
        // A reply that was only replayed is an answer from before this page was opened: the message is not this page's to show.
        if (reply?.history === true) return [];
        return [
          reply === undefined
            ? { key: told.conversation, text: told.text, state: 'held' }
            : { key: told.conversation, text: told.text, state: 'not_sent', refusal: reply.text },
        ];
      });
  }

  /** The conversations the open chat's saved messages of the person's hold. */
  #savedConversations(): Set<string> {
    return new Set(
      [...this.#saved.values()].flatMap((m) =>
        m.role === 'user' && m.conversation !== undefined ? [m.conversation] : [],
      ),
    );
  }

  /** Tells the subscribers of a change, each of them even if one throws: its error is raised apart, not lost. */
  #changed(): void {
    if (this.#isDestroyed()) return;
    this.#snapshot = this.#build();
    for (const subscriber of [...this.#subscribers]) {
      try {
        subscriber();
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  // ---- problems ----------------------------------------------------------------------------------------------------

  #setProblem(about: ProblemAbout, text: string): void {
    this.#problems.set(about, text);
  }

  #clearProblem(about: ProblemAbout): void {
    this.#problems.delete(about);
  }

  #unexpected(about: ProblemAbout, what: string, error: unknown): void {
    this.#setProblem(about, `${what} (${error instanceof Error ? error.message : String(error)})`);
    this.#changed();
  }

  /** A read or a call run apart: what it throws is a failure of `about`, shown. */
  #track(work: Promise<unknown>, about: ProblemAbout): void {
    work.catch((error: unknown) => {
      if (!this.#isDestroyed()) this.#unexpected(about, 'The page could not finish what it was doing', error);
    });
  }

  // ---- the team ----------------------------------------------------------------------------------------------------

  #openFeed(): void {
    const token = {};
    this.#feedToken = token;
    this.#feed = this.#client.watchChats(
      (update) => {
        if (this.#feedToken === token) this.#onUpdate(update);
      },
      (failure) => {
        if (this.#feedToken === token) this.#onFeedEnd(failure);
      },
    );
    this.#track(this.#reload(), 'chats');
  }

  #closeFeed(): void {
    const stop = this.#feed;
    this.#feed = undefined;
    this.#feedToken = undefined;
    stop?.();
  }

  /**
   * A read says the team is up. The feed opens once for each start, when the team was not up before; after a feed ended
   * `not_running` the next read that says up opens it once more (the end may be the race of the start), and after a
   * second end in the same start the team is not taken for up until a read has seen it down (R129, N4).
   */
  #teamUp(): void {
    if (this.#notRunning >= NOT_RUNNING_LATCH) return;
    const wasUp = this.#team === 'up';
    this.#team = 'up';
    if (wasUp) return;
    this.#openFeed();
    // A reply that waited for the start has said nothing while there was no team to write it: its clock starts now.
    for (const chat of this.#replying) this.#heardFrom(chat);
  }

  /**
   * The team is not up: its feed is closed. A team that was up and is no more has cut the replies it was writing, and
   * their live words go; one that was never up (a send waits for it to start) has cut nothing, and keeps them.
   */
  #teamDown(): void {
    const wasUp = this.#team === 'up';
    this.#team = 'stopped';
    this.#closeFeed();
    // No team writes a reply now: nothing is quiet, and nothing is timed.
    for (const chat of [...this.#quietClocks.keys(), ...this.#quiet]) this.#hush(chat);
    if (!wasUp) return;
    this.#replying.clear();
    this.#replyIds.clear();
    this.#pendingFinish.clear();
    this.#finishedSeen.clear();
    this.#stopAsked.clear();
    this.#stopOwed.clear();
    this.#live.clear();
  }

  #onFeedEnd(failure: Failure): void {
    this.#feed = undefined;
    this.#feedToken = undefined;
    if (failure.code === 'not_running') {
      this.#notRunning += 1;
      this.#teamDown();
    } else this.#setProblem('chats', wording('The live updates of the chats ended', failure));
    this.#changed();
  }

  // ---- the chats ----------------------------------------------------------------------------------------------------

  async #reload(): Promise<void> {
    await Promise.all([this.#readList(), this.#readNewest()]);
  }

  async #readList(): Promise<void> {
    if (this.#isDestroyed()) return;
    const mine = this.#listReads.begin();
    const touched = new Map<string, Session | undefined>();
    this.#touched = touched;
    const usageEvents = this.#usageEvents;
    const read = await this.#fetchList(mine);
    if (read === undefined) return;
    this.#touched = undefined;
    // What the stream said meanwhile is newer than what the pages held.
    const merged = new Map(read.sessions.map((session) => [session.id, session]));
    for (const [id, session] of touched) {
      if (session === undefined) merged.delete(id);
      else merged.set(id, session);
    }
    const held = this.#sessions.map((session) => session.id);
    this.#sessions = [...merged.values()].sort(newestFirst);
    if (this.#usageEvents === usageEvents) this.#usage = read.usage;
    if (read.complete) {
      // A chat the page held and the whole list no longer has was deleted while the page was not told: it closes.
      for (const id of held) if (!merged.has(id)) this.#forget(id);
      this.#pruneChannel();
      this.#clearProblem('chats');
    } else this.#setProblem('chats', `Only the newest ${String(MAX_LIST_PAGES * PAGE_OF_CHATS)} chats are shown`);
    this.#changed();
    this.#readUnread();
  }

  /** Every page of the chats. Nothing when a newer read took over, the state is destroyed, or a page could not be read (shown). */
  async #fetchList(
    mine: number,
  ): Promise<
    { readonly sessions: Session[]; readonly usage: Usage | undefined; readonly complete: boolean } | undefined
  > {
    const sessions: Session[] = [];
    let usage: Usage | undefined;
    let before: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const answer = await this.#client.listSessions(before);
      if (this.#isDestroyed() || !this.#listReads.isCurrent(mine)) return undefined;
      if (!answer.ok) {
        this.#touched = undefined;
        this.#setProblem('chats', wording('The chats could not be read', answer.failure));
        this.#changed();
        return undefined;
      }
      sessions.push(...answer.value.sessions);
      usage = answer.value.usage;
      before = answer.value.next;
      if (before === undefined) break;
    }
    return { sessions, usage, complete: before === undefined };
  }

  /** A chat as the server says it is. Whether its reply is being written is what the stream's `message` and a page say. */
  #applySession(session: Session): void {
    this.#sessions = [...this.#sessions.filter((s) => s.id !== session.id), session].sort(newestFirst);
    this.#touched?.set(session.id, session);
    this.#readUnread();
  }

  /** The title of a chat the page holds; nothing for one it does not (it was deleted, or never seen). */
  #retitle(id: string, title: string): void {
    const held = this.#sessions.find((session) => session.id === id);
    if (held === undefined) return;
    const renamed: Session = { ...held, title };
    this.#sessions = this.#sessions.map((session) => (session.id === id ? renamed : session));
    this.#touched?.set(id, renamed);
  }

  /** A chat is gone: everything the page held of it goes, and if it was open the page is on a new chat. */
  #forget(id: string): void {
    this.#sessions = this.#sessions.filter((s) => s.id !== id);
    this.#touched?.set(id, undefined);
    this.#endReply(id);
    this.#pendingFinish.delete(id);
    this.#finishedSeen.delete(id);
    this.#dropPendingOf(id);
    this.#stamps.delete(id);
    this.#began.delete(id);
    this.#exists.delete(id);
    for (const [conversation, told] of this.#told) {
      if (told.thread !== id) continue;
      this.#told.delete(conversation);
      this.#answered.delete(conversation);
    }
    this.#notifyFinished(id, 'gone');
    if (this.#openId === id) {
      this.#openId = undefined;
      this.#resetThread();
      this.#clearProblem('thread');
    }
  }

  #resetThread(): void {
    this.#opened += 1;
    this.#saved = new Map();
    this.#nextBefore = undefined;
    this.#loaded = false;
    this.#unread = undefined;
  }

  #onUpdate(update: Update): void {
    // A feed that says something is a team that runs: a later `not_running` end is a first one again.
    this.#notRunning = 0;
    if (update.kind === 'reset') this.#track(this.#reload(), 'chats');
    else if (update.kind === 'unknown') {
      this.#skipped += 1;
      this.#changed();
    } else this.#onChatEvent(update.event);
  }

  #onChatEvent(event: ChatEvent): void {
    switch (event.t) {
      case 'session':
        this.#applySession(event.session);
        break;
      case 'message':
        this.#onMessage(event.chat, event.id, event.state);
        break;
      case 'deleted':
        this.#forget(event.id);
        break;
      case 'usage':
        this.#usage = event.usage;
        this.#usageEvents += 1;
        break;
    }
    this.#changed();
  }

  // ---- the messages of the open chat ------------------------------------------------------------------------------

  #onMessage(chat: string, id: string, state: Message['state']): void {
    this.#exists.add(chat);
    if (state === 'answering') this.#begun(chat, id);
    else this.#finished(chat);
    if (chat === this.#openId) this.#track(this.#readNewest(), 'thread');
  }

  async #readNewest(): Promise<void> {
    const chat = this.#openId;
    if (this.#isDestroyed() || chat === undefined || this.#team !== 'up') return;
    // A chat that is not made yet is asked nothing: its thread is empty until the server says the chat is there (the list, the
    // feed, the stream), and then it is read.
    if (this.#unmade(chat)) {
      this.#unread = chat;
      this.#loaded = true;
      this.#changed();
      return;
    }
    const opened = this.#opened;
    const mine = this.#pageReads.begin();
    const stamp = this.#stamps.get(chat) ?? 0;
    // The calls whose words were shown when this read began: a row with no calls names them by position (N1).
    const shown = this.#shownCalls(chat);
    const answer = await this.#client.listMessages(chat);
    if (this.#isDestroyed() || opened !== this.#opened || !this.#pageReads.isCurrent(mine)) return;
    // A chat that is not there yet is an empty one: its first message is what makes it.
    if (answer.ok || answer.failure.code === NOT_FOUND) {
      this.#clearProblem('thread');
      const page = answer.ok ? answer.value : { messages: [] };
      this.#mergeNewest(page.messages, 'next' in page ? page.next : undefined);
      this.#loaded = true;
      this.#resolvePending(chat, mine);
      this.#dropSavedTold();
      this.#settle(chat, page.messages, stamp, shown);
    } else {
      this.#setProblem('thread', wording('The messages of this chat could not be read', answer.failure));
      this.#settle(chat, undefined, stamp, shown);
    }
    this.#changed();
  }

  /**
   * Whether `chat` is a chat the person began, or one the daemon holds a prompt for the team to start that nothing has yet said
   * is made: not in the list, and no event of the stream has come from it. A prompt that was not sent says nothing of its chat,
   * which may have its history (the list may not hold it). The agent makes a chat with its first message, so asking for its
   * messages before then can only be answered `not_found`.
   */
  #unmade(chat: string): boolean {
    if (this.#exists.has(chat) || this.#sessions.some((session) => session.id === chat)) return false;
    return this.#began.has(chat) || this.#prompts.some((prompt) => prompt.thread === chat && prompt.state === 'held');
  }

  /** The open chat was not asked for because it was not made; if the server has said it is, it is read now. */
  #readUnread(): void {
    const chat = this.#unread;
    if (chat === undefined || chat !== this.#openId || this.#unmade(chat)) return;
    this.#unread = undefined;
    this.#track(this.#readNewest(), 'thread');
  }

  /** Puts the newest page in: the older pages already read stay if it reaches back to them, and go if it does not. */
  #mergeNewest(page: readonly Message[], next: number | undefined): void {
    const fetched = new Map(page.map((message) => [message.seq, message]));
    const oldest = Math.min(...fetched.keys());
    const newestHeld = Math.max(0, ...this.#saved.keys());
    const reaches = next !== undefined && this.#saved.size > 0 && oldest <= newestHeld + 1;
    const older = reaches ? [...this.#saved].filter(([seq]) => seq < oldest) : [];
    this.#saved = new Map([...older, ...fetched]);
    this.#nextBefore = older.length > 0 ? this.#nextBefore : next;
  }

  // ---- the reply being written -----------------------------------------------------------------------------------

  #touch(chat: string): void {
    this.#stamps.set(chat, (this.#stamps.get(chat) ?? 0) + 1);
  }

  #beginsNow(chat: string): void {
    this.#replying.add(chat);
    this.#touch(chat);
    this.#heardFrom(chat);
  }

  /**
   * A sign of the reply being written in `chat` (it began, a word, a thought, a tool call begun or ended): it is not quiet,
   * and its clock starts again. A chat that is not writing a reply has no clock.
   */
  #heardFrom(chat: string): void {
    this.#quietClocks.get(chat)?.();
    this.#quietClocks.delete(chat);
    const was = this.#quiet.delete(chat);
    if (this.#replying.has(chat) && !this.#finishedSeen.has(chat) && this.#team === 'up') {
      this.#quietClocks.set(
        chat,
        this.#after(QUIET_MS, () => {
          this.#quietClocks.delete(chat);
          if (this.#isDestroyed()) return;
          this.#quiet.add(chat);
          if (chat === this.#openId) this.#changed();
        }),
      );
    }
    if (was && chat === this.#openId) this.#changed();
  }

  /** The reply of `chat` is over, or the team is down: no clock, and not quiet. */
  #hush(chat: string): void {
    this.#quietClocks.get(chat)?.();
    this.#quietClocks.delete(chat);
    this.#quiet.delete(chat);
  }

  /**
   * The stream says a reply began (or, after a tool call or a round, that its saved row has more). A reply seen again
   * keeps what it has, and so does one that has no earlier reply to part from: the words the watch brought before this
   * event, and those of the press of Send, are its own. A reply that follows another starts clean: the words of one that
   * was seen to end, and are still shown until its page is read, are not the new one's (N2).
   *
   * Not told apart (L1, accepted): a reply whose begin and finish events were both lost, followed by one that begins before
   * any page is read. Its words were kept as early words, and nothing here (no id, no end seen) says they are another's, so
   * they are shown as the new reply's until the next page read, whose saved reply replaces them. Telling them apart needs
   * the `seq` of the event against the newest held, which the page cannot trust before it has read the chat.
   */
  #begun(chat: string, reply: string): void {
    const known = this.#replyIds.get(chat);
    // A reply that has another's id is the next one, whose predecessor's end was not seen.
    if (known !== undefined && known !== reply) this.#markOver(chat);
    this.#dropOver(chat);
    this.#knowReply(chat, reply);
    this.#finishedSeen.delete(chat);
    this.#pendingFinish.delete(chat);
    this.#beginsNow(chat);
  }

  /** The id of the reply being written in a chat is known; a Stop that waited for it is sent now (N6). */
  #knowReply(chat: string, reply: string): void {
    this.#replyIds.set(chat, reply);
    if (this.#stopOwed.delete(chat)) this.#track(this.#stopChat(chat, reply), 'action');
  }

  /** The stream says a reply is over. The open chat keeps its live reply until the page that holds the saved one is read. */
  #finished(chat: string): void {
    this.#replyIds.delete(chat);
    this.#stopAsked.delete(chat);
    this.#stopOwed.delete(chat);
    this.#notifyFinished(chat);
    this.#hush(chat);
    if (chat === this.#openId) {
      this.#pendingFinish.add(chat);
      this.#finishedSeen.add(chat);
      this.#markOver(chat);
    } else this.#endReply(chat);
  }

  #endReply(chat: string): void {
    this.#hush(chat);
    this.#replying.delete(chat);
    this.#replyIds.delete(chat);
    this.#stopAsked.delete(chat);
    this.#stopOwed.delete(chat);
    this.#live.delete(chat);
  }

  /** The words shown now belong to a reply that ended: their calls are late from here on, and the words go at the next reply. */
  #markOver(chat: string): void {
    const live = this.#live.get(chat);
    if (live === undefined) return;
    for (const part of live.parts) {
      part.over = true;
      if (part.call !== undefined) live.late.add(part.call);
    }
  }

  /** The words of a reply that ended and is saved are no more shown as the words being written. */
  #dropOver(chat: string): void {
    const live = this.#live.get(chat);
    if (live === undefined) return;
    live.parts.splice(0, live.parts.length, ...live.parts.filter((part) => part.over !== true));
  }

  /** The calls that wrote the words shown in a chat now. */
  #shownCalls(chat: string): Set<string> {
    const parts = this.#live.get(chat)?.parts ?? [];
    return new Set(parts.flatMap((part) => (part.call === undefined ? [] : [part.call])));
  }

  /**
   * A read of the open chat's newest page has landed (`rows`) or failed. A reply the page holds as `answering` is still
   * being written. Otherwise the reply is over when the stream said so, or when nothing of it was seen since the read was
   * begun: a finish that was lost is found this way. The words of a reply the stream said was over are in the page.
   */
  #settle(chat: string, rows: readonly Message[] | undefined, stamp: number, shown: ReadonlySet<string>): void {
    const writing = rows?.find((message) => message.state === 'answering');
    if (rows !== undefined && this.#pendingFinish.has(chat)) this.#dropOver(chat);
    if (writing !== undefined) {
      this.#replying.add(chat);
      this.#knowReply(chat, writing.id);
      this.#fillLive(chat, writing, shown);
    } else if (this.#isOver(chat, rows, stamp)) this.#endReply(chat);
    this.#pendingFinish.delete(chat);
  }

  /** A page without the reply being written: it is over if the stream said so or nothing of it was seen since the read began. */
  #isOver(chat: string, rows: readonly Message[] | undefined, stamp: number): boolean {
    // A send that no saved message holds yet has a reply that has not begun: a page that lacks it says nothing.
    if (this.#pendingOf(chat).length > 0) return false;
    return this.#pendingFinish.has(chat) || (rows !== undefined && (this.#stamps.get(chat) ?? 0) === stamp);
  }

  /**
   * The words of a page read in the middle of a reply: the text parts of the saved row, which the image saves after each
   * tool call and each round, each naming the model call that wrote it (R191). A row whose parts all name their calls
   * sets the text of those calls, by call; one that does not (an older image) is met by position.
   */
  #fillLive(chat: string, row: Message, shown: ReadonlySet<string>): void {
    const saved = row.parts.flatMap((part) =>
      part.kind === 'text' && part.text !== undefined && part.text !== ''
        ? [{ text: part.text, ...(part.call === undefined ? {} : { call: part.call }) }]
        : [],
    );
    const live = this.#live.get(chat) ?? newLive();
    this.#live.set(chat, live);
    const named = saved.flatMap((part) => (part.call === undefined ? [] : [{ text: part.text, call: part.call }]));
    if (named.length === saved.length) this.#fillByCall(live, named);
    else this.#fillByPosition(live, saved, shown);
  }

  /**
   * The row names the calls of its parts: their text is set (never to fewer words than are shown, which is a row that is
   * older), and their later words are late. A call it does not name keeps what arrived and goes on, after the parts of the
   * row, so that a round the watch lost is supplied and the round being written is not (N1, N7).
   */
  #fillByCall(live: LiveData, saved: readonly { readonly text: string; readonly call: string }[]): void {
    const named = new Set(saved.map((part) => part.call));
    const taken = saved.map((part): LivePart => {
      const shown = live.parts.find((one) => one.call === part.call);
      if (shown !== undefined && shown.text.length > part.text.length) return shown;
      live.late.add(part.call);
      return { text: part.text, call: part.call };
    });
    // A part with no call comes only from a fill by position, and the row that names calls holds its words (B1).
    const rest = live.parts.filter((part) => part.call !== undefined && !named.has(part.call));
    live.parts.splice(0, live.parts.length, ...taken, ...rest);
  }

  /**
   * The row names no calls: its parts are taken when they are at least what is shown (more parts, or as many and no fewer
   * characters), so that a read that comes back older takes none of the words away; a part keeps the call of the part it
   * replaces, and the later words of every call that was shown when the page was read are late (the rounds end before
   * the image saves them).
   */
  #fillByPosition(
    live: LiveData,
    saved: readonly { readonly text: string; readonly call?: string }[],
    shown: ReadonlySet<string>,
  ): void {
    const texts = saved.map((part) => part.text);
    const now = live.parts.map((part) => part.text);
    const older = texts.length < now.length || (texts.length === now.length && lengthOf(texts) < lengthOf(now));
    if (older) return;
    const taken = texts.map((text, index): LivePart => {
      const call = live.parts[index]?.call;
      return call === undefined ? { text } : { text, call };
    });
    live.parts.splice(0, live.parts.length, ...taken);
    for (const call of shown) live.late.add(call);
  }

  /** A saved message of the person's that came after a send was pressed is that send: the waiting item gives way to it. */
  #resolvePending(chat: string, read: number): void {
    const sends = this.#pendingOf(chat).filter((pending) => read > pending.after);
    if (sends.length === 0) return;
    const users = [...this.#saved.values()].filter((message) => message.role === 'user').sort((a, b) => a.seq - b.seq);
    // One saved message ends one send, the oldest that it can be (N5).
    const used = new Set<number>();
    for (const pending of sends) {
      const held = users.find(
        (message) =>
          !used.has(message.seq) &&
          message.seq > pending.baseSeq &&
          (pending.loaded || textOf(message.parts).trim() === pending.text.trim()),
      );
      if (held === undefined) continue;
      used.add(held.seq);
      this.#pending.delete(pending.key);
    }
  }

  #dropPendingOf(chat: string): void {
    for (const pending of this.#pendingOf(chat)) this.#pending.delete(pending.key);
  }

  /** A chat that is neither held nor open has no send waiting: the page was left before the chat was made. */
  #dropPendingOfStrangers(): void {
    for (const pending of [...this.#pending.values()])
      if (pending.chat !== this.#openId && !this.#sessions.some((session) => session.id === pending.chat))
        this.#pending.delete(pending.key);
  }

  /**
   * What the channel told of a message that a saved message of the open chat now holds is no more to be told (and one that
   * a saved message holds already is not kept: see `#onChannelMessage`), so that a page that later leaves the row out
   * does not bring the message back as waiting.
   */
  #dropSavedTold(): void {
    const saved = this.#savedConversations();
    for (const conversation of saved) {
      this.#told.delete(conversation);
      this.#answered.delete(conversation);
    }
  }

  /**
   * What the page keeps of the channel and of replies stays as small as the chats it holds: a told message, an answer,
   * a stamp or a send of a chat that is neither held nor open goes, and so does an answer whose message is not told.
   */
  #pruneChannel(): void {
    const held = new Set(this.#sessions.map((session) => session.id));
    if (this.#openId !== undefined) held.add(this.#openId);
    for (const [conversation, told] of this.#told) if (!held.has(told.thread)) this.#told.delete(conversation);
    for (const conversation of this.#answered.keys())
      if (!this.#told.has(conversation)) this.#answered.delete(conversation);
    for (const chat of this.#stamps.keys()) if (!held.has(chat)) this.#stamps.delete(chat);
    for (const pending of [...this.#pending.values()]) if (!held.has(pending.chat)) this.#pending.delete(pending.key);
  }

  async #stopChat(chat: string, reply: string): Promise<boolean> {
    const answer = await this.#client.stopReply(chat, reply);
    if (this.#isDestroyed()) return false;
    if (answer.ok) this.#clearProblem('action');
    else this.#setProblem('action', wording('The reply could not be stopped', answer.failure));
    // A stop that stopped nothing (it failed, or no reply was being written) is not waited for any more.
    const stopped = answer.ok && answer.value;
    if (!stopped) this.#stopAsked.delete(chat);
    this.#changed();
    return stopped;
  }

  /**
   * Stops the reply of any chat by its id (R181). The id is known from the stream's `answering` event; when a chat is
   * answering and none is known, its newest page is read once for the row that is. A chat with no reply being written
   * has none to stop, and nothing is asked.
   */
  async #stopReplyOf(chat: string): Promise<void> {
    const reply = this.#replyIds.get(chat) ?? (this.#isAnswering(chat) ? await this.#findReply(chat) : undefined);
    if (this.#isDestroyed()) return;
    if (reply === undefined) {
      this.#stopAsked.delete(chat);
      this.#changed();
      return;
    }
    await this.#stopChat(chat, reply);
  }

  /** The id of the reply being written in a chat, from its newest page; shown as a failure of the action if it cannot be read. */
  async #findReply(chat: string): Promise<string | undefined> {
    const page = await this.#client.listMessages(chat);
    if (this.#isDestroyed()) return undefined;
    if (!page.ok) {
      if (page.failure.code !== NOT_FOUND)
        this.#setProblem('action', wording('The reply to stop could not be found', page.failure));
      this.#changed();
      return undefined;
    }
    const id = page.value.messages.find((message) => message.state === 'answering')?.id;
    if (id !== undefined) this.#replyIds.set(chat, id);
    return id;
  }

  /**
   * After a busy answer to a delete: stops the reply (of any chat, R181), waits for the event that it was saved (or 20 s of
   * frames, which a hidden tab does not run: a removal begun before the tab was hidden ends when it is shown), and reads the chat. `idle`: it is not answering, delete it. `busy`: it is, go round again. `ended`: there
   * is nothing more to do (it is gone, the read failed and said so, or the state was destroyed).
   */
  async #finishReply(id: string): Promise<'idle' | 'busy' | 'ended'> {
    const finished = this.#waitFinished(id);
    await this.#stopReplyOf(id);
    const end = await finished;
    // The stream said the chat is gone (and `#forget` has taken it out), or the state is no more: nothing is read or deleted.
    if (this.#isDestroyed() || end === 'gone') return 'ended';
    return this.#readBeforeRepeat(id);
  }

  /** The chat as it is now, before the delete is made again (R128): gone, still answering, or ready. */
  async #readBeforeRepeat(id: string): Promise<'idle' | 'busy' | 'ended'> {
    const read = await this.#client.getSession(id);
    if (this.#isDestroyed()) return 'ended';
    if (!read.ok) {
      if (read.failure.code === NOT_FOUND) this.#forget(id);
      else this.#setProblem('action', wording('The chat could not be read before it was deleted again', read.failure));
      this.#changed();
      return 'ended';
    }
    this.#applySession(read.value);
    this.#changed();
    return read.value.answering ? 'busy' : 'idle';
  }

  #isAnswering(chat: string): boolean {
    return this.#replying.has(chat) || this.#sessions.find((s) => s.id === chat)?.answering === true;
  }

  /** Resolves when the stream says the chat's reply is over, the chat is gone, the state is destroyed, or 20 s have passed. */
  #waitFinished(chat: string): Promise<WaitEnd> {
    if (!this.#isAnswering(chat)) return Promise.resolve('saved');
    return new Promise<WaitEnd>((resolve) => {
      let cancel = (): void => undefined;
      const finish = (end: WaitEnd): void => {
        cancel();
        this.#waiters.get(chat)?.delete(finish);
        resolve(end);
      };
      const waiting = this.#waiters.get(chat) ?? new Set<(end: WaitEnd) => void>();
      waiting.add(finish);
      this.#waiters.set(chat, waiting);
      cancel = this.#after(WAIT_FINISHED_MS, () => {
        finish('late');
      });
    });
  }

  #notifyFinished(chat: string, end: WaitEnd = 'saved'): void {
    for (const finish of [...(this.#waiters.get(chat) ?? [])]) finish(end);
  }

  /** Calls `then` after `ms` of the page's frames, which a page may use where it may not use a timer; returns what cancels it. */
  #after(ms: number, then: () => void): () => void {
    const started = this.#env.now();
    let frame: number | undefined;
    const tick = (now: number): void => {
      frame = undefined;
      if (now - started >= ms) then();
      else frame = this.#env.requestFrame(tick);
    };
    frame = this.#env.requestFrame(tick);
    return () => {
      if (frame !== undefined) this.#env.cancelFrame(frame);
      frame = undefined;
    };
  }

  // ---- the channel -------------------------------------------------------------------------------------------------

  #onRunEvent(event: RunEvent): void {
    switch (event.type) {
      case 'message':
        this.#onChannelMessage(event);
        break;
      case 'agent_joined':
      case 'agent_left':
        this.#track(this.refresh(), 'team');
        break;
      case 'gap':
        // Events of the channel were lost and the host asks for its history again: what it told may be out of date.
        this.#track(this.refresh(), 'team');
        this.#track(this.#readNewest(), 'thread');
        break;
      case 'error':
        this.#setProblem('team', `${event.reason}: ${event.detail}`);
        this.#changed();
        break;
      case 'model_start':
        // A round begins: its words are a part of their own, by its call, whenever they come. Until they do, the model is
        // thinking (unless words of this call came first: the watch and the stream are two connections).
        this.#onLive(event.thread, (live) => {
          if (!live.parts.some((part) => part.call === event.call)) live.thinking = true;
        });
        break;
      case 'model_delta':
        if (event.part === 'text' && event.text !== undefined && event.text !== '') {
          const text = event.text;
          this.#onLive(event.thread, (live) => {
            if (!live.late.has(event.call)) delete live.thinking;
            this.#addText(live, event.call, text);
          });
        } else this.#heardOf(event.thread);
        break;
      case 'tool_start':
        this.#onLive(event.thread, (live) => {
          this.#toolStarted(live, event);
        });
        break;
      case 'tool_done':
        this.#onLive(event.thread, (live) => {
          if (live.searching?.call === event.call) delete live.searching;
          if (live.reading?.call === event.call) delete live.reading;
          // The model reads what the tool gave before its next words.
          live.thinking = true;
        });
        break;
      case 'model_done':
      case 'tool_progress':
        this.#heardOf(event.thread);
        break;
      default:
        // An event of a type a later host sends: counted, and nothing else.
        this.#skipped += 1;
        this.#changed();
    }
  }

  /**
   * Changes the live data of a chat whose reply is being written. The open chat also keeps the words that come before
   * the stream says a reply began (the watch and the stream are two connections), unless a reply of it was seen to end
   * and none began since: those are late words of a reply that is over. The others' events are not this page's to keep.
   */
  #onLive(thread: string | undefined, change: (live: LiveData) => void): void {
    if (thread === undefined || !this.#takesLive(thread)) return;
    const live = this.#live.get(thread) ?? newLive();
    this.#live.set(thread, live);
    change(live);
    this.#touch(thread);
    this.#heardFrom(thread);
    if (thread === this.#openId) this.#changed();
  }

  /** A tool call began: a search says its query, a read how many pages; any other tool is the model's work. */
  #toolStarted(live: LiveData, event: Extract<RunEvent, { type: 'tool_start' }>): void {
    if (event.tool === 'search') {
      const query = queryOf(event.summary);
      if (query === undefined) delete live.searching;
      else live.searching = { query, call: event.call };
    } else if (event.tool === 'extract') live.reading = { pages: pagesOf(event.summary), call: event.call };
  }

  /** A sign of a reply that changes nothing it shows (a thought, a step of a tool, a round's end): its clock starts again. */
  #heardOf(thread: string | undefined): void {
    if (thread !== undefined && this.#takesLive(thread)) this.#heardFrom(thread);
  }

  #takesLive(thread: string): boolean {
    return this.#replying.has(thread) || (thread === this.#openId && !this.#finishedSeen.has(thread));
  }

  /**
   * A piece of text goes on the part of the call that wrote it, or begins a part of its own. Words of a call whose text a
   * saved row set, or whose reply ended, are late: they are in the saved text, and are dropped (N1, N2).
   */
  #addText(live: LiveData, call: string, text: string): void {
    if (live.late.has(call)) return;
    const part = live.parts.find((one) => one.call === call);
    if (part === undefined) live.parts.push({ text, call });
    else part.text = `${part.text}${text}`;
  }

  #onChannelMessage(event: MessageEvent): void {
    const thread = event.thread;
    if (thread === undefined) return;
    // A message that a saved message of the open chat holds already is nothing to wait for, and is not kept.
    const held = this.#savedConversations().has(event.conversation);
    if (event.kind === 'input' && event.user === this.#host.user && !held) this.#hear(event, thread);
    else if (event.kind === 'output' && !held) this.#hearAnswer(event);
    this.#changed();
    // A message replayed from the channel's history says nothing new of the run or of the chat; but for a chat the page has not
    // seen made, the end of its reply is told this way when the signals that it was made were lost.
    if (event.history) {
      this.#endTold(event, thread);
      return;
    }
    this.#track(this.refresh(), 'team');
    if (event.kind === 'output') this.#exists.add(thread);
    if (event.kind === 'output' && thread === this.#openId) this.#track(this.#readNewest(), 'thread');
  }

  /**
   * The channel replays a reply of the open chat, which the page began and has not seen made: the list did not hold it, the
   * feed did not say it (it ended, or was cut), and the live answer was missed (leftover 40, M3 of T23's review). The agent
   * saves a chat before it posts its reply, so a reply of the chat, however it reaches the page, says the chat is made, and its
   * end: the chat is read, once (it is made now, so this asks again for nothing), where the page stayed on the words it sent.
   */
  #endTold(event: MessageEvent, thread: string): void {
    if (event.kind !== 'output' || thread !== this.#openId || !this.#unmade(thread)) return;
    this.#exists.add(thread);
    this.#track(this.#readNewest(), 'thread');
  }

  #hear(event: MessageEvent, thread: string): void {
    this.#told.set(event.conversation, { conversation: event.conversation, thread, text: event.text, at: event.at });
    if (event.history) return;
    // The daemon posted a prompt it held: it is this message now, and the next read of the run will say so too.
    const posted = this.#prompts.findIndex((prompt) => prompt.thread === thread && prompt.text === event.text);
    if (posted >= 0) this.#prompts = this.#prompts.filter((_, index) => index !== posted);
    // What the person just sent is told: the channel's item takes its place, until a saved message holds it.
    const sent = this.#pendingOf(thread).find((pending) => pending.text === event.text);
    if (sent !== undefined) this.#pending.delete(sent.key);
  }

  #hearAnswer(event: MessageEvent): void {
    const known = this.#answered.get(event.conversation);
    if (known === undefined || (known.history && !event.history))
      this.#answered.set(event.conversation, { text: event.text, history: event.history });
  }
}

/**
 * The state of the page over a client and a host. `env` is the window's frames and clock for the wait of `remove`;
 * without it the global window's are used when they are first needed.
 */
export function createChatState(
  client: ChatClient,
  host: StateHost,
  env: StateEnv = browserEnv(globalThis),
): ChatState {
  return ChatStateMachine.start(client, host, env);
}
