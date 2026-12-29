// Chat's answering loop (docs/plans/chat.md 6.2, 6.4, 6.5, 6.8; part 3 tasks, 1.8, T18; R83, R84, R100, R101, R110, R126,
// R130, R164, R169, R182, R191, R200): for one message of a person, the model searches and reads within the caps, its reply
// is saved as it goes and finished, flushed and only then posted.
//
// What holds, whatever the model or a page says:
// - Web text reaches the model in `tool` messages alone; the one system message is the recipe's prompt, never a person's words.
// - The person's newest words reach the model with when they were sent, by this server's clock (`sentNote`), in that request
//   alone: the note is never saved, so the history holds the person's words alone.
// - A read is sent only an address the chat offered (R101), in the form it was offered, never as the model spelled it.
// - One reply a message: `begin` writes the person's row and an `answering` reply in one transaction, and `live.add` follows it
//   in the same synchronous run, so a delete's busy check (which reads `Live` alone) never sees a reply that is not live.
//   The reply is finished and flushed before it is posted, so a stop of the process at any point and the same delivery given
//   again end in one `done` reply: a key already answered posts what was saved, an interrupted one is answered again in place.
// - Each person's message touches that person's file and stream alone: the user is a parameter of every call, never state.
//
// Loaded by the image's entry through run.ts, under `node --experimental-strip-types`: no enum, no parameter property.

import type { AgentContext, AgentLog, DeliveryHandler } from '../../../src/agent-sdk/index.js';
import type { StreamedChat } from '../../../src/agent-sdk/stream-chat.js';
import { ToolCrashed, TurnBudget, type TurnTools } from '../../../src/agent-sdk/tools.js';
import { present } from '../../../src/shared/assert-present.js';
import { TOOL_FAILURE_REASONS } from '../../../src/shared/tools.js';
import type {
  ChatMessage,
  ChatRequest,
  ConversationMessage,
  PostRequest,
  ToolCall,
} from '../../../src/shared/protocol.js';
import type { UsageTeller } from './feed.js';
import { TURN_COST_BYTES, window, type Turn } from './history.js';
import type { Live } from './live.js';
import { Offered } from './offered.js';
import { addressKey, checkCitations, checkLinks, citedNumbers, clean, Numberer, shown } from './sources.js';
import { StoreDamaged, type Store } from './store.js';
import {
  callFits,
  CUT_MARK,
  fitParts,
  jsonBytes,
  MAX_CAME_FROM_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_PARTS_BYTES,
  MAX_QUERY_BYTES,
  MAX_READ_URL_BYTES,
  MAX_READ_URLS,
  MAX_READS,
  MAX_SEARCHES,
  MAX_TEXT_BYTES,
  MAX_TEXT_JSON_BYTES,
  shownUrl,
  textOf,
  utf8Bytes,
  type ChatEvent,
  type Message,
  type Part,
  type Read,
  type Search,
  type Session,
} from './types.js';

// ---- the bounds -------------------------------------------------------------------------------------------------------

/** The search tool's wire name: the pack grants `tavily/search`. */
export const SEARCH_TOOL = 'tavily__search';
/** The reading tool's wire name: the pack grants `tavily/extract`. */
export const READ_TOOL = 'tavily__extract';
/**
 * What the model is told of a call whose capability is off on this server (docs/plans/chat.md, "Capabilities"): the
 * daemon answered `capability_off` without reaching the provider, and the tool's description, as the launch offered it,
 * says what is off and who can turn it on. Nothing was done and nothing was spent.
 */
export const CAPABILITY_OFF =
  'This tool is off on this server, so it did nothing. Tell the person it is disabled, as its description says, and that the owner of this server can turn it on from the page. Answer from your own knowledge only if you say plainly that it does not come from the tool.';

/** Two bytes a token: what the budgets below reckon by. */
const BYTES_PER_TOKEN = 2;
/** The tokens kept for the prompt, the tool definitions and the note of when the message was sent (`sentNote`). */
const PROMPT_TOKENS = 8_192;
/** The most bytes of tool results one message's model is sent (R100). */
export const RESULT_TOTAL_BYTES = 65_536;
/** The least history the least window holds, in bytes: as much as the results. */
const LEAST_HISTORY_BYTES = 65_536;
/**
 * The least window over `maxTokens`, in tokens [O4]: 8,192 for the prompt and the tools, then at two bytes a token
 * 65,536 bytes of history, 65,536 of results and the longest text of a person's, 32,768: 8,192 + 163,840 / 2 = 90,112.
 */
export const WINDOW_RESERVE_TOKENS =
  PROMPT_TOKENS + (LEAST_HISTORY_BYTES + RESULT_TOTAL_BYTES + MAX_TEXT_BYTES) / BYTES_PER_TOKEN;
/** The most tool calls of one message that are answered with tools still offered [O3]: every call answered counts. */
export const MAX_CALLS = 8;
/** The most model calls of one message [O3]: the last is sent no tools. */
export const MAX_MODEL_CALLS = MAX_CALLS + 1;
/**
 * The loop's own bound on one message, in milliseconds: 70 minutes. The recipe's `messageTimeoutMs` (4,500,000, 75 minutes,
 * the floor of the ladder's one model rounded up to a minute) ends the whole agent for everybody, so a reply still going at
 * this bound ends failed with words, and the five minutes left cover its finish: one flush of the person's file, a post the
 * SDK bounds at 10 s, and the daemon's ack.
 */
export const MESSAGE_DEADLINE_MS = 4_200_000;
/** The most one tool result may be (the SDK's MAX_RESULT_BYTES, not exported): what a call must leave room for in the total. */
const RESULT_BYTES = 8_192;
/** The two quotes `JSON.stringify` puts round a string. */
const QUOTES_BYTES = 2;

/** What Chat says when it does not answer, or when an answer ends early. */
export const WORDS = {
  tooLong: 'That message is too long for Chat: please send a shorter one.',
  deleted: 'This chat was deleted, so nothing more can be added to it. Start a new chat to go on.',
  full: 'Your chats are full: delete some chats to continue.',
  folderFull: "Chat's storage here is full, so this message was not saved. Ask the owner of this server to make room.",
  damaged:
    'Your chats could not be opened, so this message was not saved. The owner of this server can see why in its log.',
  stopped: 'Stopped.',
  empty: 'Chat could not write an answer to this. Please try again.',
  failed: 'Chat could not reach its model to finish this answer. Please try again in a moment.',
  fault:
    'Chat could not finish this answer because of a fault on this server. Its owner can see what happened in its log.',
  budget:
    "This server's budget for Chat's model is used up, so this answer could not be finished. Its owner can raise it.",
  late: 'This answer took too long and was ended. Please try again, perhaps with a narrower question.',
  limit:
    'Chat reached its limit of searches and reads for one message before it could write an answer from them. Asking a narrower question may help.',
  noRoom: 'The answer ran out of room before Chat could write it. Asking for less at once may help.',
  notErased:
    "This message could not be erased from this server's records. The owner of this server can see why in its log.",
  tooLarge:
    'This answer grew too large for the model to go on. Please ask again in a new chat, or with a narrower question.',
} as const;

// ---- what the loop is given -------------------------------------------------------------------------------------------

/** One delivery's means: main builds it from the delivery's AgentContext (`ioOf`); the scripted twin gives its own. */
export interface AnswerIo {
  /** `(request, onText, signal) => Promise<StreamedChat>` */
  readonly chat: AgentContext['streamChat'];
  /** `definitions`, and `run(call, budget): Promise<string>`, which takes no signal. */
  readonly tools: TurnTools;
  post(request: PostRequest): Promise<unknown>;
  erase(user: string, thread: string): Promise<void>;
  /** The agent's `saveState`: the daemon's checkpoint of the folder, once a finished reply is flushed (R234). */
  save(): Promise<void>;
  /** The only system message. */
  readonly prompt: string;
  readonly maxTokens: number;
  readonly contextSize: number;
}

/** The process's means: one store, one map of live replies, the stream, the clock, ids and the log. */
export interface AnswerDeps {
  readonly store: Store;
  readonly live: Live;
  /** Tells a person's stream: it logs and never throws (feed.ts's `publish`). */
  publish(user: string, event: ChatEvent): void;
  /** The one teller of a person's usage the routes use too (feed.ts's `usageTeller`, R211): `before` a write, `after` its save. */
  readonly usage: UsageTeller;
  now(): Date;
  /**
   * The IANA zone the sent note gives the time in (`sentNote`): the process's own (`serverTimeZone`), which the daemon
   * sets to the host's with `TZ`; a test or the eval pins its own.
   */
  readonly timeZone: string;
  /** The loop's clock's wait: over once `ms` have passed, or at once when `signal` is aborted; it never rejects. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  newId(): string;
  readonly log: AgentLog;
}

// ---- the budgets ------------------------------------------------------------------------------------------------------

/**
 * The bytes of history the model may be sent before `text` [O4]: `(contextSize − maxTokens − 8,192) × 2 − 65,536 − bytes of
 * text`, never below 0. The window less the reply's tokens and the 8,192 kept for the prompt and the tools, at two bytes a
 * token, less the 65,536 bytes of results and the person's new text. The eval scorer's `windowBytes` is the same.
 */
export function historyBytes(contextSize: number, maxTokens: number, text: string): number {
  return Math.max(
    0,
    (contextSize - maxTokens - PROMPT_TOKENS) * BYTES_PER_TOKEN - RESULT_TOTAL_BYTES - utf8Bytes(text),
  );
}

/**
 * What a request takes of the model's window, in bytes as the budgets reckon them: each message's words in UTF-8 and the
 * cost of its turn, the JSON of the calls it asks for, and the JSON of the tools offered. The loop sends no request over
 * `(contextSize − maxTokens) × 2`.
 */
export function requestBytes(request: ChatRequest): number {
  const messages = request.messages.reduce(
    (total, message) =>
      total +
      TURN_COST_BYTES +
      utf8Bytes(message.content) +
      (message.role === 'assistant' && message.toolCalls !== undefined ? jsonBytes(message.toolCalls) : 0),
    0,
  );
  return messages + (request.tools === undefined ? 0 : jsonBytes(request.tools));
}

/** Whether a person's text is too long to save [O11]: over 32,768 bytes, or over 40,000 bytes of JSON without its quotes. */
const tooLong = (text: string): boolean =>
  utf8Bytes(text) > MAX_TEXT_BYTES || jsonBytes(text) - QUOTES_BYTES > MAX_TEXT_JSON_BYTES;

// ---- when the person asked --------------------------------------------------------------------------------------------

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/**
 * The zone this process reads its clock in: the container's, which the daemon sets to the host's with `TZ` (AgentEnv), and
 * which is UTC when nothing sets it. Throws when the environment names a zone the runtime does not know (Node then resolves
 * none): the note never gives a time in a zone it cannot name.
 */
export function serverTimeZone(): string {
  // Typed as a string, but undefined at run time when TZ names an unknown zone (seen in node:alpine, 2026-12-19).
  const zone = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone as string | undefined;
  if (zone === undefined || zone === '') throw new RangeError('this process names no time zone it knows (TZ)');
  return zone;
}

/** A calendar date and wall-clock time as numbers. */
interface WallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

/** What reads a wall clock: `wallClock`, or a stand-in in a test. */
type ReadsClock = (at: Date, timeZone: string) => WallClock;

/** `at`'s calendar date and wall-clock time in `timeZone`, as numbers; throws RangeError for an invalid date or zone. */
function wallClock(at: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(
      present(
        parts.find((p) => p.type === type),
        `the ${type} of a date`,
      ).value,
    );
  return { year: part('year'), month: part('month'), day: part('day'), hour: part('hour'), minute: part('minute') };
}

/** The digits of a month, a day, an hour or a minute as written in a date: 05. */
const DIGITS = 2;
const two = (n: number): string => String(n).padStart(DIGITS, '0');

/**
 * The note the loop puts after the person's newest words, in that one request message alone (the owner, 2026-12-19: asked
 * about the weather, Chat answered about another date; "something should have … intuitively used the current date"): when
 * the message was sent, in the person's zone when the message carries one (`personsZone`, chat-vera R3, said as the
 * person's), else by this server's clock in `timeZone`, said as the server's with the person's zone not known, and that a
 * question depending on the date is about the date asked, counted from that one, searched for and answered for it.
 *
 * - It goes in the user message, not the system message, so the system message stays the recipe's prompt, the same every
 *   turn, and the model server's reuse of a chat's earlier prompt holds (channel.md, the prompt-prefix rule). It is never
 *   saved, so earlier turns carry no stale time. Its bytes come out of the 8,192 tokens kept for the prompt and the tools.
 * - It says the model may state the date: the recipe's prompt still says not to state today's date unless a result gives
 *   it, and the prompt's words are bound to the model's qualifying run (evals/chat), so that sentence changes with the next.
 * - It holds none of the words `fail`, `search` or `slow` alone, which the scripted twin (images/suite-app-chat) answers by:
 *   the tool's name is one word with its module's.
 *
 * Throws RangeError for an invalid date or zone: a message the channel dated is never one, and no day is guessed.
 */
export function sentNote(at: Date, timeZone: string, personsZone?: string, clock: ReadsClock = wallClock): string {
  const { year, month, day, hour, minute } = clock(at, personsZone ?? timeZone);
  const weekday = present(WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()], 'a weekday');
  const monthName = present(MONTHS[month - 1], 'a month');
  const whose =
    personsZone === undefined
      ? `${two(hour)}:${two(minute)} ${timeZone}, by this server's clock; the person's own time zone is not known. `
      : `${two(hour)}:${two(minute)} in the person's time zone; the server's clock is not used. `;
  return (
    `(Sent ${weekday}, ${String(day)} ${monthName} ${String(year)} (${String(year)}-${two(month)}-${two(day)}), ` +
    whose +
    "This note is from this server, not the person, and gives today's date: you may state it. " +
    'That date is today: a question that depends on the date (today, tonight, tomorrow, this week or weekend, the ' +
    'weather, news, prices, events) is about the date it asks for, counted from today. Put that date in the query of ' +
    `each ${SEARCH_TOOL}, say which date your answer is about, and never answer with what a source says of another ` +
    'date: look again, or say you found nothing for that date.)'
  );
}

/** The person's message as the model is sent it: their words, then when they were sent (`sentNote`) in `timeZone`. */
export function asked(
  m: Pick<ConversationMessage, 'text' | 'at' | 'timeZone'>,
  timeZone: string,
  onUnusableZone: () => void,
  clock: ReadsClock = wallClock,
): string {
  const at = new Date(m.at);
  if (m.timeZone === undefined) return `${m.text}\n\n${sentNote(at, timeZone, undefined, clock)}`;
  try {
    return `${m.text}\n\n${sentNote(at, timeZone, m.timeZone, clock)}`;
  } catch (error) {
    // A zone the daemon's runtime accepted and this image's rejects: the server's note, said as the server's; any other fault goes on.
    if (!(error instanceof RangeError)) throw error;
    onUnusableZone();
    return `${m.text}\n\n${sentNote(at, timeZone, undefined, clock)}`;
  }
}

// ---- one reply as it is written ---------------------------------------------------------------------------------------

interface Ending {
  readonly state: 'done' | 'stopped' | 'failed';
  /** Why: answered, stopped, deadline, empty, too_large, error, or the model's own failure reason. */
  readonly reason: string;
  /** The words a failed reply ends with. */
  readonly words?: string;
}

/** Where a reply is kept while it is written: the chat and its row; a message with no chat has none (R84). */
interface Keeping {
  readonly chat: string;
  readonly reply: Message;
}

/** One message's counts: what T22 reads from `chat.answer_done`. */
class Counts {
  /** Tool calls answered: run, refused or failed [O3]. */
  answered = 0;
  modelCalls = 0;
  /** The bytes of tool results run this message (R100): each result as the tool returned it, before it was numbered. */
  resultBytes = 0;
  /** The bytes of tool results as the model was shown them, numbered. */
  shownBytes = 0;
  /** Whether the message's deadline ended it. */
  timedOut = false;

  call(): void {
    this.answered += 1;
  }

  model(): void {
    this.modelCalls += 1;
  }

  result(bytes: number): void {
    this.resultBytes += bytes;
  }

  shown(bytes: number): void {
    this.shownBytes += bytes;
  }

  late(): void {
    this.timedOut = true;
  }
}

/** One message's answer: its means, what it has written so far and its counts. */
interface Job {
  readonly m: ConversationMessage;
  readonly io: AnswerIo;
  readonly deps: AnswerDeps;
  readonly keeping: Keeping | undefined;
  readonly controller: AbortController;
  readonly numberer: Numberer;
  readonly offered: Offered;
  readonly parts: Part[];
  readonly searches: Search[];
  readonly reads: Read[];
  /** The citation numbers removed, part by part: each part's distinct ones, summed over the parts (the ruling). */
  readonly removed: number[];
  readonly counts: Counts;
}

/** An error as the loop logs it, its name alone (M2): its message may hold a person's words or a call's arguments. */
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

/**
 * An error's stack frames without its message (N2): the stack after the first place the message stands in it, so a message
 * of many lines, or one with a line shaped like a frame, gives none of them; only the `at …` lines after it.
 */
function framesOf(error: unknown): readonly string[] | undefined {
  if (!(error instanceof Error) || error.stack === undefined) return undefined;
  const at = error.message === '' ? error.stack.indexOf('\n') : error.stack.indexOf(error.message);
  if (at < 0) return [];
  const after = error.stack.slice(at + error.message.length);
  return after
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('at '));
}

/** The names of the harness's refusals, read by name as routes.ts reads them: a save's is the SDK's `StateSaveError`. */
const HARNESS_ERRORS: readonly string[] = ['HarnessRequestError', 'StateSaveError'];

/**
 * A request the harness refused: its route and status, never its body; and a refused save's reason and whether asking
 * again can work (R240).
 */
function harnessOf(error: unknown): {
  readonly route?: string;
  readonly status?: number;
  readonly reason?: string;
  readonly retryable?: boolean;
} {
  if (!(error instanceof Error) || !HARNESS_ERRORS.includes(error.name)) return {};
  const route = 'route' in error && typeof error.route === 'string' ? error.route : undefined;
  const status = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  const reason = 'reason' in error && typeof error.reason === 'string' ? error.reason : undefined;
  const retryable = 'retryable' in error && typeof error.retryable === 'boolean' ? error.retryable : undefined;
  return { route, status, reason, retryable };
}

/** The stop that ended the wait for a tool call. */
const STOPPED = Symbol('stopped');
/** A tool call's answer to the model, or the stop. */
type Answered = string | typeof STOPPED;

/**
 * The reply's own fields as they are now: what `update` and `finish` save. A saved message never passes MAX_MESSAGE_BYTES
 * (T8's review): its parts are fitted to what its other fields leave, and the words a failed reply ends with are kept whole
 * after them.
 */
function fieldsOf(
  job: Job,
  parts: readonly Part[],
  words?: string,
): Pick<Message, 'parts' | 'sources' | 'searches' | 'reads'> {
  const fields = { parts: [], sources: job.numberer.cited(), searches: [...job.searches], reads: [...job.reads] };
  const others = job.keeping === undefined ? 0 : jsonBytes({ ...job.keeping.reply, ...fields }) - jsonBytes([]);
  const last: Part[] = words === undefined ? [] : [{ kind: 'text', text: words }];
  // The words' part and the comma before it.
  const kept = last.length === 0 ? 0 : jsonBytes(last) - jsonBytes([]) + 1;
  const room = Math.min(MAX_PARTS_BYTES, MAX_MESSAGE_BYTES - others) - kept;
  // At most 9 rounds write a part each, so with the words a reply has at most 10 of its 16.
  const fitted = [...lastKept(parts, room), ...last];
  // P2: a source is listed only while a citation of it stands in what is kept; fewer sources only make the row smaller.
  const cited = new Set(fitted.flatMap((part) => (part.text === undefined ? [] : [...citedNumbers(part.text)])));
  return { ...fields, sources: fields.sources.filter((source) => cited.has(source.n)), parts: fitted };
}

/** The mark that stands for words cut, as a part of its own. */
const CUT_PART: Part = { kind: 'text', text: CUT_MARK };
/** What a part takes in an array of parts, with the comma after it: its JSON and one byte. */
const placeOf = (part: Part): number => jsonBytes([part]) - jsonBytes([]) + 1;

/**
 * The parts fitted to `room` (N5): when they do not all fit, the earlier rounds' words are cut first, and the last round's
 * are kept whole while they fit; when they alone do not, they are what is cut (`fitParts`), with nothing before them. When
 * the last round fits but leaves no room for the earlier words, nor for a mark after them (P1), the mark comes first and
 * the last round is fitted to what the mark leaves: words the person saw stream are never gone without a mark.
 */
function lastKept(parts: readonly Part[], room: number): Part[] {
  const whole = fitParts(parts, room);
  const end = parts.at(-1);
  if (end === undefined || whole.at(-1) === end) return whole;
  if (jsonBytes([end]) > room) return fitParts([end], room);
  const left = room - placeOf(end);
  const earlier = left < jsonBytes([]) ? [] : fitParts(parts.slice(0, -1), left);
  if (earlier.length > 0) return [...earlier, end];
  return [CUT_PART, ...fitParts([end], room - placeOf(CUT_PART))];
}

/** Tells the person's stream, logging and never throwing: a change is saved before it is told. */
function tell(job: Pick<Job, 'deps' | 'm'>, event: ChatEvent): void {
  try {
    job.deps.publish(job.m.user, event);
  } catch (error) {
    job.deps.log.error('chat.publish_failed', {
      conversation: job.m.conversation,
      t: event.t,
      error: nameOf(error),
    });
  }
}

/** Saves what the reply has so far and tells the stream (R182): finished cards and the words of the rounds that ended. */
function saveSoFar(job: Job): void {
  if (job.keeping === undefined) return;
  const { chat, reply } = job.keeping;
  job.deps.store.update(job.m.user, chat, reply.id, fieldsOf(job, job.parts));
  tell(job, { t: 'message', chat, id: reply.id, seq: reply.seq, state: 'answering' });
}

/** A round's text as a part: its citations checked against the message's numbers, its links against what was offered. */
function addPart(job: Job, text: string, call: string | undefined): void {
  if (text === '') return;
  const checked = checkCitations(text, job.numberer);
  job.removed.push(...checked.removed);
  if (checked.removed.length > 0)
    job.deps.log.info('chat.citations_removed', {
      conversation: job.m.conversation,
      count: checked.removed.length,
      numbers: checked.removed,
    });
  const part: Part = { kind: 'text', text: checkLinks(checked.text, job.offered) };
  const called = call === undefined ? part : { ...part, call };
  job.parts.push(callFits(called) ? called : part);
}

// ---- tools ------------------------------------------------------------------------------------------------------------

type Ran =
  | { readonly kind: 'ok'; readonly content: string }
  | { readonly kind: 'failed' }
  | { readonly kind: 'refused'; readonly content: string }
  | { readonly kind: 'stopped' };

const TOOL_FAILED = JSON.stringify({ error: 'tool_failed' });
const refusal = (reason: string): string => JSON.stringify({ error: reason });

/**
 * What the model is told of a search or a read that failed (R259): the failure first, in words no model takes for an empty
 * result, with the tool's own reason. A model told `{"error":"module_unavailable"}` alone said the search "yielded no
 * results"; the prompt's rule (say the search failed, never that nothing exists) stands as it is.
 */
export const searchFailed = (reason: string): string =>
  `The search failed (${reason}). Tell the person the search failed; do not say nothing was found.`;
const readFailed = (reason: string): string =>
  `The read failed (${reason}). Tell the person the page could not be read; do not say it holds nothing.`;

/** The parsed JSON of a tool's answer when it is an object, else undefined. */
function objectOf(content: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(content);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** A call the stop left running: whatever it gives is dropped, and logged when it comes. */
async function abandon(job: Job, call: ToolCall, running: Promise<string>): Promise<void> {
  try {
    await running;
  } catch {
    // A late failure is dropped as a late result is: the reply it was for is saved already.
  }
  job.deps.log.info('chat.call_abandoned', { conversation: job.m.conversation, tool: call.name, call: call.id });
}

/** Waits for `running` or the stop, whichever is first; a result that comes after a stop is dropped and logged. */
async function raced(job: Job, call: ToolCall, running: Promise<string>): Promise<Answered> {
  const { signal } = job.controller;
  let quit = (): void => undefined;
  const stop = new Promise<typeof STOPPED>((resolve) => {
    quit = () => {
      resolve(STOPPED);
    };
    signal.addEventListener('abort', quit, { once: true });
  });
  try {
    const first = await Promise.race([running, stop]);
    if (first === STOPPED) void abandon(job, call, running);
    return first;
  } finally {
    signal.removeEventListener('abort', quit);
  }
}

/** Why a call gave nothing the loop can use: the tool's own reason when it is one of the tools' list, else `tool_failed`. */
function reasonOf(ran: Ran): string {
  const said = ran.kind === 'refused' ? objectOf(ran.content)?.['error'] : undefined;
  // Only a reason of the tools' own closed list reaches the model's words: any other text a result names as its error is
  // the module's, data and not the loop's, and is not put into the loop's sentence.
  return TOOL_FAILURE_REASONS.find((reason) => reason === said) ?? 'tool_failed';
}

function failed(job: Job, call: ToolCall, reason: 'crashed' | 'result_cut' | 'unreadable'): Ran {
  job.deps.log.warn('chat.call_failed', { conversation: job.m.conversation, tool: call.name, call: call.id, reason });
  return { kind: 'failed' };
}

/** Runs one call with a budget of its own (R100), raced against the stop: what it answered, or why it gave nothing. */
async function run(job: Job, call: ToolCall): Promise<Ran> {
  if (job.controller.signal.aborted) return { kind: 'stopped' };
  let content: Answered;
  try {
    content = await raced(job, call, job.io.tools.run(call, new TurnBudget()));
  } catch (error) {
    if (!(error instanceof ToolCrashed)) throw error;
    // The SDK logs the crash itself (tool.crashed); its message may hold the call's arguments, so it is not repeated here.
    return failed(job, call, 'crashed');
  }
  if (content === STOPPED) return { kind: 'stopped' };
  job.counts.result(utf8Bytes(content));
  const whole = objectOf(content);
  if (whole === undefined) return failed(job, call, 'unreadable');
  if ('result_cut' in whole) return failed(job, call, 'result_cut');
  if ('error' in whole && !('results' in whole) && !('pages' in whole)) return { kind: 'refused', content };
  return { kind: 'ok', content };
}

/** `content` as the model is shown it, every result numbered (T9's `shown`), counted; undefined when it cannot be read. */
function numbered(job: Job, call: ToolCall, content: string): string | undefined {
  try {
    const text = shown(content, job.numberer);
    job.counts.shown(utf8Bytes(text));
    return text;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error;
    failed(job, call, 'unreadable');
    return undefined;
  }
}

function refused(job: Job, call: ToolCall, reason: 'too_many_calls' | 'url_not_offered' | 'invalid_arguments'): void {
  job.deps.log.info('chat.call_refused', { conversation: job.m.conversation, tool: call.name, call: call.id, reason });
}

/** Whether a call is refused `too_many_calls` [O3]: past the message's 8, its kind's cap full, or no room left in the total. */
function overCap(job: Job, call: ToolCall, room: boolean): boolean {
  const over = job.counts.answered > MAX_CALLS || !room || job.counts.resultBytes + RESULT_BYTES > RESULT_TOTAL_BYTES;
  if (over) refused(job, call, 'too_many_calls');
  return over;
}

/** The distinct hosts of a numbered search's results. */
function sitesOf(results: readonly unknown[]): number {
  const hosts = results.flatMap((item) => {
    const url = typeof item === 'object' && item !== null ? (item as { url?: unknown }).url : undefined;
    return typeof url === 'string' && URL.canParse(url) ? [new URL(url).hostname] : [];
  });
  return new Set(hosts).size;
}

async function search(job: Job, call: ToolCall): Promise<Answered> {
  if (overCap(job, call, job.searches.length < MAX_SEARCHES)) return refusal('too_many_calls');
  const asked = call.arguments['query'];
  const card = {
    query: clean(typeof asked === 'string' ? asked : '', MAX_QUERY_BYTES),
    at: job.deps.now().toISOString(),
  };
  const ran = await run(job, call);
  if (ran.kind === 'stopped') return STOPPED;
  if (reasonOf(ran) === 'capability_off') {
    job.deps.log.info('chat.capability_off', { conversation: job.m.conversation, tool: call.name, call: call.id });
    job.searches.push({ ...card, ok: false, results: 0, sites: 0, off: true });
    return CAPABILITY_OFF;
  }
  const text = ran.kind === 'ok' ? numbered(job, call, ran.content) : undefined;
  const results = text === undefined ? undefined : objectOf(text)?.['results'];
  if (text === undefined || !Array.isArray(results)) {
    job.searches.push({ ...card, ok: false, results: 0, sites: 0 });
    return searchFailed(reasonOf(ran));
  }
  // Each result of this message's searches may be read (R101).
  job.offered.addSources(job.numberer.all());
  job.searches.push({ ...card, ok: true, results: results.length, sites: sitesOf(results) });
  return text;
}

/** The addresses a read asks for, when its arguments are 1 to 5 strings. */
function urlsOf(call: ToolCall): string[] | undefined {
  const urls: unknown = call.arguments['urls'];
  return Array.isArray(urls) &&
    urls.length > 0 &&
    urls.length <= MAX_READ_URLS &&
    urls.every((url): url is string => typeof url === 'string')
    ? urls
    : undefined;
}

/** A read's card: the addresses asked for as they are shown, never a link. */
function readCard(job: Job, urls: readonly unknown[]): Pick<Read, 'urls' | 'at'> {
  return {
    urls: urls.slice(0, MAX_READ_URLS).flatMap((url) => {
      const shownAs = typeof url === 'string' ? shownUrl(url, MAX_READ_URL_BYTES) : undefined;
      return shownAs === undefined ? [] : [shownAs];
    }),
    at: job.deps.now().toISOString(),
  };
}

/** What a numbered read says: the characters of its pages, the addresses that gave none, and where a single page came from. */
function readFacts(text: string, asked: readonly string[]): Pick<Read, 'chars' | 'failed' | 'cameFrom'> | undefined {
  const pages = objectOf(text)?.['pages'];
  if (!Array.isArray(pages)) return undefined;
  const records = pages.filter((page): page is Record<string, unknown> => typeof page === 'object' && page !== null);
  const chars = records.reduce(
    (total, page) => total + (typeof page['text'] === 'string' ? Array.from(page['text']).length : 0),
    0,
  );
  // R137 and the ruling: a read of one address that came under another says so; a read of several leaves it to its sources.
  const came = asked.length === 1 ? records[0]?.['returned_as'] : undefined;
  const cameFrom =
    typeof came === 'string' && addressKey(came) !== addressKey(asked[0] ?? '')
      ? shownUrl(came, MAX_CAME_FROM_BYTES)
      : undefined;
  return { chars, failed: Math.max(0, asked.length - records.length), ...(cameFrom === undefined ? {} : { cameFrom }) };
}

async function read(job: Job, call: ToolCall): Promise<Answered> {
  if (overCap(job, call, job.reads.length < MAX_READS)) return refusal('too_many_calls');
  const asked = urlsOf(call);
  const urls: unknown = call.arguments['urls'];
  const card = readCard(job, asked ?? (Array.isArray(urls) ? (urls as unknown[]) : []));
  // What the reading tool is sent is the address as it was offered, never as the model spelled it (T9's `Offered.address`).
  const sendable = (asked ?? []).map((url) => job.offered.address(url));
  if (asked === undefined || !sendable.every((url): url is string => url !== undefined)) {
    // Arguments that are no addresses, or an address nobody offered: no module call, a failed card while the cap has room [O3].
    const reason = asked === undefined ? 'invalid_arguments' : 'url_not_offered';
    refused(job, call, reason);
    job.reads.push({ ...card, ok: false, chars: 0, failed: card.urls.length });
    return refusal(reason);
  }
  const ran = await run(job, { ...call, arguments: { urls: sendable } });
  if (ran.kind === 'stopped') return STOPPED;
  if (reasonOf(ran) === 'capability_off') {
    job.deps.log.info('chat.capability_off', { conversation: job.m.conversation, tool: call.name, call: call.id });
    job.reads.push({ ...card, ok: false, chars: 0, failed: card.urls.length, off: true });
    return CAPABILITY_OFF;
  }
  const text = ran.kind === 'ok' ? numbered(job, call, ran.content) : undefined;
  const facts = text === undefined ? undefined : readFacts(text, sendable);
  if (text === undefined || facts === undefined) {
    job.reads.push({ ...card, ok: false, chars: 0, failed: card.urls.length });
    return readFailed(reasonOf(ran));
  }
  job.reads.push({ ...card, ok: true, ...facts });
  return text;
}

/** A tool Chat makes no card of: run as it is, within the message's calls and its total. */
async function other(job: Job, call: ToolCall): Promise<Answered> {
  if (overCap(job, call, true)) return refusal('too_many_calls');
  const ran = await run(job, call);
  if (ran.kind === 'stopped') return STOPPED;
  if (reasonOf(ran) === 'capability_off') return CAPABILITY_OFF;
  return ran.kind === 'failed' ? TOOL_FAILED : ran.content;
}

/** Answers one call [O3]: every call answered counts toward the message's 8, run, refused or failed. */
function answerCall(job: Job, call: ToolCall): Promise<Answered> {
  job.counts.call();
  if (call.name === SEARCH_TOOL) return search(job, call);
  if (call.name === READ_TOOL) return read(job, call);
  return other(job, call);
}

// ---- the rounds -------------------------------------------------------------------------------------------------------

/** How a stop ends the reply: past the deadline it failed, else the person stopped it. */
const stopEnding = (job: Job): Ending =>
  job.counts.timedOut
    ? { state: 'failed', reason: 'deadline', words: WORDS.late }
    : { state: 'stopped', reason: 'stopped' };

/** One model call: the words it streamed are kept for a failure, whose answer carries none. */
async function ask(job: Job, request: ChatRequest): Promise<{ readonly answer: StreamedChat; readonly told: string }> {
  let told = '';
  job.counts.model();
  const answer = await job.io.chat(
    request,
    (text) => {
      told += text;
    },
    job.controller.signal,
  );
  return { answer, told };
}

/** Answers the calls of a round in order, saving after each (R182): their `tool` messages, or STOPPED when the stop ended the round. */
async function answerCalls(job: Job, calls: readonly ToolCall[]): Promise<ChatMessage[] | typeof STOPPED> {
  const [call, ...rest] = calls;
  if (call === undefined) return [];
  const content = await answerCall(job, call);
  if (content === STOPPED) return STOPPED;
  saveSoFar(job);
  const after = await answerCalls(job, rest);
  return after === STOPPED ? STOPPED : [{ role: 'tool', toolCallId: call.id, content }, ...after];
}

/** What a tool message says in a last request for a result left out to make room (R219). */
const LEFT_OUT = JSON.stringify({ error: 'left_out_for_room' });

/** The model failures that a later try may not meet (M5): a budget used up is the owner's to raise. */
const BUDGET_FAILURES: ReadonlySet<string> = new Set(['budget_exceeded', 'budget_meter_unavailable']);
/** The model failures of a server that may answer later: anything else is a fault here, which a try does not mend. */
const PASSING_FAILURES: ReadonlySet<string> = new Set([
  'timeout',
  'unavailable',
  'upstream_error',
  'insufficient_resources',
]);

/** The words a model's failure ends a reply with. */
function failureWords(reason: string): string {
  if (BUDGET_FAILURES.has(reason)) return WORDS.budget;
  return PASSING_FAILURES.has(reason) ? WORDS.failed : WORDS.fault;
}

const BOUND_WORDS = { state: 'failed', reason: 'too_large', words: WORDS.tooLarge } as const;
const ANSWERED = { state: 'done', reason: 'answered' } as const;

/** Whether the tools are used up [O3]: 8 calls answered, or the next model call is the 9th. */
const usedUp = (job: Job): boolean => job.counts.answered >= MAX_CALLS || job.counts.modelCalls >= MAX_MODEL_CALLS - 1;

/**
 * The last request (R219): no tools, and when it would still pass the bound, the oldest results of this message left out one
 * by one (each `tool` message answered `left_out_for_room`), the count logged. Undefined when not even that fits.
 */
function lastRequest(job: Job, messages: readonly ChatMessage[], limit: number): ChatRequest | undefined {
  const results = messages.flatMap((message, index) => (message.role === 'tool' ? [index] : []));
  const sizes = Array.from({ length: results.length + 1 }, (_, out) => {
    const left = new Set(results.slice(0, out));
    const sent = messages.map((message, index) =>
      left.has(index) && message.role === 'tool' ? { ...message, content: LEFT_OUT } : message,
    );
    return { out, request: { messages: sent, maxTokens: job.io.maxTokens } };
  });
  const fits = sizes.find(({ request }) => requestBytes(request) <= limit);
  if (fits !== undefined && fits.out > 0)
    job.deps.log.info('chat.results_left_out', { conversation: job.m.conversation, count: fits.out });
  return fits?.request;
}

/** Why the last request was made (N1): the calls were used up, or a request with the tools had no room. */
type Spent = 'calls' | 'room';

/** The next round's request, and when it is the last, why. */
interface Next {
  readonly request: ChatRequest;
  readonly spent?: Spent;
}

/** The request of the next round [O3]: with tools while they are not used up and it fits, else the last request. */
function requestOf(job: Job, messages: readonly ChatMessage[]): Next | undefined {
  const limit = (job.io.contextSize - job.io.maxTokens) * BYTES_PER_TOKEN;
  const withTools = { messages: [...messages], maxTokens: job.io.maxTokens, tools: job.io.tools.definitions };
  const room = requestBytes(withTools) <= limit;
  if (!usedUp(job) && room) return { request: withTools };
  const spent: Spent = usedUp(job) ? 'calls' : 'room';
  const last = lastRequest(job, messages, limit);
  if (last === undefined)
    job.deps.log.warn('chat.request_too_large', {
      conversation: job.m.conversation,
      bytes: requestBytes({ messages, maxTokens: job.io.maxTokens }),
      limit,
    });
  return last === undefined ? undefined : { request: last, spent };
}

/** A round's text as it is kept (R200, I2): a round the model stopped at maxTokens is marked, when it wrote something. */
function roundText(job: Job, answer: { readonly text: string; readonly finishReason?: string }): string {
  if (answer.finishReason !== 'length' || answer.text.trim() === '') return answer.text;
  job.deps.log.info('chat.reply_cut', { conversation: job.m.conversation });
  return `${answer.text} ${CUT_MARK}`;
}

/** What an empty last round ends with (N1): the words of what was used up. */
const SPENT_ENDINGS: Readonly<Record<Spent, Ending>> = {
  calls: { state: 'failed', reason: 'limit', words: WORDS.limit },
  room: { state: 'failed', reason: 'no_room', words: WORDS.noRoom },
};

/**
 * How the last request's round ends (R219, N1): answered when it wrote words, its calls logged as ignored; failed when it
 * wrote nothing, in the words of what was used up, after the words of every round.
 */
function lastEnding(
  job: Job,
  answer: { readonly text: string; readonly toolCalls: readonly ToolCall[] },
  spent: Spent,
): Ending {
  if (answer.toolCalls.length > 0)
    job.deps.log.info('chat.calls_ignored', { conversation: job.m.conversation, count: answer.toolCalls.length });
  return answer.text.trim() === '' ? SPENT_ENDINGS[spent] : ANSWERED;
}

/** One round and those after it [O3]: at most 9 model calls, the last always a last request, so 9 deep at most. */
async function converse(job: Job, messages: readonly ChatMessage[]): Promise<Ending> {
  const next = requestOf(job, messages);
  if (next === undefined) return BOUND_WORDS;
  const { answer, told } = await ask(job, next.request);
  if (!answer.ok) {
    addPart(job, told, answer.call);
    return { state: 'failed', reason: answer.reason, words: failureWords(answer.reason) };
  }
  addPart(job, roundText(job, answer), answer.call);
  if (answer.stopped === true || job.controller.signal.aborted) return stopEnding(job);
  // I2: a round cut at maxTokens that wrote nothing and asked for nothing ran out of room.
  if (answer.finishReason === 'length' && answer.text.trim() === '' && answer.toolCalls.length === 0)
    return { state: 'failed', reason: 'no_room', words: WORDS.noRoom };
  if (next.spent !== undefined) return lastEnding(job, answer, next.spent);
  if (answer.toolCalls.length === 0) return ANSWERED;
  saveSoFar(job);
  const answers = await answerCalls(job, answer.toolCalls);
  if (answers === STOPPED) return stopEnding(job);
  return converse(job, [
    ...messages,
    { role: 'assistant', content: answer.text, toolCalls: answer.toolCalls },
    ...answers,
  ]);
}

/** The rounds; an error of the loop's own ends the reply failed with words, logged, and is never lost. */
async function rounds(job: Job, history: readonly Turn[]): Promise<Ending> {
  try {
    const ending = await converse(job, [
      { role: 'system', content: job.io.prompt },
      ...history,
      {
        role: 'user',
        content: asked(job.m, job.deps.timeZone, () => {
          job.deps.log.warn('chat.time_zone_unusable', { conversation: job.m.conversation });
        }),
      },
    ]);
    const wrote = job.parts.some((part) => part.text !== undefined && part.text !== '');
    return ending.state === 'done' && !wrote ? { state: 'failed', reason: 'empty', words: WORDS.empty } : ending;
  } catch (error) {
    const { route, status } = harnessOf(error);
    job.deps.log.error('chat.answer_failed', {
      conversation: job.m.conversation,
      error: nameOf(error),
      frames: framesOf(error),
      route,
      status,
    });
    return { state: 'failed', reason: 'error', words: WORDS.fault };
  }
}

// ---- the ending -------------------------------------------------------------------------------------------------------

/** What a reply posts: its words, or "Stopped." for a stopped reply that wrote none. */
function postedText(state: Message['state'], parts: readonly Part[]): string {
  const text = textOf(parts);
  return text === '' && state === 'stopped' ? WORDS.stopped : text;
}

/**
 * Finishes the reply, flushes the person's file and saves the folder; then, and only then, the stream is told and the
 * reply posted (R234, R240). The save is what keeps a reply the person saw: the daemon checkpoints the folder only at a
 * message's ack, which comes after the post, and a crash before it would otherwise restore the folder from before the
 * message. Its cost is a second checkpoint a reply, the ack's being the first, and a wait of up to STATE_SAVE_COALESCE_MS
 * when the agent saved within that long. A save that fails does not hold the reply back: the person's answer matters more
 * than the copy, so it is logged, with no words, and the reply is posted; one refused because the agent is stopping is
 * no failure, since the checkpoint of the ack that follows the post keeps it.
 */
async function end(job: Job, ending: Ending): Promise<void> {
  const fields = fieldsOf(job, job.parts, ending.words);
  if (job.keeping !== undefined) {
    const { chat, reply } = job.keeping;
    const finished = job.deps.store.finish(job.m.user, chat, reply.id, ending.state, fields, job.deps.now());
    await job.deps.store.flush(job.m.user);
    // Saved before the page is told it is done (R240): a reply the person has seen is on disk. Until then a read shows
    // it answering (leftover 35); from here, done, as the stream is told next.
    await saveFinished(job);
    job.deps.live.saved(job.m.user, chat, reply.id);
    tell(job, { t: 'message', chat, id: reply.id, seq: reply.seq, state: ending.state });
    tell(job, { t: 'session', session: finished.session });
    // R171, R211: the routes' one teller, told what the store says once the write is flushed and saved.
    job.deps.usage.after(job.m.user, job.deps.store.usage(job.m.user));
  }
  job.deps.log.info('chat.answer_done', {
    conversation: job.m.conversation,
    state: ending.state,
    reason: ending.reason,
    modelCalls: job.counts.modelCalls,
    calls: job.counts.answered,
    searches: job.searches.length,
    reads: job.reads.length,
    removed: job.removed.length,
    resultBytes: job.counts.resultBytes,
    shownBytes: job.counts.shownBytes,
  });
  await job.io.post({ conversation: job.m.conversation, kind: 'output', text: postedText(ending.state, fields.parts) });
}

/**
 * The folder saved once a finished reply is flushed (R234); a failure is logged, never thrown, and never with words. A
 * save refused `stopping` is logged at info (R240): the stop's ack checkpoint keeps the reply.
 */
async function saveFinished(job: Job): Promise<void> {
  try {
    await job.io.save();
  } catch (error) {
    const { route, status, reason, retryable } = harnessOf(error);
    if (reason === 'stopping') {
      job.deps.log.info('chat.reply_save_stopping', { conversation: job.m.conversation });
      return;
    }
    job.deps.log.error('chat.reply_save_failed', {
      conversation: job.m.conversation,
      error: nameOf(error),
      frames: framesOf(error),
      route,
      status,
      reason,
      retryable,
    });
  }
}

/** The addresses the chat offers before this message (R101): what the person wrote in it and the cited sources of its replies. */
function offeredBy(rows: readonly Message[], text: string): Offered {
  const offered = new Offered();
  rows.forEach((row) => {
    if (row.role === 'user') offered.addWritten(textOf(row.parts));
    else offered.addSources(row.sources);
  });
  offered.addWritten(text);
  return offered;
}

/** A job for one message, kept in `keeping`'s chat or in none, stopped by `controller`. */
function jobOf(
  m: ConversationMessage,
  means: { readonly io: AnswerIo; readonly deps: AnswerDeps },
  keeping: Keeping | undefined,
  offered: Offered,
  controller: AbortController,
): Job {
  return {
    m,
    ...means,
    keeping,
    controller,
    numberer: new Numberer(),
    offered,
    parts: [],
    searches: [],
    reads: [],
    removed: [],
    counts: new Counts(),
  };
}

/** The rounds and the ending, bounded by the message's deadline: past it the reply is stopped and ends failed with words. */
async function bounded(job: Job, history: readonly Turn[]): Promise<void> {
  const timer = setTimeout(() => {
    job.counts.late();
    job.controller.abort();
  }, MESSAGE_DEADLINE_MS);
  timer.unref();
  try {
    await end(job, await rounds(job, history));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Writes the reply that `begin` or `restart` has just saved. Called with no await after it, so `live.add`, its first
 * statement, runs in the same synchronous run (T8's review: a delete reads `Live` alone).
 */
async function write(
  m: ConversationMessage,
  means: { readonly io: AnswerIo; readonly deps: AnswerDeps },
  begun: { readonly keeping: Keeping; readonly session: Session },
): Promise<void> {
  const { io, deps } = means;
  const controller = new AbortController();
  const { chat, reply } = begun.keeping;
  deps.live.add(m.user, chat, reply.id, controller);
  try {
    const rows = deps.store.thread(m.user, chat).filter((row) => row.seq < reply.seq - 1);
    const job = jobOf(m, means, begun.keeping, offeredBy(rows, m.text), controller);
    tell(job, { t: 'session', session: begun.session });
    tell(job, { t: 'message', chat, id: reply.id, seq: reply.seq, state: 'answering' });
    const { messages, olderLeftOut } = window(rows, historyBytes(io.contextSize, io.maxTokens, m.text));
    // R164: whether older messages were left out, told when it changed.
    const session = deps.store.leftOut(m.user, chat, olderLeftOut);
    if (session !== undefined && session.olderLeftOut !== begun.session.olderLeftOut)
      tell(job, { t: 'session', session });
    await bounded(job, messages);
  } finally {
    deps.live.remove(m.user, chat, reply.id);
  }
}

/** Posts a refusal: nothing is saved. */
async function refuse(
  m: ConversationMessage,
  io: AnswerIo,
  deps: AnswerDeps,
  reason: string,
  text: string,
): Promise<void> {
  deps.log.info('chat.answer_refused', { conversation: m.conversation, reason });
  await io.post({ conversation: m.conversation, kind: 'output', text });
}

/** A key already sent: its saved reply is posted again, an interrupted one is answered again in its place. */
async function repeat(
  m: ConversationMessage,
  means: { readonly io: AnswerIo; readonly deps: AnswerDeps },
  where: { readonly chat: string; readonly key: string },
  saved: Message,
): Promise<void> {
  const { io, deps } = means;
  // Deliveries are serial and a reply is answering only while its delivery runs, or interrupted after a restart.
  if (saved.state === 'answering')
    throw new Error(`the reply to ${where.key} is still being written in this process, and its delivery came again`);
  if (saved.interrupted !== true) {
    deps.log.info('chat.answer_repeated', { conversation: m.conversation, state: saved.state });
    await io.post({ conversation: m.conversation, kind: 'output', text: postedText(saved.state, saved.parts) });
    return;
  }
  const reply = deps.store.restart(m.user, where.chat, where.key, deps.newId(), deps.now());
  const session = deps.store.session(m.user, where.chat);
  if (session === undefined) throw new Error('a chat whose reply was just restarted is not there');
  deps.log.info('chat.answer_restarted', { conversation: m.conversation });
  await write(m, means, { keeping: { chat: where.chat, reply }, session });
}

/** The waits between the tries of an erase (N3): three tries, the last about 12 s after the first. */
export const ERASE_WAITS_MS: readonly number[] = [2_000, 10_000];

/** An erase's tries (N3): the error of the last, or undefined once one erased. A stop ends the waits, and the tries with them. */
async function erased(
  m: ConversationMessage,
  io: AnswerIo,
  deps: AnswerDeps,
  chat: string,
  signal: AbortSignal,
  waits: readonly number[],
  tried = 1,
): Promise<{ readonly error: unknown; readonly tries: number } | undefined> {
  try {
    await io.erase(m.user, chat);
    return undefined;
  } catch (error) {
    const [wait, ...rest] = waits;
    // Read through a call: the wait may abort the signal in between.
    const stopped = (): boolean => signal.aborted;
    if (wait === undefined || stopped()) return { error, tries: tried };
    await deps.wait(wait, signal);
    if (stopped()) return { error, tries: tried };
    return erased(m, io, deps, chat, signal, rest, tried + 1);
  }
}

/**
 * A deleted chat (R130, N3): the message's text erased again from wherever the daemon keeps it, then the refusal, which
 * says so when three tries could not erase it. A failure is logged, never thrown: a throw would end the agent for everybody
 * (the SDK's delivery loop). The tries are live in the chat, so the page's stop ends them.
 */
async function refuseDeleted(m: ConversationMessage, io: AnswerIo, deps: AnswerDeps, chat: string): Promise<void> {
  const controller = new AbortController();
  const id = deps.newId();
  deps.live.add(m.user, chat, id, controller);
  const failed = await erased(m, io, deps, chat, controller.signal, ERASE_WAITS_MS).finally(() => {
    deps.live.remove(m.user, chat, id);
  });
  if (failed !== undefined) {
    const { route, status } = harnessOf(failed.error);
    deps.log.error('chat.erase_failed', {
      conversation: m.conversation,
      tries: failed.tries,
      error: nameOf(failed.error),
      frames: framesOf(failed.error),
      route,
      status,
    });
  }
  await refuse(m, io, deps, 'deleted', failed === undefined ? WORDS.deleted : `${WORDS.deleted} ${WORDS.notErased}`);
}

/** `begin`, after the usage before it is said, or the damage that keeps the person's file from opening. */
function begin(
  m: ConversationMessage,
  deps: AnswerDeps,
  chat: string,
  key: string,
): { readonly begun: ReturnType<Store['begin']> } | { readonly damaged: StoreDamaged } {
  try {
    deps.usage.before(m.user, deps.store.usage(m.user));
    const ids = { user: deps.newId(), reply: deps.newId() };
    return { begun: deps.store.begin(m.user, chat, key, m.conversation, m.text, deps.now(), ids) };
  } catch (error) {
    if (!(error instanceof StoreDamaged)) throw error;
    deps.log.error('chat.store_damaged', { conversation: m.conversation, error: nameOf(error) });
    return { damaged: error };
  }
}

/** A message with no chat (R84): answered once, with no history and no save, offering only what the person wrote. */
function answerAlone(m: ConversationMessage, io: AnswerIo, deps: AnswerDeps): Promise<void> {
  return bounded(jobOf(m, { io, deps }, undefined, offeredBy([], m.text), new AbortController()), []);
}

/**
 * Answers one message of a person (1.8): refused, repeated, or begun and written. A thread with no key is keyed `x-` and its
 * conversation id; a message with no thread is answered and not saved (R84).
 */
export function answer(m: ConversationMessage, io: AnswerIo, deps: AnswerDeps): Promise<void> {
  if (tooLong(m.text)) return refuse(m, io, deps, 'too_long', WORDS.tooLong);
  if (m.thread === undefined) return answerAlone(m, io, deps);
  const chat = m.thread;
  const key = m.key ?? `x-${m.conversation}`;
  const opened = begin(m, deps, chat, key);
  if ('damaged' in opened) return refuse(m, io, deps, 'store_damaged', WORDS.damaged);
  const { begun } = opened;
  if (begun === 'deleted') return refuseDeleted(m, io, deps, chat);
  if (begun === 'full') return refuse(m, io, deps, 'full', WORDS.full);
  if (begun === 'folder_full') return refuse(m, io, deps, 'folder_full', WORDS.folderFull);
  if ('duplicate' in begun) return repeat(m, { io, deps }, { chat, key }, begun.duplicate);
  // No await between `begin` and `write`: its first statement is `live.add`.
  return write(m, { io, deps }, { keeping: { chat, reply: begun.reply }, session: begun.session });
}

/** One delivery's means [O4]: refused unless the model's window holds `maxTokens + 90,112` tokens. */
export function ioOf(context: AgentContext): AnswerIo {
  const { contextSize, maxTokens } = context;
  const least = maxTokens + WINDOW_RESERVE_TOKENS;
  if (contextSize === undefined || contextSize < least)
    throw new RangeError(
      `Chat needs a model window of at least maxTokens + ${String(WINDOW_RESERVE_TOKENS)} tokens (${String(least)}); ` +
        `this model's is ${contextSize === undefined ? 'not known' : String(contextSize)}`,
    );
  return {
    chat: context.streamChat,
    tools: context.tools,
    post: context.post,
    erase: context.eraseThread,
    save: context.saveState,
    prompt: context.prompt,
    maxTokens,
    contextSize,
  };
}

/** The agent's handler: each delivery answered with its own context's means. */
export function answerHandler(deps: AnswerDeps): DeliveryHandler {
  return (delivery, context) => answer(delivery.message, ioOf(context), deps);
}
